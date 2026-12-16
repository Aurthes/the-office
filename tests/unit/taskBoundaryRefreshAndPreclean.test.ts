// @vitest-environment node
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const {
  refreshFacts,
  activeTaskWorkReasons,
  DEFAULT_HIGH_CONTEXT_TOKENS,
  DEFAULT_IDLE_PRECLEAN_TOKENS,
  DEFAULT_SUBMIT_PRECLEAN_DELAY_MS,
  idlePrecleanThreshold,
  submitPrecleanDelayMs,
} = require("../../server/codex-session-refresh-facts.js");
const { currentTasksByAgent, activeTasksByAgent } = require("../../src/lib/office/current-task-responsibility.js");
const { CodexSessionRefresh } = require("../../server/codex-session-refresh.js");
const { createTaskHandoffRefresh } = require("../../server/codex-task-handoff-refresh.js");
const { createIdlePreclean } = require("../../server/office-idle-preclean.js");

function factsFixture() {
  const deps = {
    store: { get: () => ({ refreshCheckpoint: null as unknown }) },
    controls: {},
    userSends: { unavailable: false, blocked: (() => false) as (id: string) => boolean },
    delivery: {
      data: { messages: {} as Record<string, unknown>, batches: {} as Record<string, unknown> },
      sources: (): Record<string, unknown>[] => [],
      inflight: new Map(),
      refreshPreparing: new Map(),
    },
    delegation: { inflight: new Map() },
    schedules: { data: { tasks: [] as Record<string, unknown>[] } },
    voice: { active: null as unknown },
    workspace: { starts: new Map(), snapshot: (): Record<string, unknown> | null => null },
    todos: { rows: new Map<string, Record<string, unknown>>() },
    reservation: { held: false },
    stopping: () => false,
  };
  return {
    deps,
    reasons: (id: string, trigger?: unknown, mode = "task") => refreshFacts(deps, id, trigger, mode),
  };
}

function makeRefreshHarness({
  provider = "codex",
  tokenUsage = { last: { inputTokens: 80_000 } } as Record<string, unknown> | null,
  companyCtx = { agentId: "worker-1", title: "Worker", canRecruit: false, directReports: [] } as Record<string, unknown>,
  unmaterialized = false,
} = {}) {
  const isLocal = provider !== "codex";
  const row: Record<string, unknown> = {
    id: "worker-1",
    name: "worker1",
    runtimeProvider: provider,
    codexThreadId: isLocal ? null : "old-codex-thread",
    agyBinding: isLocal ? "old-agy-binding" : null,
    conversationVersion: 1,
    historyEpoch: "epoch-1",
    workspace: "/work",
    projectId: "proj-1",
    settings: { accessMode: ":workspace" },
    previousConversations: [],
    refreshOperations: {},
    refreshNextRequest: null,
    refreshCheckpoint: null,
    lastTaskAdmission: null,
  };
  const state: Record<string, unknown> = {
    turnStateKnown: true,
    turnKnown: true,
    turnStatus: "completed",
    activeTurnId: null,
    lastTurnId: "turn-old",
    turnVersion: 5,
    inputStopVersion: 0,
    pendingSends: 0,
    busy: false,
    starting: false,
    retrying: false,
    retry: null,
    waitingForInput: false,
    approvalCount: 0,
    stopped: false,
    tokenUsage,
  };
  const store = {
    data: { sessions: [row] },
    get: (id: string) => {
      if (id !== row.id) throw new Error("unknown session " + id);
      return row;
    },
    save: vi.fn(),
    companyContext: () => companyCtx,
    sessionFolders: () => ["/work"],
    starting: new Set<string>(),
    inflight: new Map<string, unknown>(),
    mutableOperations: new Map<string, Set<string>>(),
    pendingQuestions: () => [] as unknown[],
    developerInstructions: () => "base-instructions",
  };
  let threadCounter = 0;
  const nativeCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const native = {
    ready: !isLocal,
    scopeGeneration: 1,
    call: vi.fn(async (method: string, params: Record<string, unknown>) => {
      nativeCalls.push({ method, params });
      if (method === "thread/turns/list") {
        if (params.threadId === row.codexThreadId) return { data: [{ id: "turn-old", status: "completed" }], nextCursor: null };
        if (unmaterialized) {
          throw Object.assign(
            new Error(`thread ${params.threadId} is not materialized yet; thread/turns/list is unavailable before first user message`),
            { code: -32600 },
          );
        }
        return { data: [], nextCursor: null };
      }
      if (method === "thread/resume") return { model: "gpt-5.4", modelProvider: "openai", reasoningEffort: "medium" };
      if (method === "thread/start") {
        threadCounter++;
        return { thread: { id: `new-codex-thread-${threadCounter}` }, model: "gpt-5.4", modelProvider: "openai", reasoningEffort: "medium" };
      }
      if (method === "thread/read") {
        return { thread: { id: params.threadId, status: { type: "idle" }, turns: [] } };
      }
      throw new Error("unexpected RPC " + method);
    }),
  };
  const controls = {
    state: () => state,
    attach: vi.fn(async () => false),
    refreshTurn: vi.fn(async () => {}),
    approvalCount: () => Number(state.approvalCount || 0),
    questions: () => [] as unknown[],
  };
  const adapter = {
    ready: () => isLocal,
    state: () => state,
    turnIds: vi.fn(async () => ({ turnIds: ["turn-old"], hasItems: true, inProgress: false })),
  };
  const runtime = isLocal
    ? {
        forId: () => adapter,
        state: () => state,
        admissionState: () => ({ stop: state.inputStopVersion || 0, generation: "agy:1" }),
      }
    : null;
  const factsDeps = factsFixture().deps;
  const committed = vi.fn((_id: string, epoch: string) => {
    state.lastTurnId = null;
    state.activeTurnId = null;
    state.turnStatus = null;
    state.busy = false;
    row.historyEpoch = epoch;
  });
  const changed = vi.fn();
  const refresh = new CodexSessionRefresh({
    store,
    native,
    controls,
    runtime,
    facts: (id: string, trigger: unknown, mode: string) => refreshFacts(factsDeps, id, trigger, mode),
    context: { tools: [], taskIds: () => [], taskRelated: () => false },
    committed,
    changed,
  });
  return { row, state, store, native, nativeCalls, controls, adapter, runtime, factsDeps, committed, changed, refresh };
}

