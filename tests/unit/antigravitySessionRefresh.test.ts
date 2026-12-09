// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { CodexSessionRefresh } = require("../../server/codex-session-refresh.js");
const { CodexMaintenanceRefresh } = require("../../server/codex-maintenance-refresh.js");
const { refreshFacts } = require("../../server/codex-session-refresh-facts.js");
const { preserveTaskState } = require("../../server/agent-task-continuation.js");
const { AgentStates } = require("../../server/agent-state.js");

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

type AgyState = {
  status: string;
  turnStatus: string | null;
  historyEpoch: string;
  activeTurnId: string | null;
  lastTurnId: string | null;
  turnVersion: number;
  inputStopVersion: number;
  turnKnown: boolean;
  stopped: boolean;
  retrying: boolean;
  retry: unknown;
  busy: boolean;
  starting: boolean;
  waitingForInput: boolean;
  approvalCount: number;
};

function agyFixture(options: { busy?: boolean; agyBinding?: string | null; turnIds?: string[]; hasItems?: boolean } = {}) {
  const busy = options.busy === true;
  const row: Record<string, unknown> = {
    id: "agy-worker",
    name: "AGY Worker",
    runtimeProvider: "antigravity",
    agyBinding: options.agyBinding === undefined ? "old-agy-binding" : options.agyBinding,
    codexThreadId: null,
    settings: { model: "gemini-2.5-pro", effort: null, accessMode: ":workspace" },
    workspace: "/work",
    projectId: "project-1",
    historyEpoch: "epoch-0",
    recovery: { attempts: 2, stopped: false, modelIssue: { phase: "failed", message: "transient" } },
    refreshOperations: {},
    conversationVersion: 1,
    pendingQuestions: [{ id: "q-old" }],
    projectContext: { hash: "old" },
    questionContextHash: "qhash",
    contextThreadId: "old-agy-binding",
  };
  const saved = { id: row.id, revision: 3, sections: { focus: "Active focus", decisions: "Keep", followUp: "", links: "task://1" } };
  const state: AgyState = {
    status: busy ? "running" : "idle",
    turnStatus: busy ? "inProgress" : "completed",
    historyEpoch: "epoch-0",
    activeTurnId: busy ? "agy-turn-1" : null,
    lastTurnId: "agy-turn-1",
    turnVersion: 4,
    inputStopVersion: 0,
    turnKnown: true,
    stopped: false,
    retrying: false,
    retry: null,
    busy,
    starting: false,
    waitingForInput: false,
    approvalCount: 0,
  };
  let isReady = true;
  let generation = 1;
  let historyInfo = {
    turnIds: options.turnIds ?? ["agy-turn-1", "agy-turn-1"],
    inProgress: false,
    bindingKey: (row.agyBinding as string) || (row.id as string),
    hasItems: options.hasItems ?? true,
  };

  const stopCalls: Array<{ id: string; turnId: string | null; opts: unknown }> = [];
  const cancelRecovery = vi.fn(() => { state.retrying = false; state.retry = null; });
  const adapter = {
    ready: vi.fn(() => isReady),
    state: vi.fn(() => state),
    turnIds: vi.fn(async () => historyInfo),
    stop: vi.fn(async (id: string, turnId: string | null, opts: unknown) => {
      stopCalls.push({ id, turnId, opts });
      state.activeTurnId = null;
      state.busy = false;
      state.status = "idle";
      state.turnStatus = "interrupted";
      state.turnVersion++;
    }),
    cancelRecovery,
  };

  const sends: Array<{ id: string; message: string; requestId: string; attachments: unknown[]; opts: Record<string, unknown> }> = [];
  const runtime = {
    forId: vi.fn(() => adapter),
    state: vi.fn(() => state),
    admissionState: vi.fn(() => ({ stop: state.inputStopVersion, generation })),
    send: vi.fn(async (id: string, message: string, requestId: string, attachments: unknown[], opts: Record<string, unknown>) => {
      (opts.dispatchGuard as (() => void) | undefined)?.();
      sends.push({ id, message, requestId, attachments, opts });
      return { status: "submitted", turnId: "agy-continued-turn" };
    }),
  };

  const store = {
    data: { sessions: [row] as Record<string, unknown>[] },
    get: (id: string) => {
      const found = store.data.sessions.find(entry => entry.id === id);
      if (!found) throw new Error("missing " + id);
      return found;
    },
    conversationVersion: (id: string) => (store.get(id).conversationVersion as number) || 1,
    save: vi.fn(),
    companyContext: () => ({ role: "worker" }),
    todoContext: () => ({ tasks: [] }),
    sessionFolders: () => ["/work"],
    starting: new Set<string>(),
    inflight: new Map<string, unknown>(),
    mutableOperations: new Map<string, Set<string>>(),
    pendingQuestions: vi.fn(() => [] as unknown[]),
  };
  const native = { ready: false, scopeGeneration: 99, call: vi.fn(async () => { throw new Error("Codex native must not be called for Antigravity"); }) };
  const controls = {
    state: vi.fn(() => { throw new Error("Codex controls.state must not be called for Antigravity"); }),
    attach: vi.fn(async () => { throw new Error("Codex controls.attach must not be called for Antigravity"); }),
    refreshTurn: vi.fn(async () => { throw new Error("Codex controls.refreshTurn must not be called for Antigravity"); }),
    approvalCount: vi.fn(() => 0),
    questions: vi.fn(() => []),
    cancelRetry: vi.fn(),
    send: vi.fn(async () => { throw new Error("Codex controls.send must not be called for Antigravity"); }),
  };
  let factReasons: string[] = [];
  const facts = vi.fn(() => factReasons);
  const committed = vi.fn((_id: string, epoch: string) => {
    state.historyEpoch = epoch;
    state.lastTurnId = null;
    state.activeTurnId = null;
    state.turnStatus = null;
    state.busy = false;
    state.turnVersion++;
  });
  const changed = vi.fn();
  const context = {
    tools: [],
    packet: vi.fn(() => ({ items: [] })),
    taskIds: () => ["task-1"],
    taskRelated: () => false,
    preserveState: undefined as ((id: string, savedState: unknown, taskId?: string) => { valid: () => boolean }) | undefined,
  };
  const states = { read: vi.fn(() => saved), context: vi.fn(() => saved) };
  const refresh = new CodexSessionRefresh({ store, native, controls, runtime, states, facts, context, committed, changed });
  const origin = { questions: [{ id: "q-orig", sources: [{ threadId: row.id, turnId: "agy-turn-1", itemId: "item-1" }] }] };
  const account = vi.fn(async () => { throw new Error("Codex account() must not be called for Antigravity"); });
  const maintenance = new CodexMaintenanceRefresh({
    refresh,
    replyContext: { current: () => origin },
    account,
    delay: async () => {},
  });
  const manualInput = { threadId: row.id, requestId: "agy-refresh-1", mode: "manual", expectedVersion: 1, stateRevision: 3 };
  const maintenanceInput = {
    actorId: row.id,
    threadId: row.id,
    requestId: "agy-maint-1",
    mode: "include-busy",
    refreshPolicy: { replaceEmpty: true, keepTerminal: true, continueScheduled: true },
    resultPath: "/private/run/result.json",
  };

  return {
    row, saved, state, adapter, runtime, store, native, controls, facts, committed, changed, context, states, refresh, maintenance, account, origin,
    stopCalls, cancelRecovery, sends, manualInput, maintenanceInput,
    setReady: (v: boolean) => { isReady = v; },
    setGeneration: (v: number) => { generation = v; },
    setHistory: (next: Partial<typeof historyInfo>) => { historyInfo = { ...historyInfo, ...next }; },
    setFacts: (reasons: string[]) => { factReasons = reasons; },
  };
}

