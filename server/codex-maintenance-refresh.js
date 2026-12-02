"use strict";
const crypto = require("node:crypto");
const { version } = require("./codex-conversations");
const terminal = value => ["completed", "failed", "interrupted"].includes(value);
const policyKeys = ["replaceEmpty", "keepTerminal", "continueScheduled"];
const fail = message => Object.assign(new Error(message), { nativeDispatchPrevented: true });

// Finite maintenance adapter around the existing refresh transaction. No tool or
// original message replay; a continuation is a new control input with old Qs.
class CodexMaintenanceRefresh {
  constructor({ refresh, replyContext, account, schedules, now = Date.now, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
    Object.assign(this, { refresh, replyContext, account, schedules, now, delay });
    this.active = new Map();
    for (const row of refresh.store.data.sessions) for (const op of Object.values(row.refreshOperations || {})) {
      if (op.maintenance && ["waiting", "committed", "continuing"].includes(op.status)) {
        refresh.put(row, { ...op, status: "uncertain", finishedAt: now(), reason: "Office restarted during maintenance. Inspect this receipt; nothing was replayed." });
      }
      if (op.maintenance && ["uncertain", "failed", "cancelled"].includes(row.refreshOperations[op.id]?.status)) refresh.settleTrigger(row.id, op.continuationRequestId);
    }
  }
  held(id) { return this.active.has(id); }
  request(p) {
    const { refresh } = this, row = refresh.store.get(p.threadId || p.actorId);
    if (!p.actorId || !refresh.store.get(p.actorId)) throw Error("Choose the invoking Office employee");
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(p.requestId || "")) throw Error("Choose a stable maintenance request ID (1–80 letters, digits, _ or -)");
    if (!["include-busy", "idle-only"].includes(p.mode)) throw Error("Choose include-busy or idle-only");
    const requested = p.refreshPolicy;
    if (requested !== undefined && (!requested || typeof requested !== "object" || Array.isArray(requested)
        || Object.keys(requested).some(key => !policyKeys.includes(key) || typeof requested[key] !== "boolean"))) {
      throw Error("Refresh policy accepts boolean replaceEmpty, keepTerminal and continueScheduled choices");
    }
    const refreshPolicy = requested === undefined ? undefined
      : Object.fromEntries(policyKeys.map(key => [key, requested[key] === true]));
    const identity = [p.actorId, p.mode, p.resultPath || null];
    if (refreshPolicy) identity.push(refreshPolicy);
    const hash = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const old = row.refreshOperations?.[p.requestId];
    if (old) {
      if (!old.maintenance || old.maintenanceHash !== hash) throw Error("Maintenance request ID conflict");
      return (this.active.get(row.id)?.fence.id === p.requestId ? this.active.get(row.id).promise : null) || Promise.resolve(old);
    }
    if (refresh.held(row.id) || row.refreshNextRequest) return Promise.resolve({ status: "blocked", reasons: ["Another refresh or reserved continuation owns this employee"] });
    const fence = { id: p.requestId, employeeId: row.id, mode: "manual", maintenance: true, taskIds: new Set(), hash, cancelled: false, boundary: refresh.inputBoundary(row.id), pendingRetry: Boolean(refresh.controls.state(row.id).retry) };
    refresh.fences.set(row.id, fence);
    const op = { id: p.requestId, maintenance: true, maintenanceHash: hash, mode: "manual", selectionMode: p.mode, ...(refreshPolicy ? { refreshPolicy } : {}),
      status: "waiting", startedAt: this.now(), oldVersion: version(row), oldNativeThreadId: row.codexThreadId || null,
      continuationRequestId: p.requestId + "-continue", resultPath: p.resultPath || null };
    try { refresh.put(row, op); }
    catch (error) { refresh.fences.delete(row.id); throw error; }
    const running = { fence };
    this.active.set(row.id, running);
    running.promise = this.run(row, p, fence, op).finally(() => {
      this.active.delete(row.id);
      if (refresh.fences.get(row.id) === fence) refresh.fences.delete(row.id);
      refresh.changed(row.id, row.refreshOperations?.[p.requestId]);
    });
    return running.promise;
  }
  async run(row, p, fence, op) {
    const { refresh } = this, { controls } = refresh, id = row.id;
    const finish = (status, extra) => refresh.put(row, { ...row.refreshOperations[op.id], status, finishedAt: this.now(), ...extra });
    let interrupted = false, settleScheduledRun;
    try {
      const reasons = await refresh.blockers(id, { refreshPolicy: op.refreshPolicy }, true, "manual");
      const state = controls.state(id), boundary = fence.boundary, origin = this.replyContext.current(id);
      const guard = () => {
        const current = refresh.inputBoundary(id);
        if (fence.cancelled || fence.stopped || current.stop !== boundary.stop || current.generation !== boundary.generation) throw fail("Stop or runtime change cancelled maintenance");
      };
      const active = state.activeTurnId;
      // Other non-turn blockers are preserved. A pending retry may be cancelled only
      // after all other facts are known and before acquiring the old turn.
      const allowed = reasons.filter(reason => reason !== "Current execution is active or unconfirmed"
        && !(state.retry && !state.pendingSends && !state.startDispatch && !state.autoStarting && !state.editCommit && !state.editUncertain
          && !refresh.store.starting.has(id) && !refresh.store.inflight.has(id) && reason === "A send, retry, edit or native startup is in flight"));
      if (allowed.length) return finish("blocked", { reasons: allowed });
      if (row.codexThreadId && (!state.turnStateKnown || !active && state.turnStatus && !terminal(state.turnStatus))) return finish("blocked", { reasons: ["Current execution is unconfirmed"] });
      if ((active || fence.pendingRetry) && p.mode === "idle-only") return finish("skipped", { reasons: ["Active employee skipped by idle-only mode"] });
      guard();
      if ((active || fence.pendingRetry) && state.recovery.stopped) return finish("blocked", { reasons: ["Human Stop intent prevents maintenance continuation"] });
      if ((active || fence.pendingRetry) && !(await this.account()).loggedIn) return finish("blocked", { reasons: ["Sign in before continuing interrupted work"] });
      guard();
      controls.cancelRetry(id);
      if (active) {
        op.oldTurnId = active; op.interruptRequestedAt = this.now(); refresh.put(row, { ...op, phase: "interrupting", originContext: origin });
        // Recheck the exact observed turn after all async preflight work.
        if (controls.state(id).activeTurnId !== active) throw fail("Execution changed before interruption");
        if (op.refreshPolicy?.continueScheduled) settleScheduledRun = this.schedules?.holdForRefresh(id, active);
        await controls.client.call("turn/interrupt", { threadId: id, turnId: active });
        const until = this.now() + 30000;
        while (true) {
          guard(); await controls.refreshTurn(id); guard();
          const current = controls.state(id);
          if (current.lastTurnId !== active) throw fail("Execution changed while waiting for interruption");
          if (!current.activeTurnId && terminal(current.turnStatus)) { interrupted = current.turnStatus === "interrupted"; break; }
          if (this.now() >= until) return finish("uncertain", { reason: "Exact interrupted turn has no terminal confirmation; inspect this receipt, do not replay", interruption: { turnId: active, status: "unconfirmed" } });
          await this.delay(100);
        }
      }
      guard();
      const snap = refresh.snapshot(id);
      const adapter = {
        refreshPolicy: op.refreshPolicy,
        operation: { ...row.refreshOperations[op.id], originContext: origin, interruption: active ? { turnId: active, status: controls.state(id).turnStatus } : null },
        // No pending input/inbox allowances. Maintenance cannot consume them.
        allowsUser: () => false, ownsUserClaim: () => false, allowsInbox: () => false,
        guard, inject: async () => {}, beforeCommit: async () => {}, dispatchRequestId: op.continuationRequestId,
      };
      const result = await refresh.run(row, { threadId: id, requestId: op.id, mode: "manual", expectedVersion: snap.version, stateRevision: snap.stateRevision }, fence.hash, fence, null, adapter);
      if (result.status !== "committed") return result;
      fence.committed = true;
      if (!interrupted && !fence.pendingRetry) { refresh.settleTrigger(id, op.continuationRequestId); return finish("completed", { continuation: { status: "not-needed" } }); }
      guard();
      if (controls.state(id).recovery.stopped) throw fail("Human Stop prevents maintenance continuation");
      fence.dispatchRequestId = op.continuationRequestId;
      refresh.put(row, { ...result, status: "continuing", continuation: { status: "reserved", requestId: op.continuationRequestId } });
      const receipt = await controls.send(id,
        "Continue the interrupted work from saved Agent State, authoritative task context and the previous conversation's read-only history. Preserve the original semantic questions and sources. First inspect existing process/job/tool evidence; do not repeat a previous tool call or restart a business job blindly. This is a control continuation, not a new user question."
        + (p.resultPath ? ` The finite batch controller owns this run; inspect its result at ${p.resultPath}. Do not restart the batch.` : ""),
        op.continuationRequestId, [], { continuation: true, maintenanceContinuation: true, replyContext: origin, dispatchGuard: guard,
          usage: { purpose: "chat_work", trigger: "maintenanceRefresh", originId: op.id } });
      if (!receipt?.turnId || receipt.status !== "started") return finish("uncertain", { continuation: { ...receipt, requestId: op.continuationRequestId }, reason: "No positive native start receipt; nothing will be resent" });
      settleScheduledRun?.(receipt.turnId);
      settleScheduledRun = undefined;
      refresh.put(row, { ...row.refreshOperations[op.id], continuation: { ...receipt, requestId: op.continuationRequestId } });
      guard();
      // The positive continuation restored the explicit Q selection in this
      // mapping. Manual idle refresh still starts with no selected Q.
      if (origin?.questions?.length) row.questionConversationVersion = version(row);
      return finish("completed", { continuation: { ...receipt, requestId: op.continuationRequestId } });
    } catch (error) {
      return finish(error.nativeDispatchPrevented ? "cancelled" : "uncertain", { reason: String(error.message).slice(0, 1000), interrupted });
    } finally {
      settleScheduledRun?.();
      refresh.settleTrigger(id, op.continuationRequestId);
    }
  }
}
module.exports = { CodexMaintenanceRefresh };
