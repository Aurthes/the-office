"use strict";
const crypto = require("node:crypto");
const { version } = require("./codex-conversations");
const { isLeadershipRole } = require("./office-company");
const {
  idlePrecleanThreshold,
  submitPrecleanDelayMs,
  activeTaskWorkReasons,
} = require("./codex-session-refresh-facts");

const TERMINAL_STATUSES = new Set(["completed", "failed", "interrupted"]);

function isBusyState(state) {
  if (!state || typeof state !== "object") return false;
  if (state.activeTurnId || state.busy || state.starting || state.retrying || state.retry || state.waitingForInput) return true;
  if (state.turnStatus && !TERMINAL_STATUSES.has(state.turnStatus)) return true;
  if (state.pendingSends || state.startDispatch || state.autoStarting || state.editCommit || state.editUncertain) return true;
  if (state.approvalCount) return true;
  return false;
}

function hasWorkingHandoff(todos, workerId) {
  if (!todos?.rows) return false;
  for (const task of todos.rows.values()) {
    if (!task || task.archived || task.status === "done") continue;
    if ((task.delegations || []).some(h => h.state === "working" && h.workerId === workerId)) return true;
  }
  return false;
}

function createIdlePreclean({
  store,
  todos,
  refresh,
  delivery = null,
  runtime = null,
  env = process.env,
  stopping = () => false,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = handle => clearTimeout(handle),
  now = Date.now,
}) {
  const timers = new Map();
  const pendingImmediate = new Map();
  const inflight = new Map();
  let closed = false;

  const readState = id => {
    if (typeof refresh?.readState === "function") return refresh.readState(id) || {};
    if (typeof runtime?.state === "function") return runtime.state(id) || {};
    return {};
  };

  const getRow = id => {
    try { return store.get(id); } catch { return null; }
  };

  const isEligibleWorker = id => {
    if (!id || typeof id !== "string") return false;
    const row = getRow(id);
    if (!row || row.archived) return false;
    const companyCtx = store.companyContext?.(id);
    if (companyCtx && isLeadershipRole(companyCtx)) return false;
    return true;
  };

  const cancel = id => {
    if (!id) return;
    const entry = timers.get(id);
    if (entry) {
      clearTimer(entry.timer);
      timers.delete(id);
    }
    pendingImmediate.delete(id);
  };

  const runPreclean = (workerId, stage, meta = {}) => {
    if (closed || stopping() || !workerId) return Promise.resolve({ status: "skipped", reason: "stopping" });
    if (inflight.has(workerId)) return inflight.get(workerId);

    const job = (async () => {
      if (!isEligibleWorker(workerId)) return { status: "skipped", reason: "ineligible" };
      const row = getRow(workerId);
      if (!row) return { status: "skipped", reason: "missing" };
      if (refresh.held?.(workerId) || row.refreshNextRequest || delivery?.refreshPreparing?.has(workerId)) {
        return { status: "skipped", reason: "refresh_busy" };
      }
      const state = readState(workerId);
      if (state.stopped) return { status: "skipped", reason: "stopped" };
      if (isBusyState(state)) return { status: "skipped", reason: "busy" };
      if (hasWorkingHandoff(todos, workerId)) return { status: "skipped", reason: "working_handoff" };
      if (activeTaskWorkReasons(todos, workerId).length > 0) return { status: "skipped", reason: "active_task" };

      const threshold = idlePrecleanThreshold(env);
      const usage = typeof refresh.contextUsage === "function" ? refresh.contextUsage(workerId) : null;
      const totalContextTokens = usage?.totalContextTokens ?? null;
      if (totalContextTokens === null || totalContextTokens < threshold) {
        return { status: "skipped", reason: "below_threshold", totalContextTokens, threshold };
      }

      const refreshPolicy = { keepTerminal: true, continueScheduled: true };
      const trigger = { refreshPolicy };
      const blockers = await refresh.blockers(workerId, trigger, true, "idle");
      if (closed || stopping()) return { status: "skipped", reason: "stopping" };
      if (Array.isArray(blockers) && blockers.length > 0) {
        return { status: "blocked", reasons: blockers };
      }

      const latestState = readState(workerId);
      if (latestState.stopped || isBusyState(latestState)) {
        return { status: "skipped", reason: "busy" };
      }
      if (hasWorkingHandoff(todos, workerId) || activeTaskWorkReasons(todos, workerId).length > 0) {
        return { status: "skipped", reason: "active_task" };
      }

      const latestRow = getRow(workerId);
      if (!latestRow || refresh.held?.(workerId) || latestRow.refreshNextRequest || delivery?.refreshPreparing?.has(workerId)) {
        return { status: "skipped", reason: "refresh_busy" };
      }

      const requestId = `idle-${stage}-${crypto.randomUUID()}`;
      return await refresh.refresh({
        threadId: workerId,
        requestId,
        mode: "idle",
        expectedVersion: version(latestRow),
        refreshPolicy,
      });
    })().catch(error => ({
      status: "failed",
      reason: String(error?.message || error || "Idle pre-clean failed"),
    })).finally(() => {
      if (inflight.get(workerId) === job) inflight.delete(workerId);
      if (!closed && !stopping() && typeof delivery?.notify === "function") {
        const hasPending = typeof delivery.pending === "function" ? delivery.pending(workerId).length > 0 : true;
        if (hasPending) setImmediate(() => { if (!closed && !stopping()) delivery.notify(workerId); });
      }
    });

    inflight.set(workerId, job);
    return job;
  };

  return {
    onClosed(workerId, meta = {}) {
      if (closed || stopping() || !workerId) return Promise.resolve({ status: "skipped", reason: "stopping" });
      cancel(workerId);
      if (!isEligibleWorker(workerId)) return Promise.resolve({ status: "skipped", reason: "ineligible" });
      const state = readState(workerId);
      if (state.stopped) return Promise.resolve({ status: "skipped", reason: "stopped" });
      if (isBusyState(state)) {
        pendingImmediate.set(workerId, { ...meta, at: now() });
        return Promise.resolve({ status: "deferred_busy" });
      }
      return runPreclean(workerId, "closed", meta);
    },
    onSubmit(workerId, meta = {}) {
      if (closed || stopping() || !workerId) return { status: "skipped", reason: "stopping" };
      cancel(workerId);
      if (!isEligibleWorker(workerId)) return { status: "skipped", reason: "ineligible" };
      const delayMs = submitPrecleanDelayMs(env);
      const token = Symbol("submit-preclean");
      const timer = setTimer(() => {
        const current = timers.get(workerId);
        if (!current || current.token !== token) return;
        timers.delete(workerId);
        if (closed || stopping()) return;
        if (!isEligibleWorker(workerId)) return;
        const state = readState(workerId);
        if (state.stopped) return;
        if (isBusyState(state)) {
          if (!hasWorkingHandoff(todos, workerId) && activeTaskWorkReasons(todos, workerId).length === 0) {
            pendingImmediate.set(workerId, { ...meta, stage: "submit_idle", at: now() });
          }
          return;
        }
        void runPreclean(workerId, "submit", meta);
      }, delayMs);
      timer?.unref?.();
      timers.set(workerId, { timer, token, taskId: meta?.taskId || null, phaseId: meta?.phaseId || null, scheduledAt: now(), delayMs });
      return { status: "scheduled", delayMs };
    },
    onTurnEnded(workerId) {
      if (closed || stopping() || !workerId) return Promise.resolve({ status: "skipped", reason: "stopping" });
      const meta = pendingImmediate.get(workerId);
      if (!meta) return Promise.resolve({ status: "noop" });
      pendingImmediate.delete(workerId);
      return runPreclean(workerId, meta.stage || "closed_idle", meta);
    },
    cancel,
    hasTimer(workerId) { return timers.has(workerId); },
    hasPendingImmediate(workerId) { return pendingImmediate.has(workerId); },
    timerCount() { return timers.size; },
    close() {
      closed = true;
      for (const entry of timers.values()) clearTimer(entry.timer);
      timers.clear();
      pendingImmediate.clear();
    },
  };
}

module.exports = { createIdlePreclean };
