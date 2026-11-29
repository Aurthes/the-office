"use strict";
const shortPhaseCode = id => `P-${id.slice(0, 8)}`;
// One current-responsibility projection for sidebar and refresh admission.
// A queued reservation is not work; an actual handoff is a responsibility even
// before its first execution timer starts. Never infer work from names or text.
function currentTasksByAgent(tasks) {
  const result = new Map();
  const begun = p => p.startedAt != null || p.lastStartedAt != null || (p.elapsedMs || 0) > 0;
  const handler = p => p.handlingAgentId || p.assigneeId;
  const open = task => (task.delegations || []).filter(e => ["working", "review"].includes(e.state));
  for (const task of tasks) {
    if (task.archived || task.status === "done") continue;
    const handoffs = open(task);
    const active = phaseId => handoffs.filter(e => e.phaseId === phaseId);
    const normalized = (task.phases || []).map(p => {
      const entry = active(p.id).at(-1);
      return { ...p, handlingAgentId: p.handlingAgentId || (entry ? entry.state === "review" ? entry.managerId : entry.workerId : p.assigneeId),
        reviewerId: p.reviewerId || (entry?.state === "review" ? entry.managerId : null) };
    });
    const phaseMode = task.executionMode === "phases";
    const legacyEntry = !phaseMode && active(undefined).at(-1);
    const legacyHandler = task.handlingAgentId || (legacyEntry ? legacyEntry.state === "review" ? legacyEntry.managerId : legacyEntry.workerId : task.acceptanceManagerId || task.assigneeId);
    const reviewWorker = (phaseId, id) => (task.delegations || []).some(e => e.phaseId === phaseId && e.state === "review" && e.workerId === id);
    const current = normalized.filter(p => p.id && p.completedAt == null && (phaseMode
      ? active(p.id).length > 0 || p.status === "running" || ["paused", "review"].includes(p.status || "") && (begun(p) || p.status === "review" && !!p.assigneeId && reviewWorker(p.id, p.assigneeId))
      : !!p.assigneeId && ["running", "paused"].includes(task.status) && begun(p)));
    const legacyActive = !phaseMode && (handoffs.length > 0 || task.status === "running" || task.status === "paused" && (task.phases || []).some(p => p.completedAt == null && begun(p)));
    const participants = [...handoffs.flatMap(e => [e.managerId, e.workerId]), ...current.flatMap(p => phaseMode ? [handler(p), p.reviewerId, ...(p.assigneeId && reviewWorker(p.id, p.assigneeId) ? [p.assigneeId] : [])] : [p.assigneeId])];
    for (const id of new Set([task.ownerId, ...participants, ...(legacyActive ? [legacyHandler, task.assigneeId] : [])])) {
      if (!id) continue;
      const phases = current.filter(p => id === task.ownerId || active(phaseMode ? p.id : undefined).some(e => e.workerId === id || e.managerId === id) || (phaseMode ? handler(p) === id || p.reviewerId === id || p.assigneeId === id && reviewWorker(p.id, id) : p.assigneeId === id));
      if (!phases.length && (phaseMode || !legacyActive || id !== task.ownerId && legacyHandler !== id && task.assigneeId !== id && !handoffs.some(e => e.workerId === id || e.managerId === id))) continue;
      const assigned = result.get(id) || [];
      if (assigned.some(existing => existing.id === task.id)) continue;
      const roles = [];
      if (id === task.ownerId) roles.push("Owner");
      if (phases.some(p => p.assigneeId === id) || !phaseMode && id === task.assigneeId) roles.push("Assignee");
      if (phases.some(p => p.reviewerId === id) || !phaseMode && id === task.reviewerId) roles.push("Reviewer");
      assigned.push({ id: task.id, title: task.title, code: task.code || task.id, roles, ...(!phaseMode ? { status: task.status } : {}), ...(phases.length ? { phases: phases.flatMap(p => p.id ? [{ id: p.id, code: shortPhaseCode(p.id), title: p.title,
        roles: [...(p.assigneeId === id ? ["Assignee"] : []), ...(p.reviewerId === id ? ["Reviewer"] : [])], status: phaseMode ? p.status || "paused" : task.status === "paused" ? "paused" : "assigned" }] : []) } : {}) });
      result.set(id, assigned);
    }
  }
  return result;
}

module.exports = { currentTasksByAgent };
