// @vitest-environment node
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { CodexSessionRefresh } = require("../../server/codex-session-refresh");
const { OfficeGuidedRefresh } = require("../../server/office-guided-refresh");
const { refreshFacts } = require("../../server/codex-session-refresh-facts");

type AgyFixtureOptions = {
  busy?: boolean;
  empty?: boolean;
  retrying?: boolean;
  ready?: boolean;
  sending?: boolean;
  voiceActive?: boolean;
  reservationHeld?: boolean;
  stopping?: boolean;
  pendingQuestions?: { requestId: string }[];
  onSend?: (call: { id: string; text: string; requestId: string; options: Record<string, unknown> }) => Promise<unknown> | unknown;
  onStop?: (id: string, turnId: string, opts: Record<string, unknown>) => Promise<unknown> | unknown;
};

function createAgyFixture(opts: AgyFixtureOptions = {}) {
  const row: Record<string, unknown> = {
    id: "agy-worker",
    name: "Worker",
    runtimeProvider: "antigravity",
    agyBinding: "binding-old",
    settings: { accessMode: ":workspace" },
    workspace: "/work",
    conversationVersion: 1,
    historyEpoch: "epoch-0",
    previousConversations: [],
    refreshOperations: {},
    pendingQuestions: opts.pendingQuestions ? [...opts.pendingQuestions] : [],
    recovery: {},
  };
  const saved = { revision: 3, sections: { focus: "Old focus", decisions: "", followUp: "", links: "" } };
  const origin = {
    questions: [{ id: "q-orig", sources: [{ threadId: "agy-worker", turnId: "turn-old", itemId: "item-1" }] }],
  };
  const state: Record<string, unknown> = {
    activeTurnId: opts.busy ? "turn-old" : null,
    lastTurnId: opts.empty ? null : "turn-old",
    turnStatus: opts.busy ? "inProgress" : opts.empty ? null : "completed",
    turnVersion: 1,
    inputStopVersion: 0,
    approvalCount: opts.busy ? 1 : 0,
    waitingForInput: Boolean(opts.busy || opts.pendingQuestions?.length),
    retry: opts.retrying ? { turnId: "turn-old" } : null,
    retrying: Boolean(opts.retrying),
    busy: Boolean(opts.busy),
    starting: false,
    stopped: false,
    error: null,
    turnKnown: true,
    recovery: { stopped: false },
  };
  let turnItems = opts.empty ? [] : ["turn-old"];
  const sends: { id: string; text: string; requestId: string; options: Record<string, unknown> }[] = [];
  const stopCalls: { id: string; turnId: string; opts: Record<string, unknown> }[] = [];
  const cancelRecoveryCalls: string[] = [];
  const retiredUncertain: string[] = [];
  const phaseEvents: string[] = [];
  const settledSchedules: (string | undefined)[] = [];
  let wireGeneration = 1;
  let nowMs = 1_000_000;

  const adapter = {
    ready: () => opts.ready !== false,
    state: () => ({ ...state }),
    turnIds: () => ({
      turnIds: [...turnItems],
      inProgress: Boolean(state.activeTurnId),
      bindingKey: row.agyBinding,
      hasItems: turnItems.length > 0,
    }),
    cancelRecovery: (id: string) => {
      cancelRecoveryCalls.push(id);
      state.retry = null;
      state.retrying = false;
    },
    stop: async (id: string, turnId: string, stopOpts: Record<string, unknown> = {}) => {
      stopCalls.push({ id, turnId, opts: stopOpts });
      // Mirror real AntigravitySessionRuntime.stop(): stopVersion increments even when persistStopped: false!
      state.inputStopVersion = Number(state.inputStopVersion) + 1;
      if (stopOpts.persistStopped !== false) {
        state.stopped = true;
        (state.recovery as Record<string, unknown>).stopped = true;
      }
      state.approvalCount = 0;
      state.waitingForInput = false;
      if (opts.onStop) {
        await opts.onStop(id, turnId, stopOpts);
      } else {
        state.activeTurnId = null;
        state.busy = false;
        state.turnStatus = "interrupted";
        state.turnVersion = Number(state.turnVersion) + 1;
      }
      return { status: "stopping" };
    },
    refreshed: () => {
      state.activeTurnId = null;
      state.lastTurnId = null;
      state.turnStatus = null;
      state.busy = false;
      state.retry = null;
      state.retrying = false;
      state.approvalCount = 0;
      state.waitingForInput = false;
      state.error = null;
      state.turnVersion = Number(state.turnVersion) + 1;
      turnItems = [];
    },
  };

  const runtime = {
    forId: () => adapter,
    admissionState: () => ({ stop: state.inputStopVersion, generation: wireGeneration }),
    send: async (id: string, text: string, requestId: string, _attachments: unknown[], options: Record<string, unknown>) => {
      (options.dispatchGuard as (() => void) | undefined)?.();
      const call = { id, text, requestId, options };
      sends.push(call);
      if (opts.onSend) {
        return opts.onSend(call);
      }
      const turnId = `turn-${sends.length}`;
      state.lastTurnId = turnId;
      state.activeTurnId = null;
      state.busy = false;
      state.turnStatus = "completed";
      state.turnVersion = Number(state.turnVersion) + 1;
      turnItems.push(turnId);
      if (requestId.endsWith("-state")) {
        saved.revision += 1;
        saved.sections.focus = "Updated focus before refresh";
      }
      return { status: "submitted", turnId };
    },
  };

  const delivery = {
    data: {
      messages: {
        "stale-msg": { id: "stale-msg", recipient: "agy-worker", state: "uncertain" },
        ...(opts.sending ? { "live-msg": { id: "live-msg", recipient: "agy-worker", state: "sending" } } : {}),
      } as Record<string, unknown>,
      batches: {
        "stale-batch": { id: "stale-batch", recipient: "agy-worker", state: "uncertain" },
        ...(opts.sending ? { "live-batch": { id: "live-batch", recipient: "agy-worker", state: "sending" } } : {}),
      } as Record<string, unknown>,
    },
    sources: () => [],
    inflight: new Map(),
    refreshPreparing: new Map(),
    hasNativeInput: () => true,
    isSending: (id: string) => Boolean(opts.sending && id === "agy-worker"),
    retireUncertainBatches: (id: string) => {
      retiredUncertain.push(id);
      delete delivery.data.batches["stale-batch"];
      delete delivery.data.messages["stale-msg"];
      return { retiredBatchIds: ["stale-batch"] };
    },
  };

  const store = {
    data: { sessions: [row] },
    get: (id: string) => {
      if (id !== "agy-worker") throw new Error("Unknown session");
      return row;
    },
    save: () => {},
    companyContext: () => ({ role: "Worker" }),
    todoContext: () => ({ active: true }),
    sessionFolders: () => ["/work"],
    starting: new Set(),
    inflight: new Map(),
    mutableOperations: new Map(),
    pendingQuestions: () => (row.pendingQuestions as { requestId: string }[]) || [],
    clearQuestions: (_id: string, ids: string[]) => {
      row.pendingQuestions = ((row.pendingQuestions as { requestId: string }[]) || []).filter(q => !ids.includes(q.requestId));
      state.waitingForInput = Boolean(state.approvalCount);
    },
  };

  const todos = {
    rows: new Map([
      ["task-1", { id: "task-1", code: "T501", ownerId: "agy-worker", executionMode: "phases", phases: [{ id: "p1", status: "running", assigneeId: "agy-worker" }] }],
    ]),
  };
  const terminal = { starts: new Map([["agy-worker", true]]), snapshot: () => ({ running: true }) };
  const schedules = {
    data: { tasks: [{ threadId: "agy-worker", enabled: true, nextRunAt: 999999, runs: [{ status: "running" }] }] },
    holdForRefresh: () => (newTurnId?: string) => settledSchedules.push(newTurnId),
  };
  const userSends = { unavailable: false, blocked: () => false, pending: () => [] };
  const delegation = { inflight: new Map() };
  const voice = { active: opts.voiceActive ? { threadId: "agy-worker" } : null };
  const reservation = { held: Boolean(opts.reservationHeld) };

  const refresh = new CodexSessionRefresh({
    store,
    native: null,
    controls: null,
    runtime,
    states: { read: () => ({ ...saved, sections: { ...saved.sections } }) },
    facts: (id: string, trigger: unknown, mode: string) =>
      refreshFacts(
        { store, controls: {}, userSends, delivery, delegation, schedules, voice, workspace: terminal, todos, reservation, stopping: () => Boolean(opts.stopping) },
        id,
        trigger,
        mode,
      ),
    context: { taskIds: () => ["task-1"] },
    committed: (id: string) => {
      adapter.refreshed();
      delivery.retireUncertainBatches(id);
    },
    changed: (_id: string, op: { phase?: string } | undefined) => {
      if (op?.phase && phaseEvents.at(-1) !== op.phase) phaseEvents.push(op.phase);
    },
    now: () => nowMs,
  });

  const guided = new OfficeGuidedRefresh({
    refresh,
    replyContext: { current: () => origin },
    account: async () => ({ loggedIn: true }),
    schedules,
    delivery,
    now: () => nowMs,
    delay: async (ms: number) => { nowMs += ms; },
    stateUpdateTimeoutMs: 500,
    interruptTimeoutMs: 500,
  });

  return {
    row,
    state,
    saved,
    origin,
    adapter,
    runtime,
    delivery,
    store,
    refresh,
    guided,
    sends,
    stopCalls,
    cancelRecoveryCalls,
    retiredUncertain,
    phaseEvents,
    settledSchedules,
    advanceTime: (ms: number) => { nowMs += ms; },
    bumpGeneration: () => { wireGeneration += 1; },
  };
}

