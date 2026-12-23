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

const DEFAULT_MAX_TASK_REFRESH_ATTEMPTS = 3;
const DEFAULT_MAX_TRANSIENT_RETRIES = 10;
const DEFAULT_RETRY_DELAY_MS = 100;

function isTransientBoundaryCancel(result) {
  if (!result || result.triggerCancelled || result.status !== "failed") return false;
  if (result.errorCode === "SESSION_REFRESH_CANCELLED" || result.errorCode === "SESSION_VERSION_CHANGED") return true;
  const reason = String(result.reason || "");
  return reason.includes("Refresh boundary changed")
    || reason.includes("Refresh was cancelled before preparation")
    || reason.includes("Task admission changed")
    || reason.includes("Conversation changed before input admission");
}

function taskOperationBaseId(id, taskId, requestId) {
  return "task-" + crypto.createHash("sha256").update(JSON.stringify([id, taskId, requestId])).digest("hex").slice(0, 48);
}

function taskAttemptOpId(baseOperationId, attempt) {
  return attempt <= 1 ? baseOperationId : `${baseOperationId}-a${attempt}`;
}

function isStopHeldDelegation(row, id, taskId, requestId, maxAttempts) {
  const ops = row?.refreshOperations;
  if (!ops || !requestId) return false;
  const baseId = taskOperationBaseId(id, taskId, requestId);
  for (let n = 1; n <= maxAttempts; n++) {
    const op = ops[taskAttemptOpId(baseId, n)];
    if (!op) break;
    if (op.triggerCancelled) return true;
    if (!isTransientBoundaryCancel(op)) break;
  }
  return false;
}

function headPendingWorkerDelegation(todos, id, row = null, maxAttempts = DEFAULT_MAX_TASK_REFRESH_ATTEMPTS) {
  const pending = [];
  for (const t of todos.rows.values()) {
    if (!t || t.archived || t.status === "done") continue;
    for (const h of t.delegations || []) {
      if (h.state !== "working" || h.workerId !== id || h.delivery?.state !== "pending") continue;
      if (h.review?.accepted === false) continue;
      if (activeDelegation(t, h.phaseId)?.id !== h.id) continue;
      const requestId = h.delivery?.requestId || h.id;
      if (isStopHeldDelegation(row, id, t.id, requestId, maxAttempts)) continue;
      pending.push({
        taskId: t.id,
        handoffId: h.id,
        requestId,
        createdAt: typeof h.createdAt === "number" && Number.isFinite(h.createdAt) ? h.createdAt : Number.MAX_SAFE_INTEGER,
      });
    }
  }
  if (!pending.length) return null;
  pending.sort((a, b) => a.createdAt - b.createdAt || String(a.requestId).localeCompare(String(b.requestId)) || String(a.handoffId).localeCompare(String(b.handoffId)));
  return pending[0];
}

