// @vitest-environment node
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { CodexSessionRefresh } = require("../../server/codex-session-refresh");
const { OfficeGuidedRefresh, GUIDED_REFRESH_POLICY, stateUpdatePrompt, PRIME_PROMPT } = require("../../server/office-guided-refresh");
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
  it.each([
    "ready", "handoff", "continuation", "tool", "new turn", "different reply", "different prompt", "unreadable",
    "partial", "state changed", "legacy", "retry", "turn changed during read", "history changed during commit",
  ])("checks the actual saved prime before repeating a Codex refresh (%s)", async scenario => {
    const f = createCodexFixture(false);
    const request = (requestId: string) => f.guided.request({
      threadId: f.row.id, requestId,
      ...(scenario === "handoff" && requestId === "second" ? { skipInjection: true, allowBusy: false, triggerRequestId: "next" } : {}),
    });
    if (scenario === "continuation") {
      f.refresh.context.preserveState = () => {
        f.saved.revision++;
        return { valid: () => true };
      };
    }
    const first = await request("first");
    expect(first).toMatchObject({ status: "completed", stateUpdate: { status: "updated" } });
    expect(first.savedFingerprint).toBeTruthy();
    if (scenario === "state changed") f.saved.sections.focus = "new content";
    if (scenario === "legacy") delete first.savedFingerprint;
    if (scenario === "retry") f.state.retry = {};
    const turn = {
      id: first.injection.turnId, status: "completed", itemsView: "full",
      items: [
        { type: "userMessage", content: [{ type: "text", text: scenario === "different prompt" ? "work" : PRIME_PROMPT }] },
        ...(scenario === "tool" ? [{ type: "commandExecution" }] : []),
        { type: "agentMessage", text: scenario === "different reply" ? "Decision" : "Ready." },
      ],
    };
    const call = f.refresh.native.call;
    f.refresh.native.call = async (method: string, params: Record<string, unknown>) => {
      if (method === "thread/start") return { ...(await call(method, params)), thread: { id: "thread-next" } };
      if (method !== "thread/turns/list" || params.threadId !== "thread-new") return call(method, params);
      if (params.itemsView === "full") {
        if (scenario === "unreadable") throw new Error("offline");
        if (scenario === "turn changed during read") f.state.turnVersion = 55;
      }
      const extra = scenario === "new turn" || (scenario === "history changed during commit" && params.itemsView !== "full");
      return { data: extra ? [turn, { id: "work", status: "completed" }] : [turn], nextCursor: scenario === "partial" && params.itemsView === "full" ? "more" : null };
    };
    const second = await request("second");
    if (scenario === "history changed during commit") {
      expect(second.status).not.toBe("completed");
      expect(f.row.codexThreadId).toBe("thread-new");
      return;
    }
    expect(second.status).toBe("completed");
    const reuse = ["ready", "handoff", "continuation"].includes(scenario);
    const revision = scenario === "continuation" ? 4 : 3;
    expect(f.sends.slice(2).map(x => x.requestId)).toEqual(
      scenario === "handoff" ? [] : reuse ? ["second-inject"] : ["second-state", "second-inject"]);
    expect(second.stateUpdate).toMatchObject(reuse
      ? { status: "unchanged", reason: "already_saved_prime", beforeRevision: revision, afterRevision: revision }
      : { status: "updated", beforeRevision: 3, afterRevision: 4 });
    expect(second.savedFingerprint).toBeTruthy();
  });

  it("runs idle Antigravity guided refresh without actorId: updates Agent State, commits fresh binding, retires uncertain batches, and primes", async () => {
    const f = createAgyFixture({ busy: false });
    const result = await f.guided.request({ threadId: "agy-worker", requestId: "guided-idle-1" });

    expect(result).toMatchObject({
      id: "guided-idle-1",
      guided: true,
      mode: "guided",
      status: "completed",
      phase: "completed",
      conversationVersion: 2,
      stateRevision: 4,
      wasBusy: false,
      stateUpdate: { status: "updated", beforeRevision: 3, afterRevision: 4, turnId: "turn-1" },
      injection: { status: "sent", nativeStatus: "submitted", mode: "prime", requestId: "guided-idle-1-inject", turnId: "turn-2" },
    });
    expect(f.row.agyBinding).not.toBe("binding-old");
    expect(f.retiredUncertain).toEqual(["agy-worker"]);
    expect(f.sends).toHaveLength(2);
    expect(f.sends[0].requestId).toBe("guided-idle-1-state");
    expect(f.sends[0].text).toContain('office_tasks.agent_state_save({ actorId: "agy-worker", revision: 3, sections: { focus, decisions, followUp, links } })');
    expect(f.sends[0].text).toContain("Do NOT read agent_state_save.json schema");
    expect(f.sends[0].text).toContain("do NOT call agent_state_get");
    expect(f.sends[0].text).toContain('"Saved."');
    expect(f.sends[1].requestId).toBe("guided-idle-1-inject");
    expect(f.sends[1].text).toBe(PRIME_PROMPT);
    expect(f.sends[1].text).toContain("Do not call any tools");
    expect(f.sends[1].text).toContain('"Ready."');
    expect(f.sends[1].options.replyContext).toBeNull();
    expect(f.sends[1].options.continuation).toBe(false);
    expect(f.phaseEvents).toEqual(["preparing", "updating_state", "refreshing", "indexing", "injecting", "completed"]);
    expect(f.row.refreshNextRequest).toBeNull();
    expect(f.guided.held("agy-worker")).toBe(false);

    // Idempotent retry by requestId returns cached receipt without re-dispatching.
    const replay = await f.guided.request({ threadId: "agy-worker", requestId: "guided-idle-1" });
    expect(replay).toEqual(result);
    expect(f.sends).toHaveLength(2);
  });

  it("interrupts busy Antigravity turn (with persistStopped:false bumping stopVersion), ignores non-hard blockers, and continues with originContext", async () => {
    const f = createAgyFixture({
      busy: true,
      retrying: true,
      pendingQuestions: [{ requestId: "pq-1" }],
      onSend: async () => {
        // State update succeeds without changing revision -> status: "unchanged".
        const turnId = `turn-${f.sends.length}`;
        f.state.lastTurnId = turnId;
        f.state.activeTurnId = null;
        f.state.busy = false;
        f.state.turnStatus = "completed";
        f.state.turnVersion = Number(f.state.turnVersion) + 1;
        return { status: "submitted", turnId };
      },
    });

    const result = await f.guided.request({ threadId: "agy-worker", requestId: "guided-busy-1" });

    expect(result).toMatchObject({
      status: "completed",
      phase: "completed",
      wasBusy: true,
      conversationVersion: 2,
      stateRevision: 3,
      stateUpdate: { status: "unchanged", beforeRevision: 3, afterRevision: 3 },
      injection: { mode: "continue", requestId: "guided-busy-1-inject" },
    });
    expect(f.stopCalls).toEqual([{ id: "agy-worker", turnId: "turn-old", opts: { persistStopped: false } }]);
    expect(f.state.stopped).toBe(false);
    expect(f.cancelRecoveryCalls.length).toBeGreaterThanOrEqual(2);
    expect(f.sends[1].options.continuation).toBe(true);
    expect(f.sends[1].options.replyContext).toEqual(f.origin);
    expect(f.row.questionConversationVersion).toBe(2);
    expect(f.settledSchedules).toEqual(["turn-2"]);
    expect(f.phaseEvents).toEqual(["preparing", "interrupting", "updating_state", "refreshing", "indexing", "injecting", "completed"]);
  });

  it("runs busy Codex guided refresh: turn/interrupt -> updating_state -> thread/start+inject -> continue", async () => {
    const f = createCodexFixture(true);
    const result = await f.guided.request({ threadId: "codex-worker", requestId: "guided-codex-1" });

    expect(result).toMatchObject({
      status: "completed",
      phase: "completed",
      wasBusy: true,
      conversationVersion: 2,
      stateRevision: 3,
      stateUpdate: { status: "updated", beforeRevision: 2, afterRevision: 3, turnId: "codex-turn-1" },
      injection: { status: "sent", nativeStatus: "started", mode: "continue", turnId: "codex-turn-2" },
    });
    expect(f.calls.filter(c => c.method === "turn/interrupt").map(c => c.params.turnId)).toEqual(["old-turn"]);
    expect(f.row.codexThreadId).toBe("thread-new");
    expect(f.sends[1].options.replyContext).toEqual(f.origin);
  });

  it("skips Step 1 on empty conversation and still refreshes (replaceEmpty) and primes", async () => {
    const f = createAgyFixture({ empty: true });
    const result = await f.guided.request({ threadId: "agy-worker", requestId: "guided-empty-1" });

    expect(result).toMatchObject({
      status: "completed",
      phase: "completed",
      conversationVersion: 2,
      wasBusy: false,
      stateUpdate: { status: "skipped", reason: "empty_conversation", beforeRevision: 3, afterRevision: 3 },
      injection: { mode: "prime", turnId: "turn-1" },
    });
    expect(f.sends).toHaveLength(1);
    expect(f.sends[0].requestId).toBe("guided-empty-1-inject");
  });

  it("gracefully falls back and still refreshes when Step 1 send fails, returns HTTP 400/failed turn, or times out", async () => {
    // (a) Step 1 send throws (e.g. broken conversation HTTP 400).
    const fSendErr = createAgyFixture({
      onSend: async call => {
        if (call.requestId.endsWith("-state")) throw new Error("INVALID_ARGUMENT (code 400)");
        return { status: "submitted", turnId: "prime-after-err" };
      },
    });
    const resErr = await fSendErr.guided.request({ threadId: "agy-worker", requestId: "guided-err-1" });
    expect(resErr).toMatchObject({
      status: "completed",
      phase: "completed",
      conversationVersion: 2,
      stateUpdate: { status: "skipped", reason: "INVALID_ARGUMENT (code 400)", beforeRevision: 3, afterRevision: 3 },
      injection: { mode: "prime", turnId: "prime-after-err" },
    });

    // (b) Step 1 turn completes with turnStatus="failed" + pending retry -> retry cancelled, continues to Step 2 & 3.
    const fTurnFail = createAgyFixture({
      onSend: async call => {
        if (call.requestId.endsWith("-state")) {
          fTurnFail.state.lastTurnId = "state-failed-turn";
          fTurnFail.state.activeTurnId = null;
          fTurnFail.state.turnStatus = "failed";
          fTurnFail.state.error = "RESOURCE_EXHAUSTED (code 429)";
          fTurnFail.state.retry = { turnId: "state-failed-turn" };
          fTurnFail.state.retrying = true;
          return { status: "submitted", turnId: "state-failed-turn" };
        }
        return { status: "submitted", turnId: "prime-after-429" };
      },
    });
    const resFail = await fTurnFail.guided.request({ threadId: "agy-worker", requestId: "guided-429-1" });
    expect(resFail).toMatchObject({
      status: "completed",
      phase: "completed",
      conversationVersion: 2,
      stateUpdate: { status: "skipped", reason: "RESOURCE_EXHAUSTED (code 429)", beforeRevision: 3, afterRevision: 3 },
      injection: { mode: "prime", turnId: "prime-after-429" },
    });
    expect(fTurnFail.state.retry).toBeNull();

    // (c) Step 1 times out -> stopped cleanly with persistStopped:false, continues to Step 2 & 3.
    const fTimeout = createAgyFixture({
      onSend: async call => {
        if (call.requestId.endsWith("-state")) {
          fTimeout.state.lastTurnId = "slow-state-turn";
          fTimeout.state.activeTurnId = "slow-state-turn";
          fTimeout.state.busy = true;
          fTimeout.state.turnStatus = "inProgress";
          return { status: "submitted", turnId: "slow-state-turn" };
        }
        return { status: "submitted", turnId: "prime-after-timeout" };
      },
    });
    const resTimeout = await fTimeout.guided.request({ threadId: "agy-worker", requestId: "guided-timeout-1" });
    expect(resTimeout).toMatchObject({
      status: "completed",
      phase: "completed",
      conversationVersion: 2,
      stateUpdate: { status: "skipped", reason: "timeout", beforeRevision: 3, afterRevision: 3, turnId: "slow-state-turn" },
      injection: { mode: "prime", turnId: "prime-after-timeout" },
    });
    expect(fTimeout.stopCalls).toEqual([{ id: "agy-worker", turnId: "slow-state-turn", opts: { persistStopped: false } }]);
  });

  it("blocks ONLY on hard blockers (stopping/reservation, voice, backend not ready, live sending, another refresh)", async () => {
    for (const kind of ["stopping", "reservation", "voice", "notReady", "sending"] as const) {
      const f = createAgyFixture({
        busy: true,
        stopping: kind === "stopping",
        reservationHeld: kind === "reservation",
        voiceActive: kind === "voice",
        ready: kind !== "notReady",
        sending: kind === "sending",
      });
      const res = await f.guided.request({ threadId: "agy-worker", requestId: `guided-block-${kind}` });
      expect(res.status, kind).toBe("blocked");
      expect(f.stopCalls, kind).toHaveLength(0);
      expect(f.sends, kind).toHaveLength(0);
      expect(f.row.agyBinding, kind).toBe("binding-old");
    }

    // Another refresh holding the fence blocks immediately.
    const fHeld = createAgyFixture();
    fHeld.refresh.fences.set("agy-worker", { id: "other", hash: "x", cancelled: false });
    const resHeld = await fHeld.guided.request({ threadId: "agy-worker", requestId: "guided-held" });
    expect(resHeld.status).toBe("blocked");
    expect(fHeld.sends).toHaveLength(0);
  });

  it("marks unfinished guided operations uncertain on restart and cancels cleanly on human Stop", async () => {
    const f = createAgyFixture();
    f.row.refreshOperations = {
      "lost-guided": {
        id: "lost-guided",
        guided: true,
        mode: "guided",
        status: "injecting",
        stateUpdateRequestId: "lost-guided-state",
        injectionRequestId: "lost-guided-inject",
      },
    };
    f.row.refreshNextRequest = { id: "lost-guided-inject", operationId: "lost-guided" };

    new OfficeGuidedRefresh({
      refresh: f.refresh,
      replyContext: { current: () => null },
      account: async () => ({ loggedIn: true }),
    });
    expect((f.row.refreshOperations as Record<string, { status: string }>)["lost-guided"].status).toBe("uncertain");
    expect(f.row.refreshNextRequest).toBeNull();

    // Human Stop arriving during Step 1 cancels without refreshing or injecting.
    const fStop = createAgyFixture({
      onSend: async call => {
        if (call.requestId.endsWith("-state")) {
          fStop.refresh.cancel("agy-worker");
          fStop.state.inputStopVersion = Number(fStop.state.inputStopVersion) + 1;
          fStop.state.stopped = true;
          return { status: "submitted", turnId: "stopped-state" };
        }
        return { status: "submitted", turnId: "should-not-run" };
      },
    });
    const resStop = await fStop.guided.request({ threadId: "agy-worker", requestId: "guided-user-stop" });
    expect(resStop.status).toBe("cancelled");
    expect(fStop.row.agyBinding).toBe("binding-old");
    expect(fStop.sends).toHaveLength(1);
  });

  it("wires session.refresh.guided, maintenanceHeld, refreshDispatchAllowed, and retireUncertainBatches in codex-office-gateway.js", () => {
    const gatewaySource = readFileSync(path.resolve(process.cwd(), "server/codex-office-gateway.js"), "utf8");
    expect(GUIDED_REFRESH_POLICY).toEqual({
      replaceEmpty: true,
      keepTerminal: true,
      continueScheduled: true,
      ignoreUncertainDeliveries: true,
    });
    expect(gatewaySource).toContain('const { OfficeGuidedRefresh } = require("./office-guided-refresh");');
    expect(gatewaySource).toContain("guidedRefresh = new OfficeGuidedRefresh({ refresh, replyContext, account, schedules, delivery });");
    expect(gatewaySource).toContain("maintenanceHeld: id => reservation.held || Boolean(maintenanceRefresh?.held(id)) || Boolean(guidedRefresh?.held(id))");
    expect(gatewaySource).toContain("controls.options.maintenanceHeld = id => reservation.held || maintenanceRefresh.held(id) || guidedRefresh.held(id);");
    expect(gatewaySource).toContain("store.refreshDispatchAllowed = (id, requestId) => (bufferRefresh.held(id) || maintenanceRefresh.held(id) || guidedRefresh.held(id)) && refresh.sendAllowed(id, requestId);");
    expect(gatewaySource).toContain("delivery.retireUncertainBatches?.(id);");
    expect(gatewaySource).toContain('"session.refresh.guided"');
  });

  it("supports handoff mode (skipInjection + allowBusy:false): saves Agent State, refreshes, skips prime, reserves trigger, and never interrupts busy turns", async () => {
    // 1. Idle Antigravity handoff mode: runs Step 1 (agent_state_save), commits fresh binding, skips Step 3 prime, reserves triggerRequestId.
    const idleAgy = createAgyFixture({ busy: false });
    expect(idleAgy.refresh.guided).toBe(idleAgy.guided);
    const agyRes = await idleAgy.guided.request({
      threadId: "agy-worker",
      requestId: "handoff-agy-1",
      skipInjection: true,
      allowBusy: false,
      triggerRequestId: "deliv-phase-2",
      taskId: "task-1",
      triggerReason: "high_context_handoff",
    });
    expect(agyRes).toMatchObject({
      status: "completed",
      phase: "completed",
      conversationVersion: 2,
      stateRevision: 4,
      stateUpdate: { status: "updated", beforeRevision: 3, afterRevision: 4 },
      injection: { status: "skipped", mode: "handoff", reason: "high_context_handoff" },
    });
    expect(idleAgy.sends).toHaveLength(1);
    expect(idleAgy.sends[0].requestId).toBe("handoff-agy-1-state");
    expect(idleAgy.row.refreshNextRequest).toEqual({
      id: "deliv-phase-2",
      operationId: "handoff-agy-1",
      version: 2,
    });
    expect(idleAgy.row.lastTaskAdmission).toEqual({
      taskId: "task-1",
      operationId: "handoff-agy-1",
    });

    // 2. Busy Antigravity with allowBusy:false -> blocks without interrupting active turn.
    const busyAgy = createAgyFixture({ busy: true });
    const busyRes = await busyAgy.guided.request({
      threadId: "agy-worker",
      requestId: "handoff-busy-1",
      skipInjection: true,
      allowBusy: false,
      triggerRequestId: "deliv-busy",
      taskId: "task-1",
      triggerReason: "high_context_handoff",
    });
    expect(busyRes.status).toBe("blocked");
    expect(busyRes.reasons).toContain("Current execution is active or unconfirmed");
    expect(busyAgy.stopCalls).toHaveLength(0);
    expect(busyAgy.sends).toHaveLength(0);
    expect(busyAgy.row.agyBinding).toBe("binding-old");

    // 3. Recalled handoff mid-Step 1 (validateAdmission becomes false) cancels before commit without stranding refreshNextRequest.
    let valid = true;
    const recalled = createAgyFixture({
      busy: false,
      onSend: async () => {
        valid = false;
        const turnId = "turn-recalled-state";
        recalled.state.lastTurnId = turnId;
        recalled.state.activeTurnId = null;
        recalled.state.busy = false;
        recalled.state.turnStatus = "completed";
        recalled.state.turnVersion = Number(recalled.state.turnVersion) + 1;
        return { status: "submitted", turnId };
      },
    });
    const recallRes = await recalled.guided.request({
      threadId: "agy-worker",
      requestId: "handoff-recall-1",
      skipInjection: true,
      allowBusy: false,
      triggerRequestId: "deliv-recalled",
      taskId: "task-1",
      triggerReason: "high_context_handoff",
      validateAdmission: () => valid,
    });
    expect(recallRes.status).toBe("cancelled");
    expect(recalled.row.agyBinding).toBe("binding-old");
    expect(recalled.row.refreshNextRequest ?? null).toBeNull();
  });

  it("inlines exact single-shot save prompt, tight prime prompt, and gracefully falls back when agentState revision is 0 or missing", async () => {
    // 1. Direct prompt helper verification (including null/undefined revision fallback -> 0).
    const promptWithRev = stateUpdatePrompt("emp-42", 7);
    expect(promptWithRev).toContain('office_tasks.agent_state_save({ actorId: "emp-42", revision: 7, sections: { focus, decisions, followUp, links } })');
    expect(promptWithRev).toContain("<=2400 chars/section, <=6000 total");
    expect(promptWithRev).toContain("Do NOT read agent_state_save.json schema");
    expect(promptWithRev).toContain("do NOT call agent_state_get");
    expect(promptWithRev).toContain('"Saved."');

    const promptNullRev = stateUpdatePrompt("emp-new", null);
    expect(promptNullRev).toContain('office_tasks.agent_state_save({ actorId: "emp-new", revision: 0, sections: { focus, decisions, followUp, links } })');

    expect(PRIME_PROMPT).toContain("Do not call any tools");
    expect(PRIME_PROMPT).toContain('"Ready."');

    // 2. Fallback to store.agentStateContext(id) when refresh.states.read(id) lacks a valid revision.
    const ctxFixture = createAgyFixture({ busy: false });
    (ctxFixture.store as Record<string, unknown>).agentStateContext = () => ({ status: "available", id: "agy-worker", revision: 5, sections: { focus: "", decisions: "", followUp: "", links: "" } });
    let readCalls = 0;
    const origRead = ctxFixture.refresh.states.read;
    ctxFixture.refresh.states.read = () => {
      // First read during blockers/readStateRevision returns missing revision; snapshot uses valid revision 5.
      readCalls++;
      return readCalls <= 2 ? { revision: null, sections: {} } : { ...origRead(), revision: 5 };
    };
    expect(ctxFixture.guided.readStateRevision("agy-worker")).toBe(5);

    // 3. Brand-new employee with revision 0 runs guided refresh cleanly with revision: 0 inlined.
    const freshFixture = createAgyFixture({ busy: false });
    freshFixture.saved.revision = 0;
    const freshRes = await freshFixture.guided.request({ threadId: "agy-worker", requestId: "guided-rev0-1" });
    expect(freshRes).toMatchObject({
      status: "completed",
      phase: "completed",
      stateUpdate: { status: "updated", beforeRevision: 0, afterRevision: 1 },
      injection: { status: "sent", mode: "prime" },
    });
    expect(freshFixture.sends[0].text).toContain('revision: 0, sections: { focus, decisions, followUp, links }');
    expect(freshFixture.sends[1].text).toBe(PRIME_PROMPT);

    // 4. Missing agentState altogether (read returns null, no agentStateContext) falls back to revision 0 without throwing.
    const missingFixture = createAgyFixture({ busy: false });
    missingFixture.refresh.states.read = () => null;
    expect(missingFixture.guided.readStateRevision("agy-worker")).toBe(0);
  });
});