function createCodexFixture(busy = true) {
  const row: Record<string, unknown> = {
    id: "codex-worker",
    name: "Codex Worker",
    codexThreadId: "thread-old",
    settings: { accessMode: ":workspace" },
    workspace: "/work",
    conversationVersion: 1,
    historyEpoch: "epoch-0",
    previousConversations: [],
    refreshOperations: {},
    pendingQuestions: [],
    recovery: {},
  };
  const saved = { revision: 2, sections: { focus: "Codex focus" } };
  const origin = { questions: [{ id: "q-codex", sources: [{ threadId: "codex-worker", turnId: "old-turn", itemId: "item-c" }] }] };
  const state: Record<string, unknown> = {
    turnStateKnown: true,
    lastTurnId: "old-turn",
    activeTurnId: busy ? "old-turn" : null,
    turnStatus: busy ? "inProgress" : "completed",
    turnVersion: 1,
    inputStopVersion: 0,
    pendingSends: 0,
    recovery: { stopped: false },
  };
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const sends: { id: string; text: string; requestId: string; options: Record<string, unknown> }[] = [];
  let nowMs = 2_000_000;

  const store = {
    data: { sessions: [row] },
    get: () => row,
    save: () => {},
    companyContext: () => ({ role: "Worker" }),
    todoContext: () => ({ active: true }),
    sessionFolders: () => ["/work"],
    starting: new Set(),
    inflight: new Map(),
    mutableOperations: new Map(),
    pendingQuestions: () => (row.pendingQuestions as { requestId: string }[]) || [],
    clearQuestions: () => { row.pendingQuestions = []; },
  };
  const controls = {
    state: () => state,
    attach: async () => false,
    refreshTurn: async () => {},
    approvalCount: () => 0,
    questions: () => [],
    cancelRetry: () => { state.retry = null; },
    saveRecovery: (_id: string, patch: Record<string, unknown>) => { Object.assign(state.recovery as Record<string, unknown>, patch); },
    client: {
      call: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        if (method === "turn/interrupt") {
          state.activeTurnId = null;
          state.turnStatus = "interrupted";
          state.turnVersion = Number(state.turnVersion) + 1;
        }
      },
    },
    send: async (id: string, text: string, requestId: string, _attachments: unknown[], options: Record<string, unknown>) => {
      (options.dispatchGuard as (() => void) | undefined)?.();
      sends.push({ id, text, requestId, options });
      const turnId = `codex-turn-${sends.length}`;
      state.lastTurnId = turnId;
      state.activeTurnId = null;
      state.turnStatus = "completed";
      state.turnVersion = Number(state.turnVersion) + 1;
      if (requestId.endsWith("-state")) saved.revision += 1;
      return { status: "started", turnId };
    },
  };
  const native = {
    ready: true,
    scopeGeneration: 1,
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "thread/turns/list") return { data: params.threadId === "thread-old" ? [{ id: "old-turn", status: state.turnStatus }] : [] };
      if (method === "thread/resume") return { model: "gpt-5", modelProvider: "openai", reasoningEffort: "high" };
      if (method === "thread/start") return { thread: { id: "thread-new" }, model: "gpt-5", modelProvider: "openai", reasoningEffort: "high" };
      if (method === "thread/inject_items") return {};
      throw new Error(`Unexpected native method ${method}`);
    },
  };
  const refresh = new CodexSessionRefresh({
    store,
    native,
    controls,
    states: { read: () => ({ ...saved }) },
    facts: () => [],
    context: {
      packet: () => ({ items: [{ type: "developerMessage", content: [{ type: "text", text: "injected" }] }] }),
      taskIds: () => [],
    },
    committed: () => {
      Object.assign(state, { lastTurnId: null, activeTurnId: null, turnStatus: null, turnVersion: Number(state.turnVersion) + 1 });
    },
    now: () => nowMs,
  });
  const guided = new OfficeGuidedRefresh({
    refresh,
    replyContext: { current: () => origin },
    account: async () => ({ loggedIn: true }),
    now: () => nowMs,
    delay: async (ms: number) => { nowMs += ms; },
    stateUpdateTimeoutMs: 500,
    interruptTimeoutMs: 500,
  });
  return { row, state, saved, origin, calls, sends, refresh, guided };
}