describe("Antigravity CodexSessionRefresh support", () => {
  it("rotates agyBinding atomically on manual refresh without touching Codex native APIs", async () => {
    const f = agyFixture();
    (f.row.recovery as Record<string, unknown>).stopped = true;

    const statusBefore = await f.refresh.status(f.row.id as string);
    expect(statusBefore.nativeThreadId).toBe("old-agy-binding");
    expect(statusBefore.lastTurnId).toBe("agy-turn-1");
    expect(statusBefore.blockers).toEqual([]);
    expect(statusBefore.conversations).toEqual([
      expect.objectContaining({ version: 1, nativeThreadId: "old-agy-binding", current: true, provider: "antigravity" }),
    ]);

    const result = await f.refresh.refresh(f.manualInput);
    expect(result).toMatchObject({
      status: "completed",
      conversationVersion: 2,
      oldNativeThreadId: "old-agy-binding",
      oldConversationUsable: false,
      oldHistoryReadable: true,
    });
    expect(result.nativeThreadId).toMatch(/^[0-9a-f-]{36}$/);
    expect(f.row.agyBinding).toBe(result.nativeThreadId);
    expect(f.row.agyBinding).not.toBe("old-agy-binding");
    expect(f.row.conversationVersion).toBe(2);
    expect(f.row.previousConversations).toEqual([
      expect.objectContaining({
        version: 1,
        nativeThreadId: "old-agy-binding",
        historyEpoch: "epoch-0",
        turnIds: ["agy-turn-1"],
        provider: "antigravity",
      }),
    ]);
    expect(f.row.recovery).toEqual({ attempts: 0, stopped: true, modelIssue: null });
    expect(f.row).toMatchObject({
      hasTurns: false,
      attemptedTurn: false,
      status: "idle",
      turnStatus: null,
      lastTurnId: null,
      completionKey: null,
      pendingQuestions: [],
      projectContext: null,
      questionContextHash: null,
      contextThreadId: null,
      questionConversationVersion: 1,
    });
    expect(f.committed).toHaveBeenCalledWith("agy-worker", f.row.historyEpoch, 2);
    expect(f.native.call).not.toHaveBeenCalled();
    expect(f.controls.state).not.toHaveBeenCalled();

    const statusAfter = await f.refresh.status(f.row.id as string);
    expect(statusAfter.conversations).toHaveLength(2);
    expect(statusAfter.conversations[0]).toMatchObject({ version: 1, nativeThreadId: "old-agy-binding", current: false, turnCount: 1, provider: "antigravity" });
    expect(statusAfter.conversations[1]).toMatchObject({ version: 2, nativeThreadId: f.row.agyBinding, current: true, provider: "antigravity" });
  });

  it("uses row.id as oldBinding when agyBinding is initially unset, and skips empty history unless replaceEmpty is set", async () => {
    const empty = agyFixture({ agyBinding: null, turnIds: [], hasItems: false });
    const noChange = await empty.refresh.refresh(empty.manualInput);
    expect(noChange).toMatchObject({ status: "completed", noChange: true, conversationVersion: 1 });
    expect(empty.row.agyBinding).toBeNull();
    expect(empty.committed).not.toHaveBeenCalled();

    const populated = agyFixture({ agyBinding: null, turnIds: ["t1"], hasItems: true });
    const rotated = await populated.refresh.refresh(populated.manualInput);
    expect(rotated).toMatchObject({ status: "completed", conversationVersion: 2 });
    expect(populated.row.previousConversations).toEqual([
      expect.objectContaining({ version: 1, nativeThreadId: "agy-worker", turnIds: ["t1"], provider: "antigravity" }),
    ]);
    expect(populated.row.agyBinding).toBe(rotated.nativeThreadId);
  });

  it("enforces all Antigravity blockers and rejects inProgress turnIds or save rollback cleanly", async () => {
    for (const kind of ["notReady", "active", "busy", "starting", "retrying", "retry", "approval", "waitingForInput", "pendingQuestions", "mutation", "storeStarting", "facts"]) {
      const f = agyFixture();
      if (kind === "notReady") f.setReady(false);
      if (kind === "active") f.state.activeTurnId = "live";
      if (kind === "busy") f.state.busy = true;
      if (kind === "starting") f.state.starting = true;
      if (kind === "retrying") f.state.retrying = true;
      if (kind === "retry") f.state.retry = { turnId: "agy-turn-1" };
      if (kind === "approval") f.state.approvalCount = 1;
      if (kind === "waitingForInput") f.state.waitingForInput = true;
      if (kind === "pendingQuestions") f.store.pendingQuestions.mockReturnValue([{ id: "q1" }]);
      if (kind === "mutation") f.store.mutableOperations.set(f.row.id as string, new Set(["settings"]));
      if (kind === "storeStarting") f.store.starting.add(f.row.id as string);
      if (kind === "facts") f.setFacts(["A voice call is starting or active"]);
      expect(await f.refresh.refresh(f.manualInput), kind).toMatchObject({ status: "blocked" });
      expect(f.row.agyBinding, kind).toBe("old-agy-binding");
    }

    const inProg = agyFixture();
    inProg.setHistory({ inProgress: true });
    expect(await inProg.refresh.refresh(inProg.manualInput)).toMatchObject({ status: "failed", oldConversationUsable: true });
    expect(inProg.row.agyBinding).toBe("old-agy-binding");

    const rollback = agyFixture();
    rollback.store.save.mockImplementation(() => { if (rollback.row.conversationVersion === 2) throw new Error("disk full"); });
    expect(await rollback.refresh.refresh(rollback.manualInput)).toMatchObject({ status: "failed", oldConversationUsable: true });
    expect(rollback.row.agyBinding).toBe("old-agy-binding");
    expect(rollback.row.conversationVersion).toBe(1);
    expect(rollback.committed).not.toHaveBeenCalled();
  });

  it("handles startup recovery oldConversationUsable and task-mode refresh with boundary guards for Antigravity", async () => {
    const f = agyFixture();
    (f.row.refreshOperations as Record<string, unknown>).lost = { id: "lost", status: "preparing", oldNativeThreadId: "old-agy-binding" };
    new CodexSessionRefresh({ store: f.store, native: f.native, controls: f.controls, runtime: f.runtime, states: f.states, facts: f.facts, context: f.context });
    expect(f.row.refreshOperations).toMatchObject({ lost: { status: "uncertain", oldConversationUsable: true } });

    const taskFixture = agyFixture();
    const admission = { taskId: "task-99", requestId: "trig-99", valid: () => true };
    const res = await taskFixture.refresh.refresh(
      { threadId: taskFixture.row.id, requestId: "agy-task-refresh", mode: "task", expectedVersion: 1, stateRevision: 3, taskId: "task-99", triggerRequestId: "trig-99" },
      admission,
    );
    expect(res).toMatchObject({ status: "completed", conversationVersion: 2 });
    expect(taskFixture.row.lastTaskAdmission).toEqual({ taskId: "task-99", operationId: "agy-task-refresh" });
    expect(taskFixture.row.refreshNextRequest).toEqual({ id: "trig-99", operationId: "agy-task-refresh", version: 2 });

    // Guard cancels if generation changes mid-indexing
    const guardFixture = agyFixture();
    guardFixture.adapter.turnIds.mockImplementation(async () => {
      guardFixture.setGeneration(2);
      return { turnIds: ["agy-turn-1"], inProgress: false, bindingKey: "old-agy-binding", hasItems: true };
    });
    expect(await guardFixture.refresh.refresh(guardFixture.manualInput)).toMatchObject({ status: "failed", oldConversationUsable: true });
    expect(guardFixture.row.agyBinding).toBe("old-agy-binding");
  });

  it("exposes totalContextTokens, highContextThreshold, and highContext in status for Antigravity via adapter data/snapshot", async () => {
    const f = agyFixture();
    let currentUsage: Record<string, unknown> | null = {
      last: { inputTokens: 195_000, outputTokens: 220 },
      modelContextWindow: 1_048_576,
    };
    Object.assign(f.adapter, {
      data: () => ({ tokenUsage: currentUsage }),
    });

    const before = await f.refresh.status(f.row.id as string);
    expect(before).toMatchObject({
      totalContextTokens: 195_000,
      highContextThreshold: 150_000,
      highContext: true,
    });

    // After refresh clears tokenUsage on the new binding, status drops back to null/false.
    currentUsage = null;
    const after = await f.refresh.status(f.row.id as string);
    expect(after).toMatchObject({
      totalContextTokens: null,
      highContextThreshold: 150_000,
      highContext: false,
    });
  });
});