describe("T999 hard boundary invariants and env config", () => {
  it("leaves DEFAULT_HIGH_CONTEXT_TOKENS untouched at 150,000 and configures P1 defaults via env", () => {
    expect(DEFAULT_HIGH_CONTEXT_TOKENS).toBe(150_000);
    expect(DEFAULT_IDLE_PRECLEAN_TOKENS).toBe(60_000);
    expect(DEFAULT_SUBMIT_PRECLEAN_DELAY_MS).toBe(4 * 60 * 1000);

    expect(idlePrecleanThreshold({})).toBe(60_000);
    expect(idlePrecleanThreshold({ OFFICE_IDLE_PRECLEAN_TOKENS: "80000" })).toBe(80_000);
    expect(idlePrecleanThreshold({ OFFICE_IDLE_PRECLEAN_TOKENS: "bad" })).toBe(60_000);
    expect(idlePrecleanThreshold({ OFFICE_IDLE_PRECLEAN_TOKENS: "0" })).toBe(60_000);
    expect(idlePrecleanThreshold({ OFFICE_IDLE_PRECLEAN_TOKENS: "100" })).toBe(1_000);

    expect(submitPrecleanDelayMs({})).toBe(240_000);
    expect(submitPrecleanDelayMs({ OFFICE_SUBMIT_PRECLEAN_DELAY_MS: "5000" })).toBe(5_000);
    expect(submitPrecleanDelayMs({ OFFICE_SUBMIT_PRECLEAN_DELAY_MS: "0" })).toBe(0);
    expect(submitPrecleanDelayMs({ OFFICE_SUBMIT_PRECLEAN_DELAY_MS: "-1" })).toBe(240_000);
    expect(submitPrecleanDelayMs({ OFFICE_SUBMIT_PRECLEAN_DELAY_MS: "abc" })).toBe(240_000);
  });
});

describe("P0-1: state='review' worker handoff does not block new task refresh", () => {
  it("allows refreshing a worker with a review-state handoff (phase & legacy) while keeping sidebar projections intact", () => {
    const f = factsFixture();
    const reviewPhaseTask = {
      id: "task-old-phase",
      code: "T100",
      title: "Old phase task",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [{ id: "p1", title: "Impl", status: "review", assigneeId: "worker-1", acceptanceManagerId: "head-1", completedAt: null }],
      delegations: [{ id: "h-old", phaseId: "p1", managerId: "head-1", workerId: "worker-1", state: "review" }],
    };
    const reviewLegacyTask = {
      id: "task-old-legacy",
      code: "T101",
      title: "Old legacy task",
      status: "running",
      ownerId: "head-1",
      assigneeId: "worker-1",
      phases: [{ id: "lp1", title: "Step", completedAt: null, elapsedMs: 1000 }],
      delegations: [{ id: "h-legacy", managerId: "head-1", workerId: "worker-1", state: "review" }],
    };
    const incomingTask = {
      id: "task-new",
      code: "T200",
      title: "New task",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [{ id: "p-new", title: "New", status: "queued", assigneeId: "worker-1", completedAt: null }],
      delegations: [{ id: "h-new", phaseId: "p-new", managerId: "head-1", workerId: "worker-1", state: "working", delivery: { state: "pending" } }],
    };
    f.deps.todos.rows.set(reviewPhaseTask.id, reviewPhaseTask);
    f.deps.todos.rows.set(reviewLegacyTask.id, reviewLegacyTask);
    f.deps.todos.rows.set(incomingTask.id, incomingTask);

    const source = { id: "deliv-new", hash: "hash-new", taskId: "task-new", phaseId: "p-new", recipient: "worker-1", state: "pending", context: { role: "worker", returnedForChanges: false } };
    f.deps.delivery.sources = () => [source];
    const trigger = { requestId: source.id, sourceHash: source.hash, taskAdmission: { taskId: "task-new", phaseId: "p-new", valid: () => true } };

    // Worker can refresh for the new task despite review-state handoffs as workerId.
    expect(f.reasons("worker-1", trigger, "task")).toEqual([]);

    // Sidebar currentTasksByAgent and activeTasksByAgent STILL show T100 and T101 for worker-1.
    const allTasks = [reviewPhaseTask, reviewLegacyTask];
    expect((currentTasksByAgent(allTasks).get("worker-1") || []).map((t: { code: string }) => t.code)).toEqual(["T100", "T101"]);
    expect((activeTasksByAgent(allTasks).get("worker-1") || []).map((t: { code: string }) => t.code)).toEqual(["T100", "T101"]);

    // Manager/reviewer waiting to review MUST still be blocked in task mode.
    expect(activeTaskWorkReasons(f.deps.todos, "head-1", "task-new", "p-new")).toContain("Current task responsibility in T100");
    expect(activeTaskWorkReasons(f.deps.todos, "head-1", "task-new", "p-new")).toContain("Current task responsibility in T101");
  });

  it("still blocks when the worker has another working phase alongside a review phase", () => {
    const f = factsFixture();
    f.deps.todos.rows.set("task-mixed", {
      id: "task-mixed",
      code: "T102",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [
        { id: "p1", status: "review", assigneeId: "worker-1", completedAt: null },
        { id: "p2", status: "running", assigneeId: "worker-1", completedAt: null },
      ],
      delegations: [
        { id: "h1", phaseId: "p1", managerId: "head-1", workerId: "worker-1", state: "review" },
        { id: "h2", phaseId: "p2", managerId: "head-1", workerId: "worker-1", state: "working" },
      ],
    });
    expect(activeTaskWorkReasons(f.deps.todos, "worker-1", "task-other", "p-other")).toEqual(["Current task responsibility in T102"]);
  });
});

