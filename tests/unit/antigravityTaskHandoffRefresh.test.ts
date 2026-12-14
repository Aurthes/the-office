import React from "react";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExistingSessionPanel } from "@/features/office/components/ExistingSessionPanel";

const require = createRequire(import.meta.url);
const { createTaskHandoffRefresh, alreadyHandled } = require("../../server/codex-task-handoff-refresh");
const { OfficeDelivery, hash } = require("../../server/office-delivery");
const { OfficeDelegation } = require("../../server/office-delegation");
const { CodexSessionRefresh } = require("../../server/codex-session-refresh");
const { OfficeGuidedRefresh } = require("../../server/office-guided-refresh");
const { refreshFacts } = require("../../server/codex-session-refresh-facts");

const dirs: string[] = [];
afterEach(() => {
  cleanup();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

type TaskRecord = {
  id: string;
  code: string;
  executionMode?: string;
  ownerId?: string;
  assigneeId?: string;
  activity?: { agentId: string } | null;
  phases: Array<{
    id: string;
    assigneeId?: string;
    lastStartedAt?: number | null;
    elapsedMs?: number;
    activity?: { agentId: string } | null;
  }>;
  delegations: Array<{
    id: string;
    phaseId: string;
    managerId: string;
    workerId: string;
    state: string;
    createdAt?: number;
    delivery?: { state: string };
  }>;
};

function makeFixture({
  taskOverrides = {},
  extraTasks = [] as TaskRecord[],
  rowOverrides = {},
  blockersImpl = async () => [] as string[],
  refreshImpl = async () => ({ status: "completed" }) as Record<string, unknown>,
  assertInputBoundaryImpl = () => {},
  contextUsage = { totalContextTokens: 40_000 as number | null, highContextThreshold: 150_000, highContext: false },
  guidedRefresh = undefined as { request: ReturnType<typeof vi.fn> } | undefined,
} = {}) {
  const workerId = "worker-1";
  const task: TaskRecord = {
    id: "task-1",
    code: "T1",
    executionMode: "phases",
    ownerId: "head-1",
    phases: [{ id: "phase-1", assigneeId: workerId, elapsedMs: 0, lastStartedAt: null }],
    delegations: [{
      id: "handoff-1",
      phaseId: "phase-1",
      managerId: "head-1",
      workerId,
      state: "working",
      createdAt: 1000,
      delivery: { state: "pending" },
    }],
    ...taskOverrides,
  };
  const rows = new Map<string, TaskRecord>([[task.id, task], ...extraTasks.map(t => [t.id, t] as [string, TaskRecord])]);
  const sessionRow: Record<string, unknown> = {
    id: workerId,
    conversationVersion: 3,
    refreshOperations: {},
    ...rowOverrides,
  };
  const store = { get: vi.fn(() => sessionRow) };
  const todos = {
    rows,
    raw: vi.fn((id: string) => {
      const found = rows.get(id);
      if (!found) throw new Error("missing task " + id);
      return found;
    }),
  };
  const delivery = { refreshPreparing: new Map<string, string>() };
  const waiting = vi.fn();
  const refresh = {
    inputBoundary: vi.fn(() => ({ version: 3, stop: 0, generation: 1 })),
    assertInputBoundary: vi.fn(assertInputBoundaryImpl),
    blockers: vi.fn(blockersImpl),
    contextUsage: vi.fn(() => contextUsage),
    settleTrigger: vi.fn(),
    states: { read: vi.fn(() => ({ revision: 7, sections: { focus: "", decisions: "", followUp: "", links: "" } })) },
    refresh: vi.fn(refreshImpl),
    put: vi.fn((row: Record<string, unknown>, op: Record<string, unknown>) => {
      const ops = (row.refreshOperations as Record<string, unknown>) || {};
      ops[String(op.id)] = op;
      row.refreshOperations = ops;
      return op;
    }),
    now: () => 5000,
  };
  const source = {
    id: "deliv-1",
    recipient: workerId,
    taskId: task.id,
    phaseId: "phase-1",
    handoffId: "handoff-1",
    hash: "hash-1",
    state: "pending",
    message: "Please implement Track 3",
    context: { role: "worker", returnedForChanges: false },
  };
  const handoffRefresh = createTaskHandoffRefresh({ store, todos, refresh, guidedRefresh, delivery, waiting });
  return { workerId, task, sessionRow, store, todos, delivery, waiting, refresh, guidedRefresh, source, handoffRefresh };
}

describe("codex-task-handoff-refresh", () => {
  it("refreshes cleanly on a genuinely new idle worker delegation with refreshPreparing and refreshPolicy", async () => {
    let preparingDuringBlockers: string | undefined;
    let preparingDuringRefresh: string | undefined;
    const f = makeFixture({
      blockersImpl: async () => {
        preparingDuringBlockers = f.delivery.refreshPreparing.get(f.workerId);
        return [];
      },
      refreshImpl: async () => {
        preparingDuringRefresh = f.delivery.refreshPreparing.get(f.workerId);
        return { status: "completed", conversationVersion: 4 };
      },
    });

    const proceed = await f.handoffRefresh.delivery(f.workerId, f.source, f.source.message, () => f.source);
    expect(proceed).toBe(true);
    expect(preparingDuringBlockers).toBe("deliv-1");
    expect(preparingDuringRefresh).toBe("deliv-1");
    expect(f.delivery.refreshPreparing.size).toBe(0);

    expect(f.refresh.blockers).toHaveBeenCalledWith(
      f.workerId,
      expect.objectContaining({
        requestId: "deliv-1",
        sourceHash: "hash-1",
        refreshPolicy: { keepTerminal: true, continueScheduled: true },
      }),
      true,
      "task",
    );
    expect(f.refresh.refresh).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: f.workerId,
        mode: "task",
        taskId: "task-1",
        expectedVersion: 3,
        stateRevision: 7,
        triggerRequestId: "deliv-1",
        triggerHash: "hash-1",
      }),
      expect.objectContaining({ taskId: "task-1", phaseId: "phase-1", handoffId: "handoff-1" }),
    );
    expect(f.waiting).not.toHaveBeenCalled();
  });

  it("skips refresh for non-task messages, manager/review roles, returnedForChanges, already-admitted, already-handled, or competing pending delegations", async () => {
    const nonTask = makeFixture();
    expect(await nonTask.handoffRefresh.delivery(nonTask.workerId, { ...nonTask.source, taskId: undefined }, "hi", () => nonTask.source)).toBe(true);
    expect(nonTask.refresh.blockers).not.toHaveBeenCalled();

    const managerRole = makeFixture();
    expect(await managerRole.handoffRefresh.delivery(managerRole.workerId, { ...managerRole.source, context: { role: "manager" } }, "report", () => managerRole.source)).toBe(true);
    expect(managerRole.refresh.blockers).not.toHaveBeenCalled();

    const returned = makeFixture();
    expect(await returned.handoffRefresh.delivery(returned.workerId, { ...returned.source, context: { role: "worker", returnedForChanges: true } }, "fix", () => returned.source)).toBe(true);
    expect(returned.refresh.blockers).not.toHaveBeenCalled();

    const admitted = makeFixture({ rowOverrides: { lastTaskAdmission: { taskId: "task-1", operationId: "op-old" } } });
    expect(await admitted.handoffRefresh.delivery(admitted.workerId, admitted.source, "msg", () => admitted.source)).toBe(true);
    expect(admitted.refresh.blockers).not.toHaveBeenCalled();

    const handled = makeFixture({
      taskOverrides: {
        delegations: [
          { id: "handoff-prev", phaseId: "phase-1", managerId: "head-1", workerId: "worker-1", state: "recalled", delivery: { state: "sent" } },
          { id: "handoff-1", phaseId: "phase-1", managerId: "head-1", workerId: "worker-1", state: "working", delivery: { state: "pending" } },
        ],
      },
    });
    expect(alreadyHandled(handled.task, "worker-1", "handoff-1")).toBe(true);
    expect(await handled.handoffRefresh.delivery(handled.workerId, handled.source, "msg", () => handled.source)).toBe(true);
    expect(handled.refresh.blockers).not.toHaveBeenCalled();

    const competing = makeFixture({
      extraTasks: [{
        id: "task-2",
        code: "T2",
        executionMode: "phases",
        phases: [{ id: "phase-2", assigneeId: "worker-1" }],
        delegations: [{ id: "handoff-2", phaseId: "phase-2", managerId: "head-1", workerId: "worker-1", state: "working", delivery: { state: "pending" } }],
      }],
    });
    expect(await competing.handoffRefresh.delivery(competing.workerId, competing.source, "msg", () => competing.source)).toBe(true);
    expect(competing.refresh.blockers).not.toHaveBeenCalled();
  });

  it("defers on transient-only blockers and skips without stranding on any non-transient blocker", async () => {
    const transient = makeFixture({
      blockersImpl: async () => [
        "Current execution is active or unconfirmed",
        "A send, retry, edit or native startup is in flight",
      ],
    });
    expect(await transient.handoffRefresh.delivery(transient.workerId, transient.source, "msg", () => transient.source)).toBe(false);
    expect(transient.waiting).toHaveBeenCalledWith(
      transient.workerId,
      transient.source,
      expect.objectContaining({ status: "deferred" }),
    );
    expect(transient.refresh.refresh).not.toHaveBeenCalled();
    expect(transient.delivery.refreshPreparing.size).toBe(0);

    const mixed = makeFixture({
      blockersImpl: async () => [
        "Current execution is active or unconfirmed",
        "Current task responsibility in T99",
      ],
    });
    expect(await mixed.handoffRefresh.delivery(mixed.workerId, mixed.source, "msg", () => mixed.source)).toBe(true);
    expect(mixed.waiting).not.toHaveBeenCalled();
    expect(mixed.refresh.refresh).not.toHaveBeenCalled();

    const voiceBlocked = makeFixture({
      blockersImpl: async () => ["A voice call is starting or active"],
    });
    expect(await voiceBlocked.handoffRefresh.delivery(voiceBlocked.workerId, voiceBlocked.source, "msg", () => voiceBlocked.source)).toBe(true);
    expect(voiceBlocked.refresh.refresh).not.toHaveBeenCalled();
  });

  it("handles refresh outcomes accurately without stranding usable conversations or leaking cancelled triggers", async () => {
    const failedUsable = makeFixture({
      refreshImpl: async () => ({ status: "failed", reason: "RPC failed", oldConversationUsable: true }),
    });
    expect(await failedUsable.handoffRefresh.delivery(failedUsable.workerId, failedUsable.source, "msg", () => failedUsable.source)).toBe(true);
    expect(failedUsable.waiting).toHaveBeenCalledOnce();

    const uncertainUnusable = makeFixture({
      refreshImpl: async () => ({ status: "uncertain", reason: "ambiguous", oldConversationUsable: false }),
    });
    expect(await uncertainUnusable.handoffRefresh.delivery(uncertainUnusable.workerId, uncertainUnusable.source, "msg", () => uncertainUnusable.source)).toBe(false);
    expect(uncertainUnusable.waiting).toHaveBeenCalledOnce();

    const blockedNonTransient = makeFixture({
      refreshImpl: async () => ({ status: "blocked", reasons: ["Native backend is not ready"], oldConversationUsable: true }),
    });
    expect(await blockedNonTransient.handoffRefresh.delivery(blockedNonTransient.workerId, blockedNonTransient.source, "msg", () => blockedNonTransient.source)).toBe(true);

    const cancelled = makeFixture({
      assertInputBoundaryImpl: () => {
        throw Object.assign(new Error("Stop cancelled"), { code: "SESSION_REFRESH_CANCELLED" });
      },
    });
    expect(await cancelled.handoffRefresh.delivery(cancelled.workerId, cancelled.source, "msg", () => cancelled.source)).toBe(false);
    expect(cancelled.refresh.put).toHaveBeenCalledWith(cancelled.sessionRow, expect.objectContaining({ status: "failed", triggerCancelled: true }));
    expect(cancelled.waiting).toHaveBeenCalledOnce();
  });

  it("auto-triggers guided refresh on high-context (>=150k) idle phase handoff even for an already-handled task, skips below threshold, and NEVER auto-refreshes ordinary user chat", async () => {
    const phase2TaskOverrides: Partial<TaskRecord> = {
      phases: [
        { id: "phase-1", assigneeId: "worker-1", elapsedMs: 5000, lastStartedAt: 500 },
        { id: "phase-2", assigneeId: "worker-1", elapsedMs: 0, lastStartedAt: null },
      ],
      delegations: [
        { id: "handoff-prev", phaseId: "phase-1", managerId: "head-1", workerId: "worker-1", state: "accepted", createdAt: 500, delivery: { state: "sent" } },
        { id: "handoff-2", phaseId: "phase-2", managerId: "head-1", workerId: "worker-1", state: "working", createdAt: 2000, delivery: { state: "pending" } },
      ],
    };

    // (a) Below 150k on new phase of existing task -> skips refresh.
    const lowGuided = { request: vi.fn(async () => ({ status: "completed" })) };
    const low = makeFixture({
      taskOverrides: phase2TaskOverrides,
      rowOverrides: { lastTaskAdmission: { taskId: "task-1", operationId: "op-phase-1" } },
      contextUsage: { totalContextTokens: 149_999, highContextThreshold: 150_000, highContext: false },
      guidedRefresh: lowGuided,
    });
    const phase2Source = { ...low.source, id: "deliv-phase-2", phaseId: "phase-2", handoffId: "handoff-2" };
    expect(await low.handoffRefresh.delivery(low.workerId, phase2Source, "Start phase 2", () => phase2Source)).toBe(true);
    expect(low.refresh.blockers).not.toHaveBeenCalled();
    expect(lowGuided.request).not.toHaveBeenCalled();

    // (b) At >= 150k on new phase of existing task -> triggers guided refresh (save Agent State + refresh, skipInjection, allowBusy:false).
    const highGuided = { request: vi.fn(async () => ({ status: "completed", conversationVersion: 4 })) };
    const high = makeFixture({
      taskOverrides: phase2TaskOverrides,
      rowOverrides: { lastTaskAdmission: { taskId: "task-1", operationId: "op-phase-1" } },
      contextUsage: { totalContextTokens: 185_000, highContextThreshold: 150_000, highContext: true },
      guidedRefresh: highGuided,
    });
    expect(await high.handoffRefresh.delivery(high.workerId, phase2Source, "Start phase 2", () => phase2Source)).toBe(true);
    expect(highGuided.request).toHaveBeenCalledWith(expect.objectContaining({
      threadId: high.workerId,
      skipInjection: true,
      allowBusy: false,
      triggerRequestId: "deliv-phase-2",
      taskId: "task-1",
      triggerReason: "high_context_handoff",
    }));
    expect(high.refresh.refresh).not.toHaveBeenCalled();

    // (c) At >= 150k on ordinary human chat message (no taskId) -> NEVER auto-refreshes!
    const humanGuided = { request: vi.fn(async () => ({ status: "completed" })) };
    const human = makeFixture({
      contextUsage: { totalContextTokens: 250_000, highContextThreshold: 150_000, highContext: true },
      guidedRefresh: humanGuided,
    });
    const ordinaryHuman = {
      id: "human-msg-1",
      recipient: human.workerId,
      hash: "h-human",
      state: "pending",
      message: "Quick question about the deployment",
      sender: { source: "user", name: "You" },
      context: null,
    };
    expect(await human.handoffRefresh.delivery(human.workerId, ordinaryHuman, ordinaryHuman.message, () => ordinaryHuman)).toBe(true);
    expect(human.refresh.blockers).not.toHaveBeenCalled();
    expect(humanGuided.request).not.toHaveBeenCalled();
    expect(human.refresh.refresh).not.toHaveBeenCalled();
  });

  it("integrates OfficeDelivery + CodexSessionRefresh + OfficeGuidedRefresh end-to-end on a >=150k phase handoff", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "office-hc-handoff-e2e-"));
    dirs.push(directory);
    const workerId = "agy-worker";
    const row: Record<string, unknown> = {
      id: workerId,
      name: "Worker",
      runtimeProvider: "antigravity",
      agyBinding: "binding-v1",
      settings: { accessMode: ":workspace" },
      workspace: "/work",
      conversationVersion: 1,
      historyEpoch: "epoch-0",
      previousConversations: [],
      refreshOperations: {},
      pendingQuestions: [],
      recovery: {},
      lastTaskAdmission: { taskId: "task-1", operationId: "op-phase-1" },
    };
    const saved = { revision: 2, sections: { focus: "Phase 1 done", decisions: "", followUp: "", links: "" } };
    const runtimeState: Record<string, unknown> = {
      activeTurnId: null,
      lastTurnId: "turn-old",
      turnStatus: "completed",
      turnVersion: 1,
      inputStopVersion: 0,
      approvalCount: 0,
      waitingForInput: false,
      retry: null,
      retrying: false,
      busy: false,
      starting: false,
      stopped: false,
      error: null,
      turnKnown: true,
      recovery: { stopped: false },
    };
    let currentUsage: Record<string, unknown> | null = { last: { inputTokens: 190_000, outputTokens: 200 }, modelContextWindow: 1_048_576 };
    const events: string[] = [];
    const adapter = {
      ready: () => true,
      state: () => ({ ...runtimeState }),
      data: () => ({ tokenUsage: currentUsage }),
      turnIds: () => ({ turnIds: ["turn-old"], inProgress: false, bindingKey: row.agyBinding, hasItems: true }),
      cancelRecovery: () => {},
      refreshed: () => {
        runtimeState.lastTurnId = null;
        runtimeState.turnStatus = null;
        runtimeState.turnVersion = Number(runtimeState.turnVersion) + 1;
        currentUsage = null;
      },
    };
    const runtime = {
      forId: () => adapter,
      admissionState: () => ({ stop: runtimeState.inputStopVersion, generation: 1 }),
      send: async (_id: string, text: string, requestId: string) => {
        events.push(`runtime.send:${requestId}`);
        if (requestId.endsWith("-state")) {
          saved.revision += 1;
          saved.sections.focus = "Saved before phase 2 refresh";
        }
        return { status: "submitted", turnId: `turn-${events.length}`, text };
      },
    };
    const task = {
      id: "task-1",
      code: "T518",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [
        { id: "phase-1", status: "done", assigneeId: workerId, elapsedMs: 1000, lastStartedAt: 500 },
        { id: "phase-2", status: "queued", assigneeId: workerId, elapsedMs: 0, lastStartedAt: null },
      ],
      delegations: [
        { id: "handoff-1", phaseId: "phase-1", managerId: "head-1", workerId, state: "accepted", createdAt: 500, delivery: { state: "sent" } },
        { id: "handoff-2", phaseId: "phase-2", managerId: "head-1", workerId, state: "working", createdAt: 2000, delivery: { state: "pending" } },
      ],
    };
    const phase2Source = {
      id: "deliv-phase-2",
      recipient: workerId,
      sender: { source: "agent", id: "head-1", name: "Head" },
      taskId: "task-1",
      phaseId: "phase-2",
      handoffId: "handoff-2",
      message: "Execute phase 2",
      hash: hash("Execute phase 2"),
      createdAt: 2000,
      state: "pending",
      context: { role: "worker", returnedForChanges: false },
    };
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
      pendingQuestions: () => [],
    };
    const todos = { rows: new Map([["task-1", task]]), raw: () => task };
    const delivery = new OfficeDelivery({
      directory,
      sources: () => [phase2Source],
      update: (_member: unknown, nextState: string) => {
        phase2Source.state = nextState;
        task.delegations[1].delivery = { state: nextState };
      },
      send: async (_id: string, message: string) => {
        events.push(`delivery.send:v${row.conversationVersion}:r${saved.revision}:${message}`);
        return { turnId: "turn-phase-2" };
      },
      receipt: async () => null,
    });
    const refresh = new CodexSessionRefresh({
      store,
      native: null,
      controls: null,
      runtime,
      states: { read: () => ({ ...saved, sections: { ...saved.sections } }), context: () => ({ ...saved }) },
      facts: (id: string, trigger: unknown, mode: string) =>
        refreshFacts(
          {
            store,
            controls: {},
            userSends: { unavailable: false, blocked: () => false, pending: () => [] },
            delivery,
            delegation: { inflight: new Map() },
            schedules: { data: { tasks: [] } },
            voice: { active: null },
            workspace: { starts: new Map(), snapshot: () => null },
            todos,
            reservation: { held: false },
            stopping: () => false,
          },
          id,
          trigger,
          mode,
        ),
      context: { taskIds: () => ["task-1"] },
      committed: () => {
        adapter.refreshed();
        events.push(`committed:v${row.conversationVersion}`);
      },
      now: () => 5000,
    });
    new OfficeGuidedRefresh({
      refresh,
      replyContext: { current: () => null },
      account: async () => ({ loggedIn: true }),
      delivery,
      now: () => 5000,
      delay: async () => {},
    });
    // Note: createTaskHandoffRefresh automatically discovers refresh.guided without extra gateway wiring!
    const handoffRefresh = createTaskHandoffRefresh({ store, todos, refresh, delivery });
    delivery.beforeSubmit = (id: string, source: { message: string }, current: () => unknown) =>
      handoffRefresh.delivery(id, source, source.message, current);
    delivery.claimRefreshTrigger = (id: string, orig: string, disp: string) => refresh.claimTrigger(id, orig, disp);
    delivery.settleRefreshTrigger = (id: string, reqId: string) => refresh.settleTrigger(id, reqId);

    await delivery.notify(workerId);

    expect(row.conversationVersion).toBe(2);
    expect(row.agyBinding).not.toBe("binding-v1");
    expect(saved.revision).toBe(3);
    expect(row.refreshNextRequest).toBeNull();
    expect(phase2Source.state).toBe("sent");
    expect(events).toEqual([
      expect.stringMatching(/^runtime\.send:task-.*-state$/),
      "committed:v2",
      "delivery.send:v2:r3:Execute phase 2",
    ]);
  });
});