describe("Antigravity CodexMaintenanceRefresh support", () => {
  it("refreshes idle Antigravity employee (including replaceEmpty) without calling Codex account or sending continuation", async () => {
    const f = agyFixture({ busy: false, turnIds: [], hasItems: false });
    const res = await f.maintenance.request({ ...f.maintenanceInput, mode: "idle-only" });
    expect(res).toMatchObject({ status: "completed", conversationVersion: 2, continuation: { status: "not-needed" } });
    expect(f.row.agyBinding).not.toBe("old-agy-binding");
    expect(f.account).not.toHaveBeenCalled();
    expect(f.sends).toHaveLength(0);
    expect(f.stopCalls).toHaveLength(0);
  });

  it("skips busy or retrying Antigravity employee in idle-only mode without stopping or cancelling recovery", async () => {
    const busy = agyFixture({ busy: true });
    expect(await busy.maintenance.request({ ...busy.maintenanceInput, mode: "idle-only" })).toMatchObject({ status: "skipped" });
    expect(busy.stopCalls).toHaveLength(0);
    expect(busy.cancelRecovery).not.toHaveBeenCalled();

    const retrying = agyFixture({ busy: false });
    retrying.state.retrying = true;
    retrying.state.turnStatus = "failed";
    expect(await retrying.maintenance.request({ ...retrying.maintenanceInput, mode: "idle-only" })).toMatchObject({ status: "skipped" });
    expect(retrying.cancelRecovery).not.toHaveBeenCalled();
  });

  it("interrupts busy Antigravity turn with persistStopped:false, commits new binding, and continues via runtime.send", async () => {
    const f = agyFixture({ busy: true });
    f.state.retrying = true;
    const res = await f.maintenance.request(f.maintenanceInput);
    expect(res).toMatchObject({
      status: "completed",
      conversationVersion: 2,
      continuation: { status: "submitted", turnId: "agy-continued-turn", requestId: "agy-maint-1-continue" },
    });
    expect(f.cancelRecovery).toHaveBeenCalledWith("agy-worker");
    expect(f.stopCalls).toEqual([{ id: "agy-worker", turnId: "agy-turn-1", opts: { persistStopped: false } }]);
    expect(f.account).not.toHaveBeenCalled();
    expect(f.controls.send).not.toHaveBeenCalled();
    expect(f.sends).toHaveLength(1);
    expect(f.sends[0].message).toContain("/private/run/result.json");
    expect(f.sends[0].opts.replyContext).toEqual(f.origin);
    expect(f.row.questionConversationVersion).toBe(2);
    expect(f.row.refreshNextRequest).toBeNull();
  });

  it("handles pendingRetry continuation, accepted/started receipts, stopped block, and poll timeout on Antigravity", async () => {
    const retrying = agyFixture({ busy: false });
    retrying.state.turnStatus = "failed";
    retrying.state.retrying = true;
    retrying.runtime.send.mockResolvedValueOnce({ status: "accepted", turnId: "agy-retry-cont" });
    const r = await retrying.maintenance.request(retrying.maintenanceInput);
    expect(r).toMatchObject({ status: "completed", continuation: { status: "accepted", turnId: "agy-retry-cont" } });
    expect(retrying.cancelRecovery).toHaveBeenCalledWith("agy-worker");

    const stopped = agyFixture({ busy: true });
    stopped.state.stopped = true;
    expect(await stopped.maintenance.request(stopped.maintenanceInput)).toMatchObject({ status: "blocked" });
    expect(stopped.stopCalls).toHaveLength(0);

    let clock = 1000;
    const stuck = agyFixture({ busy: true });
    stuck.adapter.stop.mockImplementation(async () => {}); // Never clears activeTurnId
    const timeoutMaint = new CodexMaintenanceRefresh({
      refresh: stuck.refresh,
      replyContext: { current: () => stuck.origin },
      account: stuck.account,
      now: () => clock,
      delay: async (ms: number) => { clock += ms; },
    });
    expect(await timeoutMaint.request(stuck.maintenanceInput)).toMatchObject({ status: "uncertain", interruption: { turnId: "agy-turn-1", status: "unconfirmed" } });
    expect(stuck.row.agyBinding).toBe("old-agy-binding");
  });
});

