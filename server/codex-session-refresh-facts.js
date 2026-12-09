"use strict";
const { taskOwnerId } = require("./office-todos");
const { currentTasksByAgent, activeTasksByAgent } = require("../src/lib/office/current-task-responsibility");
// Pure factual gates. Author declarations and explicit new-topic intent are
// separate; no prose, timer, task-name or question-name classification.
function refreshFacts({ store, controls, userSends, delivery, delegation, schedules, voice, workspace, todos, reservation, stopping }, id, trigger, mode = "automatic") {
  const reasons = [], add = value => reasons.push(value);
  const ignoreUncertain = Boolean(trigger?.refreshPolicy?.ignoreUncertainDeliveries);
  if (ignoreUncertain ? delivery.isSending?.(id) : delivery.hasNativeInput?.(id)) add("Native queued or unconfirmed input still belongs to this conversation; settle it before refresh");
  const continuation = trigger?.continuation;
  if (stopping() || reservation.held) add("Office is stopping or the backend is reserved");
  if (userSends.unavailable || (continuation ? userSends.pending(id).some(row => !continuation.allowsUser(row)) : userSends.blocked(id))) add("Earlier user input is pending or unconfirmed; review saved messages");
  if ([...(controls?.userSending?.entries() || [])].some(([requestId, claim]) => claim.threadId === id && requestId !== trigger?.requestId && !continuation?.ownsUserClaim(claim))) add("A user input is being prepared");
  const admission = mode === "task" && trigger?.taskAdmission?.valid() ? trigger.taskAdmission : null;
  const all = [...Object.values(delivery.data.messages), ...delivery.sources()];
  const pending = all.filter(m => m.recipient === id && ["pending", "sending", "uncertain"].includes(m.state));
  const source = trigger && pending.find(m => m.id === trigger.requestId && m.hash === trigger.sourceHash && m.state === "pending");
  const ownDrain = source && delivery.refreshPreparing?.get(id) === source.id;
  if (delivery.inflight.has(id) && !ownDrain && !continuation || delegation.inflight.has(id) && !admission?.direct) add("Agent delivery is in flight");
  const sameIncomingTask = m => admission && m.taskId === admission.taskId && m.state === "pending" && m.context?.role === "worker" && !m.context.returnedForChanges;
  if (pending.some(m => m !== source && !(ignoreUncertain && m.state === "uncertain") && !sameIncomingTask(m) && !continuation?.allowsInbox(m))) add("An inbox message or task report is pending or unconfirmed");
  if (Object.values(delivery.data.batches).some(b => b.recipient === id && (ignoreUncertain ? b.state === "sending" : ["sending", "uncertain"].includes(b.state)))) add("A native delivery receipt is unconfirmed");
  if (mode === "automatic" || mode === "message") reasons.push(...taskWorkReasons(todos, id, source, trigger, admission?.taskId));
  else if (mode === "task") reasons.push(...activeTaskWorkReasons(todos, id, admission?.taskId));
  const checkpoint = store.get(id).refreshCheckpoint;
  if (mode === "automatic" && trigger && checkpoint?.closedScope?.kind === "task") {
    const scope = checkpoint.closedScope, task = todos.rows.get(scope.taskId), phase = task?.phases?.find(p => p.id === scope.phaseId);
    if (!task || (scope.phaseId ? !phase || phase.status !== "done" : task.status !== "done" && !task.archived)) add("Checkpoint's declared old scope is not actually completed");
    if (source?.taskId === scope.taskId && trigger.nextScope?.taskId === scope.taskId) add("The next phase of the same task is not a separate independent topic");
  }
  if (voice.active?.threadId === id) add("A voice call is starting or active");
  if (!trigger?.refreshPolicy?.keepTerminal && (workspace.starts.has(id) || workspace.snapshot(id)?.running)) add("A workspace terminal is starting or active");
  if (!trigger?.refreshPolicy?.continueScheduled) {
    for (const task of schedules.data.tasks.filter(t => t.threadId === id)) {
      const run = task.runs?.at(-1);
      if (["waiting", "dispatching", "running", "unknown"].includes(run?.status)) add("A scheduled run is pending, active or unconfirmed");
      if (task.enabled && task.nextRunAt != null) add("An enabled future schedule has no verified conversation-dependency boundary; keep the schedule unchanged");
    }
  }
  return [...new Set(reasons)];
}
function taskWorkReasons(todos, id, source, trigger, incomingTaskId) {
  const tasks = [...todos.rows.values()].filter(task => task.id !== incomingTaskId)
    .map(task => ({ ...task, ownerId: taskOwnerId(task) }));
  return (currentTasksByAgent(tasks).get(id) || []).map(task => `Current task responsibility in ${task.code}`);
}
function activeTaskWorkReasons(todos, id, incomingTaskId) {
  const tasks = [...todos.rows.values()].filter(task => task.id !== incomingTaskId)
    .map(task => ({ ...task, ownerId: taskOwnerId(task) }));
  return (activeTasksByAgent(tasks).get(id) || []).map(task => `Current task responsibility in ${task.code}`);
}
module.exports = { refreshFacts, taskWorkReasons, activeTaskWorkReasons };