describe("OfficeDelivery beforeSubmit + taskHandoffRefresh integration", () => {
  it("defers while busy and refreshes before submitting once idle without creating premature batches", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "office-delivery-handoff-"));
    dirs.push(directory);
    const workerId = "worker-1";
    const task: TaskRecord = {
      id: "task-1",
      code: "T1",
      executionMode: "phases",
      ownerId: "head-1",
      phases: [{ id: "phase-1", assigneeId: workerId, elapsedMs: 0, lastStartedAt: null }],
      delegations: [{
        id: "handoff-1",
        phaseId: "phase-1",
        managerId: "head-1",
        workerId,
        state: "working",
        createdAt: 1000,
        delivery: { state: "pending" },
      }],
    };
    const taskSource = {
      id: "deliv-task-1",
      recipient: workerId,
      sender: { source: "agent", id: "head-1", name: "Head" },
      taskId: "task-1",
      phaseId: "phase-1",
      handoffId: "handoff-1",
      message: "Start task 1",
      hash: hash("Start task 1"),
      createdAt: 1000,
      state: "pending",
      context: { role: "worker", returnedForChanges: false },
    };
    const send = vi.fn(async () => ({ turnId: "turn-new-1" }));
    const delivery = new OfficeDelivery({
      directory,
      sources: () => [taskSource],
      update: (_member: unknown, state: string) => {
        taskSource.state = state;
        task.delegations[0].delivery = { state };
      },
      send,
      receipt: async () => null,
    });
    expect(delivery.refreshPreparing).toBeInstanceOf(Map);

    let busy = true;
    const events: string[] = [];
    const sessionRow = { id: workerId, conversationVersion: 2, refreshOperations: {} };
    const refresh = {
      inputBoundary: () => ({ version: 2, stop: 0, generation: 1 }),
      assertInputBoundary: () => {},
      blockers: vi.fn(async () => (busy ? ["Current execution is active or unconfirmed"] : [])),
      states: { read: () => ({ revision: 1 }) },
      refresh: vi.fn(async () => {
        events.push(`refresh:preparing=${delivery.refreshPreparing.get(workerId)}`);
        sessionRow.conversationVersion = 3;
        return { status: "completed", conversationVersion: 3 };
      }),
      put: (_row: unknown, op: unknown) => op,
      now: () => 2000,
    };
    const handoffRefresh = createTaskHandoffRefresh({
      store: { get: () => sessionRow },
      todos: { rows: new Map([["task-1", task]]), raw: () => task },
      refresh,
      delivery,
      waiting: (id: string, source: unknown, result: { reasons?: string[]; reason?: string; status: string }) =>
        delivery.recordWait(id, [source], "task-admission", result.reasons?.length ? result.reasons : [result.reason || result.status]),
    });
    delivery.beforeSubmit = (id: string, source: { message: string }, current: () => unknown) =>
      handoffRefresh.delivery(id, source, source.message, current);

    // 1. Worker is busy: defers without creating a sending batch or calling send.
    await delivery.notify(workerId);
    expect(send).not.toHaveBeenCalled();
    expect(taskSource.state).toBe("pending");
    expect(Object.keys(delivery.data.batches)).toHaveLength(0);
    expect(delivery.waitFor(workerId, taskSource.id)?.gate).toBe("task-admission");

    // 2. Worker turns idle: refreshes first, then dispatches into the fresh conversation.
    busy = false;
    send.mockImplementation(async () => {
      events.push(`send:preparing=${delivery.refreshPreparing.get(workerId) ?? "none"}`);
      return { turnId: "turn-new-1" };
    });
    await delivery.notify(workerId);
    expect(refresh.refresh).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(events).toEqual(["refresh:preparing=deliv-task-1", "send:preparing=none"]);
    expect(taskSource.state).toBe("sent");
    expect(delivery.refreshPreparing.size).toBe(0);
  });
});