describe("refreshFacts mode=task active task gating and preserveTaskState runtime turnId", () => {
  function factsFixture() {
    const deps = {
      store: { get: () => ({ refreshCheckpoint: null as unknown }) },
      controls: {},
      userSends: { unavailable: false, blocked: () => false },
      delivery: { data: { messages: {}, batches: {} }, sources: () => [], inflight: new Map(), refreshPreparing: new Map() },
      delegation: { inflight: new Map() },
      schedules: { data: { tasks: [] } },
      voice: { active: null },
      workspace: { starts: new Map(), snapshot: () => null },
      todos: { rows: new Map<string, Record<string, unknown>>() },
      reservation: { held: false },
      stopping: () => false,
    };
    return { deps, reasons: (trigger?: unknown, mode = "task") => refreshFacts(deps, "worker", trigger, mode) };
  }

  it("blocks mode=task on other active running/review tasks, allows paused other tasks, and excludes incoming task", () => {
    const f = factsFixture();
    const admission = { taskId: "incoming", requestId: "req-in", valid: () => true };

    // Paused other task does NOT block mode="task" (preserved by preserveTaskState)
    f.deps.todos.rows.set("paused-other", {
      id: "paused-other", code: "T-PAUSED", executionMode: "phases", status: "paused", ownerId: "worker",
      phases: [{ id: "p1", status: "paused", assigneeId: "worker", lastStartedAt: 100 }],
      delegations: [],
    });
    expect(f.reasons({ taskAdmission: admission }, "task")).toEqual([]);
    // Automatic/message modes still see paused task responsibility
    expect(f.reasons(undefined, "automatic")).toEqual(["Current task responsibility in T-PAUSED"]);

    // Incoming active task itself is excluded
    f.deps.todos.rows.set("incoming", {
      id: "incoming", code: "T-IN", executionMode: "phases", status: "running", ownerId: "head",
      phases: [{ id: "p-in", status: "running", assigneeId: "worker" }],
      delegations: [{ phaseId: "p-in", managerId: "head", workerId: "worker", state: "working" }],
    });
    expect(f.reasons({ taskAdmission: admission }, "task")).toEqual([]);

    // Other running task BLOCKS mode="task"
    f.deps.todos.rows.set("running-other", {
      id: "running-other", code: "T-RUN", executionMode: "phases", status: "running", ownerId: "head",
      phases: [{ id: "p-run", status: "running", assigneeId: "worker" }],
      delegations: [{ phaseId: "p-run", managerId: "head", workerId: "worker", state: "working" }],
    });
    expect(f.reasons({ taskAdmission: admission }, "task")).toEqual(["Current task responsibility in T-RUN"]);

    // Other review task BLOCKS mode="task"
    f.deps.todos.rows.delete("running-other");
    f.deps.todos.rows.set("review-other", {
      id: "review-other", code: "T-REV", executionMode: "phases", status: "running", ownerId: "worker",
      phases: [{ id: "p-rev", status: "review", assigneeId: "sub" }],
      delegations: [{ phaseId: "p-rev", managerId: "worker", workerId: "sub", state: "review" }],
    });
    expect(f.reasons({ taskAdmission: admission }, "task")).toEqual(["Current task responsibility in T-REV"]);
  });

  it("preserveTaskState prefers runtime.state(id).lastTurnId and falls back cleanly to controls.state(id).lastTurnId", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-task-cont-"));
    roots.push(root);
    const id = "10000000-0000-4000-8000-000000000002";
    const states = new AgentStates(root, () => {});
    const task = {
      id: "paused-goal", code: "T-P", title: "Paused", revision: 2, executionMode: "phases", status: "paused", ownerId: id,
      phases: [{ id: "p", title: "Resume later", status: "paused", assigneeId: id, lastStartedAt: 1, notes: "note" }],
      delegations: [],
    };
    const todos = { rows: new Map([[task.id, task]]), raw: (k: string) => (k === task.id ? task : undefined), agents: () => [] };
    const store = { conversationVersion: () => 5 };

    // Prefers runtime.state(id).lastTurnId over controls
    preserveTaskState(
      { todos, states, store, controls: { state: () => ({ lastTurnId: "codex-turn" }) }, runtime: { state: () => ({ lastTurnId: "agy-turn-9" }) } },
      id,
      states.read(id),
    );
    expect(states.read(id).continuation.historySource).toEqual({ employeeId: id, conversationVersion: 5, turnId: "agy-turn-9" });

    // Falls back to controls when runtime.state(id).lastTurnId is undefined
    preserveTaskState(
      { todos, states, store, controls: { state: () => ({ lastTurnId: "codex-turn-2" }) }, runtime: { state: () => ({}) } },
      id,
      states.read(id),
    );
    expect(states.read(id).continuation.historySource).toEqual({ employeeId: id, conversationVersion: 5, turnId: "codex-turn-2" });
  });
});