describe("P0-2: multi-pending worker delegation queue", () => {
  it("allows head pending admission to refresh cleanly, defers tail without stranding, and avoids double-refreshing same-task items", async () => {
    const h = makeRefreshHarness({ provider: "codex" });
    const task1 = {
      id: "task-1",
      code: "T301",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [{ id: "p1", status: "queued", assigneeId: "worker-1", elapsedMs: 0, lastStartedAt: null }],
      delegations: [{ id: "h1", phaseId: "p1", managerId: "head-1", workerId: "worker-1", state: "working", createdAt: 1000, delivery: { requestId: "deliv-1", state: "pending" } }],
    };
    const task2 = {
      id: "task-2",
      code: "T302",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [{ id: "p2", status: "queued", assigneeId: "worker-1", elapsedMs: 0, lastStartedAt: null }],
      delegations: [{ id: "h2", phaseId: "p2", managerId: "head-1", workerId: "worker-1", state: "working", createdAt: 2000, delivery: { requestId: "deliv-2", state: "pending" } }],
    };
    h.factsDeps.todos.rows.set(task1.id, task1);
    h.factsDeps.todos.rows.set(task2.id, task2);

    const src1 = { id: "deliv-1", hash: "hash-1", taskId: "task-1", phaseId: "p1", handoffId: "h1", recipient: "worker-1", state: "pending", createdAt: 1000, message: "Task 1", context: { role: "worker", returnedForChanges: false } };
    const src2 = { id: "deliv-2", hash: "hash-2", taskId: "task-2", phaseId: "p2", handoffId: "h2", recipient: "worker-1", state: "pending", createdAt: 2000, message: "Task 2", context: { role: "worker", returnedForChanges: false } };
    h.factsDeps.delivery.sources = () => [src1, src2];

    const notify = vi.fn();
    const delivery = {
      refreshPreparing: new Map<string, string>(),
      pending: () => [src1, src2].filter(s => s.state === "pending"),
      notify,
    };
    const todos = {
      rows: h.factsDeps.todos.rows,
      raw: (id: string) => h.factsDeps.todos.rows.get(id),
    };
    const waiting = vi.fn();
    const handoff = createTaskHandoffRefresh({ store: h.store, todos, refresh: h.refresh, delivery, waiting });

    // Non-head (src2) defers while src1 is still pending.
    expect(await handoff.delivery("worker-1", src2, src2.message, () => src2)).toBe(false);
    expect(h.row.conversationVersion).toBe(1);

    // Head (src1) refreshes cleanly even though src2 is also pending in the inbox.
    expect(await handoff.delivery("worker-1", src1, src1.message, () => src1)).toBe(true);
    expect(h.row.conversationVersion).toBe(2);
    expect(h.row.codexThreadId).toBe("new-codex-thread-1");
    expect(h.row.lastTaskAdmission).toMatchObject({ taskId: "task-1" });

    // Wakeup was scheduled for remaining pending item (src2) so it is never stranded.
    await new Promise(resolve => setImmediate(resolve));
    expect(notify).toHaveBeenCalledWith("worker-1");

    // A second pending item for the SAME admitted taskId (task-1) does NOT double-refresh.
    src1.state = "sent";
    task1.delegations[0].delivery.state = "sent";
    const src1b = { id: "deliv-1b", hash: "hash-1b", taskId: "task-1", phaseId: "p1b", handoffId: "h1b", recipient: "worker-1", state: "pending", createdAt: 1500, message: "Task 1 phase b", context: { role: "worker", returnedForChanges: false } };
    task1.phases.push({ id: "p1b", status: "queued", assigneeId: "worker-1", elapsedMs: 0, lastStartedAt: null });
    task1.delegations.push({ id: "h1b", phaseId: "p1b", managerId: "head-1", workerId: "worker-1", state: "working", createdAt: 1500, delivery: { requestId: "deliv-1b", state: "pending" } });
    expect(await handoff.delivery("worker-1", src1b, src1b.message, () => src1b)).toBe(true);
    expect(h.row.conversationVersion).toBe(2);
    handoff.close();
  });
});

