"use strict";
const crypto = require("node:crypto");
const { ACCESS } = require("./codex-office-store");
const { version, conversations } = require("./codex-conversations");
const { contextUsageSummary } = require("./codex-session-refresh-facts");
const digest = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const error = (message, code = "SESSION_REFRESH_INVALID") => Object.assign(new Error(message), { code });
const identity = (value, name) => { if (typeof value !== "string" || !value || value.length > 100 || ["__proto__", "prototype", "constructor"].includes(value)) throw error(`A stable ${name} is required`); return value; };
const terminal = status => ["completed", "failed", "interrupted"].includes(status);
const currentNativeId = row => row?.runtimeProvider === "antigravity" ? (row.agyBinding || null) : (row?.codexThreadId || null);
function sessionConversations(row) {
  const list = conversations(row);
  const nativeId = currentNativeId(row);
  if (nativeId && (row.previousConversations || []).some(entry => entry.nativeThreadId === nativeId)) {
    throw error("This employee's retained conversation directory is invalid; refresh is disabled");
  }
  if (nativeId && !list.some(entry => entry.current && entry.nativeThreadId === nativeId)) {
    list.push({ version: version(row), nativeThreadId: nativeId, historyEpoch: row.historyEpoch || "0", current: true,
      ...(row?.runtimeProvider === "antigravity" ? { provider: "antigravity" } : {}) });
  }
  return list;
}
class CodexSessionRefresh {
  constructor({ store, native, controls, runtime = null, states, facts, context, admissionState, changed = () => {}, committed = () => {}, now = Date.now }) {
    const defaultAdmissionState = id => {
      const row = store.get(id);
      if (row?.runtimeProvider === "antigravity") {
        if (runtime?.admissionState) return runtime.admissionState(id);
        const s = runtime?.forId?.(id)?.state?.(id) || {};
        return { stop: s.inputStopVersion || 0, generation: null };
      }
      return { stop: controls.state(id).inputStopVersion || 0, generation: native?.scopeGeneration };
    };
    Object.assign(this, { store, native, controls, runtime, states, facts, context, admissionState: admissionState || defaultAdmissionState, changed, committed, now });
    this.fences = new Map(); this.inflight = new Map();
    for (const row of store.data.sessions) for (const op of Object.values(row.refreshOperations || {})) if (op.status === "preparing") {
      // The mapping and completed receipt commit together. Never resume a
      // candidate creation or replay a business input after a process restart.
      Object.assign(op, { status: "uncertain", finishedAt: now(), oldConversationUsable: currentNativeId(row) === op.oldNativeThreadId,
        reason: "Office restarted during preparation. Inspect this operation; no refresh or message was replayed." });
      store.save({ durable: true });
    }
  }
  isAgy(row) { return row?.runtimeProvider === "antigravity"; }
  adapterOf(id) { return this.runtime?.forId?.(id) || null; }
  readState(id) {
    const row = this.store.get(id);
    if (this.isAgy(row)) return this.adapterOf(id)?.state?.(id) || {};
    return this.controls.state(id);
  }
  readTokenUsage(id) {
    const row = this.store.get(id);
    if (this.isAgy(row)) {
      const adapter = this.adapterOf(id);
      if (!adapter) return null;
      const fromState = adapter.state?.(id)?.tokenUsage;
      if (fromState) return fromState;
      try {
        const fromData = adapter.data?.(row)?.tokenUsage;
        if (fromData) return fromData;
      } catch { /* Fall through to sessions/snapshot. */ }
      const fromSessions = adapter.sessions?.get?.(id)?.tokenUsage;
      if (fromSessions) return fromSessions;
      try {
        return adapter.snapshot?.(id, 0)?.tokenUsage ?? null;
      } catch {
        return null;
      }
    }
    const state = this.controls?.state?.(id);
    if (state?.tokenUsage) return state.tokenUsage;
    try {
      return this.controls?.snapshot?.(id)?.tokenUsage ?? null;
    } catch {
      return null;
    }
  }
  contextUsage(id) {
    return contextUsageSummary(this.readTokenUsage(id));
  }
  held(id) { return this.fences.has(id); }
  inputBoundary(id) { return { version: version(this.store.get(id)), ...this.admissionState(id) }; }
  assertInputBoundary(id, boundary) {
    const current = this.inputBoundary(id);
    if (current.stop !== boundary.stop) throw error("Stop cancelled this pending input. Nothing was sent; keep your draft.", "SESSION_REFRESH_CANCELLED");
    if (current.version !== boundary.version || current.generation !== boundary.generation) throw error("Conversation changed before input admission. Nothing was sent; keep your draft.", "SESSION_VERSION_CHANGED");
  }
  workChanged(taskId, row) { for (const fence of this.fences.values()) if (!fence.waitingForTurn && !fence.committed && fence.mode !== "manual" && (fence.taskIds.has(taskId) || this.context.taskRelated?.(row, fence.employeeId))) fence.cancelled = true; }
  assertAvailable(id) { if (this.held(id)) throw error("Session refresh is preparing. Nothing was sent; keep your draft.", "SESSION_REFRESHING"); }
  cancel(id) {
    const fence = this.fences.get(id); if (fence) { fence.cancelled = true; fence.stopped = true; const op = this.store.get(id).refreshOperations?.[fence.id]; if (op) { op.triggerCancelled = true; this.store.save({ durable: true }); } }
    const row = this.store.get(id), lease = row.refreshNextRequest;
    if (lease) {
      row.refreshNextRequest = null;
      const op = row.refreshOperations?.[lease.operationId]; if (op) op.triggerCancelled = true;
      this.store.save({ durable: true });
    }
  }
  sendAllowed(id, requestId) {
    if (this.held(id)) return typeof requestId === "string" && this.fences.get(id).dispatchRequestId === requestId;
    const lease = this.store.get(id).refreshNextRequest;
    return !lease || requestId === (lease.dispatchRequestId || lease.id);
  }
  claimTrigger(id, originalId, dispatchId) {
    const row = this.store.get(id), lease = row.refreshNextRequest;
    if (lease?.id !== originalId) return;
    if (lease.dispatchRequestId && lease.dispatchRequestId !== dispatchId) throw error("The exact new-topic input already has a dispatch receipt; it must not be replayed.");
    row.refreshNextRequest = { ...lease, dispatchRequestId: dispatchId }; this.store.save({ durable: true });
    const fence = this.fences.get(id);
    if (fence?.deliveryUID === originalId) fence.dispatchRequestId = dispatchId;
  }
  settleTrigger(id, requestId) {
    const row = this.store.get(id), lease = row.refreshNextRequest;
    if (lease && (lease.dispatchRequestId || lease.id) === requestId) { row.refreshNextRequest = null; this.store.save({ durable: true }); }
  }
  snapshot(id) {
    const row = this.store.get(id), state = this.readState(id);
    const saved = this.states.read(id);
    const nativeId = currentNativeId(row);
    if (nativeId && this.store.data.sessions.filter(other => sessionConversations(other).some(entry => entry.nativeThreadId === nativeId)).length !== 1) throw error("Current native conversation ownership is ambiguous");
    const company = this.store.companyContext?.(id);
    if (!company || typeof company !== "object" || company.unavailable) throw error("Current role/organization could not be verified");
    const admission = this.admissionState(id);
    return { company, taskContext: this.store.todoContext?.(id), settings: { ...row.settings }, folders: this.store.sessionFolders(row), workspace: row.workspace, lastTurnId: state.lastTurnId, turnVersion: state.turnVersion, stateFingerprint: digest(saved), nativeThreadId: nativeId, version: version(row), stateRevision: saved.revision,
      stopVersion: state.inputStopVersion || 0, generation: admission.generation,
      configuration: digest({ settings: row.settings, name: row.name, projectId: row.projectId, workspace: row.workspace,
        folders: this.store.sessionFolders(row), company }), saved };
  }
  checkpoint(p) {
    const row = this.store.get(p.threadId); this.assertAvailable(row.id);
    if (row.refreshNextRequest) throw error("The previous exact next-topic input is still reserved. Inspect its receipt or use Stop first.");
    identity(p.requestId, "checkpoint request ID");
    const snap = this.snapshot(row.id), state = this.readState(row.id);
    if (p.expectedVersion !== snap.version || p.stateRevision !== snap.stateRevision) throw error("Conversation or State revision changed. Review it before checkpointing.");
    if (!snap.nativeThreadId || !p.turnId || p.turnId !== (state.activeTurnId || state.lastTurnId || row.lastTurnId)) throw error("Checkpoint must identify this conversation's actual latest turn.");
    if (p.noUntrackedWork !== true || p.noPendingReports !== true) throw error("Declare no unrecorded work or pending reports. Empty Agent State is a valid fresh start.");
    if (!p.closedScope || typeof p.closedScope !== "object" || !["conversation", "task"].includes(p.closedScope.kind)) throw error("Declare the scope concluded at this checkpoint.");
    const scope = p.closedScope.kind === "conversation" ? { kind: "conversation", turnId: p.turnId }
      : { kind: "task", taskId: identity(p.closedScope.taskId, "closed task ID"), ...(p.closedScope.phaseId ? { phaseId: identity(p.closedScope.phaseId, "closed phase ID") } : {}) };
    const value = { id: p.requestId, nativeThreadId: snap.nativeThreadId, version: snap.version, stateRevision: snap.stateRevision,
      turnId: p.turnId, closedScope: scope, stateFingerprint: snap.stateFingerprint, configuration: snap.configuration, declared: { stateVerified: p.stateVerified === true, noUntrackedWork: true, noPendingReports: true }, createdAt: this.now() };
    const previous = row.refreshCheckpoint;
    if (previous?.id === value.id) { if (digest({ ...previous, createdAt: 0 }) !== digest({ ...value, createdAt: 0 })) throw error("Checkpoint request ID conflict"); return previous; }
    row.refreshCheckpoint = value;
    try { this.store.save({ durable: true }); } catch (failure) { row.refreshCheckpoint = previous; throw failure; }
    return value;
  }
  async blockers(id, trigger, fresh = false, mode = "automatic") {
    const row = this.store.get(id), reasons = [];
    if (this.isAgy(row)) {
      const adapter = this.adapterOf(id);
      if (!adapter?.ready?.()) reasons.push("Native backend is not ready");
      const s = this.readState(id);
      const ownTurn = trigger?.continuation?.waitingTurnId && trigger.continuation.waitingTurnId === s.activeTurnId;
      if (!ownTurn && (s.activeTurnId || s.busy || s.starting || s.turnStatus && !terminal(s.turnStatus))) reasons.push("Current execution is active or unconfirmed");
      if (s.retry || s.retrying || this.store.starting?.has(id) || this.store.inflight?.has(id)) reasons.push("A send, retry, edit or native startup is in flight");
      if (this.store.mutableOperations?.get(id)?.size) reasons.push("A settings or conversation mutation is in flight");
      if (s.approvalCount || s.waitingForInput || this.store.pendingQuestions?.(id)?.length) reasons.push("An approval or question is unresolved");
      try {
        this.states.read(id); // Empty is valid; unreadable or invalid State is not.
      } catch { reasons.push("Agent State is unavailable or invalid"); }
      try { reasons.push(...this.facts(id, trigger, mode)); } catch { reasons.push("Refresh safety facts are unavailable"); }
      return [...new Set(reasons)];
    }
    if (!this.native?.ready) reasons.push("Native backend is not ready");
    if (fresh && row.codexThreadId && this.native?.ready) {
      try { await this.controls.attach(id); await this.controls.refreshTurn(id); }
      catch { reasons.push("Current native execution could not be verified"); }
    }
    const s = this.controls.state(id);
    const ownTurn = trigger?.continuation?.waitingTurnId && trigger.continuation.waitingTurnId === s.activeTurnId;
    if (!s.turnStateKnown && row.codexThreadId || !ownTurn && (s.activeTurnId || s.turnStatus && !terminal(s.turnStatus))) reasons.push("Current execution is active or unconfirmed");
    if (s.pendingSends || s.startDispatch || s.retry || s.autoStarting || s.editCommit || s.editUncertain || this.store.starting.has(id) || this.store.inflight.has(id)) reasons.push("A send, retry, edit or native startup is in flight");
    if (this.store.mutableOperations?.get(id)?.size) reasons.push("A settings or conversation mutation is in flight");
    if (this.controls.approvalCount(id) || this.controls.questions(id).some(q => !q.submitted) || this.store.pendingQuestions(id).length) reasons.push("An approval or question is unresolved");
    try {
      this.states.read(id); // Empty is valid; unreadable or invalid State is not.
    } catch { reasons.push("Agent State is unavailable or invalid"); }
    try { reasons.push(...this.facts(id, trigger, mode)); } catch { reasons.push("Refresh safety facts are unavailable"); }
    return [...new Set(reasons)];
  }
  async status(id, requestId) {
    const row = this.store.get(id);
    const blockers = await this.blockers(id, null, !this.held(id), "manual");
    const automaticBlockers = await this.blockers(id, null, false, "task");
    const messageBlockers = await this.blockers(id, null, false, "message");
    const contextUsage = this.contextUsage(id);
    return { threadId: id, conversationVersion: version(row), nativeThreadId: currentNativeId(row),
      stateRevision: this.states.context(id).revision ?? null, lastTurnId: this.readState(id).lastTurnId || row.lastTurnId || null,
      checkpoint: row.refreshCheckpoint || null, operation: requestId ? row.refreshOperations?.[requestId] || null : Object.values(row.refreshOperations || {}).at(-1) || null,
      preparing: this.held(id), nextRequest: row.refreshNextRequest || null, blockers, automaticBlockers, messageBlockers,
      ...contextUsage,
      conversations: sessionConversations(row).map(({ turnIds, ...entry }) => ({ ...entry, turnCount: turnIds?.length ?? null })) };
  }
  put(row, op) {
    const before = row.refreshOperations, previousAdmission = row.lastTaskAdmission;
    if (op.mode === "task" && op.status === "completed") row.lastTaskAdmission = { taskId: op.taskId, operationId: op.id };
    row.refreshOperations = { ...before, [op.id]: op };
    const settled = Object.values(row.refreshOperations).filter(entry => !["preparing", "uncertain"].includes(entry.status));
    for (const old of settled.slice(0, -64)) delete row.refreshOperations[old.id];
    try { this.store.save({ durable: true }); } catch (failure) { row.refreshOperations = before; if (previousAdmission === undefined) delete row.lastTaskAdmission; else row.lastTaskAdmission = previousAdmission; throw failure; }
    try { this.changed(row.id, op); } catch { /* UI notifications are not the transaction. */ }
    return op;
  }
  async refresh(p, admission) {
    const row = this.store.get(p.threadId), id = identity(p.requestId, "refresh request ID");
    if (!["manual", "automatic", "task"].includes(p.mode) || !Number.isSafeInteger(p.expectedVersion) || p.expectedVersion < 1 || p.expectedVersion >= Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(p.stateRevision) || p.stateRevision < 0) throw error("Choose refresh mode and the reviewed conversation/State versions.");
    if (p.mode === "task" && (!admission || admission.taskId !== p.taskId || admission.requestId !== p.triggerRequestId || !admission.valid())) throw error("Task admission is no longer current");
    // Receipt identity is the operation's semantics, independent of JSON key
    // order, actor defaults or transport-specific optional fields.
    const hash = digest([p.mode, p.expectedVersion, p.stateRevision, p.stateVerified === true, p.noUntrackedWork === true, p.noPendingReports === true,
      p.mode === "automatic" ? [p.checkpointId, p.independentNewTopic === true, p.triggerRequestId, p.triggerHash ?? null, p.nextScope?.taskId ?? null, p.nextScope?.phaseId ?? null] : p.mode === "task" ? [p.taskId, p.triggerRequestId, p.triggerHash ?? null] : null]);
    const previous = row.refreshOperations?.[id];
    const running = this.inflight.get(`${row.id}:${id}`);
    if (running) { if (this.fences.get(row.id)?.hash !== hash) throw error("Refresh request ID conflicts with its original operation"); return running; }
    if (previous) {
      if (previous.hash !== hash) throw error("Refresh request ID conflicts with its original operation");
      return this.inflight.get(`${row.id}:${id}`) || Promise.resolve(previous);
    }
    if (row.refreshNextRequest) return Promise.resolve({ id, status: "blocked", reasons: ["The exact new-topic input is still reserved. Inspect its receipt or use Stop to cancel the reservation."] });
    if (this.held(row.id)) return Promise.resolve({ id, status: "blocked", reasons: ["Another refresh is preparing; inspect that operation before retrying."] });
    const fence = { id, hash, mode: p.mode, employeeId: row.id, taskIds: new Set(this.context.taskIds?.(row.id) || []), cancelled: false }; this.fences.set(row.id, fence);
    const promise = this.run(row, p, hash, fence, admission).finally(() => {
      if (this.fences.get(row.id) === fence) this.fences.delete(row.id);
      this.inflight.delete(`${row.id}:${id}`);
      try { this.changed(row.id, row.refreshOperations?.[id]); } catch { /* A later status read is authoritative. */ }
    });
    this.inflight.set(`${row.id}:${id}`, promise); return promise;
  }
  async run(row, p, hash, fence, admission, continuation) {
    const agy = this.isAgy(row);
    const op = { ...continuation?.operation, id: p.requestId, hash, mode: p.mode, status: "preparing", startedAt: this.now(), oldNativeThreadId: currentNativeId(row), oldVersion: version(row), ...(p.mode === "task" ? { taskId: p.taskId, triggerRequestId: p.triggerRequestId } : {}) };
    let committed = false;
    try {
      if (!agy && !row.codexThreadId) return this.put(row, { ...op, status: "completed", noChange: true, finishedAt: this.now(), conversationVersion: version(row) });
      const trigger = continuation ? { continuation, refreshPolicy: continuation.refreshPolicy, ...(admission ? { taskAdmission: admission } : {}) } : ["automatic", "task"].includes(p.mode) ? { requestId: p.triggerRequestId, sourceHash: p.triggerHash, nextScope: p.nextScope, ...(p.mode === "task" ? { taskAdmission: admission, ...(admission?.refreshPolicy ? { refreshPolicy: admission.refreshPolicy } : {}) } : {}) } : null;
      const reasons = await this.blockers(row.id, trigger, true, p.mode);
      let snap = this.snapshot(row.id);
      if (snap.version !== p.expectedVersion || snap.stateRevision !== p.stateRevision) reasons.push("Reviewed State or conversation version changed");
      const prime = continuation?.savedPrime;
      if (prime && (prime.stateFingerprint !== snap.stateFingerprint || prime.lastTurnId !== snap.lastTurnId ||
          prime.turnVersion !== snap.turnVersion || prime.nativeThreadId !== snap.nativeThreadId ||
          prime.version !== snap.version)) reasons.push("Readiness turn or saved State changed before refresh");
      const cp = row.refreshCheckpoint;
      if (p.mode === "automatic") {
        const currentState = this.readState(row.id);
        if (p.independentNewTopic !== true || typeof p.triggerRequestId !== "string" || !p.triggerRequestId || !cp || p.checkpointId !== cp.id
          || cp.version !== snap.version || cp.nativeThreadId !== snap.nativeThreadId || cp.stateRevision !== snap.stateRevision || cp.invalidated || cp.stateFingerprint !== snap.stateFingerprint || cp.configuration !== snap.configuration
          || cp.turnId !== currentState.lastTurnId || currentState.turnStatus !== "completed") reasons.push("Automatic refresh needs a current explicit checkpoint and one exact independent-new-topic request");
        if (cp?.consumedBy && cp.consumedBy !== p.triggerRequestId) reasons.push("This checkpoint was already consumed by another request");
      }
      if (fence.cancelled) throw error("Refresh was cancelled before preparation; the original conversation remains current.", "SESSION_REFRESH_CANCELLED");
      if (reasons.length) return this.put(row, { ...op, status: "blocked", reasons: [...new Set(reasons)], finishedAt: this.now(), oldConversationUsable: true });
      const updated = op.stateUpdate;
      const saved = prime || (op.guided && updated?.status === "updated" && updated.turnId &&
        updated.turnId === snap.lastTurnId && updated.afterRevision === snap.stateRevision &&
        updated.beforeRevision + 1 === updated.afterRevision);
      const preserved = this.context.preserveState?.(row.id, snap.saved, p.mode === "task" ? p.taskId : continuation?.taskId);
      if (preserved) snap = this.snapshot(row.id);
      const guard = () => {
        continuation?.guard();
        const now = this.snapshot(row.id);
        if (preserved && !preserved.valid()) throw error("Task continuation changed; the original conversation remains current.", "SESSION_REFRESH_CANCELLED");
        if (p.mode === "task" && !admission.valid()) throw error("Task admission changed; original conversation remains current.", "SESSION_REFRESH_CANCELLED");
        if (fence.cancelled || this.fences.get(row.id) !== fence || now.nativeThreadId !== snap.nativeThreadId || now.version !== snap.version
          || now.lastTurnId !== snap.lastTurnId || now.turnVersion !== snap.turnVersion || now.stateRevision !== snap.stateRevision || now.stateFingerprint !== snap.stateFingerprint || now.stopVersion !== snap.stopVersion || now.generation !== snap.generation || now.configuration !== snap.configuration) throw error("Refresh boundary changed; the original conversation remains current.", "SESSION_REFRESH_CANCELLED");
      };
      if (agy) {
        const adapter = this.adapterOf(row.id);
        if (!adapter?.ready?.()) throw error("Native backend is not ready");
        const oldBinding = row.agyBinding || row.id;
        op.phase = "indexing"; this.put(row, op);
        guard();
        const history = await Promise.resolve(adapter.turnIds(row.id));
        guard();
        const turnIds = Array.isArray(history?.turnIds) ? history.turnIds : [];
        if (history?.inProgress || turnIds.some(id => typeof id !== "string" || !id)) throw error("Old history is incomplete or execution changed");
        if (!turnIds.length && !history?.hasItems && !trigger?.refreshPolicy?.replaceEmpty) {
          return this.put(row, { ...op, status: "completed", noChange: true, finishedAt: this.now(), conversationVersion: snap.version });
        }
        if (continuation) { await continuation.beforeCommit(); guard(); }
        const final = await this.blockers(row.id, trigger, false, p.mode); guard();
        if (final.length) throw error(final.join("; "), "SESSION_REFRESH_CANCELLED");
        const newBinding = crypto.randomUUID();
        if (this.store.data.sessions.some(other => sessionConversations(other).some(c => c.nativeThreadId === newBinding))) throw error("Candidate native identity is not a new, unowned conversation");
        const before = { ...row };
        const epoch = crypto.randomUUID(), nextVersion = snap.version + 1;
        const done = { ...op, status: continuation ? "committed" : "completed", finishedAt: this.now(), conversationVersion: nextVersion, nativeThreadId: newBinding, historyEpoch: epoch, oldConversationUsable: false, oldHistoryReadable: true };
        Object.assign(row, {
          agyBinding: newBinding,
          conversationVersion: nextVersion,
          historyEpoch: epoch,
          previousConversations: [...(row.previousConversations || []), {
            version: snap.version,
            nativeThreadId: oldBinding,
            historyEpoch: row.historyEpoch || "0",
            retiredAt: this.now(),
            turnIds: [...new Set(turnIds)],
            provider: "antigravity",
          }],
          recovery: { ...row.recovery, attempts: 0, modelIssue: null },
          hasTurns: false,
          attemptedTurn: false,
          status: "idle",
          turnStatus: null,
          lastTurnId: null,
          completionKey: null,
          pendingQuestions: [],
          projectContext: null,
          questionContextHash: null,
          contextThreadId: null,
          questionConversationVersion: snap.version,
          refreshCheckpoint: cp ? { ...cp, ...(p.mode === "automatic" ? { consumedBy: p.triggerRequestId } : { invalidated: true }) } : null,
          ...(p.mode === "task" || continuation?.taskId ? { lastTaskAdmission: { taskId: p.taskId || continuation.taskId, operationId: op.id } } : {}),
          refreshNextRequest: continuation ? (continuation.dispatchRequestId ? { id: continuation.dispatchRequestId, operationId: op.id, version: nextVersion } : null) : ["automatic", "task"].includes(p.mode) ? { id: p.triggerRequestId, operationId: op.id, version: nextVersion } : null,
          refreshOperations: { ...row.refreshOperations, [op.id]: done },
        });
        try { this.store.save({ durable: true }); committed = true; }
        catch (failure) { for (const key of Object.keys(row)) delete row[key]; Object.assign(row, before); throw failure; }
        this.committed(row.id, epoch, nextVersion); this.changed(row.id, done); return done;
      }
      const packet = this.context.packet(row, snap.saved, snap.company, snap.taskContext);
      op.phase = "indexing"; this.put(row, op);
      const turnIds = []; let cursor;
      do {
        const page = await this.native.call("thread/turns/list", { threadId: snap.nativeThreadId, limit: 100, itemsView: "notLoaded", sortDirection: "asc", ...(cursor ? { cursor } : {}) });
        guard();
        if (!Array.isArray(page.data) || page.data.some(turn => typeof turn.id !== "string" || turn.status === "inProgress")) throw error("Old history is incomplete or execution changed");
        turnIds.push(...page.data.map(turn => turn.id));
        if (turnIds.length > 200000 || page.nextCursor && page.nextCursor === cursor) throw error("Old history exceeds the verified refresh index bound; no history was discarded");
        cursor = page.nextCursor;
      } while (cursor);
      if (prime && (turnIds.length !== 1 || turnIds[0] !== prime.lastTurnId)) throw error("History changed after readiness check");
      // Task continuation may advance the revision. Bind proof to the actual committed State.
      if (saved) op.savedFingerprint = snap.stateFingerprint;
      if (!turnIds.length && !trigger?.refreshPolicy?.replaceEmpty) return this.put(row, { ...op, status: "completed", noChange: true, finishedAt: this.now(), conversationVersion: snap.version });
      const effective = await this.native.call("thread/resume", { threadId: snap.nativeThreadId, excludeTurns: true }); guard();
      if (typeof effective.model !== "string" || !effective.model || typeof effective.modelProvider !== "string" || !effective.modelProvider
        || !(effective.reasoningEffort === null || typeof effective.reasoningEffort === "string")) throw error("Actual model/provider/effort could not be verified; no defaults were guessed");
      const access = ACCESS[snap.settings.accessMode];
      op.phase = "creating"; this.put(row, op);
      // Pin the same base used by the app server. Bind its receipt only when
      // this candidate commits. Resolve the current role on its first turn.
      const base = this.store.developerInstructions?.(row, { title: "Worker" });
      const created = await this.native.call("thread/start", { ...(base ? { developerInstructions: base } : {}), cwd: snap.workspace, sandbox: access.sandbox, approvalPolicy: access.approvalPolicy,
        model: effective.model, modelProvider: effective.modelProvider,
        config: { ...(effective.reasoningEffort === null ? {} : { model_reasoning_effort: effective.reasoningEffort }),
          ...(access.policy === "workspaceWrite" ? { sandbox_workspace_write: { writable_roots: snap.folders, network_access: false } } : {}) }, dynamicTools: this.context.tools });
      if (typeof created.thread?.id !== "string" || !created.thread.id || this.store.data.sessions.some(other => sessionConversations(other).some(c => c.nativeThreadId === created.thread.id))) throw error("Candidate native identity is not a new, unowned conversation");
      op.candidateNativeThreadId = created.thread.id; op.phase = "candidateReady"; this.put(row, op); guard();
      if (created.model !== effective.model || created.modelProvider !== effective.modelProvider || created.reasoningEffort !== effective.reasoningEffort) throw error("Candidate model/provider/effort differ from the current conversation");
      await this.native.call("thread/inject_items", { threadId: created.thread.id, items: packet.items }); guard();
      if (continuation) { await continuation.inject(created.thread.id); guard(); }
      const empty = await this.native.call("thread/turns/list", { threadId: created.thread.id, limit: 1, itemsView: "notLoaded" }); guard();
      if (!Array.isArray(empty.data) || empty.data.length || empty.nextCursor) throw error("Candidate is not a clean conversation");
      if (continuation) { await continuation.beforeCommit(); guard(); }
      const final = await this.blockers(row.id, trigger, false, p.mode); guard();
      if (final.length) throw error(final.join("; "), "SESSION_REFRESH_CANCELLED");
      const before = { ...row };
      const epoch = crypto.randomUUID(), nextVersion = snap.version + 1;
      const done = { ...op, status: continuation ? "committed" : "completed", finishedAt: this.now(), conversationVersion: nextVersion, nativeThreadId: created.thread.id, historyEpoch: epoch, oldConversationUsable: false, oldHistoryReadable: true };
      Object.assign(row, {
        developerInstructionsThreadId: base ? created.thread.id : null,
        developerInstructionsHash: base ? crypto.createHash("sha256").update(base).digest("hex") : null,
        codexThreadId: created.thread.id, composerToolsVersion: 1, conversationVersion: nextVersion, historyEpoch: epoch,
        previousConversations: [...(row.previousConversations || []), { version: snap.version, nativeThreadId: snap.nativeThreadId, historyEpoch: row.historyEpoch || "0", retiredAt: this.now(), turnIds: [...new Set(turnIds)] }],
        recovery: { ...row.recovery, attempts: 0, modelIssue: null }, hasTurns: false, attemptedTurn: false, status: "idle", turnStatus: null, lastTurnId: null, completionKey: null, pendingQuestions: [],
        projectContext: packet.contextHash ?? null, contextSliceHashes: packet.sliceHashes ?? null,
        contextSlicesHash: packet.contextHash ?? null, contextThreadId: created.thread.id,
        questionContextHash: null, questionConversationVersion: snap.version,
        refreshCheckpoint: cp ? { ...cp, ...(p.mode === "automatic" ? { consumedBy: p.triggerRequestId } : { invalidated: true }) } : null,
        ...(p.mode === "task" || continuation?.taskId ? { lastTaskAdmission: { taskId: p.taskId || continuation.taskId, operationId: op.id } } : {}),
        refreshNextRequest: continuation ? (continuation.dispatchRequestId ? { id: continuation.dispatchRequestId, operationId: op.id, version: nextVersion } : null) : ["automatic", "task"].includes(p.mode) ? { id: p.triggerRequestId, operationId: op.id, version: nextVersion } : null,
        refreshOperations: { ...row.refreshOperations, [op.id]: done } });
      try { this.store.save({ durable: true }); committed = true; }
      catch (failure) { for (const key of Object.keys(row)) delete row[key]; Object.assign(row, before); throw failure; }
      this.committed(row.id, epoch, nextVersion); this.changed(row.id, done); return done;
    } catch (failure) {
      if (committed) return row.refreshOperations[op.id];
      if (fence.stopped) op.triggerCancelled = true;
      const unknown = op.phase === "creating" && !op.candidateNativeThreadId && failure.code === undefined;
      return this.put(row, { ...op, status: unknown ? "uncertain" : "failed", finishedAt: this.now(), reason: "Refresh did not commit. The original conversation remains available. " + String(failure.message).slice(0, 800), oldConversationUsable: currentNativeId(row) === op.oldNativeThreadId });
    }
  }
}
module.exports = { CodexSessionRefresh };
