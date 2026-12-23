const { openDelegations } = require("./office-todos");

function addressError(kind, hint, prefix = "Office session is missing or archived") {
  const code = "OFFICE_ADDRESS_" + kind;
  return Object.assign(new Error(`${prefix} [${code}] ${hint}`), { code });
}

function actorError(prefix) {
  return addressError("INVALID_ACTOR", "Use your own Office agentId as actorId.", prefix);
}

function diagnose(store, todos, runtime, actorId, id) {
  const sessions = store.data.sessions;
  const fail = (kind, label, candidates = []) => {
    const ids = [...new Set(candidates.filter(Boolean))];
    const candidate = ids.length === 1 && ids[0] !== actorId &&
      sessions.some(row => row.id === ids[0] && !row.archived) ? ids[0] : null;
    return addressError(kind, `threadId: ${label}. Use the recipient's active Office session ID from managers/directReports or the current assignment.` +
      (candidate ? ` Verify candidate threadId=${candidate}.` : ""));
  };
  if (!id || typeof id !== "string") return fail("UNKNOWN", "missing ID");
  if (sessions.some(row => row.id === id && row.archived)) return fail("ARCHIVED", "archived Office session");
  const native = sessions.filter(row => row.codexThreadId === id ||
    [...runtime.records.values()].some(({ adapter }) => adapter?.sessions?.get?.(row.id)?.nativeId === id));
  if (native.length) return fail("IS_NATIVE", "native session ID", native.map(row => row.id));

  for (const task of todos.rows.values()) {
    const phase = task.phases?.find(item => item.id === id);
    const handoff = task.delegations?.find(item => item.id === id);
    if (!phase && !handoff && task.id !== id && task.code !== id.toUpperCase()) continue;
    const active = task.archived ? [] : openDelegations(task);
    const peer = entry => entry.workerId === actorId ? entry.managerId : entry.workerId;
    if (handoff) return fail("IS_HANDOFF", "handoff ID", active.includes(handoff) ? [peer(handoff)] : []);
    if (phase) {
      const peers = active.filter(entry => entry.phaseId === id).map(peer);
      return fail("IS_PHASE", "phase ID", peers.length || task.archived ? peers : [phase.assigneeId]);
    }
    return fail("IS_TASK", task.id === id ? "task ID" : "task number", active.map(peer));
  }
  return fail("UNKNOWN", "unknown ID");
}

function checkAddress(store, todos, runtime, { actorId, threadId }) {
  try { store.get(actorId); }
  catch (error) { throw actorError(error.message); }
  try { store.get(threadId); }
  catch { throw diagnose(store, todos, runtime, actorId, threadId); }
}

module.exports = { checkAddress, actorError };