describe("P0-3: narrow cancel, bounded retry, Stop semantics, and trimmed post-thread/start RPCs", () => {
  it("does not abort an in-flight task refresh when an old task closes or an idle metadata tick fires", async () => {
    const h = makeRefreshHarness({ provider: "codex", unmaterialized: true });
    const oldTask = {
      id: "task-old",
      code: "T400",
      executionMode: "phases",
      ownerId: "head-1",
      status: "done",
      archived: true,
      completedAt: 9999,
      phases: [{ id: "p-old", status: "done", assigneeId: "worker-1", completedAt: 9999 }],
      delegations: [{ id: "h-old", phaseId: "p-old", managerId: "head-1", workerId: "worker-1", state: "accepted" }],
    };
    const newTask = {
      id: "task-new",
      code: "T401",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [{ id: "p-new", status: "queued", assigneeId: "worker-1", elapsedMs: 0, lastStartedAt: null }],
      delegations: [{ id: "h-new", phaseId: "p-new", managerId: "head-1", workerId: "worker-1", state: "working", createdAt: 1000, delivery: { requestId: "deliv-new", state: "pending" } }],
    };
    h.factsDeps.todos.rows.set(oldTask.id, oldTask);
    h.factsDeps.todos.rows.set(newTask.id, newTask);

    const origCall = h.native.call.getMockImplementation()!;
    h.native.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      const res = await origCall(method, params);
      if (method === "thread/start") {
        // Simulate Head closing an old task AND an idle metadata tick bumping turnVersion while still idle.
        h.refresh.workChanged(oldTask.id, oldTask);
        h.state.turnVersion = Number(h.state.turnVersion) + 1;
      }
      return res;
    });

    const source = { id: "deliv-new", hash: "hash-new", taskId: "task-new", phaseId: "p-new", handoffId: "h-new", recipient: "worker-1", state: "pending", context: { role: "worker", returnedForChanges: false } };
    h.factsDeps.delivery.sources = () => [source];
    const admission = { taskId: "task-new", phaseId: "p-new", handoffId: "h-new", requestId: source.id, sourceHash: source.hash, direct: false, valid: () => true };

    const result = await h.refresh.refresh({
      threadId: "worker-1",
      requestId: "op-narrow-1",
      mode: "task",
      taskId: "task-new",
      expectedVersion: 1,
      triggerRequestId: source.id,
      triggerHash: source.hash,
    }, admission);

    expect(result.status).toBe("completed");
    expect(h.row.codexThreadId).toBe("new-codex-thread-1");
    // Trimmed post-thread/start verification: 1 thread/turns/list + 1 thread/read on new thread (no 2nd list RPC).
    const newThreadCalls = h.nativeCalls.filter(c => c.params.threadId === "new-codex-thread-1").map(c => c.method);
    expect(newThreadCalls).toEqual(["thread/turns/list", "thread/read"]);
  });

  it("retries transient boundary cancellations up to bounded attempts and honors explicit Stop immediately", async () => {
    const task = {
      id: "task-retry",
      code: "T402",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [{ id: "p1", status: "queued", assigneeId: "worker-1", elapsedMs: 0, lastStartedAt: null }],
      delegations: [{ id: "h1", phaseId: "p1", managerId: "head-1", workerId: "worker-1", state: "working", createdAt: 1000, delivery: { requestId: "deliv-retry", state: "pending" } }],
    };
    const source = { id: "deliv-retry", hash: "hash-retry", taskId: task.id, phaseId: "p1", handoffId: "h1", recipient: "worker-1", state: "pending", message: "Retry me", context: { role: "worker", returnedForChanges: false } };

    // Case 1: Transient boundary cancel on attempt 1, succeeds on attempt 2 (different attempt-scoped operationId).
    const row1: Record<string, unknown> = { id: "worker-1", conversationVersion: 2, refreshOperations: {} };
    const seenOpIds: string[] = [];
    const notify = vi.fn();
    const refreshMock = {
      inputBoundary: () => ({ version: 2, stop: 0, generation: 1 }),
      assertInputBoundary: () => {},
      blockers: vi.fn(async () => []),
      contextUsage: () => ({ totalContextTokens: 80_000, highContextThreshold: 150_000, highContext: false }),
      put: (r: Record<string, unknown>, op: Record<string, unknown>) => {
        (r.refreshOperations as Record<string, unknown>)[String(op.id)] = op;
        return op;
      },
      now: () => 5000,
      refresh: vi.fn(async (p: { requestId: string }) => {
        seenOpIds.push(p.requestId);
        const op = seenOpIds.length === 1
          ? { id: p.requestId, status: "failed", errorCode: "SESSION_REFRESH_CANCELLED", reason: "Refresh boundary changed; the original conversation remains current.", oldConversationUsable: true }
          : { id: p.requestId, status: "completed", conversationVersion: 3 };
        (row1.refreshOperations as Record<string, unknown>)[p.requestId] = op;
        return op;
      }),
    };
    const handoff1 = createTaskHandoffRefresh({
      store: { get: () => row1 },
      todos: { rows: new Map([[task.id, task]]), raw: () => task },
      refresh: refreshMock,
      delivery: { refreshPreparing: new Map(), notify },
      waiting: vi.fn(),
      maxAttempts: 3,
      retryDelayMs: 5,
    });
    expect(await handoff1.delivery("worker-1", source, source.message, () => source)).toBe(false);
    expect(await handoff1.delivery("worker-1", source, source.message, () => source)).toBe(true);
    expect(seenOpIds).toHaveLength(2);
    expect(seenOpIds[1]).toBe(`${seenOpIds[0]}-a2`);
    handoff1.close();

    // Case 2: Exhausts bounded 3 attempts -> falls back safely to oldConversationUsable=true without stranding.
    const row2: Record<string, unknown> = { id: "worker-1", conversationVersion: 2, refreshOperations: {} };
    const seenOpIds2: string[] = [];
    const refreshAlwaysTransient = {
      ...refreshMock,
      refresh: vi.fn(async (p: { requestId: string }) => {
        seenOpIds2.push(p.requestId);
        const op = { id: p.requestId, status: "failed", errorCode: "SESSION_REFRESH_CANCELLED", reason: "Refresh boundary changed", oldConversationUsable: true };
        (row2.refreshOperations as Record<string, unknown>)[p.requestId] = op;
        return op;
      }),
    };
    const handoff2 = createTaskHandoffRefresh({
      store: { get: () => row2 },
      todos: { rows: new Map([[task.id, task]]), raw: () => task },
      refresh: refreshAlwaysTransient,
      delivery: { refreshPreparing: new Map(), notify: vi.fn() },
      waiting: vi.fn(),
      maxAttempts: 3,
      retryDelayMs: 5,
    });
    expect(await handoff2.delivery("worker-1", source, source.message, () => source)).toBe(false);
    expect(await handoff2.delivery("worker-1", source, source.message, () => source)).toBe(false);
    expect(await handoff2.delivery("worker-1", source, source.message, () => source)).toBe(true);
    expect(seenOpIds2).toHaveLength(3);
    expect(seenOpIds2[2]).toBe(`${seenOpIds2[0]}-a3`);
    handoff2.close();

    // Case 3: Explicit Stop (triggerCancelled=true) cancels immediately without retry or fallback.
    const row3: Record<string, unknown> = { id: "worker-1", conversationVersion: 2, refreshOperations: {} };
    const refreshStopped = {
      ...refreshMock,
      refresh: vi.fn(async (p: { requestId: string }) => {
        const op = { id: p.requestId, status: "failed", triggerCancelled: true, errorCode: "SESSION_REFRESH_CANCELLED", reason: "Stopped", oldConversationUsable: true };
        (row3.refreshOperations as Record<string, unknown>)[p.requestId] = op;
        return op;
      }),
    };
    const handoff3 = createTaskHandoffRefresh({
      store: { get: () => row3 },
      todos: { rows: new Map([[task.id, task]]), raw: () => task },
      refresh: refreshStopped,
      delivery: { refreshPreparing: new Map(), notify: vi.fn() },
      waiting: vi.fn(),
      maxAttempts: 3,
      retryDelayMs: 5,
    });
    expect(await handoff3.delivery("worker-1", source, source.message, () => source)).toBe(false);
    expect(await handoff3.delivery("worker-1", source, source.message, () => source)).toBe(false);
    expect(refreshStopped.refresh).toHaveBeenCalledTimes(1);
    handoff3.close();
  });
});

