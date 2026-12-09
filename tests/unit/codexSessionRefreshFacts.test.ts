// @vitest-environment node
import { createRequire } from "node:module";
import { expect, it } from "vitest";
const {
  refreshFacts,
  DEFAULT_HIGH_CONTEXT_TOKENS,
  highContextThreshold,
  computeTotalContextTokens,
  contextUsageSummary,
} = createRequire(import.meta.url)("../../server/codex-session-refresh-facts.js");
function fixture() {
  const deps = {
    store: { get: () => ({ refreshCheckpoint: null as unknown }) }, controls: {}, userSends: { unavailable: false, blocked: (() => false) as (id: string) => boolean },
    delivery: { data: { messages: {} as Record<string, unknown>, batches: {} as Record<string, unknown> }, sources: (): Record<string, unknown>[] => [], inflight: new Map(), urgentInflight: new Map(), refreshPreparing: new Map() },
    delegation: { inflight: new Map() }, schedules: { data: { tasks: [] as Record<string, unknown>[] } }, voice: { active: null as unknown }, workspace: { starts: new Map(), snapshot: (): Record<string, unknown> | null => null },
    todos: { rows: new Map() }, reservation: { held: false }, stopping: () => false,
  };
  return { deps, reasons: (trigger?: unknown, mode = "automatic") => refreshFacts(deps, "worker", trigger, mode) };
}
it("keeps unrelated employees' tasks, deliveries, voice and terminals running", () => {
  const f = fixture(); f.deps.delivery.inflight.set("other", true); f.deps.voice.active = { threadId: "other" }; f.deps.workspace.starts.set("other", true);
  f.deps.todos.rows.set("unrelated", { id: "unrelated", executionMode: "phases", ownerId: "other", phases: [{ assigneeId: "other", status: "running" }] });
  expect(f.reasons()).toEqual([]);
});
it.each(["journal", "unavailable", "inbox", "delivery", "batch", "voice", "terminal", "schedule", "future schedule", "reservation"])("blocks the actual %s target boundary", kind => {
  const f = fixture();
  if (kind === "journal") f.deps.userSends.blocked = id => id === "worker";
  if (kind === "unavailable") f.deps.userSends.unavailable = true;
  if (kind === "inbox") f.deps.delivery.data.messages.message = { recipient: "worker", state: "pending" };
  if (kind === "delivery") f.deps.delegation.inflight.set("worker", true);
  if (kind === "batch") f.deps.delivery.data.batches.batch = { recipient: "worker", state: "uncertain" };
  if (kind === "voice") f.deps.voice.active = { threadId: "worker" };
  if (kind === "terminal") f.deps.workspace.starts.set("worker", true);
  if (kind === "schedule") f.deps.schedules.data.tasks.push({ threadId: "worker", runs: [{ status: "unknown" }] });
  if (kind === "future schedule") f.deps.schedules.data.tasks.push({ threadId: "worker", enabled: true, nextRunAt: 100 });
  if (kind === "reservation") f.deps.reservation.held = true;
  expect(f.reasons().length).toBeGreaterThan(0);
  expect(f.reasons(undefined, "manual").length).toBeGreaterThan(0);
});
it("checks all unfinished assignments and manager follow-ups rather than a truncated context page", () => {
  const f = fixture();
  for (let n = 0; n < 30; n++) f.deps.todos.rows.set(String(n), { id: String(n), status: "done", phases: [] });
  f.deps.todos.rows.set("last", { id: "last", ownerId: "worker", executionMode: "phases", phases: [{ id: "phase", status: "review", assigneeId: "subordinate" }], delegations: [{ phaseId: "phase", managerId: "worker", workerId: "subordinate", state: "review" }] });
  expect(f.reasons()).toEqual(["Current task responsibility in last"]);
});
it("exact trigger exempts its own inbox receipt but does not erase real handoff responsibility", () => {
  const f = fixture(), source = { id: "source", hash: "hash", taskId: "new-task", phaseId: "new-phase", recipient: "worker", state: "pending" };
  f.deps.delivery.sources = () => [source]; f.deps.delivery.inflight.set("worker", true); f.deps.delivery.refreshPreparing.set("worker", source.id);
  f.deps.todos.rows.set("new-task", { id: "new-task", ownerId: "head", executionMode: "phases", phases: [{ id: "new-phase", status: "queued", assigneeId: "worker", elapsedMs: 0 }], delegations: [{ phaseId: "new-phase", managerId: "head", workerId: "worker", state: "working", delivery: { requestId: source.id } }] });
  const intent = { requestId: source.id, sourceHash: source.hash, nextScope: { taskId: source.taskId, phaseId: source.phaseId } };
  expect(f.reasons(intent)).toEqual(["Current task responsibility in new-task"]);
  expect(f.reasons({ ...intent, sourceHash: "changed" }).length).toBeGreaterThan(0);
  f.deps.delivery.data.messages.another = { id: "other", recipient: "worker", state: "pending" };
  expect(f.reasons(intent)).toContain("An inbox message or task report is pending or unconfirmed");
});
it("does not call a later phase of the same goal an independent topic", () => {
  const f = fixture(), source = { id: "source", hash: "hash", taskId: "task", phaseId: "new", recipient: "worker", state: "pending" };
  f.deps.store.get = () => ({ refreshCheckpoint: { closedScope: { kind: "task", taskId: "task", phaseId: "old" } } });
  f.deps.delivery.sources = () => [source]; f.deps.todos.rows.set("task", { id: "task", executionMode: "phases", ownerId: "head", phases: [{ id: "old", status: "done" }, { id: "new", status: "queued", assigneeId: "worker" }] });
  expect(f.reasons({ requestId: source.id, sourceHash: source.hash, nextScope: { taskId: "task", phaseId: "new" } })).toContain("The next phase of the same task is not a separate independent topic");
});