function createTaskHandoffRefresh({ store, todos, refresh, delivery, waiting = () => {}, maxAttempts = DEFAULT_MAX_TASK_REFRESH_ATTEMPTS, maxTransientRetries = DEFAULT_MAX_TRANSIENT_RETRIES, retryDelayMs = DEFAULT_RETRY_DELAY_MS }) {
  const boundedMaxAttempts = Number.isInteger(maxAttempts) && maxAttempts >= 1 ? maxAttempts : DEFAULT_MAX_TASK_REFRESH_ATTEMPTS;
  const boundedMaxTransientRetries = Number.isInteger(maxTransientRetries) && maxTransientRetries >= 1 ? maxTransientRetries : DEFAULT_MAX_TRANSIENT_RETRIES;
  const retryTimers = new Map();
  const transientRetries = new Map();
  let closed = false;

  const clearRetryTimer = id => {
    const timer = retryTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      retryTimers.delete(id);
    }
  };
  const scheduleRetry = id => {
    if (closed || typeof delivery?.notify !== "function") return;
    clearRetryTimer(id);
    const delay = Number.isFinite(retryDelayMs) && retryDelayMs >= 0 ? retryDelayMs : DEFAULT_RETRY_DELAY_MS;
    const timer = setTimeout(() => {
      retryTimers.delete(id);
      if (!closed) delivery.notify?.(id);
    }, delay);
    timer.unref?.();
    retryTimers.set(id, timer);
  };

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
    close() {
      closed = true;
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      transientRetries.clear();
    },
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

      if (delivery?.refreshPreparing?.has(id)) return false;
      // When multiple pending worker delegations are queued, let the head
      // pending admission run task refresh cleanly while subsequent items defer
      // rather than skipping refresh for the whole batch.
      const head = headPendingWorkerDelegation(todos, id, row, boundedMaxAttempts);
      if (head && head.handoffId !== entry.id) {
        waiting(id, source, { status: "deferred", reasons: ["Waiting for head pending task admission"] });
        return false;
      }

      const baseOperationId = taskOperationBaseId(id, task.id, source.id);
      const attemptOpId = n => taskAttemptOpId(baseOperationId, n);
      let attempt = 1;
      for (let n = 1; n <= boundedMaxAttempts; n++) {
        const previous = row.refreshOperations?.[attemptOpId(n)];
        if (!previous) { attempt = n; break; }
        if (previous.triggerCancelled) return settle(id, source, previous, true);
        if (isTransientBoundaryCancel(previous) && n < boundedMaxAttempts) {
          attempt = n + 1;
          continue;
        }
        return settle(id, source, previous, true);
      }
      const operationId = attemptOpId(attempt);

      const admission = {
        taskId: task.id,
        phaseId: source.phaseId,
        handoffId: entry.id,
        requestId: source.id,
        sourceHash: source.hash,
        direct: false,
        refreshPolicy: { ...(highContext ? { replaceEmpty: true } : {}), keepTerminal: true, continueScheduled: true },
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
        refreshPolicy: { ...(highContext ? { replaceEmpty: true } : {}), keepTerminal: true, continueScheduled: true },
      };

      let scheduledRetry = false;
      let proceed = false;
      delivery?.refreshPreparing?.set(id, source.id);
      try {
        let blockers;
        try {
          blockers = await refresh.blockers(id, trigger, true, "task");
          refresh.assertInputBoundary(id, boundary);
        } catch (failure) {
          if (!["SESSION_REFRESH_CANCELLED", "SESSION_VERSION_CHANGED"].includes(failure.code)) throw failure;
          const isStopCancel = failure.code === "SESSION_REFRESH_CANCELLED";
          const failedOp = refresh.put(row, {
            id: operationId,
            mode: "task",
            taskId: task.id,
            triggerRequestId: admission.requestId,
            status: "failed",
            errorCode: failure.code,
            ...(isStopCancel ? { triggerCancelled: true } : {}),
            reason: failure.message,
            finishedAt: refresh.now(),
            oldConversationUsable: true,
          });
          if (!isStopCancel && attempt < boundedMaxAttempts) {
            waiting(id, source, { ...failedOp, status: "deferred", attempt, maxAttempts: boundedMaxAttempts });
            scheduleRetry(id);
            scheduledRetry = true;
            return false;
          }
          proceed = settle(id, source, failedOp);
          return proceed;
        }

        const transientKey = `${id}:${source.id}`;
        if (blockers.length) {
          if (onlyTransientBlockers(blockers)) {
            const count = (transientRetries.get(transientKey) || 0) + 1;
            transientRetries.set(transientKey, count);
            const deferred = { status: "deferred", reasons: blockers };
            waiting(id, source, deferred);
            if (count <= boundedMaxTransientRetries) {
              scheduleRetry(id);
              scheduledRetry = true;
            }
            return false;
          }
          transientRetries.delete(transientKey);
          // Non-transient blocker (e.g. other active task responsibility, voice
          // call, backend not ready, pending user input): skip refresh so
          // delivery proceeds in the current conversation without stranding.
          proceed = true;
          return true;
        }
        transientRetries.delete(transientKey);

        const result = await refresh.refresh({
          threadId: id,
          requestId: operationId,
          mode: "task",
          taskId: task.id,
          expectedVersion: version(row),
          triggerRequestId: source.id,
          triggerHash: source.hash,
        }, admission);
        if (isTransientBoundaryCancel(result) && attempt < boundedMaxAttempts) {
          waiting(id, source, { ...result, status: "deferred", attempt, maxAttempts: boundedMaxAttempts });
          scheduleRetry(id);
          scheduledRetry = true;
          return false;
        }
        proceed = settle(id, source, result);
        return proceed;
      } finally {
        if (delivery?.refreshPreparing?.get(id) === source.id) delivery.refreshPreparing.delete(id);
        if (proceed && !closed && !scheduledRetry && typeof delivery?.notify === "function") {
          const remaining = typeof delivery.pending === "function" ? delivery.pending(id) : [];
          if (remaining.some(item => item.id !== source.id)) setImmediate(() => { if (!closed) delivery.notify(id); });
        }
      }
    },
  };
}

module.exports = { createTaskHandoffRefresh, alreadyHandled, isTransientBoundaryCancel, DEFAULT_MAX_TASK_REFRESH_ATTEMPTS, DEFAULT_MAX_TRANSIENT_RETRIES };