describe("On-demand help and ExistingSessionPanel refresh capability", () => {
  it("documents idle new-task automatic refresh alongside explicit manual/batch controls", () => {
    const help = fs.readFileSync(require.resolve("../../server/codex-skills/office-collaboration/SKILL.md"), "utf8");
    expect(help).toContain("Routine delegation needs no manual refresh");
    expect(help).toContain("Ordinary messages keep the current conversation");
    expect(help).toMatch(/idle.*new delegated task.*fresh conversation/i);
    expect(help).toContain("Manual and batch refresh remain available");
  });

  it("shows the Refresh session action when capabilities.refresh is true even if nativeConversationTools is false", async () => {
    const call = vi.fn(async (method: string) => {
      if (method === "session.inspect") {
        return {
          id: "agy-worker",
          name: "AGY Worker",
          workspace: "/repo",
          project: "Office",
          status: "idle",
          runtime: "office",
          runtimeLabel: "Antigravity",
          controlsAvailable: true,
          capabilities: { nativeConversationTools: false, refresh: true, queue: true },
        };
      }
      if (method === "session.history") return { threadId: "agy-worker", messages: [], nextCursor: null };
      return { connected: true, items: [], approvals: [], activeTurnId: null };
    });

    render(React.createElement(ExistingSessionPanel, { client: { call }, threadId: "agy-worker" }));
    expect(await screen.findByRole("button", { name: "Refresh session / Previous conversations" })).toBeInTheDocument();
  });

  it("hides the Refresh session action when both nativeConversationTools and refresh capabilities are false", async () => {
    const call = vi.fn(async (method: string) => {
      if (method === "session.inspect") {
        return {
          id: "limited-worker",
          name: "Limited Worker",
          workspace: "/repo",
          project: "Office",
          status: "idle",
          runtime: "office",
          controlsAvailable: true,
          capabilities: { nativeConversationTools: false, refresh: false, queue: true },
        };
      }
      if (method === "session.history") return { threadId: "limited-worker", messages: [], nextCursor: null };
      return { connected: true, items: [], approvals: [], activeTurnId: null };
    });

    render(React.createElement(ExistingSessionPanel, { client: { call }, threadId: "limited-worker" }));
    await screen.findByRole("heading", { name: "Limited Worker" });
    expect(screen.queryByRole("button", { name: "Refresh session / Previous conversations" })).toBeNull();
  });
});

