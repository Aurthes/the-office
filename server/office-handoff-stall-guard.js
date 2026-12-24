"use strict";
const crypto = require("node:crypto");

const DEFAULT_FAILED_DELAY_MS = 5 * 60 * 1000;
const DEFAULT_COMPLETED_DELAY_MS = 10 * 60 * 1000;
const MAX_ALERTED_KEYS = 2000;
const TERMINAL_STATUSES = new Set(["completed", "failed", "interrupted"]);
const SIGNAL1_METHODS = new Set(["todo.submit", "todo.pause", "session.escalate"]);
const SCOPE_ERROR_RE = /outside the active Office tool scope/i;

function clipReason(text, maxChars = 240) {
  if (typeof text !== "string") return "";
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

function isSignal1Failure(method, message) {
  return SIGNAL1_METHODS.has(method) || (typeof message === "string" && SCOPE_ERROR_RE.test(message));
}

function buildRequestId(dedupeKey) {
  const raw = `stall-guard:${dedupeKey}`;
  if (raw.length <= 100) return raw;
  return `stall-guard-${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 48)}`;
}

function createHandoffStallGuard({
  store,
  todos,
  delivery,
  runtime = null,
  controls = null,
  schedules = null,
  stopping = () => false,
  failedDelayMs = DEFAULT_FAILED_DELAY_MS,
  completedDelayMs = DEFAULT_COMPLETED_DELAY_MS,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = handle => clearTimeout(handle),
  onError = error => console.warn("Handoff stall guard:", error?.message || error),
}) {
  const timers = new Map();
  const turnFailures = new Map();
  const alerted = new Set();
  let closed = false;

  const getRow = id => {
    if (!id || typeof store?.get !== "function") return null;
    try { return store.get(id); } catch { return null; }
  };

  const findOpenWorkingHandoffs = workerId => {
    if (!workerId || !todos?.rows) return [];
    const matches = [];
    for (const task of todos.rows.values()) {
      if (!task || task.archived || task.status === "done") continue;
      const phases = Array.isArray(task.phases) ? task.phases : [];
      for (const entry of task.delegations || []) {
        if (!entry || entry.state !== "working" || entry.workerId !== workerId) continue;
        if (!entry.managerId || entry.managerId === workerId) continue;
        let phaseId = entry.phaseId || null;
        if (phaseId) {
          const phase = phases.find(p => p && p.id === phaseId);
          if (!phase || phase.status !== "running") continue;
        } else if (phases.length > 0 || task.status !== "running") {
          continue;
        }
        matches.push({ task, phaseId, entry });
      }
    }
    return matches;
  };

  const suppressionReason = workerId => {
    if (closed || stopping()) return "stopping";
    const row = getRow(workerId);
    if (!row || row.archived) return "missing_or_archived";

    const state = typeof runtime?.state === "function" ? (runtime.state(workerId) || {}) : {};
    if (state.activeTurnId || state.busy || state.starting || state.retrying || state.retry || state.waitingForInput) {
      return "busy_or_retry";
    }
    if (state.turnStatus && !TERMINAL_STATUSES.has(state.turnStatus)) {
      return "active_turn_status";
    }
    if (state.pendingSends || state.startDispatch || state.autoStarting) {
      return "pending_send";
    }
    if (state.approvalCount > 0) return "pending_approval";

    if (typeof controls?.approvalCount === "function" && controls.approvalCount(workerId) > 0) {
      return "pending_approval";
    }
    if (typeof controls?.questions === "function" && controls.questions(workerId)?.some(q => !q.submitted)) {
      return "pending_question";
    }
    if (typeof store?.pendingQuestions === "function" && store.pendingQuestions(workerId)?.length > 0) {
      return "pending_question";
    }

    if (delivery) {
      if (typeof delivery.pending === "function" && delivery.pending(workerId)?.length > 0) {
        return "queued_inbox";
      }
      if (delivery.inflight?.has?.(workerId)) {
        return "queued_inbox";
      }
    }

    if (todos?.rows) {
      for (const task of todos.rows.values()) {
        if (!task || task.archived || task.status === "done") continue;
        if ((task.delegations || []).some(d => d && d.managerId === workerId && (d.state === "working" || d.state === "review"))) {
          return "open_outgoing_delegation";
        }
      }
    }

    if (schedules) {
      if (typeof schedules.pendingThreadIds === "function" && schedules.pendingThreadIds()?.has?.(workerId)) {
        return "pending_schedule";
      }
      const scheduledTasks = schedules.data?.tasks;
      if (Array.isArray(scheduledTasks)) {
        for (const sched of scheduledTasks) {
          if (!sched || sched.threadId !== workerId) continue;
          if (sched.enabled && sched.nextRunAt != null) return "pending_schedule";
          const run = sched.runs?.at(-1);
          if (run && ["waiting", "dispatching", "running", "unknown"].includes(run.status)) {
            return "pending_schedule";
          }
        }
      }
    }

    return null;
  };

  const rememberAlerted = key => {
    alerted.add(key);
    if (alerted.size > MAX_ALERTED_KEYS) {
      const oldest = alerted.values().next().value;
      if (oldest !== undefined) alerted.delete(oldest);
    }
  };

  const notifyManager = ({ task, phaseId, entry, workerId, turnId, turnStatus, signal, reason }) => {
    if (!delivery || typeof delivery.enqueue !== "function") return false;
    const dedupeKey = `${task.id}:${phaseId || ""}:${entry.id}:${turnId || "unknown"}`;
    if (alerted.has(dedupeKey)) return false;

    const managerRow = getRow(entry.managerId);
    if (!managerRow || managerRow.archived) return false;
    if (typeof runtime?.capabilities === "function" && runtime.capabilities(entry.managerId)?.queue === false) {
      return false;
    }

    const workerRow = getRow(workerId);
    const taskLabel = [task.code, task.title].filter(Boolean).join(" · ") || task.id;
    const workerLabel = workerRow?.name ? `${workerRow.name} (${workerId})` : workerId;
    const lines = [
      "**[Handoff Stall Alert]**",
      "",
      `- Task: [${taskLabel}](task://${task.id}) (\`${task.id}\`)`,
      ...(phaseId ? [`- Phase: \`${phaseId}\``] : []),
      `- Handoff: \`${entry.id}\` (state: \`working\`)`,
      `- Worker: ${workerLabel}`,
      `- Turn: \`${turnId || "unknown"}\` (status: \`${turnStatus}\`)`,
      `- Reason: ${reason}`,
    ];
    const message = lines.join("\n");
    const requestId = buildRequestId(dedupeKey);

    try {
      delivery.enqueue({
        requestId,
        recipient: entry.managerId,
        message,
        originalMessage: message,
        sender: { source: "office", id: "office-stall-guard", name: "Office" },
        context: {
          stallGuard: {
            signal,
            taskId: task.id,
            ...(phaseId ? { phaseId } : {}),
            handoffId: entry.id,
            workerId,
            turnId: turnId || null,
            turnStatus,
            reason,
          },
        },
      });
      rememberAlerted(dedupeKey);
      return true;
    } catch (error) {
      onError(error);
      return false;
    }
  };

  const cancel = workerId => {
    if (!workerId) return;
    const existing = timers.get(workerId);
    if (existing) {
      clearTimer(existing.timer);
      timers.delete(workerId);
    }
  };

  const recordMcpFailure = (actorId, turnId, { method = null, message = "" } = {}) => {
    if (closed || !actorId || !turnId) return false;
    if (!isSignal1Failure(method, message)) return false;
    turnFailures.set(actorId, {
      turnId,
      method,
      message: clipReason(message) || "MCP call failed",
    });
    return true;
  };

  const onTurnDispatched = workerId => {
    if (!workerId) return;
    turnFailures.delete(workerId);
    cancel(workerId);
  };

  const onHandoffResolved = workerId => {
    if (!workerId) return;
    turnFailures.delete(workerId);
    cancel(workerId);
  };

  const onTurnEnded = fact => {
    const workerId = fact?.threadId;
    if (closed || !workerId) return { status: "skipped", reason: "invalid" };
    const turnId = fact?.turnId || null;
    const turnStatus = fact?.status || "completed";

    cancel(workerId);
    const failure = turnFailures.get(workerId) || null;
    const matchedFailure = failure && (!turnId || failure.turnId === turnId) ? failure : null;
    if (failure) turnFailures.delete(workerId);

    const openHandoffs = findOpenWorkingHandoffs(workerId);
    if (!openHandoffs.length) return { status: "skipped", reason: "no_working_handoff" };

    const suppressed = suppressionReason(workerId);
    if (suppressed) return { status: "suppressed", reason: suppressed };

    if (matchedFailure) {
      const reason = matchedFailure.method
        ? `Turn ended with unresolved working handoff after ${matchedFailure.method} MCP failure: ${matchedFailure.message}`
        : `Turn ended with unresolved working handoff after MCP failure: ${matchedFailure.message}`;
      let alertedCount = 0;
      for (const item of openHandoffs) {
        if (notifyManager({ ...item, workerId, turnId, turnStatus, signal: "immediate_mcp_failure", reason })) {
          alertedCount += 1;
        }
      }
      return { status: alertedCount > 0 ? "alerted" : "deduped", signal: "immediate_mcp_failure", alertedCount };
    }

    const delayMs = (turnStatus === "failed" || turnStatus === "interrupted") ? failedDelayMs : completedDelayMs;
    const entryRef = { timer: null, turnId, turnStatus };
    const timer = setTimer(() => {
      if (timers.get(workerId) === entryRef) timers.delete(workerId);
      if (closed || stopping()) return;
      if (suppressionReason(workerId)) return;
      const stillOpen = findOpenWorkingHandoffs(workerId);
      if (!stillOpen.length) return;
      const reason = `Worker remained idle after turn (${turnStatus}) without submitting, pausing, or escalating the working handoff`;
      for (const item of stillOpen) {
        notifyManager({ ...item, workerId, turnId, turnStatus, signal: "idle_watchdog", reason });
      }
    }, delayMs);
    timer?.unref?.();
    entryRef.timer = timer;
    timers.set(workerId, entryRef);
    return { status: "scheduled", signal: "idle_watchdog", delayMs };
  };

  const close = () => {
    closed = true;
    for (const entry of timers.values()) clearTimer(entry.timer);
    timers.clear();
    turnFailures.clear();
  };

  return {
    recordMcpFailure,
    onTurnDispatched,
    onTurnEnded,
    onHandoffResolved,
    cancel,
    close,
  };
}

module.exports = {
  createHandoffStallGuard,
  DEFAULT_FAILED_DELAY_MS,
  DEFAULT_COMPLETED_DELAY_MS,
};