describe("P1: two-stage worker idle pre-clean (Codex & local-journal)", () => {
  it.each(["codex", "antigravity"])("Stage 1: pre-cleans immediately on accept/complete/recall when idle and >= 60k, preserving previousConversations (%s)", async provider => {
    const h = makeRefreshHarness({ provider, tokenUsage: { last: { inputTokens: 65_000 } } });
    const preclean = createIdlePreclean({
      store: h.store,
      todos: h.factsDeps.todos,
      refresh: h.refresh,
      delivery: h.factsDeps.delivery,
      runtime: h.runtime,
      env: {},
    });

    const result = await preclean.onClosed("worker-1", { reason: "accepted", taskId: "t1" });
    expect(result.status).toBe("completed");
    expect(h.row.conversationVersion).toBe(2);
    expect((h.row.previousConversations as Array<Record<string, unknown>>)).toHaveLength(1);
    expect((h.row.previousConversations as Array<Record<string, unknown>>)[0]).toMatchObject({
      version: 1,
      nativeThreadId: provider === "codex" ? "old-codex-thread" : "old-agy-binding",
      turnIds: ["turn-old"],
    });
    expect(h.row.refreshNextRequest).toBeNull();
    preclean.close();
  });

  it("Stage 1: defers while worker turn is active and pre-cleans on turnEnded; skips below threshold and for Head roles", async () => {
    // Busy -> deferred -> turnEnded -> completes.
    const h = makeRefreshHarness({ provider: "codex", tokenUsage: { last: { inputTokens: 70_000 } } });
    h.state.activeTurnId = "turn-live";
    h.state.busy = true;
    h.state.turnStatus = "inProgress";
    const preclean = createIdlePreclean({
      store: h.store,
      todos: h.factsDeps.todos,
      refresh: h.refresh,
      delivery: h.factsDeps.delivery,
      env: {},
    });
    expect(await preclean.onClosed("worker-1", { reason: "recalled" })).toMatchObject({ status: "deferred_busy" });
    expect(preclean.hasPendingImmediate("worker-1")).toBe(true);
    expect(h.row.conversationVersion).toBe(1);

    h.state.activeTurnId = null;
    h.state.busy = false;
    h.state.turnStatus = "completed";
    const done = await preclean.onTurnEnded("worker-1");
    expect(done.status).toBe("completed");
    expect(h.row.conversationVersion).toBe(2);
    preclean.close();

    // Below 60k threshold -> skipped.
    const low = makeRefreshHarness({ provider: "codex", tokenUsage: { last: { inputTokens: 59_999 } } });
    const lowPreclean = createIdlePreclean({ store: low.store, todos: low.factsDeps.todos, refresh: low.refresh, env: {} });
    expect(await lowPreclean.onClosed("worker-1", { reason: "completed" })).toMatchObject({ status: "skipped", reason: "below_threshold" });
    expect(low.row.conversationVersion).toBe(1);
    lowPreclean.close();

    // Leadership / Head role -> skipped.
    const head = makeRefreshHarness({
      provider: "codex",
      tokenUsage: { last: { inputTokens: 120_000 } },
      companyCtx: { agentId: "worker-1", title: "Head", canRecruit: true, directReports: [{ id: "w2" }] },
    });
    const headPreclean = createIdlePreclean({ store: head.store, todos: head.factsDeps.todos, refresh: head.refresh, env: {} });
    expect(await headPreclean.onClosed("worker-1", { reason: "completed" })).toMatchObject({ status: "skipped", reason: "ineligible" });
    expect(head.row.conversationVersion).toBe(1);
    headPreclean.close();
  });

  it("Stage 2: schedules 4m delayed pre-clean on todo_submit, fires if still idle & >= 60k, cancels on return/new-work/human-chat, and cleans timers on close()", async () => {
    const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    const setTimer = (fn: () => void, ms: number) => {
      const entry = { fn, ms, cleared: false };
      scheduled.push(entry);
      return entry;
    };
    const clearTimer = (entry: { cleared: boolean }) => { entry.cleared = true; };

    // 1. Submits -> review handoff remains -> after delay, fires and refreshes cleanly on local-journal backend.
    const h = makeRefreshHarness({ provider: "antigravity", tokenUsage: { last: { inputTokens: 85_000 } } });
    h.factsDeps.todos.rows.set("t-sub", {
      id: "t-sub",
      code: "T500",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [{ id: "p1", status: "review", assigneeId: "worker-1", completedAt: null }],
      delegations: [{ id: "h1", phaseId: "p1", managerId: "head-1", workerId: "worker-1", state: "review" }],
    });
    const preclean = createIdlePreclean({
      store: h.store,
      todos: h.factsDeps.todos,
      refresh: h.refresh,
      delivery: h.factsDeps.delivery,
      runtime: h.runtime,
      env: {},
      setTimer,
      clearTimer,
    });
    const sched = preclean.onSubmit("worker-1", { taskId: "t-sub", phaseId: "p1" });
    expect(sched).toEqual({ status: "scheduled", delayMs: 240_000 });
    expect(preclean.timerCount()).toBe(1);
    expect(scheduled[0].ms).toBe(240_000);

    // Fire the timer.
    scheduled[0].fn();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(h.row.conversationVersion).toBe(2);
    expect((h.row.previousConversations as unknown[]).length).toBe(1);

    // 2. Cancelled when returnedForChanges or human chat arrives in window.
    preclean.onSubmit("worker-1", { taskId: "t-sub2" });
    expect(preclean.hasTimer("worker-1")).toBe(true);
    preclean.cancel("worker-1");
    expect(preclean.hasTimer("worker-1")).toBe(false);
    expect(scheduled[1].cleared).toBe(true);

    // 3. Never interrupts voice call or pending user input.
    h.factsDeps.voice.active = { threadId: "worker-1" };
    expect(await preclean.onClosed("worker-1", { reason: "accepted" })).toMatchObject({ status: "blocked" });
    h.factsDeps.voice.active = null;
    h.factsDeps.userSends.blocked = (id: string) => id === "worker-1";
    expect(await preclean.onClosed("worker-1", { reason: "accepted" })).toMatchObject({ status: "blocked" });
    h.factsDeps.userSends.blocked = () => false;

    // 4. Shutdown close() clears all active timers.
    preclean.onSubmit("worker-1", { taskId: "t-shutdown" });
    expect(preclean.timerCount()).toBe(1);
    preclean.close();
    expect(preclean.timerCount()).toBe(0);
    expect(scheduled[2].cleared).toBe(true);
  });

  it("Regression 1: wakes up pending delivery queue when a new task arrives while idle pre-clean is in flight", async () => {
    const h = makeRefreshHarness({ provider: "codex", tokenUsage: { last: { inputTokens: 80_000 } } });
    const pendingTask = {
      id: "task-arrived-mid-preclean",
      code: "T601",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [{ id: "p1", status: "queued", assigneeId: "worker-1", elapsedMs: 0, lastStartedAt: null }],
      delegations: [{ id: "h1", phaseId: "p1", managerId: "head-1", workerId: "worker-1", state: "working", createdAt: 1000, delivery: { requestId: "deliv-mid", state: "pending" } }],
    };
    const pendingSource = {
      id: "deliv-mid",
      hash: "hash-mid",
      taskId: pendingTask.id,
      phaseId: "p1",
      handoffId: "h1",
      recipient: "worker-1",
      state: "pending",
      createdAt: 1000,
      message: "New task during idle pre-clean",
      context: { role: "worker", returnedForChanges: false },
    };

    const origCall = h.native.call.getMockImplementation()!;
    h.native.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      const res = await origCall(method, params);
      if (method === "thread/start") {
        // While idle pre-clean holds the refresh fence, a new task delegation arrives in pending.
        expect(h.refresh.held("worker-1")).toBe(true);
        h.factsDeps.todos.rows.set(pendingTask.id, pendingTask);
        h.factsDeps.delivery.sources = () => [pendingSource];
      }
      return res;
    });

    const notify = vi.fn();
    const delivery = Object.assign(h.factsDeps.delivery, {
      pending: (id: string) => (id === "worker-1" ? h.factsDeps.delivery.sources().filter(s => s.state === "pending") : []),
      notify,
    });
    const preclean = createIdlePreclean({
      store: h.store,
      todos: h.factsDeps.todos,
      refresh: h.refresh,
      delivery,
      env: {},
    });

    // Idle pre-clean hits pending inbox in final blockers and fails/exits without committing.
    const result = await preclean.onClosed("worker-1", { reason: "accepted", taskId: "old-task" });
    expect(result.status).toBe("failed");
    expect(h.refresh.held("worker-1")).toBe(false);

    // Must wake up delivery.notify("worker-1") so the pending task is never stranded.
    await new Promise(resolve => setImmediate(resolve));
    expect(notify).toHaveBeenCalledWith("worker-1");
    preclean.close();
  });

  it("Regression 2: treats SESSION_VERSION_CHANGED as a transient boundary retry rather than permanent triggerCancelled", async () => {
    const task = {
      id: "task-ver-race",
      code: "T602",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [{ id: "p1", status: "queued", assigneeId: "worker-1", elapsedMs: 0, lastStartedAt: null }],
      delegations: [{ id: "h1", phaseId: "p1", managerId: "head-1", workerId: "worker-1", state: "working", createdAt: 1000, delivery: { requestId: "deliv-ver", state: "pending" } }],
    };
    const source = {
      id: "deliv-ver",
      hash: "hash-ver",
      taskId: task.id,
      phaseId: "p1",
      handoffId: "h1",
      recipient: "worker-1",
      state: "pending",
      message: "Race with concurrent version bump",
      context: { role: "worker", returnedForChanges: false },
    };
    const row: Record<string, unknown> = { id: "worker-1", conversationVersion: 2, refreshOperations: {} };
    let blockerCalls = 0;
    const seenVersions: number[] = [];
    const notify = vi.fn();
    const refreshMock = {
      inputBoundary: () => ({ version: Number(row.conversationVersion), stop: 0, generation: 1 }),
      assertInputBoundary: (_id: string, boundary: { version: number }) => {
        if (Number(row.conversationVersion) !== boundary.version) {
          throw Object.assign(new Error("Conversation changed before input admission. Nothing was sent; keep your draft."), { code: "SESSION_VERSION_CHANGED" });
        }
      },
      blockers: vi.fn(async () => {
        blockerCalls++;
        if (blockerCalls === 1) {
          // Concurrent idlePreclean commits between blockers() and assertInputBoundary().
          row.conversationVersion = 3;
        }
        return [];
      }),
      contextUsage: () => ({ totalContextTokens: 80_000, highContextThreshold: 150_000, highContext: false }),
      put: (r: Record<string, unknown>, op: Record<string, unknown>) => {
        (r.refreshOperations as Record<string, unknown>)[String(op.id)] = op;
        return op;
      },
      now: () => 5000,
      refresh: vi.fn(async (p: { requestId: string; expectedVersion: number }) => {
        seenVersions.push(p.expectedVersion);
        const op = { id: p.requestId, status: "completed", conversationVersion: p.expectedVersion + 1 };
        (row.refreshOperations as Record<string, unknown>)[p.requestId] = op;
        return op;
      }),
    };
    const waiting = vi.fn();
    const handoff = createTaskHandoffRefresh({
      store: { get: () => row },
      todos: { rows: new Map([[task.id, task]]), raw: () => task },
      refresh: refreshMock,
      delivery: { refreshPreparing: new Map(), notify },
      waiting,
      maxAttempts: 3,
      retryDelayMs: 5,
    });

    // Attempt 1 hits SESSION_VERSION_CHANGED -> deferred (not permanently triggerCancelled), retry scheduled.
    expect(await handoff.delivery("worker-1", source, source.message, () => source)).toBe(false);
    const ops1 = Object.values(row.refreshOperations as Record<string, Record<string, unknown>>);
    expect(ops1).toHaveLength(1);
    expect(ops1[0].triggerCancelled).toBeUndefined();
    expect(ops1[0].errorCode).toBe("SESSION_VERSION_CHANGED");

    // Attempt 2 re-evaluates against the fresh conversationVersion (3) and succeeds!
    expect(await handoff.delivery("worker-1", source, source.message, () => source)).toBe(true);
    expect(seenVersions).toEqual([3]);
    handoff.close();
  });

  it("Regression 3: defers onSubmit timer to pendingImmediate if submit turn is still busy when delay elapses", async () => {
    const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    const setTimer = (fn: () => void, ms: number) => {
      const entry = { fn, ms, cleared: false };
      scheduled.push(entry);
      return entry;
    };
    const clearTimer = (entry: { cleared: boolean }) => { entry.cleared = true; };

    const h = makeRefreshHarness({ provider: "codex", tokenUsage: { last: { inputTokens: 75_000 } } });
    // Worker is still finishing the submit turn when the short delay fires.
    h.state.activeTurnId = "turn-submitting";
    h.state.busy = true;
    h.state.turnStatus = "inProgress";
    h.factsDeps.todos.rows.set("t-sub-busy", {
      id: "t-sub-busy",
      code: "T603",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [{ id: "p1", status: "review", assigneeId: "worker-1", completedAt: null }],
      delegations: [{ id: "h1", phaseId: "p1", managerId: "head-1", workerId: "worker-1", state: "review" }],
    });

    const preclean = createIdlePreclean({
      store: h.store,
      todos: h.factsDeps.todos,
      refresh: h.refresh,
      delivery: h.factsDeps.delivery,
      env: { OFFICE_SUBMIT_PRECLEAN_DELAY_MS: "100" },
      setTimer,
      clearTimer,
    });

    preclean.onSubmit("worker-1", { taskId: "t-sub-busy", phaseId: "p1" });
    expect(scheduled).toHaveLength(1);
    // Fire timer while submit turn is still busy -> transitions to pendingImmediate (does not drop!).
    scheduled[0].fn();
    expect(preclean.hasPendingImmediate("worker-1")).toBe(true);
    expect(h.row.conversationVersion).toBe(1);

    // Submit turn finishes -> onTurnEnded runs the deferred pre-clean cleanly.
    h.state.activeTurnId = null;
    h.state.busy = false;
    h.state.turnStatus = "completed";
    const done = await preclean.onTurnEnded("worker-1");
    expect(done.status).toBe("completed");
    expect(h.row.conversationVersion).toBe(2);
    expect((h.row.previousConversations as unknown[]).length).toBe(1);
    preclean.close();
  });

  it("Regression 4: does not spin setImmediate when head pending delegation defers on a transient blocker with >=2 pending items", async () => {
    const t1 = {
      id: "task-spin-1",
      code: "T701",
      executionMode: "phases",
      phases: [{ id: "p1", status: "queued", assigneeId: "worker-1", completedAt: null }],
      delegations: [{ id: "h1", phaseId: "p1", managerId: "head-1", workerId: "worker-1", state: "working", createdAt: 1000, delivery: { requestId: "req-spin-1", state: "pending" } }],
    };
    const t2 = {
      id: "task-spin-2",
      code: "T702",
      executionMode: "phases",
      phases: [{ id: "p2", status: "queued", assigneeId: "worker-1", completedAt: null }],
      delegations: [{ id: "h2", phaseId: "p2", managerId: "head-1", workerId: "worker-1", state: "working", createdAt: 2000, delivery: { requestId: "req-spin-2", state: "pending" } }],
    };
    const src1 = { id: "req-spin-1", hash: "hash-1", taskId: t1.id, phaseId: "p1", handoffId: "h1", recipient: "worker-1", state: "pending", message: "m1", context: { role: "worker", returnedForChanges: false } };
    const src2 = { id: "req-spin-2", hash: "hash-2", taskId: t2.id, phaseId: "p2", handoffId: "h2", recipient: "worker-1", state: "pending", message: "m2", context: { role: "worker", returnedForChanges: false } };
    const row: Record<string, unknown> = { id: "worker-1", conversationVersion: 1, refreshOperations: {} };
    const notify = vi.fn();
    const blockers = vi.fn(async () => ["Current execution is active or unconfirmed"]);
    const handoff = createTaskHandoffRefresh({
      store: { get: () => row },
      todos: { rows: new Map([[t1.id, t1], [t2.id, t2]]), raw: (id: string) => (id === t1.id ? t1 : t2) },
      refresh: {
        inputBoundary: () => ({ version: 1, stop: 0, generation: 1 }),
        assertInputBoundary: () => {},
        blockers,
        contextUsage: () => ({ totalContextTokens: 20_000, highContextThreshold: 150_000, highContext: false }),
        put: (r: Record<string, unknown>, op: Record<string, unknown>) => { (r.refreshOperations as Record<string, unknown>)[String(op.id)] = op; return op; },
        now: () => 5000,
        refresh: vi.fn(),
      },
      delivery: { refreshPreparing: new Map(), pending: () => [src1, src2], notify },
      waiting: vi.fn(),
    });

    expect(await handoff.delivery("worker-1", src1, src1.message, () => src1)).toBe(false);
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(notify).not.toHaveBeenCalled();
    expect(blockers).toHaveBeenCalledTimes(1);
    handoff.close();
  });

  it("Regression 5: Stop-held head pending delegation does not permanently strand subsequent queued delegations", async () => {
    const t1 = {
      id: "task-stop-1",
      code: "T703",
      executionMode: "phases",
      phases: [{ id: "p1", status: "queued", assigneeId: "worker-1", completedAt: null }],
      delegations: [{ id: "h1", phaseId: "p1", managerId: "head-1", workerId: "worker-1", state: "working", createdAt: 1000, delivery: { requestId: "req-stop-1", state: "pending" } }],
    };
    const t2 = {
      id: "task-stop-2",
      code: "T704",
      executionMode: "phases",
      phases: [{ id: "p2", status: "queued", assigneeId: "worker-1", completedAt: null }],
      delegations: [{ id: "h2", phaseId: "p2", managerId: "head-1", workerId: "worker-1", state: "working", createdAt: 2000, delivery: { requestId: "req-stop-2", state: "pending" } }],
    };
    const src1 = { id: "req-stop-1", hash: "hash-s1", taskId: t1.id, phaseId: "p1", handoffId: "h1", recipient: "worker-1", state: "pending", message: "m1", context: { role: "worker", returnedForChanges: false } };
    const src2 = { id: "req-stop-2", hash: "hash-s2", taskId: t2.id, phaseId: "p2", handoffId: "h2", recipient: "worker-1", state: "pending", message: "m2", context: { role: "worker", returnedForChanges: false } };
    const row: Record<string, unknown> = { id: "worker-1", conversationVersion: 1, refreshOperations: {} };
    let stopCount = 0;
    const refreshMock = {
      inputBoundary: () => ({ version: Number(row.conversationVersion), stop: stopCount, generation: 1 }),
      assertInputBoundary: (_id: string, boundary: { stop: number }) => {
        if (stopCount !== boundary.stop) {
          throw Object.assign(new Error("Stop cancelled this pending input. Nothing was sent; keep your draft."), { code: "SESSION_REFRESH_CANCELLED" });
        }
      },
      blockers: vi.fn(async (_id: string, trigger: { requestId: string }) => {
        if (trigger.requestId === "req-stop-1") stopCount++;
        return [];
      }),
      contextUsage: () => ({ totalContextTokens: 80_000, highContextThreshold: 150_000, highContext: false }),
      put: (r: Record<string, unknown>, op: Record<string, unknown>) => { (r.refreshOperations as Record<string, unknown>)[String(op.id)] = op; return op; },
      now: () => 5000,
      refresh: vi.fn(async (p: { requestId: string; expectedVersion: number }) => {
        row.conversationVersion = p.expectedVersion + 1;
        const op = { id: p.requestId, status: "completed", conversationVersion: row.conversationVersion };
        (row.refreshOperations as Record<string, unknown>)[p.requestId] = op;
        return op;
      }),
    };
    const handoff = createTaskHandoffRefresh({
      store: { get: () => row },
      todos: { rows: new Map([[t1.id, t1], [t2.id, t2]]), raw: (id: string) => (id === t1.id ? t1 : t2) },
      refresh: refreshMock,
      delivery: { refreshPreparing: new Map(), pending: () => [src1, src2], notify: vi.fn() },
      waiting: vi.fn(),
    });

    // H1 is cancelled by Stop -> held with triggerCancelled: true.
    expect(await handoff.delivery("worker-1", src1, src1.message, () => src1)).toBe(false);
    // H2 is NOT stranded behind Stop-held H1; it becomes the active head and refreshes cleanly.
    expect(await handoff.delivery("worker-1", src2, src2.message, () => src2)).toBe(true);
    expect(refreshMock.refresh).toHaveBeenCalledTimes(1);
    expect(row.conversationVersion).toBe(2);
    handoff.close();
  });

  it("Regression 6: workChanged() cancels an in-flight mode=idle refresh early when a new working delegation arrives", async () => {
    const h = makeRefreshHarness({ provider: "codex", tokenUsage: { last: { inputTokens: 80_000 } } });
    const nativeCalls: string[] = [];
    let releaseTurnsList!: () => void;
    const turnsListGate = new Promise<void>(resolve => { releaseTurnsList = resolve; });
    h.native.call.mockImplementation(async (method: string) => {
      nativeCalls.push(method);
      if (method === "thread/turns/list") {
        await turnsListGate;
        return { data: [{ id: "turn-1", status: "completed" }], nextCursor: null };
      }
      if (method === "thread/resume") return { model: "gpt-5.4", modelProvider: "openai", reasoningEffort: "high" };
      if (method === "thread/start") return { thread: { id: "should-not-start" }, model: "gpt-5.4", modelProvider: "openai", reasoningEffort: "high" };
      throw new Error(`unexpected ${method}`);
    });

    const idlePromise = h.refresh.refresh({
      threadId: "worker-1",
      requestId: "idle-early-cancel",
      mode: "idle",
      expectedVersion: 1,
      refreshPolicy: { keepTerminal: true, continueScheduled: true },
    });

    // Wait until idle refresh has entered thread/turns/list.
    await vi.waitFor(() => expect(nativeCalls).toContain("thread/turns/list"));

    // New pending worker delegation arrives -> workChanged cancels the in-flight idle fence early.
    const incomingTask = {
      id: "task-new-1",
      code: "T705",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [{ id: "p1", status: "queued", assigneeId: "worker-1", completedAt: null }],
      delegations: [{ id: "h-new", phaseId: "p1", managerId: "head-1", workerId: "worker-1", state: "working", delivery: { requestId: "req-new", state: "pending" } }],
    };
    h.refresh.workChanged(incomingTask.id, incomingTask);
    releaseTurnsList();

    const result = await idlePromise;
    expect(result.status).toBe("failed");
    expect(result.errorCode).toBe("SESSION_REFRESH_CANCELLED");
    // Must abort before wasting thread/start!
    expect(nativeCalls).not.toContain("thread/start");
  });
});
