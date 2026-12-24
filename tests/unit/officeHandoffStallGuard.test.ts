// @vitest-environment node
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { createHandoffStallGuard } = require("../../server/office-handoff-stall-guard");

function makeFixture(overrides: Record<string, unknown> = {}) {
  const sessions = new Map<string, { id: string; name: string; archived?: boolean }>([
    ["mgr-1", { id: "mgr-1", name: "Theo" }],
    ["wrk-1", { id: "wrk-1", name: "Derek" }],
    ["wrk-2", { id: "wrk-2", name: "SubWorker" }],
  ]);

  const rows = new Map<string, Record<string, unknown>>([
    ["task-1", {
      id: "task-1",
      code: "T1526",
      title: "Fix stall",
      status: "running",
      archived: false,
      phases: [{ id: "phase-1", title: "Implement", status: "running", assigneeId: "wrk-1" }],
      delegations: [{
        id: "handoff-1",
        phaseId: "phase-1",
        managerId: "mgr-1",
        workerId: "wrk-1",
        state: "working",
      }],
    }],
  ]);

  const runtimeState: Record<string, Record<string, unknown>> = {
    "wrk-1": { activeTurnId: null, busy: false, starting: false, retrying: false, stopped: false, turnStatus: "completed" },
    "mgr-1": { activeTurnId: null, busy: false, starting: false, retrying: false, stopped: false, turnStatus: "completed" },
  };

  const store = {
    get: (id: string) => {
      const row = sessions.get(id);
      if (!row) throw new Error("missing session");
      return row;
    },
    pendingQuestions: vi.fn<(id: string) => Array<Record<string, unknown>>>(() => []),
  };

  const todos = { rows };
  const delivery = {
    enqueue: vi.fn<(input: Record<string, unknown>) => Record<string, unknown>>(() => ({
      deliveryId: "d-1",
      status: "saved",
      deliveryState: "pending",
    })),
    pending: vi.fn<(id: string) => Array<Record<string, unknown>>>(() => []),
    inflight: new Set<string>(),
  };
  const runtime = {
    state: vi.fn((id: string) => runtimeState[id] || {}),
    capabilities: vi.fn(() => ({ queue: true })),
  };
  const controls = {
    approvalCount: vi.fn(() => 0),
    questions: vi.fn<(id: string) => Array<{ id: string; submitted: boolean }>>(() => []),
  };
  const schedules = {
    pendingThreadIds: vi.fn(() => new Set<string>()),
    data: { tasks: [] as Array<Record<string, unknown>> },
  };

  const guard = createHandoffStallGuard({
    store,
    todos,
    delivery,
    runtime,
    controls,
    schedules,
    failedDelayMs: 50,
    completedDelayMs: 100,
    ...overrides,
  });

  return { guard, sessions, rows, runtimeState, store, todos, delivery, runtime, controls, schedules };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("office-handoff-stall-guard", () => {
  it("Signal 1: alerts manager immediately on turnEnded after todo.submit, todo.pause, session.escalate, or active tool scope MCP failure", () => {
    for (const failure of [
      { method: "todo.submit", message: "revision conflict" },
      { method: "todo.pause", message: "cannot pause" },
      { method: "session.escalate", message: "invalid manager" },
      { method: "todo.organization", message: 'This request is outside the active Office tool scope (actorId mismatch: got "bad", expected "wrk-1")' },
    ]) {
      const { guard, delivery } = makeFixture();
      expect(guard.recordMcpFailure("wrk-1", "turn-1", failure)).toBe(true);

      const res = guard.onTurnEnded({ threadId: "wrk-1", turnId: "turn-1", status: "completed" });
      expect(res).toMatchObject({ status: "alerted", signal: "immediate_mcp_failure", alertedCount: 1 });
      expect(delivery.enqueue).toHaveBeenCalledTimes(1);

      const call = delivery.enqueue.mock.calls[0]?.[0] as { recipient: string; message: string };
      expect(call).toBeDefined();
      expect(call.recipient).toBe("mgr-1");
      expect(call.message).toContain("T1526");
      expect(call.message).toContain("task-1");
      expect(call.message).toContain("phase-1");
      expect(call.message).toContain("handoff-1");
      expect(call.message).toContain("Derek (wrk-1)");
      expect(call.message).toContain("completed");
      expect(call.message).toContain(failure.method);
      guard.close();
    }
  });

  it("Signal 1: clears recorded failure on handoff resolution or new turnDispatched, and ignores non-Signal-1 failures", () => {
    vi.useFakeTimers();
    const { guard, delivery } = makeFixture();

    // Non-Signal-1 failure falls back to Signal 2 watchdog instead of immediate alert
    expect(guard.recordMcpFailure("wrk-1", "turn-1", { method: "todo.get", message: "Task not found" })).toBe(false);
    const res1 = guard.onTurnEnded({ threadId: "wrk-1", turnId: "turn-1", status: "completed" });
    expect(res1).toMatchObject({ status: "scheduled", signal: "idle_watchdog", delayMs: 100 });
    expect(delivery.enqueue).not.toHaveBeenCalled();

    // Cleared on turnDispatched
    guard.onTurnDispatched("wrk-1");
    expect(guard.recordMcpFailure("wrk-1", "turn-2", { method: "todo.submit", message: "failed" })).toBe(true);
    guard.onTurnDispatched("wrk-1");
    const res2 = guard.onTurnEnded({ threadId: "wrk-1", turnId: "turn-2", status: "completed" });
    expect(res2).toMatchObject({ status: "scheduled", signal: "idle_watchdog" });
    expect(delivery.enqueue).not.toHaveBeenCalled();

    // Cleared on onHandoffResolved (e.g. successful submit/pause/escalate)
    expect(guard.recordMcpFailure("wrk-1", "turn-3", { method: "todo.submit", message: "failed" })).toBe(true);
    guard.onHandoffResolved("wrk-1");
    const res3 = guard.onTurnEnded({ threadId: "wrk-1", turnId: "turn-3", status: "completed" });
    expect(res3).toMatchObject({ status: "scheduled", signal: "idle_watchdog" });
    expect(delivery.enqueue).not.toHaveBeenCalled();

    guard.close();
  });

  it("Signal 2: schedules shorter watchdog for failed/interrupted turns and longer for completed turns, firing when still idle and working", () => {
    vi.useFakeTimers();
    const { guard, delivery } = makeFixture({ failedDelayMs: 5000, completedDelayMs: 10000 });

    const failedRes = guard.onTurnEnded({ threadId: "wrk-1", turnId: "turn-fail", status: "failed" });
    expect(failedRes).toMatchObject({ status: "scheduled", delayMs: 5000 });

    vi.advanceTimersByTime(4999);
    expect(delivery.enqueue).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(delivery.enqueue).toHaveBeenCalledTimes(1);
    const watchdogCall = delivery.enqueue.mock.calls[0]?.[0] as { context: { stallGuard: Record<string, unknown> } };
    expect(watchdogCall.context.stallGuard).toMatchObject({
      signal: "idle_watchdog",
      taskId: "task-1",
      phaseId: "phase-1",
      handoffId: "handoff-1",
      workerId: "wrk-1",
      turnId: "turn-fail",
      turnStatus: "failed",
    });

    // Completed turn uses completedDelayMs
    const completedRes = guard.onTurnEnded({ threadId: "wrk-1", turnId: "turn-ok", status: "completed" });
    expect(completedRes).toMatchObject({ status: "scheduled", delayMs: 10000 });
    vi.advanceTimersByTime(9999);
    expect(delivery.enqueue).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(delivery.enqueue).toHaveBeenCalledTimes(2);

    guard.close();
  });

  it("Signal 2: cancels watchdog on turnDispatched, onHandoffResolved, handoff state change, or close", () => {
    vi.useFakeTimers();

    // Cancelled by turnDispatched
    {
      const { guard, delivery } = makeFixture({ completedDelayMs: 1000 });
      guard.onTurnEnded({ threadId: "wrk-1", turnId: "t1", status: "completed" });
      guard.onTurnDispatched("wrk-1");
      vi.advanceTimersByTime(2000);
      expect(delivery.enqueue).not.toHaveBeenCalled();
      guard.close();
    }

    // Cancelled by onHandoffResolved (submit/pause/escalate/recall/review/complete)
    {
      const { guard, delivery } = makeFixture({ completedDelayMs: 1000 });
      guard.onTurnEnded({ threadId: "wrk-1", turnId: "t2", status: "completed" });
      guard.onHandoffResolved("wrk-1");
      vi.advanceTimersByTime(2000);
      expect(delivery.enqueue).not.toHaveBeenCalled();
      guard.close();
    }

    // Handoff resolved out-of-band before timer fires (state changed to review)
    {
      const { guard, delivery, rows } = makeFixture({ completedDelayMs: 1000 });
      guard.onTurnEnded({ threadId: "wrk-1", turnId: "t3", status: "completed" });
      (rows.get("task-1")!.delegations as Array<Record<string, unknown>>)[0].state = "review";
      vi.advanceTimersByTime(2000);
      expect(delivery.enqueue).not.toHaveBeenCalled();
      guard.close();
    }

    // Cancelled by close()
    {
      const { guard, delivery } = makeFixture({ completedDelayMs: 1000 });
      guard.onTurnEnded({ threadId: "wrk-1", turnId: "t4", status: "completed" });
      guard.close();
      vi.advanceTimersByTime(2000);
      expect(delivery.enqueue).not.toHaveBeenCalled();
    }
  });

  it("suppresses alerts at schedule and fire time for busy/retry, approvals/questions, queued inbox, outgoing delegations, and pending schedules", () => {
    vi.useFakeTimers();

    const cases: Array<{ name: string; mutate: (f: ReturnType<typeof makeFixture>) => void }> = [
      { name: "active turn", mutate: f => { f.runtimeState["wrk-1"].activeTurnId = "turn-live"; } },
      { name: "busy", mutate: f => { f.runtimeState["wrk-1"].busy = true; } },
      { name: "starting", mutate: f => { f.runtimeState["wrk-1"].starting = true; } },
      { name: "retrying", mutate: f => { f.runtimeState["wrk-1"].retrying = true; } },
      { name: "pending approval", mutate: f => { f.controls.approvalCount.mockReturnValue(1); } },
      { name: "pending question (store)", mutate: f => { f.store.pendingQuestions.mockReturnValue([{ id: "q1" }]); } },
      { name: "pending question (controls)", mutate: f => { f.controls.questions.mockReturnValue([{ id: "q1", submitted: false }]); } },
      { name: "queued inbox delivery", mutate: f => { f.delivery.pending.mockReturnValue([{ id: "msg-1" }]); } },
      { name: "inflight inbox delivery", mutate: f => { f.delivery.inflight.add("wrk-1"); } },
      {
        name: "open outgoing delegation (working)",
        mutate: f => {
          f.rows.set("task-2", {
            id: "task-2",
            code: "T1530",
            status: "running",
            archived: false,
            phases: [{ id: "p2", status: "running" }],
            delegations: [{ id: "h2", phaseId: "p2", managerId: "wrk-1", workerId: "wrk-2", state: "working" }],
          });
        },
      },
      {
        name: "open outgoing delegation (review)",
        mutate: f => {
          f.rows.set("task-2", {
            id: "task-2",
            code: "T1530",
            status: "running",
            archived: false,
            phases: [{ id: "p2", status: "running" }],
            delegations: [{ id: "h2", phaseId: "p2", managerId: "wrk-1", workerId: "wrk-2", state: "review" }],
          });
        },
      },
      { name: "pending schedule", mutate: f => { f.schedules.pendingThreadIds.mockReturnValue(new Set(["wrk-1"])); } },
    ];

    for (const tc of cases) {
      // Suppressed at schedule time
      const f1 = makeFixture({ completedDelayMs: 500 });
      tc.mutate(f1);
      const res1 = f1.guard.onTurnEnded({ threadId: "wrk-1", turnId: "t-sched", status: "completed" });
      expect(res1.status, `schedule suppression for ${tc.name}`).toBe("suppressed");
      vi.advanceTimersByTime(1000);
      expect(f1.delivery.enqueue, `schedule suppression enqueue for ${tc.name}`).not.toHaveBeenCalled();
      f1.guard.close();

      // Suppressed at fire time (becomes busy/queued/etc. after scheduling)
      const f2 = makeFixture({ completedDelayMs: 500 });
      const res2 = f2.guard.onTurnEnded({ threadId: "wrk-1", turnId: "t-fire", status: "completed" });
      expect(res2.status, `fire setup for ${tc.name}`).toBe("scheduled");
      tc.mutate(f2);
      vi.advanceTimersByTime(1000);
      expect(f2.delivery.enqueue, `fire suppression enqueue for ${tc.name}`).not.toHaveBeenCalled();
      f2.guard.close();
    }
  });

  it("deduplicates alerts per (taskId, phaseId, handoffId, turnId)", () => {
    const { guard, delivery } = makeFixture();
    guard.recordMcpFailure("wrk-1", "turn-dup", { method: "todo.submit", message: "boom" });
    const first = guard.onTurnEnded({ threadId: "wrk-1", turnId: "turn-dup", status: "completed" });
    expect(first).toMatchObject({ status: "alerted", alertedCount: 1 });

    guard.recordMcpFailure("wrk-1", "turn-dup", { method: "todo.submit", message: "boom" });
    const second = guard.onTurnEnded({ threadId: "wrk-1", turnId: "turn-dup", status: "completed" });
    expect(second).toMatchObject({ status: "deduped", alertedCount: 0 });
    expect(delivery.enqueue).toHaveBeenCalledTimes(1);

    // Different turnId can alert again
    guard.recordMcpFailure("wrk-1", "turn-next", { method: "todo.submit", message: "boom 2" });
    const third = guard.onTurnEnded({ threadId: "wrk-1", turnId: "turn-next", status: "completed" });
    expect(third).toMatchObject({ status: "alerted", alertedCount: 1 });
    expect(delivery.enqueue).toHaveBeenCalledTimes(2);

    guard.close();
  });
});
