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
const { TOPIC_REFRESH_RULE } = require("../../server/office-company");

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
  const handoffRefresh = createTaskHandoffRefresh({ store, todos, refresh, delivery, waiting });
  return { workerId, task, sessionRow, store, todos, delivery, waiting, refresh, source, handoffRefresh };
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

describe("TOPIC_REFRESH_RULE & ExistingSessionPanel refresh capability", () => {
  it("documents idle new-task automatic refresh alongside explicit manual/batch controls", () => {
    expect(TOPIC_REFRESH_RULE).toContain("Ordinary messages keep the current conversation");
    expect(TOPIC_REFRESH_RULE).toMatch(/idle.*new delegated task.*fresh conversation/i);
    expect(TOPIC_REFRESH_RULE).toContain("Manual and batch refresh remain available");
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