describe("Multi-phase high-context delegation race & cancelled refresh settlement", () => {
  it("keeps pending delivery hash stable across sibling-phase task revision bumps and delivers with fresh notice.revision", async () => {
    const task: Record<string, unknown> = {
      id: "task-multi",
      code: "T99",
      title: "Multi-phase work",
      status: "running",
      archived: false,
      revision: 45,
      executionMode: "phases",
      ownerId: "head-1",
      phases: [
        { id: "phase-a", title: "Phase A", status: "queued", assigneeId: "worker-a" },
        { id: "phase-b", title: "Phase B", status: "queued", assigneeId: "worker-b" },
      ],
      delegations: [
        {
          id: "handoff-a",
          phaseId: "phase-a",
          managerId: "head-1",
          workerId: "worker-a",
          state: "working",
          instructions: "Do phase A",
          acceptanceCriteria: "Tests pass",
          createdAt: 1000,
          delivery: { requestId: "deliv-a", recipientId: "worker-a", sender: { source: "agent", id: "head-1", name: "Head" }, state: "pending" },
        },
      ],
    };
    const todos = { rows: new Map([[task.id, task]]) };
    const delegation = new OfficeDelegation({ store: {}, todos, company: {}, canSend: async () => true, send: async () => ({}) });

    const before = delegation.deliverySources().find((s: Record<string, unknown>) => s.id === "deliv-a");
    expect(before).toBeTruthy();
    expect(before.context.notice.revision).toBe(45);

    // Simulate delegating a sibling phase on the same task while worker-a's high-context refresh runs.
    task.revision = 46;
    (task.delegations as Array<Record<string, unknown>>).push({
      id: "handoff-b",
      phaseId: "phase-b",
      managerId: "head-1",
      workerId: "worker-b",
      state: "working",
      instructions: "Do phase B",
      acceptanceCriteria: "Tests pass",
      createdAt: 1005,
      delivery: { requestId: "deliv-b", recipientId: "worker-b", sender: { source: "agent", id: "head-1", name: "Head" }, state: "pending" },
    });

    const afterSibling = delegation.deliverySources().find((s: Record<string, unknown>) => s.id === "deliv-a");
    expect(afterSibling.hash).toBe(before.hash);
    expect(afterSibling.context.notice.revision).toBe(46);

    // Genuine change to phase-a's handoff content still changes the hash.
    ((task.delegations as Array<Record<string, unknown>>)[0]).instructions = "Do phase A (updated)";
    const afterEdit = delegation.deliverySources().find((s: Record<string, unknown>) => s.id === "deliv-a");
    expect(afterEdit.hash).not.toBe(before.hash);
    ((task.delegations as Array<Record<string, unknown>>)[0]).instructions = "Do phase A";

    // End-to-end OfficeDelivery.submit() picks up the fresh notice.revision after beforeSubmit completes.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "office-delivery-race-"));
    dirs.push(dir);
    task.revision = 45;
    let deliveredContext: Record<string, unknown> | null = null;
    const delivery = new OfficeDelivery({
      directory: dir,
      sources: () => delegation.deliverySources(),
      update: (member: Record<string, unknown>, state: string) => {
        const entry = (task.delegations as Array<Record<string, unknown>>).find(d => d.id === member.handoffId);
        if (entry) (entry.delivery as Record<string, unknown>).state = state;
      },
      send: async (_recipient: string, _message: string, _id: string, ctx: Record<string, unknown>, _u: boolean, _o: unknown, beforeSend: () => void) => {
        beforeSend();
        deliveredContext = ctx;
        return { turnId: "turn-a-1" };
      },
    });
    delivery.beforeSubmit = async (_recipient: string, src: Record<string, unknown>, current: () => Record<string, unknown>) => {
      // Bump sibling phase revision mid-refresh.
      task.revision = 47;
      expect(current().hash).toBe(src.hash);
      return true;
    };
    await delivery.notify("worker-a");
    const entryA = (task.delegations as Array<Record<string, unknown>>)[0];
    expect((entryA.delivery as Record<string, unknown>).state).toBe("sent");
    const deliveries = (deliveredContext as { deliveries?: Array<{ notice?: { revision?: number } }> } | null)?.deliveries;
    expect(deliveries?.[0]?.notice?.revision).toBe(47);
  });

  it("does not strand a valid pending delivery when guided refresh finishes cancelled with oldConversationUsable=true, while still honoring triggerCancelled", async () => {
    const cancelledUsable = makeFixture({
      contextUsage: { totalContextTokens: 200_000, highContextThreshold: 150_000, highContext: true },
      guidedRefresh: {
        request: vi.fn(async () => ({
          status: "cancelled",
          reason: "Non-stop cancellation",
          oldConversationUsable: true,
        })),
      },
    });
    expect(await cancelledUsable.handoffRefresh.delivery(
      cancelledUsable.workerId,
      cancelledUsable.source,
      "msg",
      () => cancelledUsable.source,
    )).toBe(true);
    expect(cancelledUsable.waiting).toHaveBeenCalledOnce();

    const stoppedTrigger = makeFixture({
      contextUsage: { totalContextTokens: 200_000, highContextThreshold: 150_000, highContext: true },
      guidedRefresh: {
        request: vi.fn(async () => ({
          status: "cancelled",
          triggerCancelled: true,
          reason: "Stop or runtime change cancelled guided refresh",
          oldConversationUsable: true,
        })),
      },
    });
    expect(await stoppedTrigger.handoffRefresh.delivery(
      stoppedTrigger.workerId,
      stoppedTrigger.source,
      "msg",
      () => stoppedTrigger.source,
    )).toBe(false);
    expect(stoppedTrigger.waiting).toHaveBeenCalledOnce();
  });
});
