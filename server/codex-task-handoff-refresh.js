"use strict";
const crypto = require("node:crypto");
const { activeDelegation, handlingAgentId, isPhaseTask, taskOwnerId } = require("./office-todos");
const { version } = require("./codex-conversations");
const { messageInput } = require("./codex-session-uploads");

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

function createTaskHandoffRefresh({ store, todos, refresh, buffer, waiting = () => {} }) {
  const prepare = async (id, admission, message) => {
    const task = todos.raw(admission.taskId), row = store.get(id);
    if (row.lastTaskAdmission?.taskId === task.id) return { status: "skipped", reason: "This task already has an admission boundary" };
    const operationId = "task-" + crypto.createHash("sha256").update(JSON.stringify([id, task.id, admission.requestId])).digest("hex").slice(0, 48);
    const previous = row.refreshOperations?.[operationId];
    if (previous) return previous; // Failed/unknown operations are never retried.
    if (alreadyHandled(task, id, admission.handoffId)) return { status: "skipped", reason: "Same task continues in its current context" };
    if (!admission.valid()) throw new Error("Task admission changed before refresh");
    if (buffer && !admission.direct) return buffer.request({ threadId: id, startUID: admission.requestId, requestId: operationId }, admission);
    const boundary = refresh.inputBoundary(id);
    const trigger = { requestId: admission.requestId, sourceHash: admission.sourceHash, taskAdmission: admission };
    let blockers;
    try {
      await messageInput(message, [], id);
      blockers = await refresh.blockers(id, trigger, true, "task");
      refresh.assertInputBoundary(id, boundary);
    } catch (failure) {
      if (!["SESSION_REFRESH_CANCELLED", "SESSION_VERSION_CHANGED"].includes(failure.code)) throw failure;
      return refresh.put(row, { id: operationId, mode: "task", taskId: task.id, triggerRequestId: admission.requestId,
        status: "failed", triggerCancelled: true, reason: failure.message, finishedAt: refresh.now(), oldConversationUsable: true });
    }
    if (blockers.length) return { status: "deferred", reasons: blockers };
    const saved = refresh.states.read(id);
    return refresh.refresh({ threadId: id, requestId: operationId, mode: "task", taskId: task.id,
      expectedVersion: version(row), stateRevision: saved.revision,
      triggerRequestId: admission.requestId, triggerHash: admission.sourceHash }, admission);
  };
  const ready = result => {
    if (["skipped", "completed"].includes(result.status) && !result.triggerCancelled) return true;
    if (["deferred", "waiting", "preparing", "committed", "continuing"].includes(result.status)) return false;
    throw new Error("Task remains pending: automatic context refresh " + result.status + ". Inspect its existing receipt before retrying.");
  };
  return {
    async delivery(id, source, message, current) {
      if (!source.taskId || source.context?.role !== "worker" || source.context.returnedForChanges) return true;
      if (buffer?.active.get(id)?.committed && buffer.active.get(id).deliveryUID === source.id) return true;
      const task = todos.raw(source.taskId), entry = activeDelegation(task, source.phaseId);
      // Other definitely queued task input must be consumed before resetting.
      // Keep normal queue progress in the existing context; never strand two
      // pending admissions waiting for each other's inbox to become empty.
      if (!buffer && [...todos.rows.values()].some(t => t.id !== task.id && (t.delegations || []).some(h => h.state === "working" && h.workerId === id && h.delivery?.state === "pending"))) return true;
      if (!entry || entry.state !== "working" || entry.workerId !== id) return true;
      const admission = { taskId: task.id, phaseId: source.phaseId, handoffId: entry.id, requestId: source.id, sourceHash: source.hash, direct: false,
        valid: () => { const latest = current(); return latest?.hash === source.hash && latest.state === "pending" && activeDelegation(todos.raw(task.id), source.phaseId)?.id === entry.id; } };
      const result = await prepare(id, admission, message);
      if (!["skipped", "completed"].includes(result.status)) waiting(id, source, result);
      return ready(result);
    },
    async run({ recipient, taskId, phaseId, requestId, message, valid, ownedDelegation = false }) {
      const task = todos.raw(taskId), entry = activeDelegation(task, phaseId);
      if (entry && (entry.state !== "working" || entry.review?.accepted === false)) return;
      const revision = task.revision;
      const admission = { taskId, phaseId, requestId, handoffId: entry?.id, direct: ownedDelegation,
        valid: () => valid() && todos.raw(taskId).revision === revision && handlingAgentId(todos.raw(taskId), phaseId) === recipient };
      if (!ready(await prepare(recipient, admission, message))) throw new Error("Task remains queued until the recorded runtime refresh requirements are resolved");
    },
  };
}
module.exports = { createTaskHandoffRefresh, alreadyHandled };
