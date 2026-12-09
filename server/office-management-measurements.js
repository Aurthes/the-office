"use strict";
// Content-free adjunct to the existing Office usage ledger. Bytes describe what
// Office supplied, never provider retention, component cache hits or net cost.
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { performance } = require("node:perf_hooks");
const VERSION = 1;
const bytes = text => Buffer.byteLength(text || "", "utf8");
const json = value => JSON.stringify(value);
const identity = value => typeof value === "string" && /^[\w.-]{1,160}$/.test(value) ? value : null;
const digest = value => crypto.createHash("sha256").update(value).digest("hex");
const component = name => name === "question_context" ? "question" : /^todo_/.test(name || "") ? "todo" : "other";
const METHODS = new Set(["context", "dispatch", "turn", "firstOutput", "toolSpan", "boundary", "catalog", "mcp", "gap", "inventory", "usage"]);
const NUMBERS = ["bytes", "wireBytes", "argumentBytes", "resultBytes", "todoBytes", "questionBytes", "sharedBytes", "wrapperBytes", "projectBytes", "count", "durationMs", "firstOutputMs", "oldBytes", "candidateBytes", "omittedRows", "handoffRows", "dropped", "taskCount", "phaseCount", "toolCount", "gatewayDurationMs", "intervalStartMs", "intervalEndMs"];
const IDS = ["officeAgentId", "nativeThreadId", "turnId", "responseId", "itemId", "callId", "dispatchAttemptId", "generation", "processId", "taskId", "phaseId", "handoffId"];
const TAGS = ["component", "status", "operation", "tool", "itemType", "role", "configuredModel", "configuredEffort", "mode", "clock", "missingReason", "reason", "fingerprintScope"];
const ALLOWED_TAGS = /^[a-zA-Z0-9_.:/-]{1,100}$/;
function cleanEvent(value) {
  if (!value || !METHODS.has(value.kind)) return null;
  const out = { kind: value.kind };
  if (typeof value.sourceObservedAt === "string" && Number.isFinite(Date.parse(value.sourceObservedAt))) out.sourceObservedAt = new Date(value.sourceObservedAt).toISOString();
  for (const key of IDS) if (identity(value[key])) out[key] = value[key];
  for (const key of TAGS) if (typeof value[key] === "string" && ALLOWED_TAGS.test(value[key])) out[key] = value[key];
  for (const key of NUMBERS) if (Number.isFinite(value[key]) && value[key] >= 0 && value[key] < 1e12) out[key] = value[key];
  for (const key of ["changed", "rebound", "projectionEnabled", "historyOmitted"]) if (typeof value[key] === "boolean") out[key] = value[key];
  for (const key of ["fingerprint", "argumentFingerprint", "sourceHash"]) if (/^[a-f0-9]{64}$/.test(value[key] || "")) out[key] = value[key];
  // Never promote actor IDs or time proximity to native call/response identity.
  out.joinLevel = out.responseId && out.nativeThreadId ? "exactResponse" : out.turnId && out.nativeThreadId ? "turnOnly" : "unjoined";
  if (out.joinLevel === "unjoined" && !out.missingReason) out.missingReason = "nativeParentIdentityUnavailable";
  return out;
}
function candidateMutation(visible, args = {}) {
  const entries = visible?.todo?.delegations;
  if (!Array.isArray(entries)) return { visible, omittedRows: 0 };
  const latest = new Map();
  for (const entry of entries) latest.set(json([entry.phaseId, entry.managerId, entry.workerId]), entry.id);
  const kept = entries.filter(entry => !["accepted", "recalled"].includes(entry.state)
    || entry.id === args.handoffId || latest.get(json([entry.phaseId, entry.managerId, entry.workerId])) === entry.id);
  const omittedRows = entries.length - kept.length;
  return { visible: omittedRows ? { ...visible, todo: { ...visible.todo, delegations: kept, historyOmitted: true } } : visible, omittedRows };
}
function fixedInventory(workflow, task) {
  const marker = "\nOffice company workflow:";
  const split = workflow.indexOf(marker);
  const question = split < 0 ? "" : workflow.slice(0, split);
  const shared = split < 0 ? workflow : workflow.slice(split);
  return [
    { component: "question", bytes: bytes(question), sourceHash: digest(question) },
    { component: "shared", bytes: bytes(shared), sourceHash: digest(shared) },
    { component: "todo", bytes: bytes(task), sourceHash: digest(task) },
    { component: "wrapper", bytes: bytes("\n"), sourceHash: digest("\n") },
  ];
}
// Attribute exact UTF-8 slices in the already serialized packet. The residual is
// wrapper/other data, not a second copy of the complete project package.
function packetParts(packet) {
  const text = packet?.contextText || "";
  const total = bytes(text);
  if (Array.isArray(packet?.slices) && packet.slices.length) {
    let todoBytes = 0, projectBytes = 0, parsedCount = 0;
    for (const slice of packet.slices) {
      const sliceText = slice?.text || "";
      const start = sliceText.indexOf("\n{");
      if (start < 0) continue;
      try {
        const data = JSON.parse(sliceText.slice(start + 1));
        parsedCount++;
        if (slice.key === "tasks" && data?.tasks) todoBytes += bytes(json(data.tasks));
        else projectBytes += bytes(json(data));
      } catch { /* Residual remains unassigned. */ }
    }
    if (parsedCount === packet.slices.length) {
      const sharedBytes = 0;
      return { todoBytes, sharedBytes, projectBytes, wrapperBytes: total - todoBytes - sharedBytes - projectBytes, bytes: total };
    }
  }
  const start = text.indexOf("\n{");
  let context = null;
  const sharedMarker = "\n\nCurrent Office collaboration guideline:";
  const sharedStart = text.indexOf(sharedMarker, start);
  if (start >= 0) {
    try { context = JSON.parse(text.slice(start + 1, sharedStart < 0 ? text.length : sharedStart)); }
    catch { /* Residual remains unassigned. */ }
  }
  const todoBytes = context?.tasks ? bytes(json(context.tasks)) : 0;
  const sharedBytes = sharedStart < 0 ? 0 : bytes(text.slice(sharedStart));
  const projectBytes = context ? bytes(json(Object.fromEntries(Object.entries(context).filter(([k]) => k !== "tasks")))) : 0;
  return { todoBytes, sharedBytes, projectBytes, wrapperBytes: total - todoBytes - sharedBytes - projectBytes, bytes: total, ...(context ? {} : { missingReason: "packetComponentParseUnavailable" }) };
}
class ManagementMeasurements {
  constructor({ directory, run = process.env.OFFICE_MANAGEMENT_MEASUREMENT_RUN, release = path.basename(path.resolve(__dirname, "..")), now = Date.now, mono = () => performance.now(), maxDayBytes = 32 * 1024 * 1024, retentionDays = 7, maxQueueBytes = 512 * 1024 } = {}) {
    this.enabled = !!identity(run); this.run = identity(run); this.release = identity(release); this.directory = path.join(directory, "token-usage", "management");
    this.now = now; this.mono = mono; this.maxDayBytes = maxDayBytes; this.retentionDays = retentionDays; this.maxQueueBytes = maxQueueBytes;
    this.secret = crypto.randomBytes(32); this.session = crypto.randomUUID(); this.queue = []; this.queueBytes = 0; this.gaps = {}; this.turns = new Map(); this.tools = new Map(); this.toolReturned = new Map(); this.closed = false; this.projectionEnabled = false;
    this.startedAt = new Date(this.now()).toISOString();
    this.record({ kind: "boundary", operation: "recorderStarted" });
  }
  fingerprint(text) { return crypto.createHmac("sha256", this.secret).update(text).digest("hex"); }
  gap(reason, count = 1) { this.gaps[reason] = (this.gaps[reason] || 0) + count; }
  record(value, origin = "gateway") {
    if (!this.enabled || this.closed) return;
    const clean = cleanEvent(value); if (!clean) { this.gap("invalidMetadata"); return; }
    const event = { ...clean, schemaVersion: VERSION, componentDefinitionVersion: VERSION, measurementRun: this.run, release: this.release, origin, eventId: crypto.randomUUID(), recorderSession: this.session, observedAt: new Date(this.now()).toISOString() };
    const line = json(event) + "\n", size = bytes(line);
    if (this.queue.length >= 512 || this.queueBytes + size > this.maxQueueBytes) { this.gap("queueCapacity"); return; }
    this.queue.push(line); this.queueBytes += size;
    if (!this.timer) { this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, 1000); this.timer.unref?.(); }
  }
  fromMcp(batch) {
    if (!this.enabled) return { enabled: false, measurementRun: this.run, projectionEnabled: this.projectionEnabled };
    if (!Array.isArray(batch) || batch.length > 64) { this.gap("mcpBatchInvalid"); return { accepted: 0 }; }
    let accepted = 0;
    for (const value of batch) {
      if (!["mcp", "catalog", "gap"].includes(value?.kind)) { this.gap("mcpKindInvalid"); continue; }
      // The bridge does not possess native parent IDs. Never trust a supplied
      // actor/current-turn surrogate as proof of a native response association.
      const { nativeThreadId: _n, turnId: _t, responseId: _r, itemId: _i, generation: _g, ...unjoined } = value;
      void _n; void _t; void _r; void _i; void _g;
      this.record(unjoined, "mcpReported"); accepted++;
    }
    return { accepted, enabled: true, measurementRun: this.run, projectionEnabled: this.projectionEnabled };
  }
  context(packet, info, changed, rebound, status) {
    const common = { kind: "context", ...info, rebound, status };
    const changedSlices = Array.isArray(packet.slices) ? packet.slices.filter(slice => changed.includes(slice.text)) : null;
    const projectChanged = changedSlices ? changedSlices.length > 0 || changed.includes(packet.contextText) : changed.includes(packet.contextText);
    const measuredPacket = changedSlices && changedSlices.length > 0
      ? { contextText: changedSlices.map(slice => slice.text).join("\n\n"), slices: changedSlices }
      : packet;
    this.record({ ...common, component: "projectPacket", changed: projectChanged, ...packetParts(measuredPacket), fingerprint: this.fingerprint(measuredPacket.contextText || "") });
    const qText = (packet.questionSlice?.text && changed.includes(packet.questionSlice.text))
      ? packet.questionSlice.text
      : (packet.questionText || "");
    this.record({ ...common, component: "question", changed: Boolean(qText) && changed.includes(qText), bytes: bytes(qText), fingerprint: this.fingerprint(qText) });
  }
  native(frame, generation, identityFields) {
    if (!this.enabled) return;
    const p = frame.params || {}, thread = identity(p.threadId), turn = identity(p.turnId || p.turn?.id);
    if (!thread) return;
    const common = { ...identityFields, nativeThreadId: thread, turnId: turn, generation };
    const key = thread + ":" + turn, time = this.mono();
    const returned = this.toolReturned.get(key);
    if (returned !== undefined && ["item/started", "item/completed", "item/agentMessage/delta", "turn/completed"].includes(frame.method)) {
      this.toolReturned.delete(key);
      this.record({ ...common, kind: "boundary", operation: "nextPublicEventAfterTool", durationMs: time - returned, clock: "gatewayMonotonicReceipt", reason: "modelNetworkOtherMixed" });
    }
    if (frame.method === "turn/started" && turn) {
      if (this.turns.size >= 2048 && !this.turns.has(key)) { this.gap("turnCapacity"); return; }
      if (!this.turns.has(key)) this.turns.set(key, { at: time, first: false });
      this.record({ ...common, kind: "turn", operation: "started", clock: "gatewayMonotonicReceipt" });
    } else if (frame.method === "turn/completed" && turn) {
      const started = this.turns.get(key); this.turns.delete(key);
      this.record({ ...common, kind: "turn", operation: "completed", status: identity(p.turn?.status) || "unknown", ...(started ? { durationMs: time - started.at, intervalStartMs: started.at, intervalEndMs: time } : { missingReason: "turnStartNotObserved" }), clock: "gatewayMonotonicReceipt" });
      for (const [id, item] of this.tools) if (item.key === key) { this.tools.delete(id); this.record({ ...common, kind: "toolSpan", itemId: item.id, itemType: item.type, status: "unfinished", missingReason: "toolEndNotObserved" }); }
    } else if (frame.method === "item/agentMessage/delta" && typeof p.delta === "string" && p.delta.length > 0
      || frame.method === "item/completed" && p.item?.type === "agentMessage" && typeof p.item.text === "string" && p.item.text.length > 0) {
      const started = this.turns.get(key);
      if (started && !started.first) { started.first = true; this.record({ ...common, kind: "firstOutput", firstOutputMs: time - started.at, clock: "gatewayMonotonicReceipt" }); }
    }
    const item = p.item;
    if (["item/started", "item/completed"].includes(frame.method) && ["mcpToolCall", "commandExecution", "fileChange", "collabAgentToolCall"].includes(item?.type) && identity(item.id) && turn) {
      const id = thread + ":" + turn + ":" + item.id;
      if (frame.method === "item/started") {
        if (this.tools.size >= 2048 && !this.tools.has(id)) this.gap("toolCapacity");
        else if (!this.tools.has(id)) this.tools.set(id, { key, at: time, id: item.id, type: item.type });
      } else {
        const started = this.tools.get(id); this.tools.delete(id);
        if (this.toolReturned.size < 2048 || this.toolReturned.has(key)) this.toolReturned.set(key, time);
        else this.gap("toolReturnCapacity");
        this.record({ ...common, kind: "toolSpan", itemId: item.id, itemType: item.type, status: "completed", ...(started ? { durationMs: time - started.at, intervalStartMs: started.at, intervalEndMs: time } : { missingReason: "toolStartNotObserved" }), clock: "gatewayMonotonicReceipt" });
      }
    }
    if (/compact|reset|rebind|closed/i.test(frame.method || "")) this.record({ ...common, kind: "boundary", operation: /compact/i.test(frame.method) ? "compaction" : "resetOrClose", reason: "retentionUnknown" });
  }
  async flush() {
    if (!this.enabled && !this.queue.length && !Object.keys(this.gaps).length) return;
    if (this.flushing) { await this.flushing; if (this.queue.length) return this.flush(); return; }
    const lines = this.queue; this.queue = []; this.queueBytes = 0;
    const gaps = this.gaps; this.gaps = {};
    if (!lines.length && !Object.keys(gaps).length) return;
    this.flushing = (async () => {
      try {
        await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
        if (!this.initialized) {
          try { const previous = JSON.parse(await fs.readFile(path.join(this.directory, "status.json"), "utf8")); if (previous.measurementRun === this.run) this.persistedGaps = previous.gaps; } catch { /* a new run has no previous status */ }
          this.initialized = true;
        }
        // Private, run-bound observation control, read only in the existing
        // background flush. Never put configuration I/O in a business request.
        try {
          const controlFile = path.join(this.directory, "control.json");
          const handle = await fs.open(controlFile, require("node:fs").constants.O_RDONLY | require("node:fs").constants.O_NOFOLLOW);
          let control;
          try { const stat = await handle.stat(); if (!stat.isFile() || stat.size > 4096) throw new Error("Invalid control"); control = JSON.parse(await handle.readFile("utf8")); } finally { await handle.close(); }
          if (control.measurementRun === this.run) {
            const enabled = control.projectionEnabled === true;
            if (enabled !== this.projectionEnabled) this.record({ kind: "boundary", operation: "projectionConfigured", status: enabled ? "enabled" : "disabled" });
            this.projectionEnabled = enabled;
            if (control.collectionEnabled === false) this.enabled = false;
          }
        } catch (error) { if (error.code !== "ENOENT") gaps.controlUnavailable = (gaps.controlUnavailable || 0) + 1; }
        const day = new Date(this.now()).toISOString().slice(0, 10), file = path.join(this.directory, day + ".jsonl");
        const floor = new Date(this.now() - (this.retentionDays - 1) * 86400000).toISOString().slice(0, 10);
        if (this.prunedDay !== day) {
          for (const name of await fs.readdir(this.directory)) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && name.slice(0, 10) < floor) await fs.rm(path.join(this.directory, name));
          this.prunedDay = day;
        }
        let size = 0; try { size = (await fs.stat(file)).size; } catch (error) { if (error.code !== "ENOENT") throw error; }
        const accepted = []; let added = 0;
        for (const line of lines) { const n = bytes(line); if (size + added + n <= this.maxDayBytes) { accepted.push(line); added += n; } else gaps.diskCapacity = (gaps.diskCapacity || 0) + 1; }
        if (accepted.length) {
          const handle = await fs.open(file, require("node:fs").constants.O_WRONLY | require("node:fs").constants.O_CREAT | require("node:fs").constants.O_APPEND | require("node:fs").constants.O_NOFOLLOW, 0o600);
          try { await handle.writeFile(accepted.join("")); } finally { await handle.close(); }
        }
        const manifest = { schemaVersion: VERSION, measurementRun: this.run, recorderSession: this.session, release: this.release, collectionEnabled: this.enabled, projectionEnabled: this.projectionEnabled, updatedAt: new Date(this.now()).toISOString(), startedAt: this.startedAt, retentionDays: this.retentionDays, maxDayBytes: this.maxDayBytes, gaps: { ...this.persistedGaps } };
        for (const [k, n] of Object.entries(gaps)) manifest.gaps[k] = (manifest.gaps[k] || 0) + n;
        this.persistedGaps = manifest.gaps;
        const tmp = path.join(this.directory, "status.tmp"); await fs.writeFile(tmp, json(manifest), { mode: 0o600 }); await fs.rename(tmp, path.join(this.directory, "status.json"));
      } catch { this.gap("persistenceUnavailable", lines.length || 1); }
    })();
    await this.flushing; this.flushing = null;
  }
  async close() { this.record({ kind: "boundary", operation: "recorderStopped" }); this.closed = true; clearTimeout(this.timer); await this.flush(); }
}
function createMcpReporter(send, { enabled = !!identity(process.env.OFFICE_MANAGEMENT_MEASUREMENT_RUN), run = process.env.OFFICE_MANAGEMENT_MEASUREMENT_RUN, maxQueue = 64 } = {}) {
  const key = crypto.randomBytes(32), processId = crypto.randomUUID(); let queue = [], timer, sending, dropped = 0, projectionEnabled = false;
  const fingerprint = text => crypto.createHmac("sha256", key).update(text).digest("hex");
  async function flush() {
    clearTimeout(timer); timer = null;
    if (sending) { await sending; if (queue.length) return flush(); return; }
    if (!queue.length && !dropped) return;
    const batch = queue; queue = [];
    if (dropped && batch.length < maxQueue) { batch.push({ kind: "gap", reason: "mcpTransportBackpressure", dropped, processId }); dropped = 0; }
    sending = Promise.resolve().then(() => send(batch)).then(reply => {
      if (reply?.measurementRun === run) {
        projectionEnabled = reply.projectionEnabled === true;
        if (reply.enabled === false) enabled = false;
      }
    }).catch(() => { dropped += batch.length; });
    await sending; sending = null;
  }
  return {
    get enabled() { return enabled; }, get projectionEnabled() { return projectionEnabled; }, fingerprint, processId,
    record(event) {
      if (!enabled) return;
      if (queue.length >= maxQueue) { dropped++; return; }
      queue.push({ ...event, processId, sourceObservedAt: new Date().toISOString(), fingerprintScope: "mcpProcess" });
      if (!timer) { timer = setTimeout(() => { void flush(); }, 1000); timer.unref?.(); }
    },
    flush,
  };
}
module.exports = { ManagementMeasurements, candidateMutation, fixedInventory, packetParts, cleanEvent, bytes, digest, component, createMcpReporter };
