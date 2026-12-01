"use strict";
const crypto = require("node:crypto");
const { version } = require("./codex-conversations");
const invalid = message => Object.assign(new Error(message), { code: "SESSION_REFRESH_INVALID" });
const digest = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const unsent = message => Object.assign(invalid(message), { nativeDispatchPrevented: true });
const inputKey = input => input.queue + ":" + input.uid;
const stable = value => typeof value === "string" && value.length > 0 && value.length <= 100 && !["__proto__", "constructor", "prototype"].includes(value);

// A continuation adapter for the existing transaction and journals, not another
// inbox or refresh engine. Policy/content conversion are supplied by the routes.
class CodexBufferRefresh {
  constructor({ refresh, journal, delivery, replyContext, validate, settle, historyItems }) {
    Object.assign(this, { refresh, journal, delivery, replyContext, validate, settle, historyItems });
    this.active = new Map();
    for (const row of refresh.store.data.sessions) for (const op of Object.values(row.refreshOperations || {})) {
      if (op.bufferFrom && ["waiting", "committed", "continuing"].includes(op.status)) {
        refresh.put(row, { ...op, status: "uncertain", reason: "Office restarted during buffered continuation. Nothing was automatically replayed.",
          finishedAt: refresh.now(), oldConversationUsable: row.codexThreadId === op.oldNativeThreadId });
      }
    }
    // A recovered failed continuation must not reserve all future explicit
    // messages. Retain its unknown receipt/material; do not resend anything.
    for (const row of refresh.store.data.sessions) {
      const lease = row.refreshNextRequest, op = row.refreshOperations?.[lease?.operationId];
      if (op?.bufferFrom && ["uncertain", "failed", "cancelled"].includes(op.status)) refresh.settleTrigger(row.id, lease.dispatchRequestId || lease.id);
    }
  }
  held(id) { return this.active.has(id); }
  boundary(id) { return this.refresh.inputBoundary(id); }
  allowances(fence) {
    return {
      waitingTurnId: fence.waitingForTurn ? fence.oldTurnId : null,
      allowsUser: input => input.queuedFor === fence.id && !input.queuePaused && input.state === "saved" && !input.dispatchedAt && !this.journal.needsReview(input),
      ownsUserClaim: claim => claim.queuedFor === fence.id,
      allowsInbox: input => input.recipient === fence.employeeId && input.state === "pending",
    };
  }
  prefix(fence) {
    return fence.admission ? [] : this.journal.suffix(fence.employeeId, fence.startUID, {
      epoch: fence.oldEpoch, nativeThreadId: fence.oldNativeThreadId,
    });
  }
  captureInbox(id) {
    const fence = this.active.get(id);
    if (!fence) return;
    const added = this.delivery.pending(id).filter(row => !fence.order.some(ref => ref.queue === "inbox" && ref.uid === row.id));
    if (added.some((row, index) => added.some((other, j) => j < index && other.createdAt === row.createdAt))) fence.orderUncertain = true;
    for (const row of added) fence.order.push({ queue: "inbox", uid: row.id });
  }
  tail(fence) {
    this.captureInbox(fence.employeeId);
    const users = this.journal.queued(fence.employeeId, fence.id).map(row => ({ uid: row.id, sourceKind: "human", queue: "user", row, payload: row.payload, retainedAt: row.createdAt }));
    const inbox = this.delivery.pending(fence.employeeId).map(row => ({ uid: row.id, sourceKind: row.sender?.source === "agent" ? "agent" : row.sender?.source === "user" ? "human" : "office",
      senderId: row.sender?.id, queue: "inbox", row, payload: { message: row.message, attachments: [], references: [] }, retainedAt: row.createdAt }));
    const available = [...users, ...inbox];
    const ordered = fence.order.map(ref => available.find(input => input.queue === ref.queue && input.uid === ref.uid));
    if (ordered.some(input => !input) || available.length !== ordered.length) throw invalid("Held input order or range is incomplete; the old mapping was not replaced.");
    return { users, inbox, ordered };
  }
  selection(fence) {
    const prefix = this.prefix(fence), { users, inbox, ordered } = this.tail(fence);
    if (fence.orderUncertain) throw invalid("Message arrival order cannot be proved from the existing inbox. Nothing was refreshed.");
    const inputs = [...prefix, ...ordered];
    if (!inputs.length || inputs.length > 10 || inputs.some(input => this.refresh.now() - input.retainedAt >= 15 * 60 * 1000)) throw invalid("Message buffer exceeds its ten-message/fifteen-minute boundary. Nothing was refreshed.");
    if (fence.admission && (!fence.admission.valid() || !inbox.some(input => input.uid === fence.startUID))) throw invalid("The original formal assignment is no longer pending.");
    this.validate(inputs, { fence, prefix, users, inbox });
    return { prefix, users, inbox, ordered };
  }
  async request(p, admission = null) {
    if (!stable(p.threadId) || !stable(p.startUID) || !stable(p.requestId)) throw invalid("Choose an employee, original start UID and stable request ID.");
    if (!admission && p.decision !== "new-topic") throw invalid("The normal-turn reset decision is mixed or uncertain; no refresh was requested.");
    const row = this.refresh.store.get(p.threadId), state = this.refresh.controls.state(row.id);
    if (this.delivery.hasNativeInput(row.id)) throw invalid("Native queued or unconfirmed input belongs to this conversation; settle it before refresh.");
    const hash = digest([row.id, p.startUID, admission?.taskId || null]);
    const previous = row.refreshOperations?.[p.requestId];
    if (previous) { if (previous.hash !== hash || !previous.bufferFrom) throw invalid("Continuation request ID conflicts with its original operation."); return previous; }
    if (this.refresh.held(row.id) || row.refreshNextRequest) throw invalid("Another refresh or continuation already owns this employee.");
    if (!state.turnStateKnown && row.codexThreadId || state.pendingSends || state.startDispatch || state.editCommit || state.editUncertain
      || [...this.refresh.controls.userSending.values()].some(claim => claim.threadId === row.id)
      || this.delivery.inflight.has(row.id) && !admission) throw invalid("Input or execution ownership is unconfirmed; no refresh was requested.");
    if (!state.activeTurnId && row.codexThreadId && state.lastTurnId && state.turnStatus !== "completed") throw invalid("Buffered refresh requires the old turn's normal completion.");
    const fence = { id: p.requestId, hash, mode: admission ? "task" : "message", employeeId: row.id,
      startUID: p.startUID, oldEpoch: state.historyEpoch, oldNativeThreadId: row.codexThreadId || null,
      oldVersion: version(row), oldTurnId: state.activeTurnId || state.lastTurnId || null,
      generation: this.refresh.native.scopeGeneration, stopVersion: state.inputStopVersion || 0,
      taskIds: new Set(), waitingForTurn: true, cancelled: false, claims: new Set(), admission,
      originContext: this.replyContext.current(row.id), dispatchRequestId: null, order: [], delivered: new Set(),
    };
    this.refresh.fences.set(row.id, fence); this.active.set(row.id, fence);
    try {
      this.selection(fence);
      const blockers = await this.refresh.blockers(row.id, { continuation: this.allowances(fence), ...(admission ? {
        taskAdmission: admission, requestId: admission.requestId, sourceHash: admission.sourceHash,
      } : {}) }, false, fence.mode);
      if (blockers.length) throw invalid(blockers.join("; "));
      const op = this.refresh.put(row, { id: fence.id, hash, mode: fence.mode, bufferFrom: true, status: "waiting", startUID: fence.startUID,
        oldNativeThreadId: fence.oldNativeThreadId, oldVersion: fence.oldVersion, oldTurnId: fence.oldTurnId,
        startedAt: this.refresh.now(), ...(admission ? { taskId: admission.taskId, triggerRequestId: admission.requestId } : {}),
        continuationRequestId: "continue-" + crypto.createHash("sha256").update(row.id + ":" + fence.id).digest("hex").slice(0, 48), endTurnRequired: Boolean(state.activeTurnId) });
      if (!state.activeTurnId) setImmediate(() => this.terminal(row.id, { id: fence.oldTurnId, status: "completed" }));
      return op;
    } catch (failure) { this.fail(fence, failure); throw failure; }
  }
  queueUser(id, text, requestId, attachments, options) {
    const fence = this.active.get(id); if (!fence) return null;
    const payload = { message: text, attachments, references: options.references || [], sourcePurpose: options.userSend.sourcePurpose ?? null };
    const previous = this.journal.check(id, requestId, payload);
    if (previous) return Promise.resolve(this.journal.receipt(previous));
    const claimed = this.refresh.controls.userSending.get(requestId);
    const hash = digest(payload);
    if (claimed) { if (claimed.threadId !== id || claimed.hash !== hash) throw invalid("Send request ID conflicts with queued input."); return claimed.promise; }
    const promise = Promise.resolve().then(async () => {
      await options.beforeQueue?.();
      await this.refresh.controls.prepareInput(id, text, attachments, options.references || []);
      if (fence.stopped || fence.cancelled || this.refresh.native.scopeGeneration !== fence.generation || (this.refresh.controls.state(id).inputStopVersion || 0) !== fence.stopVersion) throw invalid("Stop or a changed input boundary cancelled this unsaved input. Keep your draft.");
      const current = this.refresh.store.get(id);
      if (fence.committed && !fence.oldNativeThreadId && !fence.newNativeThreadId) fence.newNativeThreadId = current.codexThreadId;
      if (current.codexThreadId !== fence.oldNativeThreadId && current.codexThreadId !== fence.newNativeThreadId) throw invalid("The input's conversation boundary changed. Keep your draft.");
      this.captureInbox(id);
      const receipt = this.journal.queue(id, requestId, payload, fence.id, { epoch: this.refresh.controls.state(id).historyEpoch,
        nativeThreadId: current.codexThreadId, acknowledgeUnconfirmed: options.userSend.acknowledgeUnconfirmed === true });
      fence.order.push({ queue: "user", uid: requestId });
      return receipt;
    }).finally(() => { this.refresh.controls.userSending.delete(requestId); fence.claims.delete(promise); });
    this.refresh.controls.userSending.set(requestId, { threadId: id, hash, queuedFor: fence.id, promise }); fence.claims.add(promise);
    return promise;
  }
  terminal(id, turn) {
    const fence = this.active.get(id);
    if (!fence || !fence.waitingForTurn || fence.oldTurnId !== turn?.id) return;
    if (turn.status !== "completed") {
      if (["failed", "interrupted"].includes(turn.status)) this.fail(fence, invalid("The requesting old turn did not complete normally."));
      return;
    }
    fence.waitingForTurn = false;
    // The callback never blocks the native event handler or its requesting tool.
    const running = this.run(fence).catch(failure => {
      try { this.fail(fence, failure); }
      catch { console.error("Buffered continuation could not persist its failed receipt; inspect the existing operation before retrying."); }
    });
    this.refresh.inflight.set(`${id}:${fence.id}`, running);
  }
  guard(fence) {
    const row = this.refresh.store.get(fence.employeeId), state = this.refresh.controls.state(fence.employeeId);
    if (fence.cancelled || this.refresh.fences.get(row.id) !== fence || this.refresh.native.scopeGeneration !== fence.generation
      || (state.inputStopVersion || 0) !== fence.stopVersion || row.codexThreadId !== fence.oldNativeThreadId
      || version(row) !== fence.oldVersion || state.activeTurnId || (state.lastTurnId || null) !== fence.oldTurnId
      || fence.oldTurnId && state.turnStatus !== "completed") throw invalid("Buffered refresh boundary changed; the old mapping was not replaced.");
    this.selection(fence);
  }
  async run(fence) {
    const id = fence.employeeId, row = this.refresh.store.get(id), operation = row.refreshOperations[fence.id];
    await Promise.allSettled([...fence.claims]); this.guard(fence);
    fence.taskIds = new Set(this.refresh.context.taskIds?.(id) || []);
    const saved = this.refresh.states.read(id), before = this.selection(fence);
    let captured, first, dispatchRequestId;
    const capture = () => {
      captured = this.selection(fence); first = captured.ordered[0];
      dispatchRequestId = first?.uid || operation.continuationRequestId;
      return dispatchRequestId;
    };
    capture();
    const history = await this.historyItems(id, before.prefix, { operationId: fence.id, context: fence.originContext });
    this.guard(fence);
    const result = await this.refresh.run(row, { threadId: id, requestId: fence.id, mode: fence.mode,
      expectedVersion: version(row), stateRevision: saved.revision, ...(fence.admission ? { taskId: fence.admission.taskId, triggerRequestId: fence.admission.requestId } : {}) }, fence.hash, fence, fence.admission, {
      operation, get dispatchRequestId() { return capture(); },
      guard: () => this.guard(fence),
      beforeCommit: async () => { while (fence.claims.size) await Promise.allSettled([...fence.claims]); this.guard(fence); },
      ...this.allowances(fence),
      inject: async candidate => {
        this.guard(fence);
        if (history.length) await this.refresh.native.call("thread/inject_items", { threadId: candidate, items: history });
      },
    });
    if (result.status !== "committed" && !(result.status === "completed" && result.noChange)) throw invalid(result.reason || result.reasons?.join("; ") || "The shared refresh transaction did not commit.");
    if (result.noChange) { while (fence.claims.size) await Promise.allSettled([...fence.claims]); this.guard(fence); capture(); }
    fence.committed = true; fence.newNativeThreadId = row.codexThreadId; fence.newVersion = version(row);
    if (result.noChange) { row.refreshNextRequest = { id: dispatchRequestId, operationId: fence.id, version: version(row) }; this.refresh.store.save({ durable: true }); }
    this.refresh.put(row, { ...result, status: "continuing", bufferFrom: true });
    if (fence.stopped || fence.cancelled) throw unsent("Stop cancelled continuation after mapping commit; no input was replayed.");
    let receipt;
    if (first) receipt = await this.dispatchHeld(fence, first);
    else {
      fence.dispatchRequestId = dispatchRequestId;
      receipt = await this.refresh.controls.send(id,
        "Continue from the original buffered messages supplied in this context, starting at the selected UID. Preserve their original source and question links.", dispatchRequestId, [], {
          bufferContinuation: true, dispatchGuard: () => this.dispatchGuard(fence), continuation: true, replyContext: fence.originContext, usage: { purpose: "chat_work", trigger: "refreshFrom", originId: fence.id },
        });
    }
    const actualDispatchRequestId = fence.dispatchRequestId || dispatchRequestId;
    fence.deliveryUID = null;
    fence.dispatchRequestId = null;
    if (!receipt?.turnId || !["started", "steered"].includes(receipt.status)) throw invalid("Continuation has no positive native turn receipt. Inspect the existing receipt; nothing will be resent.");
    this.refresh.put(row, { ...row.refreshOperations[fence.id], continuation: receipt, actualDispatchRequestId });
    // The approved milestone is a positive exact native start/steer receipt.
    await this.settle({ fence, receipt, prefix: before.prefix });
    this.journal.consume(id, before.prefix);
    do { await this.drainHeld(fence); }
    while (!fence.stopped && !fence.cancelled && (fence.claims.size || fence.order.some(ref => !fence.delivered.has(inputKey(ref)))));
    if (fence.stopped || fence.cancelled) throw unsent("Continuation was stopped; remaining accepted input stays saved.");
    this.refresh.put(row, { ...row.refreshOperations[fence.id], status: "completed", continuation: receipt, finishedAt: this.refresh.now(), endTurnRequired: false });
    this.release(fence);
  }
  async dispatchHeld(fence, input) {
    const id = fence.employeeId;
    if (fence.stopped || fence.cancelled) throw unsent("Stop cancelled held input dispatch.");
    let receipt;
    if (input.queue === "inbox") {
      fence.deliveryUID = input.uid;
      const row = this.refresh.store.get(id);
      row.refreshNextRequest = { id: input.uid, operationId: fence.id, version: version(row) };
      this.refresh.store.save({ durable: true });
      this.delivery.notify(id);
      const outcomes = await Promise.all([this.delivery.inflight.get(id)].filter(Boolean));
      const prevented = outcomes.find(outcome => outcome?.nativeDispatchPrevented && outcome.dispatchRequestId === fence.dispatchRequestId
        && outcome.members.some(member => member.id === input.uid && member.hash === input.row.hash));
      if (prevented) throw prevented.error;
      receipt = this.delivery.accepted(id, input.uid, fence.dispatchRequestId, input.row.hash);
    } else {
      fence.dispatchRequestId = input.uid;
      receipt = await this.sendQueued(fence, input.row);
    }
    if (!receipt?.turnId || !["started", "steered"].includes(receipt.status)) throw invalid("Held input has no positive native receipt. Inspect the original receipt; nothing will be resent.");
    fence.delivered.add(inputKey(input));
    fence.deliveryUID = null;
    return receipt;
  }
  dispatchGuard(fence) {
    if (!fence) throw invalid("Continuation operation ended before dispatch.");
    const row = this.refresh.store.get(fence.employeeId), state = this.refresh.controls.state(row.id);
    if (fence.stopped || fence.cancelled || this.active.get(row.id) !== fence || this.refresh.fences.get(row.id) !== fence
      || this.refresh.native.scopeGeneration !== fence.generation || (state.inputStopVersion || 0) !== fence.stopVersion
      || version(row) !== fence.newVersion) throw invalid("Stop or a changed operation cancelled this unsent continuation.");
    if (!fence.oldNativeThreadId && !fence.newNativeThreadId) fence.newNativeThreadId = row.codexThreadId;
    if (row.codexThreadId !== fence.newNativeThreadId) throw invalid("Continuation mapping changed before native dispatch.");
  }
  async drainHeld(fence) {
    while (!fence.stopped && !fence.cancelled) {
      while (fence.claims.size) await Promise.allSettled([...fence.claims]);
      this.captureInbox(fence.employeeId);
      if (fence.orderUncertain) throw invalid("Held input order is unconfirmed; inspect the current mapping and existing queues. Nothing was resent.");
      const ref = fence.order.find(ref => !fence.delivered.has(inputKey(ref)));
      if (!ref) return;
      const row = ref.queue === "user" ? this.journal.queued(fence.employeeId, fence.id).find(row => row.id === ref.uid)
        : this.delivery.pending(fence.employeeId).find(row => row.id === ref.uid);
      if (!row) throw invalid("Held input changed before its dispatch. Inspect its existing receipt.");
      await this.dispatchHeld(fence, { ...ref, row });
      fence.dispatchRequestId = null;
    }
  }
  sendQueued(fence, queued) {
    return this.refresh.controls.send(fence.employeeId, queued.payload.message, queued.id, queued.payload.attachments, {
      bufferContinuation: true, dispatchGuard: () => this.dispatchGuard(fence), references: queued.payload.references, userSend: { sourcePurpose: queued.payload.sourcePurpose, queuedFor: fence.id },
    });
  }
  fail(fence, failure) {
    const row = this.refresh.store.get(fence.employeeId), op = row.refreshOperations?.[fence.id];
    fence.cancelled = true;
    try {
      this.journal.pauseQueued(fence.employeeId, fence.id);
      // Only an explicit local pre-dispatch result proves non-dispatch. A
      // missing bounded send-cache entry says nothing about a lost native ACK.
      const status = failure.nativeDispatchPrevented ? (fence.stopped ? "cancelled" : "failed")
        : fence.committed || op?.status === "uncertain" ? "uncertain" : fence.stopped ? "cancelled" : "failed";
      // The operation has ended. Retain honest unknown receipts/material, but
      // release its reservation so an explicit fresh message can re-deliver payload.
      const lease = row.refreshNextRequest;
      if (lease?.operationId === fence.id) this.refresh.settleTrigger(fence.employeeId, lease.dispatchRequestId || lease.id);
      if (op) this.refresh.put(row, { ...op, status, finishedAt: this.refresh.now(),
        reason: String(failure.message), oldConversationUsable: row.codexThreadId === fence.oldNativeThreadId });
    } finally { this.release(fence); }
  }
  release(fence) {
    if (this.refresh.fences.get(fence.employeeId) === fence) this.refresh.fences.delete(fence.employeeId);
    if (this.active.get(fence.employeeId) === fence) this.active.delete(fence.employeeId);
    this.refresh.inflight.delete(`${fence.employeeId}:${fence.id}`);
    this.delivery.notify(fence.employeeId);
  }
}
module.exports = { CodexBufferRefresh };
