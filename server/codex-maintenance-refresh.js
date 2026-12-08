"use strict";
const crypto = require("node:crypto");
const { version } = require("./codex-conversations");
const terminal = value => ["completed", "failed", "interrupted"].includes(value);
const currentNativeId = row => row?.runtimeProvider === "antigravity" ? (row.agyBinding || null) : (row?.codexThreadId || null);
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
    const initialState = refresh.readState ? refresh.readState(row.id) : refresh.controls.state(row.id);
    const fence = { id: p.requestId, employeeId: row.id, mode: "manual", maintenance: true, taskIds: new Set(), hash, cancelled: false, boundary: refresh.inputBoundary(row.id), pendingRetry: Boolean(initialState.retry || initialState.retrying) };
    refresh.fences.set(row.id, fence);
    const op = { id: p.requestId, maintenance: true, maintenanceHash: hash, mode: "manual", selectionMode: p.mode, ...(refreshPolicy ? { refreshPolicy } : {}),
      status: "waiting", startedAt: this.now(), oldVersion: version(row), oldNativeThreadId: currentNativeId(row),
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
    const isAgy = refresh.isAgy ? refresh.isAgy(row) : row?.runtimeProvider === "antigravity";
    const adapter = isAgy ? (refresh.adapterOf ? refresh.adapterOf(id) : refresh.runtime?.forId?.(id) || null) : null;
    const readState = () => (refresh.readState ? refresh.readState(id) : controls.state(id));
    const isStopped = s => Boolean(s.stopped ?? s.recovery?.stopped);
    const finish = (status, extra) => refresh.put(row, { ...row.refreshOperations[op.id], status, finishedAt: this.now(), ...extra });
    let interrupted = false, settleScheduledRun;
    try {
      const reasons = await refresh.blockers(id, { refreshPolicy: op.refreshPolicy }, true, "manual");
      const state = readState(), boundary = fence.boundary, origin = this.replyContext.current(id);
      const guard = () => {
        const current = refresh.inputBoundary(id);
        if (fence.cancelled || fence.stopped || current.stop !== boundary.stop || current.generation !== boundary.generation) throw fail("Stop or runtime change cancelled maintenance");
      };
      const active = state.activeTurnId;
      const pendingRetry = Boolean(state.retry || state.retrying);
      // Other non-turn blockers are preserved. A pending retry may be cancelled only
      // after all other facts are known and before acquiring the old turn.
      const allowed = reasons.filter(reason => reason !== "Current execution is active or unconfirmed"
        && !(pendingRetry && !state.pendingSends && !state.startDispatch && !state.autoStarting && !state.editCommit && !state.editUncertain
          && !refresh.store.starting?.has(id) && !refresh.store.inflight?.has(id) && reason === "A send, retry, edit or native startup is in flight"));
      if (allowed.length) return finish("blocked", { reasons: allowed });
      if (isAgy) {
        if (state.turnKnown === false || !active && (state.busy || state.starting || state.turnStatus && !terminal(state.turnStatus))) {
          return finish("blocked", { reasons: ["Current execution is unconfirmed"] });
        }
      } else if (row.codexThreadId && (!state.turnStateKnown || !active && state.turnStatus && !terminal(state.turnStatus))) {
        return finish("blocked", { reasons: ["Current execution is unconfirmed"] });
      }
      if ((active || fence.pendingRetry) && p.mode === "idle-only") return finish("skipped", { reasons: ["Active employee skipped by idle-only mode"] });
      guard();
      if ((active || fence.pendingRetry) && isStopped(state)) return finish("blocked", { reasons: ["Human Stop intent prevents maintenance continuation"] });
      if (active || fence.pendingRetry) {
        if (isAgy) {
          if (!adapter?.ready?.()) return finish("blocked", { reasons: ["Antigravity backend is not ready to continue interrupted work"] });
        } else if (!(await this.account()).loggedIn) {
          return finish("blocked", { reasons: ["Sign in before continuing interrupted work"] });
        }
      }
      guard();
      if (isAgy) adapter?.cancelRecovery?.(id);
      else controls.cancelRetry(id);
      if (active) {
        op.oldTurnId = active; op.interruptRequestedAt = this.now(); refresh.put(row, { ...op, phase: "interrupting", originContext: origin });
        // Recheck the exact observed turn after all async preflight work.
        if (readState().activeTurnId !== active) throw fail("Execution changed before interruption");
        if (op.refreshPolicy?.continueScheduled) settleScheduledRun = this.schedules?.holdForRefresh(id, active);
        if (isAgy) {
          await adapter.stop(id, active, { persistStopped: false });
          const until = this.now() + 30000;
          while (true) {
            guard();
            const current = adapter.state(id);
            if (current.lastTurnId && current.lastTurnId !== active) throw fail("Execution changed while waiting for interruption");
            if (!current.activeTurnId && (!current.turnStatus || terminal(current.turnStatus))) {
              interrupted = !current.turnStatus || current.turnStatus === "interrupted";
              break;
            }
            if (this.now() >= until) return finish("uncertain", { reason: "Exact interrupted turn has no terminal confirmation; inspect this receipt, do not replay", interruption: { turnId: active, status: "unconfirmed" } });
            await this.delay(100);
          }
        } else {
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
      }
      guard();
      const snap = refresh.snapshot(id);
      const continuationAdapter = {
        refreshPolicy: op.refreshPolicy,
        operation: { ...row.refreshOperations[op.id], originContext: origin, interruption: active ? { turnId: active, status: readState().turnStatus } : null },
        // No pending input/inbox allowances. Maintenance cannot consume them.
        allowsUser: () => false, ownsUserClaim: () => false, allowsInbox: () => false,
        guard, inject: async () => {}, beforeCommit: async () => {}, dispatchRequestId: op.continuationRequestId,
      };
      const result = await refresh.run(row, { threadId: id, requestId: op.id, mode: "manual", expectedVersion: snap.version, stateRevision: snap.stateRevision }, fence.hash, fence, null, continuationAdapter);
      if (result.status !== "committed") return result;
      fence.committed = true;
      if (!interrupted && !fence.pendingRetry) { refresh.settleTrigger(id, op.continuationRequestId); return finish("completed", { continuation: { status: "not-needed" } }); }
      guard();
      if (isStopped(readState())) throw fail("Human Stop prevents maintenance continuation");
      fence.dispatchRequestId = op.continuationRequestId;
      refresh.put(row, { ...result, status: "continuing", continuation: { status: "reserved", requestId: op.continuationRequestId } });
      const continuationPrompt =
        "Continue the interrupted work from saved Agent State, authoritative task context and the previous conversation's read-only history. Preserve the original semantic questions and sources. First inspect existing process/job/tool evidence; do not repeat a previous tool call or restart a business job blindly. This is a control continuation, not a new user question."
        + (p.resultPath ? ` The finite batch controller owns this run; inspect its result at ${p.resultPath}. Do not restart the batch.` : "");
      const sendOptions = { continuation: true, maintenanceContinuation: true, replyContext: origin, dispatchGuard: guard,
        usage: { purpose: "chat_work", trigger: "maintenanceRefresh", originId: op.id } };
      const receipt = isAgy
        ? await refresh.runtime.send(id, continuationPrompt, op.continuationRequestId, [], sendOptions)
        : await controls.send(id, continuationPrompt, op.continuationRequestId, [], sendOptions);
      const accepted = isAgy
        ? Boolean(receipt?.turnId && ["started", "accepted", "submitted"].includes(receipt.status))
        : Boolean(receipt?.turnId && receipt.status === "started");
      if (!accepted) return finish("uncertain", { continuation: { ...receipt, requestId: op.continuationRequestId }, reason: "No positive native start receipt; nothing will be resent" });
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