it.each(["queued", "running", "review"])("does not treat a future acceptance reservation as current work (%s)", status => {
  const f = fixture(), phase = { id: "phase", assigneeId: "executor", acceptanceManagerId: "worker", status, completedAt: null as number | null };
  f.deps.todos.rows.set("task", { id: "task", ownerId: "owner", executionMode: "phases", phases: [phase], delegations: [] });
  expect(f.reasons()).toEqual([]);
  phase.status = "done"; phase.completedAt = 1; expect(f.reasons()).toEqual([]);
});

it.each(["queued", "paused", "running", "review"])("manual preserves unfinished %s task/owner/review/report responsibility while automatic blocks", status => {
  const f = fixture();
  const task = { id: "task", code: "T251", executionMode: "phases", ownerId: "worker", phases: [{ id: "phase", status, assigneeId: "worker", acceptanceManagerId: "worker" }], delegations: [{ phaseId: "phase", managerId: "worker", workerId: "subordinate", state: "review" }] };
  f.deps.todos.rows.set("task", task); const before = structuredClone(task);
  expect(f.reasons(undefined, "manual")).toEqual([]);
  expect(f.reasons()).toEqual(["Current task responsibility in T251"]);
  expect(f.reasons(undefined, "message")).toEqual(["Current task responsibility in T251"]);
  expect(f.reasons(undefined, "task")).toEqual(status === "paused" ? [] : ["Current task responsibility in T251"]);
  expect(task).toEqual(before);
  f.deps.delivery.data.messages.report = { recipient: "worker", state: "pending" };
  expect(f.reasons(undefined, "manual")).toContain("An inbox message or task report is pending or unconfirmed");
});

it.each(["queued", "sending", "uncertain"])("keeps native %s originals on their original mapping for manual and batch refresh", state => {
 const f = fixture(); Object.assign(f.deps.delivery, { hasNativeInput: () => true });
 f.deps.delivery.data.batches.native = { recipient: "worker", state };
 expect(f.reasons(undefined, "manual").join(";")).toContain("belongs to this conversation");
 expect(f.reasons(undefined, "message").join(";")).toContain("belongs to this conversation");
});

it("allows employee-owned terminals and schedules through maintenance without waiving native input protection", () => {
  const f = fixture();
  f.deps.workspace.starts.set("worker", true);
  f.deps.schedules.data.tasks.push({ threadId: "worker", enabled: true, nextRunAt: 100, runs: [{ status: "running" }] });
  expect(f.reasons({ refreshPolicy: { keepTerminal: true, continueScheduled: true } }, "manual")).toEqual([]);
  expect(f.reasons(undefined, "manual")).toHaveLength(3);
  expect(f.reasons({ refreshPolicy: { keepTerminal: true } }, "manual")).toHaveLength(2);
  expect(f.reasons({ refreshPolicy: { continueScheduled: true } }, "manual")).toEqual(["A workspace terminal is starting or active"]);
  Object.assign(f.deps.delivery, { hasNativeInput: () => true });
  expect(f.reasons({ refreshPolicy: { keepTerminal: true, continueScheduled: true } }, "manual").join(";")).toContain("belongs to this conversation");
});

it("ignoreUncertainDeliveries skips stale uncertain receipts while still blocking live sending deliveries", () => {
  const f = fixture();
  Object.assign(f.deps.delivery, {
    hasNativeInput: () => true,
    isSending: () => false,
  });
  f.deps.delivery.data.messages.stale = { recipient: "worker", state: "uncertain" };
  f.deps.delivery.data.batches.stale = { recipient: "worker", state: "uncertain" };

  // Without ignoreUncertainDeliveries, all three uncertain gates block.
  expect(f.reasons(undefined, "manual")).toHaveLength(3);
  // With ignoreUncertainDeliveries, stale uncertain entries do not block.
  expect(f.reasons({ refreshPolicy: { ignoreUncertainDeliveries: true } }, "manual")).toEqual([]);

  // Live sending still blocks even when ignoreUncertainDeliveries is true.
  Object.assign(f.deps.delivery, { isSending: () => true });
  f.deps.delivery.data.batches.live = { recipient: "worker", state: "sending" };
  f.deps.delivery.data.messages.live = { recipient: "worker", state: "sending" };
  const liveReasons = f.reasons({ refreshPolicy: { ignoreUncertainDeliveries: true } }, "manual");
  expect(liveReasons.join(";")).toContain("belongs to this conversation");
  expect(liveReasons.join(";")).toContain("inbox message or task report");
  expect(liveReasons.join(";")).toContain("native delivery receipt is unconfirmed");
});

