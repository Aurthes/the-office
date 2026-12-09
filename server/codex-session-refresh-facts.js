"use strict";
const { taskOwnerId } = require("./office-todos");
const { currentTasksByAgent, activeTasksByAgent } = require("../src/lib/office/current-task-responsibility");

const DEFAULT_HIGH_CONTEXT_TOKENS = 150_000;
const MIN_HIGH_CONTEXT_TOKENS = 10_000;
const MAX_HIGH_CONTEXT_TOKENS = 10_000_000;

const nonNegativeInt = value => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null);

function highContextThreshold(env = process.env) {
  const raw = env?.OFFICE_HIGH_CONTEXT_TOKENS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_HIGH_CONTEXT_TOKENS;
  const parsed = Number(String(raw).trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_HIGH_CONTEXT_TOKENS;
  return Math.min(MAX_HIGH_CONTEXT_TOKENS, Math.max(MIN_HIGH_CONTEXT_TOKENS, Math.round(parsed)));
}

// Uniformly compute latest-turn context occupancy in tokens for Codex and
// Antigravity without double-counting cached subsets or reading cumulative totals.
function computeTotalContextTokens(tokenUsage) {
  if (!tokenUsage || typeof tokenUsage !== "object") return null;
  const sample = tokenUsage.last && typeof tokenUsage.last === "object"
    ? tokenUsage.last
    : ("last" in tokenUsage || "total" in tokenUsage) ? null : tokenUsage;
  if (!sample) return null;

  // ACP usage_update shape: { used, size }
  const used = nonNegativeInt(sample.used);
  if (used !== null) return used;

  // Standard camelCase (Codex & Antigravity) or snake_case input fields.
  const input = nonNegativeInt(sample.inputTokens ?? sample.input_tokens);
  // Codex / OpenAI cachedInputTokens is a subset of inputTokens (do not double-count).
  const cachedSubset = nonNegativeInt(sample.cachedInputTokens ?? sample.cached_input_tokens);
  // Anthropic-style cache read/creation tokens are additive to input_tokens.
  const cacheRead = nonNegativeInt(sample.cacheReadTokens ?? sample.cache_read_tokens ?? sample.cache_read_input_tokens);
  const cacheCreate = nonNegativeInt(
    sample.cacheCreationInputTokens ?? sample.cache_creation_input_tokens ?? sample.cacheWriteTokens ?? sample.cache_write_tokens,
  );

  if (input !== null) {
    if (cacheRead !== null || cacheCreate !== null) {
      return input + (cacheRead ?? 0) + (cacheCreate ?? 0);
    }
    return cachedSubset !== null ? Math.max(input, cachedSubset) : input;
  }
  if (cacheRead !== null || cacheCreate !== null) {
    return (cacheRead ?? 0) + (cacheCreate ?? 0);
  }
  if (cachedSubset !== null) return cachedSubset;

  // Last-turn fallback if only totalTokens is reported on `last`.
  const total = nonNegativeInt(sample.totalTokens ?? sample.total_tokens);
  if (total !== null) {
    const output = nonNegativeInt(sample.outputTokens ?? sample.output_tokens);
    return output !== null && total >= output ? total - output : total;
  }
  return null;
}

function contextUsageSummary(tokenUsage, env = process.env) {
  const threshold = highContextThreshold(env);
  const totalContextTokens = computeTotalContextTokens(tokenUsage);
  return {
    totalContextTokens,
    highContextThreshold: threshold,
    highContext: totalContextTokens !== null && totalContextTokens >= threshold,
  };
}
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
  else if (mode === "task") reasons.push(...activeTaskWorkReasons(todos, id, admission?.taskId, admission?.phaseId));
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
function activeTaskWorkReasons(todos, id, incomingTaskId, incomingPhaseId) {
  const tasks = [];
  for (const task of todos.rows.values()) {
    if (task.id === incomingTaskId) {
      if (!incomingPhaseId || task.executionMode !== "phases") continue;
      // On a new phase handoff for an existing phase-mode task, still block if
      // the employee holds active responsibility in any *other* phase of the task.
      const otherPhases = (task.phases || []).filter(p => p.id !== incomingPhaseId);
      const otherDelegations = (task.delegations || []).filter(d => d.phaseId !== incomingPhaseId);
      if (otherPhases.length || otherDelegations.length) {
        tasks.push({ ...task, ownerId: taskOwnerId(task), phases: otherPhases, delegations: otherDelegations });
      }
      continue;
    }
    tasks.push({ ...task, ownerId: taskOwnerId(task) });
  }
  return (activeTasksByAgent(tasks).get(id) || []).map(task => `Current task responsibility in ${task.code}`);
}
module.exports = {
  refreshFacts,
  taskWorkReasons,
  activeTaskWorkReasons,
  DEFAULT_HIGH_CONTEXT_TOKENS,
  MIN_HIGH_CONTEXT_TOKENS,
  MAX_HIGH_CONTEXT_TOKENS,
  highContextThreshold,
  computeTotalContextTokens,
  contextUsageSummary,
};
