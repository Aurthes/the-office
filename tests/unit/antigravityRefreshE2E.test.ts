// @vitest-environment node
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime.js");
const { CodexSessionRefresh } = require("../../server/codex-session-refresh.js");
const { CodexMaintenanceRefresh } = require("../../server/codex-maintenance-refresh.js");
const { OfficeGuidedRefresh, PRIME_PROMPT } = require("../../server/office-guided-refresh.js");
const { refreshFacts } = require("../../server/codex-session-refresh-facts.js");
const { createTaskHandoffRefresh } = require("../../server/codex-task-handoff-refresh.js");
const { OfficeDelivery } = require("../../server/office-delivery.js");
const { version: conversationVersion } = require("../../server/codex-conversations.js");

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function createIntegratedHarness() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-refresh-e2e-")));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

  const row: Record<string, unknown> = {
    id: "worker1",
    name: "worker1",
    projectId: "proj-office",
    workspace: dir,
    runtimeProvider: "antigravity",
    agyBinding: "binding-v1",
    historyEpoch: "epoch-v1",
    settings: { accessMode: "workspace" },
    recovery: { attempts: 0, stopped: false, modelIssue: null },
  };

  const todoRows = new Map<string, Record<string, unknown>>();
  const todos = {
    rows: todoRows,
    raw: (id: string) => {
      const t = todoRows.get(id);
      if (!t) throw new Error(`missing todo ${id}`);
      return t;
    },
  };
  const store = {
    data: { sessions: [row] },
    starting: new Set<string>(),
    inflight: new Set<string>(),
    mutableOperations: new Map<string, Set<string>>(),
    get: (id: string) => {
      if (id !== row.id) throw new Error("missing");
      return row;
    },
    list: () => [row],
    save: vi.fn(),
    conversationVersion: (id: string) => conversationVersion(store.get(id)),
    sessionFolders: () => [dir],
    pendingQuestions: () => [],
    companyContext: () => ({ agentId: row.id, title: "Worker" }),
    todoContext: () => ({ protocol: 6, agentId: row.id }),
    agentStateContext: () => { throw Error("unexpected read"); },
    contextPacket: (_r: unknown, ctx: Record<string, unknown> = {}) => ({
      items: [],
      contextText: JSON.stringify(ctx),
    }),
  };

  let promptCounter = 0;
  const sentPrompts: Array<{ sessionId: string; text: string }> = [];
  const fakeWire = {
    failure: null,
    call: vi.fn((method: string, params: Record<string, unknown>) => {
      if (method === "session/new") return Promise.resolve({ sessionId: `native-agy-${++promptCounter}`, configOptions: [] });
      if (method === "session/resume") return Promise.resolve({ sessionId: params.sessionId, configOptions: [] });
      if (method === "session/prompt") {
        const blocks = params.prompt as Array<{ text?: string }>;
        sentPrompts.push({ sessionId: String(params.sessionId), text: blocks?.[0]?.text || "" });
        return Promise.resolve({ stopReason: "end_turn", usage: { inputTokens: 1200, outputTokens: 50, totalTokens: 1250 } });
      }
      return Promise.resolve({});
    }),
    notify: vi.fn(),
    answer: vi.fn(),
    close: vi.fn(),
  };

  const agyRuntime = new AntigravitySessionRuntime({
    command: process.execPath,
    directory: dir,
    store,
    mcpForSession: () => ({ server: { name: "office_tasks", type: "http", url: "http://127.0.0.1:0/mcp" }, close: vi.fn() }),
    publish: vi.fn(),
    replyContext: { prepare: vi.fn(), record: vi.fn(), decorate: (_id: string, items: unknown[]) => items },
    taskScope: () => ({ todoId: null, runningPhaseId: null, handoffId: null, activityId: null, activityRole: null, activityTurnId: null }),
  });
  agyRuntime.wire = fakeWire;
  agyRuntime.agentCapabilities = { promptCapabilities: {}, sessionCapabilities: { resume: {} } };
  agyRuntime.connection = Promise.resolve({ client: fakeWire, capabilities: agyRuntime.agentCapabilities });

  const runtimeRouter = {
    providerOf: () => "antigravity",
    forId: () => agyRuntime,
    state: (id: string) => agyRuntime.state(id),
    capabilities: () => agyRuntime.capabilities(),
    readyForInput: () => agyRuntime.ready(),
    admissionState: (id: string) => agyRuntime.admissionState(id),
    send: (id: string, msg: string, reqId: string, att: unknown[], opts: Record<string, unknown>) =>
      agyRuntime.send(id, msg, reqId, att, opts),
    enqueue: (id: string, msg: string, reqId: string, context: unknown, originalInputs: unknown[], guard: () => void) =>
      agyRuntime.send(id, msg, reqId, [], { inbox: true, context, originalInputs, guard }),
    receipt: () => null,
    checkDrains: vi.fn(),
  };

  let delegationSources: Array<Record<string, unknown>> = [];
  const delivery = new OfficeDelivery({
    directory: dir,
    sources: () => delegationSources,
    update: (member: Record<string, unknown>, state: string) => {
      const found = delegationSources.find(s => s.id === member.id);
      if (found) found.state = state;
      const t = todoRows.get(String(member.taskId));
      const h = (t?.delegations as Array<Record<string, unknown>> | undefined)?.find(d => d.id === member.handoffId);
      if (h?.delivery) (h.delivery as Record<string, unknown>).state = state;
    },
    send: (id: string, message: string, requestId: string, context: unknown, _urgent: boolean, originalInputs: unknown[], assertOriginal: () => void) =>
      runtimeRouter.enqueue(id, message, requestId, context, originalInputs, assertOriginal),
    receipt: () => null,
  });

  const controls = {
    state: () => ({ lastTurnId: null, turnVersion: 0, inputStopVersion: 0 }),
    approvalCount: () => 0,
    questions: () => [],
    userSending: new Map(),
    refreshed: vi.fn(),
  };

  const refresh = new CodexSessionRefresh({
    store,
    native: { ready: false, scopeGeneration: 1 },
    controls,
    runtime: runtimeRouter,
    admissionState: (id: string) => runtimeRouter.admissionState(id),
    facts: (id: string, trigger: unknown, mode: string) => refreshFacts({
      store, controls,
      userSends: { unavailable: false, blocked: () => false, pending: () => [] },
      delivery,
      delegation: { inflight: new Map() },
      schedules: { data: { tasks: [] } },
      voice: { active: null },
      workspace: { starts: new Map(), snapshot: () => ({ running: false }) },
      todos,
      reservation: { held: false },
      stopping: () => false,
    }, id, trigger, mode),
    context: {
      packet: () => ({ items: [] }),
    },
    committed: (id: string, epoch: string) => {
      agyRuntime.refreshed(id, epoch);
    },
  });

  const maintenance = new CodexMaintenanceRefresh({
    refresh,
    replyContext: { current: () => null },
    account: async () => ({ loggedIn: false }),
    schedules: null,
  });

  const guided = new OfficeGuidedRefresh({
    refresh,
    replyContext: { current: () => null },
    account: async () => ({ loggedIn: false }),
    schedules: null,
    delivery,
    delay: async () => {},
  });

  const taskHandoff = createTaskHandoffRefresh({ store, todos, refresh, delivery });
  delivery.dispatchReady = (id: string) => runtimeRouter.readyForInput() && !runtimeRouter.state(id).busy && !runtimeRouter.state(id).retrying && !delivery.isSending(id);
  delivery.dispatchAllowed = (id: string, originalId: string) => !refresh.held(id) && (!row.refreshNextRequest || (row.refreshNextRequest as { id: string }).id === originalId);
  delivery.beforeSubmit = (id: string, source: Record<string, unknown>, current: () => unknown) =>
    taskHandoff.delivery(id, source, source.message, current);
  delivery.claimRefreshTrigger = (id: string, orig: string, disp: string) => refresh.claimTrigger(id, orig, disp);
  delivery.settleRefreshTrigger = (id: string, req: string) => refresh.settleTrigger(id, req);

  return { dir, row, todoRows, agyRuntime, runtimeRouter, delivery, refresh, maintenance, guided, sentPrompts, setDelegationSources: (s: Array<Record<string, unknown>>) => { delegationSources = s; } };
}

