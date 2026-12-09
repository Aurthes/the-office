"use strict";
const crypto = require("node:crypto");
const { activeDelegation, isPhaseTask, taskOwnerId } = require("./office-todos");
const { version } = require("./codex-conversations");
const { contextUsageSummary } = require("./codex-session-refresh-facts");

const TRANSIENT_BLOCKERS = new Set([
  "Current execution is active or unconfirmed",
  "A send, retry, edit or native startup is in flight",
  "Agent delivery is in flight",
  "A settings or conversation mutation is in flight",
]);

function onlyTransientBlockers(reasons) {
  return Array.isArray(reasons) && reasons.length > 0 && reasons.every(reason => TRANSIENT_BLOCKERS.has(reason));
}

// Task identities and recorded participation, never words in a chat message.
function alreadyHandled(task, id, currentHandoff) {
  if ((task.delegations || []).some(e => e.id !== currentHandoff && (e.managerId === id || e.workerId === id && e.delivery?.state !== "pending"))) return true;
  if (task.activity?.agentId === id) return true;
  const entry = (task.delegations || []).find(e => e.id === currentHandoff);
  return (task.phases || []).some(p => {
    if (!p.lastStartedAt && !p.elapsedMs && !p.activity) return false;
    if (taskOwnerId(task) === id) return true;
    if (p.activity) return p.activity.agentId === id;
    if (p.assigneeId !== id) return false;
    // A phase transferred from another worker is not this worker's old work.
    return !(entry?.phaseId === p.id && entry.createdAt >= p.lastStartedAt && !p.activity);
  }) || (!isPhaseTask(task) && !task.activity && task.assigneeId === id && Boolean(task.lastStartedAt || task.elapsedMs));
}

function createTaskHandoffRefresh({ store, todos, refresh, guidedRefresh, delivery, waiting = () => {} }) {
  const getGuided = () => guidedRefresh ?? refresh?.guided ?? null;
  const readContextUsage = id => (typeof refresh?.contextUsage === "function" ? refresh.contextUsage(id) : contextUsageSummary(null));
  const settle = (id, source, result, cached = false) => {
    if (!result) return true;
    if (result.triggerCancelled) {
      waiting(id, source, result);
      return false;
    }
    if (result.status === "completed" || result.status === "skipped") return true;
    if (result.status === "blocked") {
      if (!cached && onlyTransientBlockers(result.reasons)) {
        waiting(id, source, result);
        return false;
      }
      return true;
    }
    if (["deferred", "preparing", "waiting"].includes(result.status)) {
      waiting(id, source, result);
      return false;
    }
    if (["failed", "uncertain", "cancelled"].includes(result.status)) {
      waiting(id, source, result);
      return result.oldConversationUsable === true;
    }
    waiting(id, source, result);
    return false;
  };

  return {
    async delivery(id, source, _message, current) {
      // CRITICAL invariant: ordinary human chat messages (no taskId) and
      // non-worker/return deliveries are NEVER silently auto-refreshed here.
      if (!source.taskId || source.context?.role !== "worker" || source.context.returnedForChanges) return true;
      const task = todos.raw(source.taskId);
      const entry = activeDelegation(task, source.phaseId);
      if (!entry || entry.state !== "working" || entry.workerId !== id) return true;
      const row = store.get(id);
      const usage = readContextUsage(id);
      const highContext = Boolean(usage?.highContext);
      const isNewTask = row.lastTaskAdmission?.taskId !== task.id && !alreadyHandled(task, id, source.handoffId || entry.id);
      if (!isNewTask && !highContext) return true;
      // Another pending worker delegation is queued for this worker (on another
      // task or another phase of this task); skip refresh so competing pending
      // admissions never strand each other.
      if ([...todos.rows.values()].some(t => t.id !== task.id && (t.delegations || []).some(h => h.state === "working" && h.workerId === id && h.delivery?.state === "pending"))) return true;
      if ((task.delegations || []).some(h => h.id !== entry.id && h.phaseId !== source.phaseId && h.state === "working" && h.workerId === id && h.delivery?.state === "pending")) return true;

      const operationId = "task-" + crypto.createHash("sha256").update(JSON.stringify([id, task.id, source.id])).digest("hex").slice(0, 48);
      const previous = row.refreshOperations?.[operationId];
      if (previous) return settle(id, source, previous, true);

      const admission = {
        taskId: task.id,
        phaseId: source.phaseId,
        handoffId: entry.id,
        requestId: source.id,
        sourceHash: source.hash,
        direct: false,
        refreshPolicy: { keepTerminal: true, continueScheduled: true },
        valid: () => {
          const latest = current();
          return latest?.hash === source.hash && latest.state === "pending" && activeDelegation(todos.raw(task.id), source.phaseId)?.id === entry.id;
        },
      };
      if (!admission.valid()) return false;
      if (delivery?.refreshPreparing?.has(id)) return false;

      const boundary = refresh.inputBoundary(id);
      const trigger = {
        requestId: admission.requestId,
        sourceHash: admission.sourceHash,
        taskAdmission: admission,
        refreshPolicy: { keepTerminal: true, continueScheduled: true },
      };

      delivery?.refreshPreparing?.set(id, source.id);
      try {
        let blockers;
        try {
          blockers = await refresh.blockers(id, trigger, true, "task");
          refresh.assertInputBoundary(id, boundary);
        } catch (failure) {
          if (!["SESSION_REFRESH_CANCELLED", "SESSION_VERSION_CHANGED"].includes(failure.code)) throw failure;
          const cancelled = refresh.put(row, {
            id: operationId,
            mode: "task",
            taskId: task.id,
            triggerRequestId: admission.requestId,
            status: "failed",
            triggerCancelled: true,
            reason: failure.message,
            finishedAt: refresh.now(),
            oldConversationUsable: true,
          });
          return settle(id, source, cancelled);
        }

        if (blockers.length) {
          if (onlyTransientBlockers(blockers)) {
            const deferred = { status: "deferred", reasons: blockers };
            waiting(id, source, deferred);
            return false;
          }
          // Non-transient blocker (e.g. other active task responsibility, voice
          // call, backend not ready, pending user input): skip refresh so
          // delivery proceeds in the current conversation without stranding.
          return true;
        }

        const guided = highContext ? getGuided() : null;
        if (guided && typeof guided.request === "function") {
          const result = await guided.request({
            threadId: id,
            requestId: operationId,
            skipInjection: true,
            allowBusy: false,
            triggerRequestId: source.id,
            taskId: task.id,
            triggerReason: "high_context_handoff",
            validateAdmission: admission.valid,
          });
          if (!admission.valid()) {
            refresh.settleTrigger?.(id, source.id);
            return false;
          }
          return settle(id, source, result);
        }

        const saved = refresh.states.read(id);
        const result = await refresh.refresh({
          threadId: id,
          requestId: operationId,
          mode: "task",
          taskId: task.id,
          expectedVersion: version(row),
          stateRevision: saved.revision,
          triggerRequestId: source.id,
          triggerHash: source.hash,
        }, admission);
        return settle(id, source, result);
      } finally {
        if (delivery?.refreshPreparing?.get(id) === source.id) delivery.refreshPreparing.delete(id);
      }
    },
  };
}

module.exports = { createTaskHandoffRefresh, alreadyHandled };