it("computes highContextThreshold with safe bounds and defaults to 150,000", () => {
  expect(DEFAULT_HIGH_CONTEXT_TOKENS).toBe(150_000);
  expect(highContextThreshold({})).toBe(150_000);
  expect(highContextThreshold({ OFFICE_HIGH_CONTEXT_TOKENS: "" })).toBe(150_000);
  expect(highContextThreshold({ OFFICE_HIGH_CONTEXT_TOKENS: "abc" })).toBe(150_000);
  expect(highContextThreshold({ OFFICE_HIGH_CONTEXT_TOKENS: "0" })).toBe(150_000);
  expect(highContextThreshold({ OFFICE_HIGH_CONTEXT_TOKENS: "-500" })).toBe(150_000);
  expect(highContextThreshold({ OFFICE_HIGH_CONTEXT_TOKENS: "200000" })).toBe(200_000);
  expect(highContextThreshold({ OFFICE_HIGH_CONTEXT_TOKENS: "500" })).toBe(10_000);
  expect(highContextThreshold({ OFFICE_HIGH_CONTEXT_TOKENS: "99999999" })).toBe(10_000_000);
});

it("computes totalContextTokens uniformly for Codex and Antigravity without double-counting", () => {
  // Codex: cachedInputTokens is a subset of inputTokens — must NOT double-count, and ignores cumulative total.
  expect(computeTotalContextTokens({
    last: { inputTokens: 185_000, cachedInputTokens: 140_000, outputTokens: 500, totalTokens: 185_500 },
    total: { inputTokens: 900_000, outputTokens: 10_000 },
    modelContextWindow: 272_000,
  })).toBe(185_000);

  // Antigravity normalized usage_update shape: last.inputTokens is already total context occupancy.
  expect(computeTotalContextTokens({
    last: { inputTokens: 210_000, outputTokens: 150 },
    modelContextWindow: 1_048_576,
  })).toBe(210_000);

  // Anthropic-style additive cache_read_tokens + cache_creation_input_tokens.
  expect(computeTotalContextTokens({
    last: { input_tokens: 12_000, cache_read_tokens: 148_000, cache_creation_input_tokens: 5_000 },
  })).toBe(165_000);

  // Raw ACP usage_update shape.
  expect(computeTotalContextTokens({ used: 152_000, size: 1_048_576 })).toBe(152_000);

  // Cumulative-only object without `last` returns null.
  expect(computeTotalContextTokens({ total: { inputTokens: 500_000 } })).toBeNull();
  expect(computeTotalContextTokens(null)).toBeNull();

  // Threshold evaluation.
  expect(contextUsageSummary({ last: { inputTokens: 149_999 } }, {})).toEqual({
    totalContextTokens: 149_999,
    highContextThreshold: 150_000,
    highContext: false,
  });
  expect(contextUsageSummary({ last: { inputTokens: 150_000 } }, {})).toEqual({
    totalContextTokens: 150_000,
    highContextThreshold: 150_000,
    highContext: true,
  });
  expect(contextUsageSummary({ last: { inputTokens: 120_000 } }, { OFFICE_HIGH_CONTEXT_TOKENS: "100000" })).toEqual({
    totalContextTokens: 120_000,
    highContextThreshold: 100_000,
    highContext: true,
  });
});

it("checks other active phases of the same phase-mode task on task-mode admission", () => {
  const f = fixture();
  const source = { id: "source-p2", hash: "hash-p2", taskId: "task-1", phaseId: "phase-2", recipient: "worker", state: "pending" };
  f.deps.delivery.sources = () => [source];
  const task = {
    id: "task-1",
    code: "T518",
    executionMode: "phases",
    ownerId: "head",
    phases: [
      { id: "phase-1", status: "running", assigneeId: "worker" },
      { id: "phase-2", status: "queued", assigneeId: "worker" },
    ],
    delegations: [
      { id: "h1", phaseId: "phase-1", managerId: "head", workerId: "worker", state: "working" },
      { id: "h2", phaseId: "phase-2", managerId: "head", workerId: "worker", state: "working" },
    ],
  };
  f.deps.todos.rows.set("task-1", task);
  const trigger = {
    requestId: source.id,
    sourceHash: source.hash,
    taskAdmission: { taskId: "task-1", phaseId: "phase-2", valid: () => true },
  };
  // Phase 1 is still running -> blocks phase-2 auto-refresh.
  expect(f.reasons(trigger, "task")).toContain("Current task responsibility in T518");

  // Once Phase 1 is done -> phase-2 admission is clear.
  task.phases[0].status = "done";
  task.delegations[0].state = "accepted";
  expect(f.reasons(trigger, "task")).toEqual([]);
});
