"use strict";
const { refreshIntent } = require("./codex-refresh-intent");
const { urgency } = require("./office-delivery");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { taskReplyContext } = require("./office-reply-context");
const { taskTracking, bookkeeping } = require("./office-todo-progress");
const { TASK_FIELD_LIMITS } = require("./office-task-authoring");
const { ceo: CEO_ID } = require("../src/lib/office/identities.json");
const uuid = () => crypto.randomUUID();
const DEFAULT_MAX_HOT_ARCHIVED = 200;
const MAX_DOCUMENTATION_LENGTH = TASK_FIELD_LIMITS.documentation;
const reviewEventSummary = value => value.length > TASK_FIELD_LIMITS.reviewEventNotesSummary
  ? `${value.slice(0, TASK_FIELD_LIMITS.reviewEventNotesSummary - 1)}…`
  : value;
const UUID_JSON_RE = /^[a-f0-9-]{36}\.json$/;
const taskCodeNumber = code => typeof code === "string" && /^T[1-9]\d*$/.test(code) && Number.isSafeInteger(Number(code.slice(1))) ? Number(code.slice(1)) : 0;
const taskLinkSummary = row => ({ id: row.id, code: row.code, title: row.title, status: row.status });
const compareChildTasks = (a, b) => (a.createdAt || 0) - (b.createdAt || 0)
  || taskCodeNumber(a.code) - taskCodeNumber(b.code)
  || String(a.code || "").localeCompare(String(b.code || ""))
  || String(a.id || "").localeCompare(String(b.id || ""));
const parseMaxHotArchived = value => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? value : null;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
};
const archiveSortTime = row => row.completedAt || row.lastUpdateAt || row.createdAt || 0;
const isEvictableArchived = row => (row.archived || row.status === "done") && !row.phases.some(p => p.status === "running" || p.startedAt != null);
const text = (value, name, max, empty = false) => {
  if (typeof value !== "string" || (!empty && !value.trim())) throw new Error(`${name} must contain ${empty ? "0" : "1"}–${max} characters`);
  if (value.length > max) throw new Error(`${name} must contain ${empty ? "0" : "1"}–${max} characters (got ${value.length}, ${value.length - max} over limit)`);
  return value.trim();
};
const duration = (phase, now) => phase.elapsedMs + (phase.startedAt == null ? 0 : Math.max(0, now - phase.startedAt));
const completionTime = row => {
  if (row.status !== "done") return null;
  if (Number.isFinite(row.completedAt)) return row.completedAt;
  const times = row.phases.map(phase => phase.completedAt);
  return times.length && times.every(time => Number.isFinite(time)) ? Math.max(...times) : null;
};
const openDelegations = row => (row.delegations || []).filter(entry => !["accepted", "recalled"].includes(entry.state));
const activeDelegation = (row, phaseId) => openDelegations(row).findLast(entry => entry.phaseId === phaseId);
const isPhaseTask = row => row.executionMode === "phases";
const isTaskMetadataEdit = input => ["watcherIds", "priority"].some(key => Object.hasOwn(input, key)) && Object.keys(input).every(key => ["id", "revision", "actorId", "source", "requestId", "watcherIds", "priority"].includes(key));
const priorityValue = value => {
  if (value == null) return null;
  if (!Number.isInteger(value) || value < 1 || value > 999) throw new Error("Priority must be an integer from 1 to 999 or null");
  return value;
};
// Legacy owners need recorded acceptance or one connected original handoff.
// Missing evidence stays missing; an explicitly cleared owner stays cleared.
const taskOwnerId = row => {
  if (!row) return undefined;
  if (Object.hasOwn(row, "ownerId")) return row.ownerId;
  const handoffs = row.delegations || [], root = handoffs[0]?.managerId;
  if (!root) return row.acceptanceManagerId || undefined;
  const connected = new Set([root]);
  for (const entry of handoffs) {
    if (!connected.has(entry.managerId)) return undefined;
    connected.add(entry.workerId);
  }
  if (row.acceptanceManagerId && !connected.has(row.acceptanceManagerId)) return undefined;
  return root;
};
// A new Owner can relinquish only their own old upstream, after its children
// have closed. This is a recorded transfer, never acceptance of another worker.
const canTransferOwnHandoff = (row, entry, actorId) => isPhaseTask(row) && !!actorId && !!entry &&
  taskOwnerId(row) === actorId && entry.workerId === actorId && entry.managerId !== actorId &&
  activeDelegation(row, entry.phaseId)?.id === entry.id;