describe("OfficeGuidedRefresh", () => {
  it.each([true,false])("resets Codex exactly once without preloading, busy=%s", async busy => {
    const f = createCodexFixture(busy);
    const p = {threadId:f.row.id,requestId:"reset"};
    const result = await f.guided.request(p);
    expect(result).toMatchObject({status:"completed",conversationVersion:2});
    expect(await f.guided.request(p)).toEqual(result);
    expect(f.sends).toEqual([]);
    expect(f.calls.filter(c=>c.method==="thread/start")).toHaveLength(1);
    expect(f.calls.filter(c=>c.method==="turn/interrupt")).toHaveLength(Number(busy));
    expect(f.calls.filter(c=>c.method==="thread/inject_items")).toHaveLength(0);
  });
});

it.each([{busy:true}, {empty:true}, {retrying:true}])("resets Antigravity without sending on %o", async options => {
  const f = createAgyFixture(options);
  const p = {threadId:"agy-worker",requestId:"reset"};
  expect(await f.guided.request(p)).toMatchObject({status:"completed",conversationVersion:2});
  expect(f.sends).toEqual([]);
  expect(f.stopCalls).toHaveLength(Number(Boolean(options.busy)));
});
it.each([{sending:true}, {voiceActive:true}, {reservationHeld:true}, {stopping:true}, {ready:false}])("blocks before interrupting for %o", async options => {
  const f = createAgyFixture({...options,busy:true});
  expect(await f.guided.request({threadId:"agy-worker",requestId:"reset"})).toMatchObject({status:"blocked"});
  expect(f.sends).toEqual([]);
  expect(f.stopCalls).toEqual([]);
});
it("honors a human Stop during the Antigravity interruption", async () => {
  const f = createAgyFixture({busy:true, onStop:async () => { f.refresh.cancel("agy-worker"); }});
  expect(await f.guided.request({threadId:"agy-worker",requestId:"stop"})).toMatchObject({status:"cancelled"});
  expect(f.row.conversationVersion).toBe(1);
  expect(f.sends).toEqual([]);
});
