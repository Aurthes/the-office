"use strict";
const { currentTasksByAgent } = require("../src/lib/office/current-task-responsibility");
const { taskOwnerId } = require("./office-todos");
// Authoritative task facts only. Authored conclusions remain in the four State
// sections; task documents/history stay at their original read-only sources.
function taskContinuation(todos, id, incomingTaskId) {
  const tasks = [...todos.rows.values()].filter(t => t.id !== incomingTaskId).map(t => ({ ...t, ownerId: taskOwnerId(t) }));
  const current = currentTasksByAgent(tasks).get(id) || [];
  const names = new Map((todos.agents?.() || []).map(a => [a.id, a.name]));
  return { version: 1, tasks: current.map(t => {
    const source = todos.raw(t.id);
    const phases = t.phases?.map(({ id, title, status }) => ({ id, title, status, notes: "" })) || [];
    const phaseIds = new Set(phases.map(p => p.id));
    const waitingFor = (source.delegations || []).filter(h => ["working", "review"].includes(h.state) && (!h.phaseId || phaseIds.has(h.phaseId)) && [h.managerId, h.workerId].includes(id))
      .map(h => ({ employeeId: h.managerId === id ? h.workerId : h.managerId, employeeName: names.get(h.managerId === id ? h.workerId : h.managerId) || (h.managerId === id ? h.workerId : h.managerId), phaseId: h.phaseId || null, kind: h.state === "review" ? h.managerId === id ? "Review received report" : "Await acceptance" : h.managerId === id ? "Await worker report" : "Resume assigned work" }));
    if (t.roles?.includes("Owner")) for (const phase of phases) {
      const worker = source.phases.find(p => p.id === phase.id)?.assigneeId;
      if (worker && worker !== id && !waitingFor.some(w => w.phaseId === phase.id)) waitingFor.push({ employeeId: worker, employeeName: names.get(worker) || worker, phaseId: phase.id, kind: "Await worker report" });
    }
    return { taskId: t.id, code: t.code, title: t.title, revision: source.revision, roles: t.roles || [], phases, waitingFor, source: `task://${t.id}`, next: "Read this task's current documentation and phase before resuming; preserve its recorded responsibilities." };
  }) };
}
function preserveTaskState({ todos, states, store, controls, runtime }, id, saved, incomingTaskId) {
  const continuation = taskContinuation(todos, id, incomingTaskId), fingerprint = JSON.stringify(continuation);
  if (continuation.tasks.length || saved.continuation) {
    const turnId = store && (runtime || controls) ? (runtime?.state?.(id)?.lastTurnId ?? controls?.state?.(id)?.lastTurnId ?? null) : null;
    states.saveContinuation(id, { revision: saved.revision, continuation: { ...continuation,
      ...(store && (runtime || controls) ? { historySource: { employeeId: id, conversationVersion: store.conversationVersion(id), turnId } } : {}) } });
  }
  return { valid: () => JSON.stringify(taskContinuation(todos, id, incomingTaskId)) === fingerprint };
}
module.exports = { taskContinuation, preserveTaskState };
