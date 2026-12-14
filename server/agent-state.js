"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { readAgentNote, saveAgentNote } = require("./agent-notes");
const KEYS = ["focus", "decisions", "followUp", "links"];
const DEFAULT_CONTINUATION_NEXT = "Read this task's current documentation and phase before resuming; preserve its recorded responsibilities.";
const MAX_CHARS = 6000, MAX_BYTES = 18000, MAX_SECTION = 2400;
const EMPTY = () => Object.fromEntries(KEYS.map(key => [key, ""]));
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
function sections(value, status = 400) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== KEYS.length
    || KEYS.some(key => !Object.hasOwn(value, key) || typeof value[key] !== "string" || value[key].length > MAX_SECTION)
    || Object.values(value).join("").length > MAX_CHARS || Buffer.byteLength(Object.values(value).join(""), "utf8") > MAX_BYTES) {
    fail(status, "Agent State requires four text sections, at most 2,400 characters each and 6,000 characters / 18,000 UTF-8 bytes in total.");
  }
  return Object.fromEntries(KEYS.map(key => [key, value[key]]));
}
function continuation(value, status = 400) {
  if (value == null) return null;
  const str = x => typeof x === "string";
  if (!value || Object.keys(value).some(k => !["version", "tasks", "historySource"].includes(k)) || value.version !== 1 || !Array.isArray(value.tasks)
    || value.tasks.some(t => !t || !str(t.taskId) || !str(t.code) || !str(t.title) || !Number.isSafeInteger(t.revision) || t.revision < 1
      || t.source !== `task://${t.taskId}` || !str(t.next) || !Array.isArray(t.roles) || t.roles.some(r => !["Owner", "Assignee", "Reviewer"].includes(r))
      || !Array.isArray(t.phases) || t.phases.some(p => !p || !str(p.id) || !str(p.title) || !str(p.status) || !str(p.notes))
      || !Array.isArray(t.waitingFor) || t.waitingFor.some(w => !w || !str(w.employeeId) || !(w.phaseId === null || str(w.phaseId)) || !str(w.kind) || w.employeeName !== undefined && !str(w.employeeName)))
    || value.historySource && (!str(value.historySource.employeeId) || !Number.isSafeInteger(value.historySource.conversationVersion) || value.historySource.conversationVersion < 1 || !(value.historySource.turnId === null || str(value.historySource.turnId)))) fail(status, "Saved task continuation is invalid.");
  return value;
}
const DEFAULT_MAX_PHASE_NOTE_CHARS = 200;
const DEFAULT_MAX_CONTINUATION_TASKS = 6;
function clipPhaseNote(notes, maxChars = DEFAULT_MAX_PHASE_NOTE_CHARS) {
  const normalized = String(notes || "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (!Number.isFinite(maxChars) || maxChars <= 0 || normalized.length <= maxChars) return normalized;
  if (maxChars === 1) return "…";
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}
function isUrgentContinuationTask(task) {
  if (Array.isArray(task?.waitingFor) && task.waitingFor.length > 0) return true;
  return Array.isArray(task?.phases) && task.phases.some(p => p?.status === "running" || p?.status === "review");
}
function compactContinuation(value, { isTaskActive, maxPhaseNoteChars = DEFAULT_MAX_PHASE_NOTE_CHARS, maxTasks = DEFAULT_MAX_CONTINUATION_TASKS } = {}) {
  if (!value) return value;
  const filterTasks = typeof isTaskActive === "function";
  const safeIsTaskActive = taskId => {
    try { return isTaskActive(taskId) !== false; }
    catch { return true; }
  };
  const filtered = filterTasks ? value.tasks.filter(t => safeIsTaskActive(t.taskId)) : value.tasks;
  // A refresh must not drop live handoffs to meet the background task budget.
  let capped = filtered;
  if (Number.isFinite(maxTasks) && maxTasks > 0 && filtered.length > maxTasks) {
    const urgent = filtered.filter(isUrgentContinuationTask);
    capped = urgent.concat(filtered.filter(t => !isUrgentContinuationTask(t)).slice(0, Math.max(0, maxTasks - urgent.length)));
  }
  const omittedTasks = filtered.length - capped.length;
  const tasks = capped.map(t => ({
    taskId: t.taskId,
    code: t.code,
    title: t.title,
    revision: t.revision,
    roles: t.roles,
    phases: t.phases.map(p => {
      const notes = clipPhaseNote(p.notes, maxPhaseNoteChars);
      return { id: p.id, title: p.title, status: p.status, ...(notes ? { notes } : {}) };
    }),
    ...(t.waitingFor && t.waitingFor.length ? { waitingFor: t.waitingFor } : {}),
    ...(t.source && t.source !== `task://${t.taskId}` ? { source: t.source } : {}),
    ...(t.next && t.next !== DEFAULT_CONTINUATION_NEXT ? { next: t.next } : {}),
  }));
  if (!tasks.length && !value.historySource) return null;
  return {
    version: value.version,
    ...(value.historySource ? { historySource: value.historySource } : {}),
    tasks,
    ...(omittedTasks > 0 ? { omittedTasks } : {}),
  };
}
class AgentStates {
  constructor(directory, agent, options = {}) {
    this.directory = directory;
    this.agent = agent;
    this.reconcileTasks = options?.reconcileTasks;
    this.isTaskActive = typeof options?.isTaskActive === "function" ? options.isTaskActive : null;
  }
  check(id) {
    if (typeof id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) fail(400, "A stable Office employee ID is required.");
    this.agent(id); // Resolve Office identity, never a display name or native ID.
    for (const file of [this.directory, path.join(this.directory, `${id}.json`)]) {
      try { if (fs.lstatSync(file).isSymbolicLink()) fail(503, "Agent State storage is unavailable."); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  read(id) {
    this.check(id);
    let note;
    try { note = readAgentNote(id, this.directory); }
    catch { fail(503, "Agent State could not be read. Try again."); }
    let value = EMPTY(), carried = null;
    if (note.revision) {
      try {
        const record = JSON.parse(note.text);
        if (record.sections && Object.keys(record).every(k => ["sections", "continuation"].includes(k))) {
          value = sections(record.sections, 503); carried = continuation(record.continuation, 503);
        } else value = sections(record, 503);
      }
      catch { fail(503, "Saved Agent State is invalid. It has not been replaced."); }
    }
    return { id, sections: value, ...(carried ? { continuation: carried } : {}), revision: note.revision, updatedAt: note.updatedAt };
  }
  save(id, input) {
    this.check(id);
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["sections", "revision"].includes(key))
      || !Number.isSafeInteger(input.revision) || input.revision < 0) fail(400, "A valid Agent State revision and sections are required.");
    const value = sections(input.sections);
    const previous = this.read(id); // Never overwrite authored State or managed continuation through Notes.
    const carried = previous.continuation;
    let note;
    try { note = saveAgentNote(id, { text: JSON.stringify(carried ? { sections: value, continuation: carried } : value), revision: input.revision }, this.directory); }
    catch (error) {
      fail(error.status === 409 ? 409 : 503, error.status === 409 ? "Agent State changed. Read the saved revision before saving again." : "Agent State could not be saved. Read it before retrying.");
    }
    return { id, sections: value, ...(carried ? { continuation: carried } : {}), revision: note.revision, updatedAt: note.updatedAt };
  }
  saveContinuation(id, input) {
    const previous = this.read(id), value = continuation(input.continuation);
    if (previous.revision !== input.revision) fail(409, "Agent State changed before saving task continuation.");
    if (JSON.stringify(previous.continuation || null) === JSON.stringify(value) || !previous.continuation && !value.tasks.length) return previous;
    try { saveAgentNote(id, { revision: input.revision, text: JSON.stringify({ sections: previous.sections, continuation: value }) }, this.directory); }
    catch (error) { fail(error.status === 409 ? 409 : 503, "Task continuation was not saved. The original conversation is retained."); }
    return this.read(id);
  }
  // Refresh uses its guarded snapshot. A normal turn projects the latest read.
  modelContext(state) {
    const saved = state.continuation;
    const current = saved?.tasks.length && this.reconcileTasks
      ? { ...saved, tasks: this.reconcileTasks(state.id, saved.tasks) } : saved;
    const compacted = compactContinuation(current, { isTaskActive: this.isTaskActive });
    const out = { status: "available", ...state };
    if (compacted) out.continuation = compacted;
    else delete out.continuation;
    return out;
  }
  context(id) {
    try { return this.modelContext(this.read(id)); }
    catch { return { id, status: "unavailable", message: "Agent State could not be read. Do not assume a saved memory exists." }; }
  }
}
module.exports = { AgentStates, KEYS, MAX_CHARS, MAX_BYTES, MAX_SECTION, DEFAULT_CONTINUATION_NEXT, DEFAULT_MAX_CONTINUATION_TASKS, compactContinuation };