// Execution attribution and the person handling the workflow are separate.
const handlingAgentId = (row, phaseId) => {
  const entry = activeDelegation(row, phaseId);
  const phase = phaseId && row.phases?.find(p => p.id === phaseId);
  return entry ? entry.state === "review" ? entry.managerId : entry.workerId : isPhaseTask(row)
    ? phase?.assigneeId || phase?.acceptanceManagerId || taskOwnerId(row) : row.acceptanceManagerId || row.assigneeId;
};
class OfficeTodos {
  constructor(directory, { projects, agents, changed = () => {}, now = Date.now, replyContext = () => null, activeTurn = () => null, maxHotArchived } = {}) {
    this.directory = path.join(directory, "todos"); this.coldDirectory = path.join(directory, "todos-cold"); this.metaPath = path.join(this.directory, "meta.json");
    this.maxHotArchived = parseMaxHotArchived(maxHotArchived) ?? parseMaxHotArchived(process.env.OFFICE_MAX_HOT_ARCHIVED) ?? DEFAULT_MAX_HOT_ARCHIVED;
    this.projects = projects; this.agents = agents; this.changed = changed; this.now = now;
    this.replyContext = replyContext; this.activeTurn = activeTurn;
    this.rows = new Map(); this.requests = new Map(); this.bindings = new Map();
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    for (const file of fs.readdirSync(this.directory).filter(file => UUID_JSON_RE.test(file))) {
      const row = JSON.parse(fs.readFileSync(path.join(this.directory, file), "utf8"));
      const checkpointAt = row.savedAt;
      let separated = false;
      if (row.version !== 1 || `${row.id}.json` !== file || !Array.isArray(row.phases) || !Number.isInteger(row.revision)) throw new Error("Invalid to-do state; refusing to overwrite it");
      if (row.executionMode !== undefined && !isPhaseTask(row)) throw new Error("Invalid phase execution mode");
      if (isPhaseTask(row)) this.validatePhases(row);
      this.materializeOwner(row);
      this.rows.set(row.id, row); if (row.requestId) this.requests.set(row.requestId, row.id);
      if (!isPhaseTask(row) && row.status !== "done" && row.delegations?.length && !Object.hasOwn(row, "acceptanceManagerId")) {
        const entry = activeDelegation(row);
        let owner = entry?.managerId || row.assigneeId;
        for (let i = row.delegations.indexOf(entry || row.delegations.at(-1)) - 1; i >= 0; i--) {
          const parent = row.delegations[i];
          if (parent.workerId === owner && parent.state === "working") owner = parent.managerId;
        }
        row.acceptanceManagerId = owner;
        // The old submit branch explicitly assigned the reviewer. Recover only
        // that provable case, never guess from names or rewrite completed work.
        if (entry?.state === "review" && row.assigneeId === entry.managerId) {
          row.assigneeId = entry.workerId; row.assigneeName = this.agents().find(agent => agent.id === entry.workerId)?.name || entry.workerId;
        }
        row.revision++; this.event(row, "Separated execution assignment from manager acceptance", { source: "system", name: "Office" }); separated = true;
      }
      if (row.phases.some(p => p.startedAt != null)) {
        this.stopClock(row, checkpointAt); row.revision++;
        this.event(row, "Office restarted; activity timers stopped at the last checkpoint", { source: "system" }); this.save(row);
      } else if (separated) this.save(row);
      if (row.status === "done" && (!row.archived || row.completedAt !== completionTime(row))) {
        const needsArchive = !row.archived;
        row.completedAt = completionTime(row); row.archived = true; row.revision++;
        if (needsArchive) this.event(row, "Completed task automatically archived", { source: "system", name: "Office" });
        this.save(row);
      }
    }
    // Completed codes are retained: an old reference must never name another task.
    const codes = new Set();
    let maxHotCode = 0;
    for (const row of this.rows.values()) if (row.code !== undefined) {
      const num = taskCodeNumber(row.code);
      if (!num || codes.has(row.code)) throw new Error("Invalid or duplicate task code; refusing to overwrite it");
      codes.add(row.code);
      if (num > maxHotCode) maxHotCode = num;
    }
    const metaLastCode = this.readMetaLastCode();
    const maxColdCode = this.scanColdMaxCode();
    this.persistedLastCode = metaLastCode;
    this.lastCode = Math.max(metaLastCode ?? 0, maxHotCode, maxColdCode);
    for (const row of [...this.rows.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) if (row.code === undefined) {
      row.code = this.nextCode(); this.save(row, false);
    }
    if (this.persistedLastCode !== this.lastCode) this.saveMeta();
    this.rolloverArchived();
  }
  readMetaLastCode() {
    if (!fs.existsSync(this.metaPath)) return null;
    const meta = JSON.parse(fs.readFileSync(this.metaPath, "utf8"));
    if (!meta || meta.version !== 1 || !Number.isSafeInteger(meta.lastCode) || meta.lastCode < 0) throw new Error("Invalid to-do metadata; refusing to overwrite it");
    return meta.lastCode;
  }
  scanColdMaxCode() {
    if (!fs.existsSync(this.coldDirectory)) return 0;
    let maxCode = 0;
    for (const file of fs.readdirSync(this.coldDirectory).filter(file => UUID_JSON_RE.test(file))) {
      const row = JSON.parse(fs.readFileSync(path.join(this.coldDirectory, file), "utf8"));
      const num = taskCodeNumber(row?.code);
      if (num > maxCode) maxCode = num;
    }
    return maxCode;
  }
  saveMeta() {
    const file = this.metaPath, temporary = `${file}.${uuid()}.tmp`;
    try { fs.writeFileSync(temporary, JSON.stringify({ version: 1, lastCode: this.lastCode }) + "\n", { mode: 0o600, flag: "wx" }); fs.renameSync(temporary, file); }
    finally { fs.rmSync(temporary, { force: true }); }
    this.persistedLastCode = this.lastCode;
  }
  nextCode() {
    const next = this.lastCode + 1;
    if (!Number.isSafeInteger(next)) throw new Error("Task codes have reached their limit");
    this.lastCode = next;
    this.saveMeta();
    return `T${next}`;
  }
  rolloverArchived() {
    const eligible = [...this.rows.values()].filter(isEvictableArchived);
    const overflowCount = eligible.length - this.maxHotArchived;
    if (overflowCount <= 0) return [];
    eligible.sort((a, b) => archiveSortTime(a) - archiveSortTime(b) || a.id.localeCompare(b.id));
    const overflow = eligible.slice(0, overflowCount);
    for (const row of overflow) {
      const num = taskCodeNumber(row.code);
      if (num > this.lastCode) this.lastCode = num;
    }
    this.saveMeta();
    fs.mkdirSync(this.coldDirectory, { recursive: true, mode: 0o700 });
    const evicted = [];
    for (const row of overflow) {
      const source = path.join(this.directory, `${row.id}.json`);
      const target = path.join(this.coldDirectory, `${row.id}.json`);
      if (fs.existsSync(source)) fs.renameSync(source, target);
      this.rows.delete(row.id);
      if (row.requestId && this.requests.get(row.requestId) === row.id) this.requests.delete(row.requestId);
      evicted.push(row.id);
    }
    return evicted;
  }
  actor(input = {}) {
    if (input.actorId) { const agent = this.agents().find(a => a.id === input.actorId); if (!agent) throw new Error("Choose an existing Office agent"); return { source: "agent", id: agent.id, name: agent.name }; }
    return { source: input.source === "system" ? "system" : "user", name: input.source === "system" ? "Office" : "User" };
  }
  event(row, message, actor, details = {}) { if (!bookkeeping(message)) row.lastUpdateAt = this.now(); row.events.push({ at: this.now(), message, actor, ...details }); row.events = row.events.slice(-100); }
  materializeOwner(row, writing = false) {
    if (Object.hasOwn(row, "ownerId")) return;
    const ownerId = taskOwnerId(row);
    // An existing write freezes unknown legacy ownership as unassigned, so a
    // later handoff cannot manufacture a different historical owner.
    if (ownerId !== undefined || writing) Object.assign(row, { ownerId: ownerId ?? null, ownerName: ownerId ? this.agents().find(agent => agent.id === ownerId)?.name || ownerId : null });
  }
  save(row, checkpoint = true) {
    if (checkpoint) { this.materializeOwner(row, true); row.savedAt = this.now(); }
    const file = path.join(this.directory, `${row.id}.json`), temporary = `${file}.${uuid()}.tmp`;
    try { fs.writeFileSync(temporary, JSON.stringify(row) + "\n", { mode: 0o600, flag: "wx" }); fs.renameSync(temporary, file); }
    finally { fs.rmSync(temporary, { force: true }); }
    this.rows.set(row.id, row);
  }
  isTaskActive(id) {
    const row = this.rows.get(id);
    if (row) return row.status !== "done" && !row.archived;
    // Only archived or completed cards roll over. An unknown ID alone is
    // insufficient evidence to discard a saved responsibility.
    const file = `${id}.json`;
    return !UUID_JSON_RE.test(file) || !fs.lstatSync(path.join(this.coldDirectory, file), { throwIfNoEntry: false })?.isFile();
  }
  raw(id) {
    const code = typeof id === "string" ? id.trim().toUpperCase() : "";
    const row = this.rows.get(id) || (/^T[1-9]\d*$/.test(code) && [...this.rows.values()].find(row => row.code === code));
    if (!row) throw new Error("To-do is missing"); return row;
  }
  readColdRow(id) {
    if (typeof id !== "string" || !UUID_JSON_RE.test(`${id}.json`)) return null;
    const file = path.join(this.coldDirectory, `${id}.json`);
    try {
      if (!fs.existsSync(file)) return null;
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  }
  lookupRow(id) {
    if (typeof id !== "string" || !id) return null;
    return this.rows.get(id) || this.readColdRow(id);
  }
  resolveParentTaskId(value, selfId = null) {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string" || !value.trim()) throw new Error("parentTaskId must be a non-empty task ID or code");
    const trimmed = value.trim();
    const upper = trimmed.toUpperCase();
    let parent = this.rows.get(trimmed)
      || (/^T[1-9]\d*$/.test(upper) ? [...this.rows.values()].find(row => row.code === upper) : null)
      || this.readColdRow(trimmed);
    if (!parent && /^T[1-9]\d*$/.test(upper) && fs.existsSync(this.coldDirectory)) {
      for (const file of fs.readdirSync(this.coldDirectory).filter(file => UUID_JSON_RE.test(file))) {
        try {
          const cold = JSON.parse(fs.readFileSync(path.join(this.coldDirectory, file), "utf8"));
          if (cold?.code === upper) { parent = cold; break; }
        } catch { /* ignore unreadable cold entry */ }
      }
    }
    if (!parent) throw new Error(`Parent task not found: ${trimmed}`);
    if (selfId && parent.id === selfId) throw new Error("Parent task cannot reference itself");
    return parent.id;
  }
  stopClock(row, now = this.now(), phaseId) { for (const phase of row.phases) if ((!phaseId || phase.id === phaseId) && phase.startedAt != null) { phase.elapsedMs = duration(phase, now); phase.startedAt = null; } }
  run(row) {
    this.stopClock(row); const phase = row.phases.find(p => p.completedAt == null);
    row.status = phase ? "running" : "done"; if (phase) { phase.startedAt = this.now(); row.lastStartedAt = this.now(); }
  }
  references(input, previous) {
    const departmentId = input.departmentId === undefined ? previous?.departmentId ?? null : input.departmentId;
    const assigneeId = input.assigneeId === undefined ? previous?.assigneeId ?? null : input.assigneeId;
    const ownerId = input.ownerId === undefined ? taskOwnerId(previous) : input.ownerId;
    const department = departmentId == null ? { name: "Open Workspace" } : this.projects().find(p => p.id === departmentId);
    if (!department && departmentId !== previous?.departmentId) throw new Error("Choose an existing department");
    const agent = assigneeId == null ? null : this.agents().find(a => a.id === assigneeId);
    if (assigneeId != null && !agent && assigneeId !== previous?.assigneeId) throw new Error("Choose an existing agent or Unassigned");
    const owner = ownerId == null ? null : this.agents().find(a => a.id === ownerId);
    if (ownerId != null && !owner && ownerId !== taskOwnerId(previous)) throw new Error("Choose an existing owner or Unassigned");
    let watcherIds = previous?.watcherIds;
    if (input.watcherIds !== undefined) {
      const known = new Set(this.agents().map(agent => agent.id));
      if (!Array.isArray(input.watcherIds) || input.watcherIds.some(id => typeof id !== "string" || !id || !known.has(id) && !previous?.watcherIds?.includes(id))) throw new Error("Choose existing task watchers");
      watcherIds = [...new Set(input.watcherIds)];
    }
    return { ...(watcherIds !== undefined ? { watcherIds } : {}), departmentId, departmentName: department?.name || previous.departmentName, assigneeId, assigneeName: agent?.name || (assigneeId ? previous?.assigneeName : null),
      ...(ownerId !== undefined ? { ownerId, ownerName: owner?.name || (ownerId ? previous?.ownerName || ownerId : null) } : {}) };
  }
  plan(input, previous = [], mode = false) {
    if (!Array.isArray(input) || !input.length) throw new Error("Define at least one phase");
    const seen = new Set();
    return input.map(phase => {
      if (!phase || typeof phase !== "object") throw new Error("Each phase needs a title");
      const old = phase.id ? previous.find(p => p.id === phase.id) : undefined;
      if (phase.id && !old) throw new Error("Phase is missing; refresh the to-do");
      const id = old?.id || uuid(); if (seen.has(id)) throw new Error("Phase IDs must be unique"); seen.add(id);
      const assigneeId = phase.assigneeId === undefined ? old ? old.assigneeId : mode ? null : undefined : phase.assigneeId;
      const agent = this.agents().find(a => a.id === assigneeId);
      if (mode && assigneeId != null && !agent && assigneeId !== old?.assigneeId) throw new Error("Choose an existing phase assignee");
      if (mode && old && old.completedAt != null && (assigneeId !== old.assigneeId || phase.acceptanceManagerId !== undefined && phase.acceptanceManagerId !== old.acceptanceManagerId)) throw new Error("Reopen the phase before changing its recorded assignment");
      if (phase.acceptanceManagerId !== undefined && (!mode || phase.acceptanceManagerId !== null && (typeof phase.acceptanceManagerId !== "string" ||
        !this.agents().some(a => a.id === phase.acceptanceManagerId && !a.archived) && phase.acceptanceManagerId !== old?.acceptanceManagerId))) throw new Error("Choose an existing phase acceptance manager or Unassigned");
      const notes = old && (phase.notes === undefined || phase.notes === old.notes)
        ? (old.notes ?? "")
        : text(phase.notes ?? "", "Phase notes", TASK_FIELD_LIMITS.phaseNotes, true);
      return { ...(old || {}), ...(mode && phase.acceptanceManagerId !== undefined ? { acceptanceManagerId: phase.acceptanceManagerId } : {}), ...(mode ? { ...(assigneeId !== undefined ? { assigneeId, assigneeName: agent?.name || old?.assigneeName || null } : {}), status: old?.status || (old?.completedAt != null ? "done" : "queued") } : {}), id, title: text(phase.title, "Phase title", 160), notes,
        elapsedMs: old?.elapsedMs || 0, startedAt: old?.startedAt ?? null, completedAt: old?.completedAt ?? null };
    });
  }
  appendPlan(input, row) {
    const phases = input.appendPhases;
    if (!Array.isArray(phases) || !phases.length || phases.length > 20) throw new Error("Append 1–20 new phases per request");
    if (phases.some(p => !p || Object.hasOwn(p, "id"))) throw new Error("New phases must omit id");
    const added = this.plan(phases, [], isPhaseTask(row));
    if (isPhaseTask(row)) this.assignmentReviewers({ ...row, phases: added }, [], phases);
    return [...row.phases, ...added];
  }
  editPlan(input, row) {
    if (input.appendPhases !== undefined && ["phases", "phasePatch", "removedPhaseIds", "restorePhase"].some(key => input[key] !== undefined)) throw new Error("Use appendPhases separately from replacing, patching, deleting or restoring phases");
    if (input.phasePatch !== undefined) {
      const patch = input.phasePatch;
      if (!patch || typeof patch !== "object" || Array.isArray(patch) || typeof patch.id !== "string"
        || Object.keys(patch).some(key => !["id", "title", "notes", "assigneeId", "acceptanceManagerId"].includes(key))) throw new Error("Choose one existing phase and only title, notes, assigneeId or acceptanceManagerId to patch");
      if (input.phases !== undefined || input.removedPhaseIds !== undefined || input.restorePhase !== undefined) throw new Error("Use phasePatch separately from replacing, deleting or restoring phases");
      if (!row.phases.some(p => p.id === patch.id)) throw new Error("Phase is missing; refresh the to-do");
      if (!isPhaseTask(row) && (patch.assigneeId !== undefined || patch.acceptanceManagerId !== undefined)) throw new Error("Legacy tasks use task-level assignment");
      input = { ...input, phases: row.phases.map(p => p.id === patch.id ? { ...p, ...patch, ...(Object.hasOwn(patch, "acceptanceManagerId") ? {} : { acceptanceManagerId: undefined }) } : p) };
    }
    if (input.removedPhaseIds !== undefined && input.phases === undefined) throw new Error("removedPhaseIds requires the complete phases plan");
    if (input.phases !== undefined) {
      if (!Array.isArray(input.phases)) throw new Error("Define the complete phases plan");
      // Validate IDs before interpreting omissions, preserving the ordinary unknown-ID guard.
      const next = this.plan(input.phases, row.phases, isPhaseTask(row));
      const missing = row.phases.filter(p => !next.some(n => n.id === p.id)).map(p => p.id);
      const removed = input.removedPhaseIds ?? [];
      if (!Array.isArray(removed) || removed.some(id => typeof id !== "string") || new Set(removed).size !== removed.length
        || removed.length !== missing.length || missing.some(id => !removed.includes(id))) throw new Error("Removing phases requires removedPhaseIds matching every omitted old ID. Keep the full plan or use phasePatch for a local edit");
    }
    return input;
  }
  removedPhase(row, phase, actor) {
    this.event(row, `Removed phase: ${phase.title} (${Math.round(phase.elapsedMs / 1000)}s)`, actor,
      { removedPhase: { index: row.phases.findIndex(p => p.id === phase.id), phase: structuredClone(phase) } });
  }
  restorePhase(input) {
    const previous = this.raw(input.id);
    if (input.revision !== previous.revision) {
      if (isPhaseTask(previous)) throw this.revisionConflict(previous, input, "edit");
      throw new Error("This to-do changed. Refresh it before saving");
    }
    const actor = this.actor(input), recovery = input.restorePhase, p = recovery?.phase;
    if (Object.keys(input).some(k => !["id", "revision", "actorId", "source", "requestId", "restorePhase"].includes(k))) throw new Error("Restore only the original phase; edit other fields separately");
    if (!isPhaseTask(previous) || previous.archived || previous.status === "done") throw new Error("Restore an unexecuted phase only in an unfinished phase-mode task");
    const keys = ["id", "title", "notes", "assigneeId", "assigneeName", "status", "elapsedMs", "startedAt", "completedAt"];
    if (!recovery || typeof recovery !== "object" || Array.isArray(recovery) || Object.keys(recovery).some(k => !["phase", "index", "sourceRevision", "sourceItemId", "sourceReceiptSha256"].includes(k))
      || !p || typeof p !== "object" || Array.isArray(p) || keys.some(k => !Object.hasOwn(p, k))
      || Object.keys(p).some(k => ![...keys, "acceptanceManagerId"].includes(k)) || p.acceptanceManagerId !== undefined && p.acceptanceManagerId !== null && typeof p.acceptanceManagerId !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(p.id || "") || p.status !== "queued" || p.elapsedMs !== 0 || p.startedAt !== null || p.completedAt !== null
      || !(p.assigneeId === null && p.assigneeName === null || typeof p.assigneeId === "string" && typeof p.assigneeName === "string" && this.agents().some(a => a.id === p.assigneeId))
      || !Number.isInteger(recovery.index) || recovery.index < 0 || recovery.index > previous.phases.length) throw new Error("Restore the exact queued, zero-time, unstarted original phase and its position");
    text(p.title, "Phase title", 160); text(p.notes, "Phase notes", TASK_FIELD_LIMITS.legacyRestorePhaseNotes, true);
    if (previous.phases.some(phase => phase.id === p.id)) throw new Error("This phase already exists; no duplicate was restored");
    if ((previous.delegations || []).some(e => e.phaseId === p.id)) throw new Error("Cannot restore a phase with execution or handoff history");
    const deleted = [...previous.events].reverse().find(e => e.removedPhase?.phase.id === p.id || !e.removedPhase && e.message === `Removed phase: ${p.title} (0s)`);
    if (!deleted) throw new Error("No matching phase deletion is retained for this task");
    let source;
    if (deleted.removedPhase) {
      if (deleted.removedPhase.index !== recovery.index || !isDeepStrictEqual(deleted.removedPhase.phase, p)) throw new Error("Restoration differs from the retained original phase snapshot");
      source = { basis: "retainedDeletion", deletedAt: deleted.at };
    } else {
      // Old summaries cannot verify an identity. Record the caller's explicitly
      // reviewed receipt, not a claim that Office read or authenticated that file.
      if (!Number.isInteger(recovery.sourceRevision) || recovery.sourceRevision < 1 || recovery.sourceRevision >= previous.revision
        || typeof recovery.sourceItemId !== "string" || !recovery.sourceItemId.trim() || recovery.sourceItemId.length > 200
        || !/^[a-f0-9]{64}$/.test(recovery.sourceReceiptSha256 || "")) throw new Error("Legacy deletion needs the reviewed original receipt revision, item ID and SHA256; Office does not read evidence files");
      source = { basis: "reviewedReceipt", sourceRevision: recovery.sourceRevision, sourceItemId: recovery.sourceItemId, sourceReceiptSha256: recovery.sourceReceiptSha256, deletedAt: deleted.at };
    }
    if (previous.events.some(e => e.restoredPhase?.id === p.id && e.at >= deleted.at)) throw new Error("This deletion was already restored");
    const row = structuredClone(previous); row.phases.splice(recovery.index, 0, structuredClone(p));
    this.validatePhases(row); row.revision++; row.updatedAt = this.now();
    this.event(row, `Restored unexecuted phase: ${p.title}`, actor, { restoredPhase: { id: p.id, index: recovery.index, source } });
    this.save(row); this.changed(row.id); return this.get({ id: row.id });
  }
  runningExecution(row, phase) {
    const activity = phase ? phase.activity : row.activity;
    if (row.archived || row.status === "done" || phase?.completedAt != null || !activity?.turnId || !activity.requestId
      || this.activeTurn(activity.agentId) !== activity.turnId) return null;
    const scope = this.executionScope(activity.agentId);
    return scope?.row.id === row.id && (scope.phase?.id || null) === (phase?.id || null)
      ? { agentId: activity.agentId, turnId: activity.turnId, role: activity.role } : null;
  }
  view(row, full = false, { projects = this.projects(), agents = this.agents(), childrenByParent } = {}) {
    const department = projects.find(p => p.id === row.departmentId), agent = agents.find(a => a.id === row.assigneeId);
    const ownerId = taskOwnerId(row), owner = agents.find(a => a.id === ownerId);
    const handlerId = handlingAgentId(row), handler = agents.find(a => a.id === handlerId), entry = activeDelegation(row);
    const { events, documentation, ...rest } = row;
    delete rest.requestId; delete rest.requestHash;
    const parentTaskId = typeof row.parentTaskId === "string" && row.parentTaskId.trim() && row.parentTaskId !== row.id ? row.parentTaskId.trim() : null;
    if (!parentTaskId) delete rest.parentTaskId;
    else rest.parentTaskId = parentTaskId;
    const parentRow = parentTaskId ? this.lookupRow(parentTaskId) : null;
    const childRows = childrenByParent
      ? (childrenByParent.get(row.id) || [])
      : [...this.rows.values()].filter(other => other.parentTaskId === row.id && other.id !== row.id).sort(compareChildTasks);
    const childTasks = childRows.map(taskLinkSummary);
    if (!full && rest.delegations) rest.delegations = rest.delegations.map(({ id, phaseId, managerId, workerId, state }) => ({ id, ...(phaseId ? { phaseId } : {}), managerId, workerId, state }));
    return { ...rest, ...(parentRow ? { parentTask: taskLinkSummary(parentRow) } : {}), ...(childTasks.length ? { childTasks } : {}), priority: row.priority ?? null, execution: isPhaseTask(row) ? null : this.runningExecution(row), completedAt: completionTime(row), departmentName: department?.name || row.departmentName, assigneeName: agent?.name || row.assigneeName,
      ...(ownerId !== undefined ? { ownerId } : {}), ownerName: owner?.name || row.ownerName || (ownerId ?? null), ownerAvailable: !!owner,
      handlingAgentId: handlerId, handlingAgentName: handler?.name || handlerId, handlingAgentAvailable: !!handler,
      reviewerId: entry?.state === "review" ? entry.managerId : null,
      assigneeAvailable: !!agent, ...(full ? { documentation, events } : {}),
      phases: row.phases.map(phase => {
        const entry = activeDelegation(row, phase.id), handlerId = handlingAgentId(row, phase.id), assignee = agents.find(a => a.id === phase.assigneeId);
        return { ...phase, ...(isPhaseTask(row) ? { execution: this.runningExecution(row, phase) } : {}), ...(!full ? { notes: undefined } : {}), ...(isPhaseTask(row) ? { assigneeName: assignee?.name || phase.assigneeName || null, assigneeAvailable: !!assignee,
          handlingAgentId: handlerId, reviewerId: entry?.state === "review" ? entry.managerId : null, handoffId: entry?.id || null } : {}) };
      }),
      progress: row.phases.filter(p => p.completedAt != null).length, elapsedMs: row.phases.reduce((sum, phase) => sum + duration(phase, this.now()), 0) };
  }
  get(input) { return { todo: this.view(this.raw(input.id), true), serverTime: this.now() }; }
  catalog({ projects = this.projects(), agents = this.agents() } = {}) {
    return { departments: [{ id: null, name: "Open Workspace" }, ...projects.map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))],
      agents: agents.map(({ id, name, projectId, status }) => ({ id, name, projectId, status })) };
  }
  list(input = {}) {
    const childrenByParent = new Map();
    for (const row of this.rows.values()) {
      if (typeof row.parentTaskId === "string" && row.parentTaskId && row.parentTaskId !== row.id) {
        let bucket = childrenByParent.get(row.parentTaskId);
        if (!bucket) { bucket = []; childrenByParent.set(row.parentTaskId, bucket); }
        bucket.push(row);
      }
    }
    for (const bucket of childrenByParent.values()) bucket.sort(compareChildTasks);
    const sources = { projects: this.projects(), agents: this.agents(), childrenByParent };
    const catalog = this.catalog(sources), all = [...this.rows.values()], live = all.filter(row => !row.archived && row.status !== "done");
    const departments = catalog.departments.map(dept => ({ ...dept, total: live.filter(r => r.departmentId === dept.id).length,
      running: live.filter(r => r.departmentId === dept.id && r.status === "running").length, unassigned: live.filter(r => r.departmentId === dept.id && (isPhaseTask(r) ? r.phases.some(p => p.completedAt == null && !p.assigneeId) : !r.assigneeId)).length }));
    let rows = input.status === "done" ? all.filter(row => row.status === "done") : input.status === "archived" ? all.filter(row => row.archived || row.status === "done") : live;
    if (input.departmentId !== undefined) rows = rows.filter(row => row.departmentId === input.departmentId);
    if (input.assigneeId !== undefined) rows = rows.filter(row => isPhaseTask(row) ? row.phases.some(p => (input.assigneeId !== null || p.completedAt == null) && (p.assigneeId ?? null) === input.assigneeId) : row.assigneeId === input.assigneeId);
    if (input.ownerId !== undefined) rows = rows.filter(row => (taskOwnerId(row) ?? null) === input.ownerId);
    if (input.status && !["all", "archived"].includes(input.status)) rows = rows.filter(row => row.status === input.status);
    if (input.query) { const query = text(input.query, "Search", 200).toLowerCase(); rows = rows.filter(r => `${r.code}\n${r.title}\n${r.documentation}\n${r.assigneeName || ""}`.toLowerCase().includes(query)); }
    rows.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    rows.sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity));
    const offset = Math.max(0, Number.isInteger(input.offset) ? input.offset : 0), limit = Math.min(25, Math.max(1, Number.isInteger(input.limit) ? input.limit : 25));
    return { todos: rows.slice(offset, offset + limit).map(row => ({ ...this.view(row, false, sources), ...(input.includeProgress === true ? { tracking: taskTracking(row) } : {}) })), total: rows.length, offset, limit, ...catalog, departments, serverTime: this.now() };
  }
  create(input) {
    const requestId = text(input.requestId, "Creation request ID", 160), hash = crypto.createHash("sha256").update(JSON.stringify({ ...input, requestId: undefined })).digest("hex");
    if (this.requests.has(requestId)) {
      const previous = this.raw(this.requests.get(requestId)); if (previous.requestHash !== hash) throw new Error("Creation request ID conflict");
      return { todo: this.view(previous, true), serverTime: this.now() };
    }
    if (this.rows.size >= 10000) throw new Error("The to-do registry has reached its limit");
    if (input.executionMode !== undefined && input.executionMode !== "phases") throw new Error("Choose a supported execution mode");
    const actor = this.actor(input);
    const priority = priorityValue(input.priority);
    const title = text(input.title, "To-do title", 200);
    const documentation = text(input.documentation || "", "Documentation", MAX_DOCUMENTATION_LENGTH, true);
    const id = uuid();
    const parentTaskId = this.resolveParentTaskId(input.parentTaskId, id);
    const references = this.references({ ...input, ownerId: input.ownerId === undefined ? actor.id || null : input.ownerId });
    if (Array.isArray(input.phases) && input.phases.some(p => p && typeof p === "object" && Object.hasOwn(p, "id"))) throw new Error("New phases must omit id");
    const phases = this.plan(input.phases, [], input.executionMode === "phases");
    if (input.startFirst === true) {
      if (input.executionMode !== "phases" || !actor.id || references.ownerId !== actor.id ||
          (input.phases[0].assigneeId !== undefined && phases[0].assigneeId !== actor.id)) {
        throw new Error("startFirst requires your own first phase on your phase task");
      }
      phases[0].assigneeId = actor.id;
      phases[0].assigneeName = actor.name;
    }
    const row = { ...(input.executionMode ? { executionMode: input.executionMode } : {}), ...(parentTaskId ? { parentTaskId } : {}), version: 1, id, revision: 1, priority, title, documentation, ...references, phases,
      status: "queued", archived: false, completedAt: null, acceptanceManagerId: null, createdAt: this.now(), updatedAt: this.now(), events: [], requestId, requestHash: hash, sourceThreadId: input.sourceThreadId || null };
    if (isPhaseTask(row)) this.assignmentReviewers(row, [], input.phases);
    // Validate availability before allocating a code or persisting a task.
    if (input.startFirst === true) {
      this.beginPhase(row, phases[0], null, {});
      this.summarizePhases(row);
      this.validatePhases(row);
    }
    row.code = this.nextCode();
    const origin = actor.id && this.replyContext(actor.id);
    if (origin) row.replyContext = origin;
    this.event(row, "To-do created", actor);
    if (input.startFirst === true) this.event(row, `Started phase: ${phases[0].title}`, actor);
    this.save(row);
    this.requests.set(requestId, row.id);
    if (input.startFirst === true) this.bindings.set(actor.id, { taskId: row.id, phaseId: phases[0].id, activityId: phases[0].activity.requestId });
    this.changed(row.id);
    return { todo: this.view(row, true), serverTime: this.now() };
  }
  assignmentReviewers(row, previous, requested) {
    for (const phase of row.phases) {
      const old = previous.find(p => p.id === phase.id), input = requested.find(p => p.id === phase.id) || requested[row.phases.indexOf(phase)];
      if (input?.acceptanceManagerId !== undefined) continue;
      // Assignment records a route once. Owner edits and ordinary plan edits do
      // not silently change the reviewer of an existing responsibility.
      if (!old || old.assigneeId == null && phase.assigneeId != null && old.acceptanceManagerId == null || !Object.hasOwn(phase, "acceptanceManagerId") && input?.assigneeId !== undefined) {
        phase.acceptanceManagerId = phase.assigneeId ? row.acceptanceManagerId || taskOwnerId(row) || null : null;
      }
    }
  }
  validatePhases(row) {
    if (!row.phases.length || new Set(row.phases.map(p => p.id)).size !== row.phases.length) throw new Error("Invalid phase plan");
    for (const phase of row.phases) {
      if (!phase.id || !["queued", "running", "paused", "review", "done"].includes(phase.status) || (phase.assigneeId != null && typeof phase.assigneeId !== "string")) throw new Error("Invalid phase execution state");
      if (typeof phase.id !== "string" || !Number.isFinite(phase.elapsedMs) || phase.elapsedMs < 0 || [phase.startedAt, phase.completedAt].some(t => t != null && !Number.isFinite(t)) || (phase.completedAt != null) !== (phase.status === "done") || phase.startedAt != null && phase.status !== "running") throw new Error("Invalid phase timing or status");
      const entry = activeDelegation(row, phase.id);
      if (phase.completedAt != null && entry || phase.status === "review" && entry?.state !== "review") throw new Error("Invalid phase acceptance state");
      const a = phase.activity;
      if (phase.status === "running" && !a && (phase.startedAt != null || entry?.state !== "working" || !entry.workerId)) throw new Error("Running phase needs its execution identity");
      if (a && (typeof a.agentId !== "string" || !["worker", "reviewer", "self"].includes(a.role) || typeof a.requestId !== "string" || (a.turnId != null && typeof a.turnId !== "string") || (a.handoffId != null && !(row.delegations || []).some(e => e.id === a.handoffId && e.phaseId === phase.id)))) throw new Error("Invalid phase activity");
      if (a?.startedAt !== undefined && !Number.isFinite(a.startedAt)) throw new Error("Invalid activity start time");
      if (a && (a.role === "self" ? a.handoffId != null : entry?.id !== a.handoffId || a.agentId !== (a.role === "worker" ? entry?.workerId : entry?.managerId))) throw new Error("Invalid phase activity handoff");
    }
    if ((row.delegations || []).some(e => e.phaseId ? !row.phases.some(p => p.id === e.phaseId) : !["accepted", "recalled"].includes(e.state))) throw new Error("Invalid phase handoff scope");
  }
  summarizePhases(row) {
    row.status = row.phases.every(p => p.completedAt != null) && !openDelegations(row).length ? "done"
      : row.phases.some(p => ["running", "review"].includes(p.status)) ? "running"
      : row.phases.some(p => ["paused", "review"].includes(p.status)) ? "paused" : "queued";
  }
  followUp(row, input, actor) {
    if (!["running", "paused"].includes(input.status)) throw new Error("Choose Running or Paused for follow-up");
    if (input.phases !== undefined) throw new Error("Update follow-up separately from the phase plan");
    const phased = isPhaseTask(row), scope = phased ? row.phases.find(p => p.id === input.phaseId) : row;
    if (!scope || !phased && input.phaseId) throw new Error("Choose the explicit phase, or omit phaseId for a legacy task");
    if (row.archived || row.status === "done" || scope.completedAt != null) throw new Error("Reopen completed work before changing follow-up");
    const entry = activeDelegation(row, phased ? scope.id : undefined);
    if (entry?.state === "review" || scope.status === "review") throw new Error("Use the existing review controls for submitted work");
    const clocks = phased ? scope.startedAt != null : row.phases.some(p => p.startedAt != null);
    if (clocks && scope.status !== input.status) throw new Error("Use the responsible execution controls to pause an active turn");
    const activity = scope.activity;
    const recordedExecutor = activity && activity.agentId === handlingAgentId(row, phased ? scope.id : undefined) && activity.handoffId === (entry?.id || null) && activity.role !== "reviewer";
    const workingHandoff = entry?.state === "working" && entry.workerId === handlingAgentId(row, phased ? scope.id : undefined);
    if (input.status === "running" && !recordedExecutor && !workingHandoff) throw new Error("An existing execution identity is required; assignment alone does not establish follow-up");
    scope.status = input.status;
    if (input.status === "running") delete scope.pauseContext;
    else scope.pauseContext = { at: this.now(), actor, reason: null, needsUserDecision: null };
    return [{ phaseId: phased ? scope.id : null, status: input.status }];
  }
  pauseContext(input, actor) {
    if (input.needsUserDecision !== undefined && typeof input.needsUserDecision !== "boolean") throw new Error("needsUserDecision must be a boolean");
    const reason = input.reason ? text(input.reason, "Pause reason", 500) : null;
    if (input.needsUserDecision === true && !reason) throw new Error("Describe the decision needed from the user");
    return { at: this.now(), actor, reason, needsUserDecision: input.needsUserDecision ?? null };
  }
  settleTimer(previous, reason, phaseId) {
    const row = structuredClone(previous), scope = phaseId ? row.phases.find(p => p.id === phaseId) : row;
    if (!scope || !(phaseId ? scope.startedAt != null : row.phases.some(p => p.startedAt != null))) return;
    this.stopClock(row, this.now(), phaseId);
    row.revision++; row.updatedAt = this.now();
    this.event(row, reason, { source: "system", name: "Office" }, phaseId ? { phaseId } : {});
    this.save(row); this.changed(row.id); return true;
  }
  beginPhase(row, phase, entry, input) {
    if (phase.completedAt != null) throw new Error("Reopen this phase before starting");
    if (!entry && !phase.assigneeId) throw new Error("Assign an agent to this phase before starting");
    const agentId = handlingAgentId(row, phase.id);
    if (!agentId) throw new Error("Assign an Owner before starting");
    this.assertPhaseAvailable(agentId, row.id, phase.id);
    this.stopClock(row, this.now(), phase.id); phase.startedAt = this.now(); phase.lastStartedAt = this.now(); phase.status = "running"; delete phase.pauseContext;
    const noticeRevision = input.notice ? row.revision + 1 : phase.activity?.agentId === agentId && phase.activity.handoffId === (entry?.id || null) ? phase.activity.noticeRevision : undefined;
    phase.activity = { agentId, role: entry ? entry.state === "review" ? "reviewer" : "worker" : "self", handoffId: entry?.id || null, requestId: input.activityId || uuid(), turnId: null, startedAt: phase.lastStartedAt, ...(noticeRevision === undefined ? {} : { noticeRevision }) };
  }
  canToleratePhaseRevisionDrift(row, input, action) {
    if (!row || !isPhaseTask(row) || row.archived) return false;
    if (action !== "submit" && action !== "start") return false;
    if (!Number.isInteger(input.revision) || input.revision < 1 || input.revision > row.revision) return false;
    const actor = input.actorId;
    if (!actor || typeof actor !== "string") return false;
    const agents = this.agents();
    if (!agents.some(a => a.id === actor && !a.archived)) return false;
    const phase = row.phases.find(p => p.id === input.phaseId);
    if (!phase || phase.completedAt != null) return false;
    if (Number.isInteger(phase.activeRevision) && input.revision < phase.activeRevision) return false;
    const entry = activeDelegation(row, phase.id);
    if (entry) {
      if (Number.isInteger(entry.activeRevision)) {
        if (input.revision < entry.activeRevision) return false;
      } else if (entry.review?.accepted === false) {
        return false;
      }
    }
    if (action === "submit") {
      if (entry) {
        return input.handoffId === entry.id && entry.state === "working" && actor === entry.workerId;
      }
      return input.handoffId === undefined && actor === phase.assigneeId &&
        !!phase.acceptanceManagerId && phase.acceptanceManagerId !== actor &&
        agents.some(a => a.id === phase.acceptanceManagerId && !a.archived);
    }
    if (phase.status !== "queued" && phase.status !== "paused") return false;
    if (input.handoffId !== undefined && input.handoffId !== entry?.id) return false;
    return actor === handlingAgentId(row, phase.id) || actor === taskOwnerId(row);
  }
  // Only the original pre-write guards can issue this receipt. Never build
  // one by matching an error message or rereading a task after a failed call.
  revisionConflict(row, input, action) {
    const error = new Error("This to-do changed. Refresh it before saving");
    if (!isPhaseTask(row) || !Number.isInteger(input.revision)) return error;
    const actor = input.actorId;
    const hasActor = actor !== undefined;
    if (hasActor && (typeof actor !== "string" || !actor)) return error;
    const agents = this.agents();
    if (hasActor && !agents.some(a => a.id === actor && !a.archived)) return error;
    const targetPhaseId = input.phaseId ?? input.phasePatch?.id ?? input.restorePhase?.phase?.id ?? null;
    const phase = targetPhaseId ? row.phases.find(p => p.id === targetPhaseId) : null;
    const owner = taskOwnerId(row);
    if (hasActor && actor !== owner) {
      if (phase) {
        const handler = handlingAgentId(row, phase.id);
        const participant = actor === handler || actor === phase.assigneeId || actor === phase.acceptanceManagerId ||
          (row.delegations || []).some(e => e.phaseId === phase.id && (e.workerId === actor || e.managerId === actor));
        if (!participant) return error;
      } else {
        const participant = actor === row.assigneeId || actor === row.acceptanceManagerId ||
          row.phases.some(p => p.assigneeId === actor || p.acceptanceManagerId === actor) ||
          (row.delegations || []).some(e => e.workerId === actor || e.managerId === actor);
        if (!participant) return error;
      }
    }
    if (phase) {
      const entry = activeDelegation(row, phase.id);
      const handler = handlingAgentId(row, phase.id);
      return Object.assign(error, { code: "TODO_REVISION_CONFLICT", current: {
        id: row.id, revision: row.revision, archived: row.archived, phaseId: phase.id,
        phaseStatus: phase.status, timing: phase.startedAt != null, handlingAgentId: handler,
        ...(entry ? { managerId: entry.managerId } : { acceptanceManagerId: phase.acceptanceManagerId ?? null }),
        handoffId: entry?.id ?? null, handoffState: entry?.state ?? null,
      } });
    }
    return Object.assign(error, { code: "TODO_REVISION_CONFLICT", current: {
      id: row.id, revision: row.revision, archived: row.archived, status: row.status,
      ...(targetPhaseId ? { phaseId: targetPhaseId, phaseMissing: true } : {}),
    } });
  }
  startDeliveredPhase(member, turnId) {
    const { taskId, phaseId, handoffId, recipient, context } = member;
    const row = this.rows.get(taskId);
    if (!row || !isPhaseTask(row) || row.archived ||
        !turnId || !phaseId || !handoffId || context?.role !== "worker" || context?.handoffState !== "working") return;
    const phase = row.phases.find(p => p.id === phaseId), entry = activeDelegation(row, phaseId);
    if (phase?.status !== "queued" || phase.startedAt != null || phase.completedAt != null ||
        entry?.id !== handoffId || entry.state !== "working" || entry.workerId !== recipient ||
        entry.delivery?.recipientId !== recipient || entry.delivery.requestId !== member.id || entry.delivery.state !== "sent" ||
        this.activeTurn(recipient) !== turnId) return;
    // Reuse the normal ownership, availability and CAS checks. Bind the
    // confirmed turn in the same write so a late terminal event cannot
    // stop a different clock. Never trust a turn ID in an MCP argument.
    return this.changePhase({ id: taskId, phaseId, handoffId, revision: row.revision,
      source: "system", activityId: member.id, notice: true }, "start", turnId);
  }
  changePhase(input, action, confirmedTurnId, { postReservation = false } = {}) {
    const previous = this.raw(input.id);
    if (input.executionMode !== undefined && input.executionMode !== "phases") throw new Error("Choose a supported execution mode");
    if (input.revision !== previous.revision && !this.canToleratePhaseRevisionDrift(previous, input, action)) {
      if (!postReservation) throw this.revisionConflict(previous, input, action);
      throw new Error("This to-do changed. Refresh it before saving");
    }
    const row = structuredClone(previous), actor = this.actor(input);
    this.materializeOwner(row, true);
    if (!isPhaseTask(row)) {
      if (action !== "edit" || !input.phases || openDelegations(row).length || row.phases.some(p => p.startedAt != null)) throw new Error("Finish existing handoffs and pause timing before configuring phase assignments");
      row.executionMode = "phases";
    }
    if (row.archived && action !== "restore" && !(row.status === "done" && ["edit", "reopen"].includes(action))) throw new Error("Restore this archived to-do first");
    const needsPhase = !["edit", "archive", "restore"].includes(action);
    const phase = needsPhase ? row.phases.find(p => p.id === input.phaseId) : null;
    if (needsPhase && !phase) throw new Error("Choose an explicit task phase");
    let entry = phase && activeDelegation(row, phase.id);
    const owner = taskOwnerId(row);
    if (["submit", "review", "recall"].includes(action) && (entry ? !input.handoffId || entry.id !== input.handoffId : action !== "submit" || input.handoffId !== undefined)) throw new Error("Choose the exact active phase handoff; refresh the task");
    if (phase && actor.id && !["delegate", "submit", "review", "recall", "reopen"].includes(action) && actor.id !== handlingAgentId(row, phase.id) && actor.id !== owner) throw new Error("Only this phase's responsible agent or Owner can change its execution");
    let message, followup;
    if (action === "edit") {
      if (actor.id && actor.id !== owner && actor.id !== CEO_ID) {
        const hasAssignedScope = Boolean(owner) || row.phases.some(p => handlingAgentId(row, p.id) || p.assigneeId);
        if (hasAssignedScope && !row.phases.some(p => actor.id === handlingAgentId(row, p.id) || actor.id === p.assigneeId)) throw new Error("Only the Owner, CEO or an assigned phase participant can edit this to-do");
        if (input.ownerId !== undefined && input.ownerId !== owner) throw new Error("Only the Owner or CEO can change the task owner");
        if (input.departmentId !== undefined && input.departmentId !== row.departmentId) throw new Error("Only the Owner or CEO can change the task department");
      }
      if (input.priority !== undefined) row.priority = priorityValue(input.priority);
      if (input.title !== undefined) row.title = text(input.title, "To-do title", 200);
      if (input.documentation !== undefined && input.documentation !== row.documentation) row.documentation = text(input.documentation, "Documentation", MAX_DOCUMENTATION_LENGTH, true);
      Object.assign(row, this.references(input, row));
      if (input.phases !== undefined) {
        const next = this.plan(input.phases, row.phases, true);
        for (const old of row.phases) {
          const updated = next.find(p => p.id === old.id);
          if (!updated && (row.delegations || []).some(e => e.phaseId === old.id)) throw new Error("Keep phases with recorded handoff history");
          if ((!updated || updated.assigneeId !== old.assigneeId || updated.acceptanceManagerId !== old.acceptanceManagerId) && (old.startedAt != null || activeDelegation(row, old.id))) throw new Error("Pause and finish or recall this phase's handoff before reassigning or removing it");
          if (updated && updated.assigneeId !== old.assigneeId) { delete updated.activity; delete updated.pauseContext; if (updated.completedAt == null) updated.status = "queued"; }
          if (!updated) this.removedPhase(row, old, actor);
        }
        row.phases = next;
        this.assignmentReviewers(row, previous.phases, input.phases);
        for (const old of previous.phases) {
          const updated = row.phases.find(p => p.id === old.id);
          if (updated && updated.acceptanceManagerId !== old.acceptanceManagerId && (old.startedAt != null || activeDelegation(row, old.id))) throw new Error("Pause and resolve the phase handoff before changing its acceptance manager");
        }
      }
      if (input.appendPhases !== undefined) row.phases = this.appendPlan(input, row);
      if (input.status !== undefined) followup = this.followUp(row, input, actor);
      message = followup ? "Follow-up status updated" : "Plan, phase assignments or documentation updated";
    } else if (action === "delegate") {
      const manager = actor.id || (!entry && owner) || handlingAgentId(row, phase.id);
      if (!manager || manager !== handlingAgentId(row, phase.id) && (entry || manager !== owner)) throw new Error("Only this phase's responsible agent or Owner can coordinate its handoff");
      if (!entry && manager !== handlingAgentId(row, phase.id) && phase.startedAt != null) throw new Error("Pause this phase before changing its execution handoff");
      if (entry?.state === "review") throw new Error("Review this phase's submitted result before delegating again");
      if (!input.assigneeId || input.assigneeId === manager || openDelegations(row).some(e => e.phaseId === phase.id && e.managerId === input.assigneeId)) throw new Error("Choose another employee outside this phase's handoff chain");
      const instructions = text(input.instructions, "Delegation scope", TASK_FIELD_LIMITS.instructions), acceptanceCriteria = text(input.acceptanceCriteria === undefined ? "" : input.acceptanceCriteria, "Acceptance criteria", TASK_FIELD_LIMITS.acceptanceCriteria, true);
      this.stopClock(row, this.now(), phase.id); delete phase.activity;
      const candidate = actor.id ? this.replyContext(actor.id) : null;
      if (!row.replyContext && candidate && (!candidate.taskId || candidate.taskId === row.id)) row.replyContext = candidate;
      if (!entry && !phase.acceptanceManagerId) phase.acceptanceManagerId = manager;
      row.delegations ||= [];
      row.delegations.push({ id: uuid(), phaseId: phase.id, ...(input.usageTrigger === "todoRun" ? { trigger: "todoRun" } : {}), managerId: manager, workerId: input.assigneeId, instructions, acceptanceCriteria, state: "working", activeRevision: row.revision + 1, createdAt: this.now(), replyContext: taskReplyContext(row, candidate, phase.id), delivery: { recipientId: input.assigneeId, requestId: `delegation-${uuid()}`, state: "pending", sender: actor, ...urgency(input), ...(input.refreshIntent ? { refreshIntent: { ...refreshIntent(input.refreshIntent), nextScope: { taskId: row.id, ...(isPhaseTask(row) ? { phaseId: phase.id } : {}) } } } : {}) } });
      phase.assigneeId = input.assigneeId; phase.assigneeName = this.agents().find(a => a.id === input.assigneeId)?.name || input.assigneeId; phase.status = "queued";
      message = `Delegated phase: ${phase.title}`;
    } else if (action === "submit") {
      if (phase.completedAt != null) throw new Error("Reopen completed work before submitting a new result");
      const initialSubmission = !entry;
      if (initialSubmission) {
        if (!actor.id || actor.id !== phase.assigneeId) throw new Error("Only the assigned phase worker can submit its result");
        const manager = phase.acceptanceManagerId;
        if (!manager || manager === actor.id || !this.agents().some(a => a.id === manager && !a.archived)) throw new Error("Record a valid independent acceptance manager on this phase before submitting");
        const candidate = this.replyContext(actor.id);
        entry = { id: uuid(), phaseId: phase.id, managerId: manager, workerId: actor.id,
          origin: "phase-assignment", originActivity: structuredClone(phase.activity || null),
          instructions: phase.notes || phase.title, acceptanceCriteria: "", state: "review", createdAt: this.now(),
          replyContext: taskReplyContext(row, candidate, phase.id) };
        (row.delegations ||= []).push(entry);
      }
      if (!initialSubmission && entry.state !== "working" || actor.id !== entry.workerId) throw new Error("Only this handoff's worker can submit");
      entry.report = text(input.report, "Delivery report and evidence", TASK_FIELD_LIMITS.report); entry.submittedAt = this.now(); entry.state = "review";
      entry.delivery = { recipientId: entry.managerId, requestId: `delegation-${uuid()}`, state: "pending", sender: actor, ...urgency(input) };
      this.stopClock(row, this.now(), phase.id); delete phase.activity; phase.status = "review";
      message = `Submitted phase for manager acceptance: ${phase.title}`;
    } else if (action === "review" || action === "recall") {
      const transfer = action === "recall" && canTransferOwnHandoff(row, entry, actor.id);
      const directAcceptanceReview = action === "review" && !!actor.id && actor.id === phase.acceptanceManagerId && entry.state === "review";
      if (actor.id && actor.id !== entry.managerId && !transfer && !directAcceptanceReview) throw new Error("Only this handoff's delegating manager can review or recall it");
      if (transfer && ["sending", "uncertain"].includes(entry.delivery?.state)) throw new Error("Check the uncertain handoff delivery before transferring it");
      this.stopClock(row, this.now(), phase.id); delete phase.activity; delete entry.delivery;
      if (action === "recall") {
        const reason = text(input.reason, "Recall reason", 500);
        entry.state = "recalled"; entry.recalledAt = this.now(); phase.status = "paused";
        const parent = activeDelegation(row, phase.id);
        if (transfer) {
          entry.ownerTransfer = { ownerId: actor.id, at: this.now(), reason, actor };
          if (!parent) phase.acceptanceManagerId = actor.id;
          message = `Owner ended their old upstream handoff by transfer: ${reason}`;
        } else {
          phase.assigneeId = parent?.workerId || entry.managerId;
          phase.assigneeName = this.agents().find(a => a.id === phase.assigneeId)?.name || phase.assigneeId;
          message = `Phase handoff recalled: ${reason}`;
        }
      } else {
        if (entry.state !== "review" || typeof input.accept !== "boolean") throw new Error("Choose whether to accept this phase's submitted result");
        const notes = text(input.notes, "Acceptance evidence or return feedback", TASK_FIELD_LIMITS.reviewNotes);
        entry.review = { accepted: input.accept, notes, at: this.now(), managerId: actor.id || entry.managerId, actor };
        entry.state = input.accept ? "accepted" : "working";
        phase.status = input.accept ? "paused" : "queued";
        if (!input.accept) {
          entry.activeRevision = row.revision + 1;
          entry.delivery = { recipientId: entry.workerId, requestId: `delegation-${uuid()}`, state: "pending", sender: actor, ...urgency(input) };
        } else {
          if (directAcceptanceReview) {
            for (const parent of openDelegations(row).filter(e => e.phaseId === phase.id)) {
              delete parent.delivery;
              parent.review = { accepted: true, notes, at: this.now(), managerId: actor.id, actor };
              parent.state = "accepted";
            }
          }
          if (!activeDelegation(row, phase.id)) {
            if (!phase.acceptanceManagerId || !actor.id || actor.id === phase.acceptanceManagerId) {
              phase.completedAt = this.now(); phase.status = "done"; phase.notes = notes;
            } else {
              phase.assigneeId = entry.managerId;
              phase.assigneeName = this.agents().find(a => a.id === phase.assigneeId)?.name || phase.assigneeId;
            }
          }
        }
        message = `Manager ${input.accept ? "accepted" : "returned"} phase ${phase.title}: ${reviewEventSummary(notes)}`;
      }
    } else if (action === "start") {
      this.beginPhase(row, phase, entry, input);
      if (confirmedTurnId) phase.activity.turnId = confirmedTurnId;
      message = `Started phase: ${phase.title}`;
    } else if (action === "pause") {
      if (input.activityId && phase.activity?.requestId !== input.activityId) return this.get(input);
      const pause = this.pauseContext(input, actor);
      this.stopClock(row, this.now(), phase.id); phase.status = "paused"; phase.pauseContext = pause;
      message = input.reason ? text(input.reason, "Pause reason", 500) : `Paused phase: ${phase.title}`;
    } else if (action === "complete" || action === "reopen") {
      if (entry) throw new Error("Submit and obtain this phase's manager acceptance before checking it complete or reopening it");
      if (action === "reopen") {
        if (actor.id && actor.id !== owner && actor.id !== phase.acceptanceManagerId) throw new Error("Only the Owner or this phase's acceptance manager can reopen it");
      } else {
        // A recalled acceptance route is history; the current Owner coordinates
        // subsequent work. Accepted routes keep their existing review authority.
        const lastAcceptance = (row.delegations || []).findLast(e => e.phaseId === phase.id && e.managerId === phase.acceptanceManagerId);
        const manager = lastAcceptance?.state === "recalled" ? owner : phase.acceptanceManagerId || owner;
        if (actor.id && actor.id !== manager) throw new Error("Only this phase's responsible manager can complete it");
        if (input.notes !== undefined) {
          if (phase.completedAt != null) throw new Error("Cannot replace notes on a completed phase");
          phase.notes = text(input.notes, "Phase notes", TASK_FIELD_LIMITS.phaseNotes);
        }
      }
      this.stopClock(row, this.now(), phase.id); delete phase.activity;
      phase.completedAt = action === "complete" ? phase.completedAt ?? this.now() : null; phase.status = action === "complete" ? "done" : "queued";
      if (action === "reopen") phase.activeRevision = row.revision + 1;
      message = `${action === "complete" ? "Completed" : "Reopened"} phase: ${phase.title}`;
    } else if (action === "archive" || action === "restore") {
      if (actor.id && actor.id !== owner && actor.id !== CEO_ID) throw new Error("Only the Owner or CEO can archive or restore this to-do");
      if (openDelegations(row).length) throw new Error("Review or recall all open phase handoffs before archiving");
      if (action === "restore" && row.status === "done") throw new Error("Completed tasks stay archived. Add or reopen a phase to follow up");
      this.stopClock(row); for (const p of row.phases) if (p.status === "running") p.status = "paused";
      row.archived = action === "archive"; message = action === "archive" ? "To-do archived" : "To-do restored";
    } else throw new Error("Unsupported phase action");
    this.summarizePhases(row);
    if (row.status === "done") {
      if (previous.status !== "done" && actor.id && actor.id !== owner && actor.id !== phase?.acceptanceManagerId && !(action === "review" && input.accept && actor.id === entry?.managerId && (!phase?.acceptanceManagerId || actor.id === phase.acceptanceManagerId))) throw new Error("Only the root manager or Owner can close this goal");
      row.completedAt = previous.status === "done" ? completionTime(previous) : this.now(); row.archived = true;
    } else { row.completedAt = null; if (previous.status === "done") row.archived = false; }
    for (const p of row.phases) if (p.status !== "paused") delete p.pauseContext;
    this.validatePhases(row);
    if (action === "start") this.bindings.set(phase.activity.agentId, { taskId: row.id, phaseId: phase.id, activityId: phase.activity.requestId });
    row.revision++; row.updatedAt = this.now(); this.event(row, message, actor, followup ? { followup } : action === "pause" ? { action: "Paused", phaseId: phase.id } : {}); this.save(row);
    const result = { todo: this.view(row, true), serverTime: this.now() };
    if (row.archived && !previous.archived || row.status === "done" && previous.status !== "done") this.rolloverArchived();
    this.changed(row.id);
    return result;
  }
  assertPhaseAvailable(agentId, taskId, phaseId) {
    for (const row of this.rows.values()) if (isPhaseTask(row) && !row.archived) for (const p of row.phases) {
      if ((row.id !== taskId || p.id !== phaseId) && p.activity?.agentId === agentId && p.startedAt != null) throw new Error("This agent is already working on another phase");
    }
    const legacy = [...this.rows.values()].find(r => !isPhaseTask(r) && !r.archived && r.phases.some(p => p.startedAt != null) && handlingAgentId(r) === agentId);
    if (legacy && phaseId) throw new Error("This agent is already working on another task");
  }
  executionScope(agentId) {
    const eligible = row => row && !row.archived && row.status !== "done";
    const activityScope = (row, phase = null) => {
      if (!eligible(row) || phase?.completedAt != null || isPhaseTask(row) !== !!phase) return null;
      const activity = phase ? phase.activity : row.activity;
      if (!activity || activity.agentId !== agentId || !activity.requestId || handlingAgentId(row, phase?.id) !== agentId
        || (phase ? !["self", "worker", "reviewer"].includes(activity.role) : activity.role !== "legacy")) return null;
      // Phase lastStartedAt has always represented an explicit start. Legacy
      // lastStartedAt also changes on plan edits, so it cannot date an activity.
      const at = Number.isFinite(activity.lastTurnAt) ? activity.lastTurnAt : Number.isFinite(activity.startedAt) ? activity.startedAt : phase && Number.isFinite(phase.lastStartedAt) ? phase.lastStartedAt : null;
      return { row, phase, at };
    };
    const binding = this.bindings.get(agentId);
    if (typeof binding === "string") {
      const row = this.rows.get(binding), scope = activityScope(row);
      if (scope) return scope;
      if (eligible(row) && !isPhaseTask(row) && !row.activity && handlingAgentId(row) === agentId) return { row, phase: null };
    } else if (binding) {
      const row = this.rows.get(binding.taskId), phase = row?.phases.find(p => p.id === binding.phaseId), scope = phase && activityScope(row, phase);
      if (scope && phase.activity.requestId === binding.activityId) return scope;
    }
    const candidates = [];
    for (const row of this.rows.values()) if (eligible(row)) {
      if (isPhaseTask(row)) { for (const phase of row.phases) { const scope = activityScope(row, phase); if (scope) candidates.push(scope); } }
      else { const scope = activityScope(row); if (scope) candidates.push(scope); }
    }
    const latest = scopes => {
      if (scopes.length === 1) return scopes[0];
      if (!scopes.length || scopes.some(s => !Number.isFinite(s.at))) return null;
      const at = scopes.reduce((max, s) => Math.max(max, s.at), -Infinity), matches = scopes.filter(s => s.at === at);
      return matches.length === 1 ? matches[0] : null;
    };
    if (candidates.length) return latest(candidates);
    // Old unmarked tasks without activity retain their legacy timing fallback.
    // Neither current assignment nor documentation recency breaks a tie.
    return latest([...this.rows.values()].filter(row => eligible(row) && !isPhaseTask(row) && !row.activity && handlingAgentId(row) === agentId)
      .map(row => ({ row, phase: null, at: Number.isFinite(row.lastStartedAt) ? row.lastStartedAt : 0 })));
  }
  phaseScope(agentId) {
    const scope = this.executionScope(agentId);
    return scope?.phase ? { row: scope.row, phase: scope.phase } : null;
  }
  context(agentId, { includePause = false } = {}) {
    const scope = this.executionScope(agentId), row = scope?.row, phase = scope?.phase, entry = row && activeDelegation(row, phase?.id);
    const noticeRevision = (phase ? phase.activity : row?.activity)?.noticeRevision;
    const phaseRunning = Boolean(phase && phase.status === "running" && row?.status !== "paused");
    return { protocol: 6, agentId, todoId: row?.id || null, assigneeId: phase ? phase.assigneeId ?? null : row?.assigneeId || null,
      ...(includePause && (phase || row)?.status === "paused" ? {
        ...(phase ? {} : { taskStatus: "paused" }),
        ...((phase || row).pauseContext?.needsUserDecision ? { needsUserDecision: true } : {}),
      } : {}),
      ...(row ? { taskCode: row.code, taskTitle: row.title, priority: row.priority ?? null,
        ...(entry ? { handoffState: entry.state, returnedForChanges: entry.state === "working" && entry.review?.accepted === false } : {}) } : {}),
      // This is the received notice's CAS revision, not a per-turn clock nonce.
      ...(noticeRevision === undefined ? {} : { notice: { revision: noticeRevision } }),
      handlingAgentId: row ? handlingAgentId(row, phase?.id) : null, reviewerId: entry?.state === "review" ? entry.managerId : null,
      ...(phase ? { ...(phaseRunning ? { runningPhaseId: phase.id } : { phaseId: phase.id, phaseStatus: phase.status }), phaseTitle: phase.title, acceptanceManagerId: phase.acceptanceManagerId ?? null, handoffId: entry?.id || null, activityId: phase.activity?.requestId, activityRole: phase.activity?.role, activityTurnId: phase.activity?.turnId ?? null } : row?.activity ? { activityId: row.activity.requestId, activityRole: "legacy", activityTurnId: row.activity.turnId ?? null, handoffId: entry?.id || null } : {}), delegatedTasks: this.delegated(agentId).map(item => compactDelegatedTask(item, agentId)) };
  }
  recordTurn(value, session) {
    const row = value.taskId && this.rows.get(value.taskId), phased = isPhaseTask(row || {});
    const phase = phased && row.phases.find(p => p.id === value.phaseId), activity = phased ? phase?.activity : row?.activity;
    const current = this.executionScope(value.agentId);
    if (!row || row.archived || !activity || (phased ? phase.status !== "running" : row.status !== "running" || value.phaseId != null)
      || current?.row.id !== row.id || (current.phase?.id || null) !== (phase?.id || null)
      || activity.agentId !== value.agentId || activity.requestId !== value.activityId || activity.handoffId !== (value.handoffId || null)
      || activity.role !== value.activityRole || handlingAgentId(row, phased ? phase.id : undefined) !== value.agentId || !value.turnId) return;
    if (activity.turnId === value.turnId) {
      if (session?.lastTurnId === value.turnId && ["completed", "failed", "interrupted"].includes(session.turnStatus)) this.finishTurn(value.agentId, session.turnStatus, value.turnId);
      return;
    }
    // The real dispatch captures the previous turn before awaiting native ACK.
    // A late/duplicate callback cannot overwrite a newer turn or re-open its clock.
    if (activity.turnId && activity.turnId !== value.previousTurnId) return;
    const next = structuredClone(row), target = phased ? next.phases.find(p => p.id === phase.id) : next;
    target.activity.turnId = value.turnId; target.activity.lastTurnAt = this.now();
    if (value.mode === "start") {
      const clock = phased ? target : next.phases.find(p => p.completedAt == null);
      if (clock && clock.startedAt == null) clock.startedAt = Number.isFinite(value.dispatchedAt) ? Math.min(this.now(), value.dispatchedAt) : this.now();
    }
    this.save(next); this.changed(row.id);
    if (session?.lastTurnId === value.turnId && ["completed", "failed", "interrupted"].includes(session.turnStatus)) this.finishTurn(value.agentId, session.turnStatus, value.turnId);
  }
  change(input, action, options = {}) {
    if (["delegate", "submit", "review"].includes(action)) urgency(input);
    if (action === "edit" && input.restorePhase !== undefined) { this.editPlan(input, this.raw(input.id)); return this.restorePhase(input); }
    const previous = this.raw(input.id);
    if (action === "edit") input = this.editPlan(input, previous);
    if (action === "edit" && isTaskMetadataEdit(input)) {
      if (input.revision !== previous.revision) {
        if (isPhaseTask(previous) && !options.postReservation) throw this.revisionConflict(previous, input, action);
        throw new Error("This to-do changed. Refresh it before saving");
      }
      const actor = this.actor(input);
      if (previous.archived && previous.status !== "done") throw new Error("Restore this archived to-do first");
      const { watcherIds } = this.references(input, previous), row = structuredClone(previous);
      if (input.watcherIds !== undefined) row.watcherIds = watcherIds;
      if (input.priority !== undefined) row.priority = priorityValue(input.priority);
      row.revision++; row.updatedAt = this.now();
      this.event(row, Object.hasOwn(input, "watcherIds") ? "Plan, watchers updated" : "Task priority updated", actor); this.save(row); this.changed(row.id);
      return this.get({ id: row.id });
    }
    if (isPhaseTask(previous) || input.executionMode === "phases") return this.changePhase(input, action, undefined, options);
    if (action === "complete" && input.notes !== undefined) throw new Error("Completion notes require a phase-mode task");
    if (action === "complete" && previous.phases.find(p => p.id === input.phaseId)?.completedAt != null) return this.get(input);
    if (input.revision !== previous.revision) throw new Error("This to-do changed. Refresh it before saving");
    const row = structuredClone(previous), actor = this.actor(input), delegation = activeDelegation(row); let message, followup;
    this.materializeOwner(row, true);
    if (delegation && ["edit", "archive"].includes(action) && (action === "archive" || input.assigneeId !== undefined && input.assigneeId !== row.assigneeId)) throw new Error("Finish or review the active delegation before reassigning or archiving this task");
    if (row.archived && action !== "restore" && !(row.status === "done" && ["edit", "reopen"].includes(action))) throw new Error("Restore this archived to-do first");
    if (action === "restore" && row.status === "done") throw new Error("Completed tasks stay archived. Add a phase or reopen a completed phase to follow up");
    if (action === "edit") {
      const wasTiming = row.phases.some(p => p.startedAt != null);
      if (input.status === undefined && !input.phasePatch && !input.appendPhases) this.stopClock(row);
      if (input.priority !== undefined) row.priority = priorityValue(input.priority);
      if (input.title !== undefined) row.title = text(input.title, "To-do title", 200);
      if (input.documentation !== undefined && input.documentation !== row.documentation) row.documentation = text(input.documentation, "Documentation", MAX_DOCUMENTATION_LENGTH, true);
      if (input.assigneeId !== undefined && input.assigneeId !== row.assigneeId) row.acceptanceManagerId = null;
      Object.assign(row, this.references(input, row));
      if (input.phases !== undefined) {
        const next = this.plan(input.phases, row.phases);
        for (const old of row.phases.filter(p => !next.some(n => n.id === p.id))) this.removedPhase(row, old, actor);
        row.phases = next;
      }
      if (input.appendPhases !== undefined) row.phases = this.appendPlan(input, row);
      if (row.phases.every(p => p.completedAt != null)) row.status = "done";
      else if (row.status === "running" && wasTiming && input.status === undefined && !input.phasePatch && !input.appendPhases) this.run(row);
      else if (row.status === "done") row.status = "queued";
      if (input.status !== undefined) followup = this.followUp(row, input, actor);
      if (input.assigneeId !== undefined && input.assigneeId !== previous.assigneeId) { delete row.activity; delete row.pauseContext; this.stopClock(row); if (row.status !== "done") row.status = "queued"; }
      message = followup ? "Follow-up status updated" : "Plan, assignment or documentation updated";
    } else if (action === "delegate") {
      if (actor.id !== handlingAgentId(row) || !actor.id) throw new Error("Only the current responsible agent can delegate this task");
      if (delegation?.state === "review") throw new Error("Review the submitted result before delegating again");
      if (!input.assigneeId || input.assigneeId === actor.id || (row.delegations || []).some(entry => !["accepted", "recalled"].includes(entry.state) && entry.managerId === input.assigneeId)) throw new Error("Choose another employee outside the active handoff chain");
      const instructions = text(input.instructions, "Delegation scope", TASK_FIELD_LIMITS.instructions), acceptanceCriteria = text(input.acceptanceCriteria === undefined ? "" : input.acceptanceCriteria, "Acceptance criteria", TASK_FIELD_LIMITS.acceptanceCriteria, true);
      this.stopClock(row);
      if (!delegation) row.acceptanceManagerId = actor.id;
      const candidate = this.replyContext(actor.id);
      if (!row.replyContext && candidate && (!candidate.taskId || candidate.taskId === row.id)) row.replyContext = candidate;
      row.delegations ||= [];
      row.delegations.push({ id: uuid(), managerId: actor.id, workerId: input.assigneeId, instructions, acceptanceCriteria, state: "working", createdAt: this.now(),
        replyContext: taskReplyContext(row, candidate),
        delivery: { recipientId: input.assigneeId, requestId: `delegation-${uuid()}`, state: "pending", sender: actor, ...urgency(input), ...(input.refreshIntent ? { refreshIntent: { ...refreshIntent(input.refreshIntent), nextScope: { taskId: row.id } } } : {}) } });
      Object.assign(row, this.references({ assigneeId: input.assigneeId }, row)); row.status = "queued";
      message = `Delegated to ${row.assigneeName}; manager retains acceptance responsibility`;
    } else if (action === "recall") {
      if (!delegation || actor.id !== delegation.managerId) throw new Error("Only the delegating manager can recall this handoff");
      const reason = text(input.reason, "Recall reason", 500);
      delegation.state = "recalled"; delegation.recalledAt = this.now(); delete delegation.delivery;
      this.stopClock(row); Object.assign(row, this.references({ assigneeId: delegation.managerId }, row)); row.status = "paused";
      message = `Manager recalled delegation: ${reason}`;
    } else if (action === "submit") {
      if (!delegation || delegation.state !== "working" || actor.id !== delegation.workerId) throw new Error("Only the assigned worker can submit the active delegation");
      delegation.report = text(input.report, "Delivery report and evidence", TASK_FIELD_LIMITS.report); delegation.submittedAt = this.now(); delegation.state = "review";
      delegation.delivery = { recipientId: delegation.managerId, requestId: `delegation-${uuid()}`, state: "pending", sender: actor, ...urgency(input) };
      this.stopClock(row); row.status = "running";
      message = `Submitted for manager acceptance: ${delegation.report}`;
    } else if (action === "review") {
      if (!delegation || delegation.state !== "review" || actor.id !== delegation.managerId) throw new Error("Only the delegating manager can review this submission");
      if (typeof input.accept !== "boolean") throw new Error("Choose whether to accept the submitted result");
      const notes = text(input.notes, "Acceptance evidence or return feedback", TASK_FIELD_LIMITS.reviewNotes);
      this.stopClock(row); delegation.review = { accepted: input.accept, notes, at: this.now(), managerId: actor.id };
      delegation.state = input.accept ? "accepted" : "working";
      delete delegation.delivery;
      if (!input.accept) {
        delegation.delivery = { recipientId: delegation.workerId, requestId: `delegation-${uuid()}`, state: "pending", sender: actor, ...urgency(input) };
      }
      row.status = input.accept ? "running" : "queued";
      message = `${input.accept ? "Manager accepted" : "Manager returned for changes"}: ${reviewEventSummary(notes)}`;
    } else if (action === "start") {
      if (row.phases.every(p => p.completedAt != null)) throw new Error("Reopen a completed phase before starting");
      if ((input.execute === true || actor.id) && delegation?.state === "working") Object.assign(row, this.references({ assigneeId: handlingAgentId(row) }, row));
      this.run(row); delete row.pauseContext; message = "Work started";
    } else if (action === "pause") {
      const pause = this.pauseContext(input, actor);
      this.stopClock(row); if (row.status !== "done") { row.status = "paused"; row.pauseContext = pause; }
      message = input.reason ? text(input.reason, "Pause reason", 500) : "Work paused";
    } else if (action === "complete" || action === "reopen") {
      const phase = row.phases.find(p => p.id === input.phaseId); if (!phase) throw new Error("Phase is missing");
      this.stopClock(row); phase.completedAt = action === "complete" ? this.now() : null; this.run(row);
      message = `${action === "complete" ? "Completed" : "Reopened"} phase: ${phase.title}`;
    } else if (action === "archive" || action === "restore") {
      this.stopClock(row); row.archived = action === "archive"; if (row.status === "running") row.status = "paused";
      message = action === "archive" ? "To-do archived" : "To-do restored";
    } else throw new Error("Unsupported to-do action");
    // Metadata edits on completed tasks are not a new acceptance decision.
    // Use the previous manager: an edit may also try to clear it by reassigning.
    const closing = previous.status !== "done" && row.status === "done";
    if (closing && activeDelegation(row)) throw new Error("Submit the result and obtain manager acceptance before completing the final phase");
    if (closing && previous.acceptanceManagerId && actor.id && actor.id !== previous.acceptanceManagerId) throw new Error("Only the responsible manager can close this delegated goal");
    const reassigning = action === "edit" && row.assigneeId !== previous.assigneeId;
    if (actor.id && (action !== "edit" || reassigning) && !["delegate", "recall", "submit", "review"].includes(action) && (activeDelegation(previous) || previous.acceptanceManagerId) && actor.id !== handlingAgentId(previous)) throw new Error("Only the current responsible manager or worker can update this delegated task");
    if (row.status === "done") {
      row.completedAt = previous.status === "done" ? completionTime(previous) : this.now();
      row.archived = true;
      if (previous.status !== "done") message += "; to-do completed and automatically archived";
    } else {
      row.completedAt = null;
      if (previous.status === "done") row.archived = false;
    }
    if (row.status !== "paused") delete row.pauseContext;
    const handler = handlingAgentId(row), clockActive = row.phases.some(p => p.startedAt != null);
    if (clockActive && handler) {
      this.assertPhaseAvailable(handler, row.id, null);
      if (!row.activity || row.activity.agentId !== handler || previous.status !== "running" || action === "start" || input.activityId && row.activity.requestId !== input.activityId) {
        const handoffId = activeDelegation(row)?.id || null;
        const noticeRevision = input.notice ? row.revision + 1 : row.activity?.agentId === handler && row.activity.handoffId === handoffId ? row.activity.noticeRevision : undefined;
        row.activity = { agentId: handler, role: "legacy", handoffId, requestId: input.activityId || uuid(), turnId: null, startedAt: row.lastStartedAt, ...(noticeRevision === undefined ? {} : { noticeRevision }) };
      }
      for (const other of this.rows.values()) if (!isPhaseTask(other) && other.id !== row.id && handlingAgentId(other) === handler && other.status === "running") this.settleTimer(other, "Agent switched task; activity timer stopped");
    }
    row.revision++; row.updatedAt = this.now(); this.event(row, message, actor, followup ? { followup } : action === "pause" ? { action: "Paused", phaseId: null } : {}); this.save(row);
    for (const [agentId, id] of this.bindings) if (id === row.id && (row.archived || row.status === "done" || handler !== agentId)) this.bindings.delete(agentId);
    if (clockActive && handler) this.bindings.set(handler, row.id);
    const result = { todo: this.view(row, true), serverTime: this.now() };
    if (row.archived && !previous.archived || row.status === "done" && previous.status !== "done") this.rolloverArchived();
    this.changed(row.id); return result;
  }
  delivery(id, requestId, state, error) {
    const previous = this.raw(id), row = structuredClone(previous), entry = (row.delegations || []).find(e => e.delivery?.requestId === requestId);
    if (entry && activeDelegation(row, entry.phaseId)?.id !== entry.id) return;
    if (!entry?.delivery || entry.delivery.requestId !== requestId) return;
    entry.delivery.state = state;
    if (error) entry.delivery.error = String(error).slice(0, 500);
    else if (["sent", "pending"].includes(state)) delete entry.delivery.error;
    // Transport receipts do not change the plan, report or workflow authority.
    // Keep the announced revision usable; real task changes still conflict.
    row.updatedAt = this.now(); this.save(row); this.changed(row.id);
  }
  delegated(agentId) {
    const items = [];
    for (const row of this.rows.values()) {
      if (row.archived || row.status === "done") continue;
      if (isPhaseTask(row)) {
        const byPhase = new Map();
        for (const entry of openDelegations(row)) {
          if (![entry.managerId, entry.workerId].includes(agentId)) continue;
          const active = activeDelegation(row, entry.phaseId);
          const handler = handlingAgentId(row, entry.phaseId);
          const score = (entry.state === "review" && entry.managerId === agentId ? 4 : 0) +
            (entry.id === active?.id && handler === agentId ? 2 : 0) +
            (entry.id === active?.id ? 1 : 0);
          const prev = byPhase.get(entry.phaseId);
          if (!prev || score >= prev.score) byPhase.set(entry.phaseId, { entry, score });
        }
        for (const { entry } of byPhase.values()) {
          items.push({
            updatedAt: row.updatedAt || 0,
            item: {
              id: row.id, priority: row.priority ?? null, phaseId: entry.phaseId, handoffId: entry.id,
              assigneeId: row.phases.find(p => p.id === entry.phaseId)?.assigneeId,
              handlingAgentId: handlingAgentId(row, entry.phaseId),
              reviewerId: entry.state === "review" ? entry.managerId : null,
              managerId: entry.managerId, workerId: entry.workerId, state: entry.state, delivery: entry.delivery?.state,
            },
          });
        }
      } else if ((row.delegations || []).some(entry => !["accepted", "recalled"].includes(entry.state) && [entry.managerId, entry.workerId].includes(agentId))) {
        const entry = activeDelegation(row);
        items.push({
          updatedAt: row.updatedAt || 0,
          item: {
            id: row.id, priority: row.priority ?? null, assigneeId: row.assigneeId,
            handlingAgentId: handlingAgentId(row),
            reviewerId: entry.state === "review" ? entry.managerId : null,
            managerId: entry.managerId, workerId: entry.workerId, state: entry.state, delivery: entry.delivery?.state,
          },
        });
      }
    }
    return items.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20).map(entry => entry.item);
  }
  assertCanArchiveAgent(agentId) {
    if (this.delegated(agentId).length) throw new Error("Review or recall this agent's open delegations before archiving the conversation");
  }
  bound(agentId) { return this.executionScope(agentId)?.row || null; }
  startForAgent(agentId, id, phaseId, activityId, notice = false) {
    const row = this.raw(id);
    if (isPhaseTask(row)) {
      const phase = row.phases.find(p => p.id === phaseId);
      if (!phase || row.archived || phase.completedAt != null || handlingAgentId(row, phaseId) !== agentId) throw new Error("Choose this agent's unfinished phase");
      this.change({ id: row.id, revision: row.revision, phaseId, activityId, source: "system", notice }, "start");
      return this.raw(row.id);
    }
    id = row.id;
    if (handlingAgentId(row) !== agentId || row.archived || row.status === "done") throw new Error("Choose an unfinished to-do assigned to this agent's execution or acceptance workflow");
    this.assertPhaseAvailable(agentId, row.id, null);
    for (const other of this.rows.values()) if (!isPhaseTask(other) && other.id !== id && handlingAgentId(other) === agentId && other.status === "running") this.settleTimer(other, "Agent switched task; activity timer stopped");
    const requestId = activityId || uuid();
    if (row.status !== "running" || activeDelegation(row)?.state === "working" && row.assigneeId !== agentId) this.change({ id, revision: row.revision, activityId: requestId, source: "system", execute: true, notice }, "start");
    if (this.raw(id).activity?.requestId !== requestId || notice && this.raw(id).activity?.noticeRevision === undefined) {
      const next = structuredClone(this.raw(id)), handoffId = activeDelegation(next)?.id || null;
      const noticeRevision = notice ? next.revision : next.activity?.agentId === agentId && next.activity.handoffId === handoffId ? next.activity.noticeRevision : undefined;
      next.activity = { agentId, role: "legacy", handoffId, requestId, turnId: null, startedAt: this.now(), ...(noticeRevision === undefined ? {} : { noticeRevision }) }; this.save(next);
    }
    this.bindings.set(agentId, id); return this.raw(id);
  }
  finishTurn(agentId, status, turnId) {
    const scope = this.executionScope(agentId);
    if (scope?.phase) {
      const { row, phase } = scope;
      if (turnId && phase.activity?.turnId === turnId && !this.settleTimer(row, `Agent turn ${status}; activity timer stopped`, phase.id)) this.changed(row.id);
      return;
    }
    const row = scope?.row;
    if (turnId && row?.activity && (row.activity.agentId !== agentId || row.activity.turnId !== turnId)) return;
    if (row && !this.settleTimer(row, `Agent turn ${status}; activity timer stopped`)) this.changed(row.id);
  }
  checkpoint() { for (const row of this.rows.values()) if (row.phases.some(p => p.startedAt != null)) {
    const next = structuredClone(row), running = next.phases.filter(p => p.startedAt != null).map(p => p.id); this.stopClock(next);
    for (const p of next.phases) if (running.includes(p.id)) p.startedAt = this.now();
    this.save(next);
  } }
  close() { for (const row of [...this.rows.values()]) this.settleTimer(row, "Office stopped; activity timers stopped"); }

}
function compactDelegatedTask(entry, agentId) {
  const out = { id: entry.id };
  if (entry.priority != null) out.priority = entry.priority;
  if (entry.phaseId !== undefined) out.phaseId = entry.phaseId;
  if (entry.handoffId !== undefined) out.handoffId = entry.handoffId;
  if (entry.assigneeId !== undefined && entry.assigneeId !== entry.workerId) out.assigneeId = entry.assigneeId;
  if (entry.handlingAgentId !== undefined && entry.handlingAgentId !== entry.workerId) out.handlingAgentId = entry.handlingAgentId;
  if (entry.reviewerId != null) out.reviewerId = entry.reviewerId;
  if (entry.managerId !== undefined && entry.managerId !== agentId) out.managerId = entry.managerId;
  out.workerId = entry.workerId;
  out.state = entry.state;
  if (entry.delivery !== undefined) out.delivery = entry.delivery;
  return out;
}

module.exports = { OfficeTodos, compactDelegatedTask, taskOwnerId, phaseDuration: duration, activeDelegation, openDelegations, handlingAgentId, isPhaseTask, isTaskMetadataEdit, canTransferOwnHandoff };
