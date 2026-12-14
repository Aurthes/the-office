"use strict";
const { currentTasksByAgent } = require("../src/lib/office/current-task-responsibility");
const { taskOwnerId } = require("./office-todos");
const { DEFAULT_CONTINUATION_NEXT } = require("./agent-state");
// Authoritative task facts only. Authored conclusions remain in the four State
// sections; task documents/history stay at their original read-only sources.
function taskContinuation(todos, id, incomingTaskId) {
  const rows = [...todos.rows.values()].filter(t => t.id !== incomingTaskId);
  return { version: 1, tasks: projectTasks(todos, id, rows) };
}
function projectTasks(todos, id, rows) {
  const tasks = rows.map(t => ({ ...t, ownerId: taskOwnerId(t) }));
  const current = currentTasksByAgent(tasks).get(id) || [];
  if (!current.length) return [];
  const names = new Map((todos.agents?.() || []).map(a => [a.id, a.name]));
  return current.map(t => {
    const source = todos.raw(t.id);
    const phases = t.phases?.map(({ id, title, status }) => ({ id, title, status, notes: "" })) || [];
    const phaseIds = new Set(phases.map(p => p.id));
    const waitingFor = (source.delegations || []).filter(h => ["working", "review"].includes(h.state) && (!h.phaseId || phaseIds.has(h.phaseId)) && [h.managerId, h.workerId].includes(id))
      .map(h => ({ employeeId: h.managerId === id ? h.workerId : h.managerId, employeeName: names.get(h.managerId === id ? h.workerId : h.managerId) || (h.managerId === id ? h.workerId : h.managerId), phaseId: h.phaseId || null, kind: h.state === "review" ? h.managerId === id ? "Review received report" : "Await acceptance" : h.managerId === id ? "Await worker report" : "Resume assigned work" }));
    if (t.roles?.includes("Owner")) for (const phase of phases) {
      const worker = source.phases.find(p => p.id === phase.id)?.assigneeId;
      if (worker && worker !== id && !waitingFor.some(w => w.phaseId === phase.id)) waitingFor.push({ employeeId: worker, employeeName: names.get(worker) || worker, phaseId: phase.id, kind: "Await worker report" });
    }
    return { taskId: t.id, code: t.code, title: t.title, revision: source.revision, roles: t.roles || [], phases, waitingFor, source: `task://${t.id}`, next: DEFAULT_CONTINUATION_NEXT };
  });
}

// A card can stay open after an employee loses one or all of its phases.
// Rebuild only changed saved cards, preserving order and refresh exclusions.
function taskStateOptions(todos) {
  return {
    isTaskActive: taskId => todos.isTaskActive(taskId),
    reconcileTasks(id, saved) {
      const changed = new Map();
      for (const task of saved) {
        const row = todos.rows.get(task.taskId);
        if (row && row.revision !== task.revision) changed.set(row.id, row);
      }
      if (!changed.size) return saved;
      const current = projectTasks(todos, id, [...changed.values()]);
      const byId = new Map(current.map(task => [task.taskId, task]));
      return saved.map(task => changed.has(task.taskId) ? byId.get(task.taskId) : task).filter(Boolean);
    },
  };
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
module.exports = { taskContinuation, preserveTaskState, taskStateOptions };