describe("Antigravity Refresh End-to-End (Tracks 1+2+3 combined)", () => {
  it("supports manual refresh, read-only previous history, maintenance refresh, and idle new-task auto-refresh together", async () => {
    const h = createIntegratedHarness();

    // 1. Run an initial turn on v1 so v1 has real persisted history + tokenUsage
    await h.agyRuntime.send("worker1", "Initial v1 work", "req-v1-1", [], { userSend: {} });
    await vi.waitFor(() => expect(h.agyRuntime.state("worker1").activeTurnId).toBeNull());
    expect(h.agyRuntime.snapshot("worker1", 0).tokenUsage?.last.inputTokens).toBe(1250);

    // 2. Manual refresh: rotates agyBinding, bumps to v2, resets tokenUsage, keeps v1 readable read-only
    const st1 = await h.refresh.status("worker1");
    expect(st1.blockers).toEqual([]);
    expect(st1.conversationVersion).toBe(1);

    const manual = await h.refresh.refresh({
      threadId: "worker1",
      requestId: "manual-e2e-1",
      mode: "manual",
      expectedVersion: 1,

    });
    expect(manual.status).toBe("completed");
    expect(manual.conversationVersion).toBe(2);
    expect(h.row.agyBinding).not.toBe("binding-v1");
    expect(h.agyRuntime.snapshot("worker1", 0).tokenUsage).toBeNull();

    const oldHistory = h.agyRuntime.history("worker1", { conversationVersion: 1 });
    expect(oldHistory.readOnly).toBe(true);
    expect(oldHistory.conversationVersion).toBe(1);
    expect(oldHistory.messages.some((m: { content?: string }) => m.content === "Initial v1 work")).toBe(true);

    // 3. Run a turn on v2, then trigger an idle new-task delegation -> auto-refreshes v2 -> v3 before dispatching!
    await h.agyRuntime.send("worker1", "v2 work", "req-v2-1", [], { userSend: {} });
    await vi.waitFor(() => expect(h.agyRuntime.state("worker1").activeTurnId).toBeNull());
    const v2Binding = h.row.agyBinding;

    const handoffId = "handoff-e2e-1";
    const sourceId = "delegation-e2e-1";
    const task = {
      id: "task-e2e-1",
      code: "T900",
      title: "Fresh delegated work",
      executionMode: "phases",
      ownerId: "office-head",
      status: "running",
      archived: false,
      phases: [{ id: "p1", title: "Phase 1", status: "queued", assigneeId: "worker1", completedAt: null }],
      delegations: [{ id: handoffId, phaseId: "p1", managerId: "office-head", workerId: "worker1", state: "working", delivery: { state: "pending" } }],
    };
    h.todoRows.set(task.id, task);
    h.setDelegationSources([{
      id: sourceId,
      hash: "hash-e2e-1",
      recipient: "worker1",
      taskId: task.id,
      phaseId: "p1",
      handoffId,
      state: "pending",
      createdAt: Date.now(),
      sender: { source: "agent", id: "office-head", name: "Office-Head" },
      message: "Please execute T900",
      context: { role: "worker", returnedForChanges: false, questions: [] },
    }]);

    await h.delivery.notify("worker1");
    await vi.waitFor(() => expect(h.agyRuntime.state("worker1").activeTurnId).toBeNull());
    expect(h.row.conversationVersion).toBe(3);
    expect(h.row.agyBinding).not.toBe(v2Binding);
    // The delegated prompt ran inside a brand-new native AGY session without prior context
    const lastPrompt = h.sentPrompts.at(-1)!;
    expect(lastPrompt.text).toContain("Please execute T900");
    expect(lastPrompt.text).not.toContain("Current work");

    // 4. Maintenance idle-only batch refresh on v3 -> rotates v3 -> v4 cleanly
    const maint = await h.maintenance.request({
      actorId: "worker1",
      threadId: "worker1",
      requestId: "maint-e2e-1",
      mode: "idle-only",
      refreshPolicy: { replaceEmpty: true, keepTerminal: true, continueScheduled: true },
    });
    expect(maint.status).toBe("completed");
    expect(h.row.conversationVersion).toBe(4);
    expect((h.row.previousConversations as unknown[]).length).toBe(3);
  });

  it("rotates once without sending save, prime or inferred work", async () => {
    const h = createIntegratedHarness();
    await h.agyRuntime.send("worker1", "Initial guided v1 work", "req-guided-v1", [], { userSend: {} });
    await vi.waitFor(() => expect(h.agyRuntime.state("worker1").activeTurnId).toBeNull());
    const input = {threadId:"worker1",requestId:"guided-e2e-1"};
    const result = await h.guided.request(input);
    expect(result).toMatchObject({status:"completed",conversationVersion:2});
    expect(await h.guided.request(input)).toEqual(result);
    expect(h.sentPrompts).toHaveLength(1);
    await h.agyRuntime.send("worker1", "fresh input", "req-guided-v2", [], { userSend: {} });
    await vi.waitFor(() => expect(h.agyRuntime.state("worker1").activeTurnId).toBeNull());
    expect(h.sentPrompts[1].text).toContain("fresh input");
    expect(h.sentPrompts[1].text).not.toContain("Initial guided v1 work");
  });
});
