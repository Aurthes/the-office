"use strict";
const crypto = require("node:crypto");
const { version } = require("./codex-conversations");
const terminal = value => ["completed", "failed", "interrupted"].includes(value);
const currentNativeId = row => row?.runtimeProvider === "antigravity" ? (row.agyBinding || null) : (row?.codexThreadId || null);
const policyKeys = ["replaceEmpty", "keepTerminal", "continueScheduled"];
const fail = message => Object.assign(new Error(message), { nativeDispatchPrevented: true });

class CodexMaintenanceRefresh {
  constructor({ refresh, delivery, account, schedules, now = Date.now, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
    Object.assign(this, { refresh, delivery, account, schedules, now, delay });
    this.active = new Map();
    for (const row of refresh.store.data.sessions) for (const op of Object.values(row.refreshOperations || {})) {
      // Pre-upgrade guided operations may have reserved a synthetic send.
      if (op.guided && !op.maintenance) {
        if (["waiting", "preparing", "interrupting", "updating_state", "refreshing", "committed", "injecting", "continuing"].includes(op.status)) {
          refresh.put(row, { ...op, status: "uncertain", finishedAt: now(), reason: "Restarted during refresh. Nothing was replayed." });
        }
        if (["uncertain", "failed", "cancelled"].includes(row.refreshOperations[op.id]?.status)) {
          for (const key of [op.injectionRequestId, op.stateUpdateRequestId, op.triggerRequestId]) if (key) refresh.settleTrigger(row.id, key);
        }
      }
      if (op.maintenance && ["waiting", "committed", "continuing"].includes(op.status)) {
        refresh.put(row, { ...op, status: "uncertain", finishedAt: now(), reason: "Office restarted during maintenance. Inspect this receipt; nothing was replayed." });
      }
      if (op.continuationRequestId && op.maintenance && ["uncertain", "failed", "cancelled"].includes(row.refreshOperations[op.id]?.status)) refresh.settleTrigger(row.id, op.continuationRequestId);
    }
  }
  held(id) { return this.active.has(id); }
  request(p, guided = false) {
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
    if (guided) refreshPolicy.ignoreUncertainDeliveries = true;
    const identity = [p.actorId, p.mode, p.resultPath || null];
    if (refreshPolicy) identity.push(refreshPolicy);
    if (guided) identity.push("guided");
    const hash = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const old = row.refreshOperations?.[p.requestId];
    if (old) {
      if (guided && old.guided && !old.maintenance) return Promise.resolve(old);
      if (!old.maintenance || old.maintenanceHash !== hash) throw Error("Maintenance request ID conflict");
      return (this.active.get(row.id)?.fence.id === p.requestId ? this.active.get(row.id).promise : null) || Promise.resolve(old);
    }
    if (refresh.held(row.id) || row.refreshNextRequest) return Promise.resolve({ status: "blocked", reasons: ["Another refresh or reserved continuation owns this employee"] });
    const initialState = refresh.readState ? refresh.readState(row.id) : refresh.controls.state(row.id);
    const fence = { id: p.requestId, employeeId: row.id, mode: "manual", maintenance: true, taskIds: new Set(), hash, cancelled: false, boundary: refresh.inputBoundary(row.id), pendingRetry: Boolean(initialState.retry || initialState.retrying) };
    refresh.fences.set(row.id, fence);
    const op = { id: p.requestId, maintenance: true, guided, maintenanceHash: hash, mode: "manual", selectionMode: p.mode, ...(refreshPolicy ? { refreshPolicy } : {}),
      status: "waiting", startedAt: this.now(), oldVersion: version(row), oldNativeThreadId: currentNativeId(row),
      resultPath: p.resultPath || null };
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
      const state = readState(), boundary = fence.boundary;
      const guard = () => {
        const current = refresh.inputBoundary(id);
        if (fence.cancelled || fence.stopped || current.stop !== boundary.stop || current.generation !== boundary.generation) throw fail("Stop or runtime change cancelled maintenance");
      };
      const active = state.activeTurnId;
      const pendingRetry = Boolean(state.retry || state.retrying);
      // Other non-turn blockers are preserved. A pending retry may be cancelled only
      // after all other facts are known and before acquiring the old turn.
      const allowed = reasons.filter(reason => !(op.guided && reason === "An approval or question is unresolved") && reason !== "Current execution is active or unconfirmed"
        && !(pendingRetry && !state.pendingSends && !state.startDispatch && !state.autoStarting && !state.editCommit && !state.editUncertain
          && !refresh.store.starting?.has(id) && !refresh.store.inflight?.has(id) && reason === "A send, retry, edit or native startup is in flight"));
      if (this.delivery?.isSending?.(id)) allowed.push("A native delivery is currently sending");
      if (op.guided && !isAgy && this.account && (await this.account())?.loggedIn === false) allowed.push("Sign in before refreshing this conversation");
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
      if (!op.guided && (active || fence.pendingRetry)) {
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
        op.oldTurnId = active; op.interruptRequestedAt = this.now(); refresh.put(row, { ...op, phase: "interrupting" });
        // Recheck the exact observed turn after all async preflight work.
        if (readState().activeTurnId !== active) throw fail("Execution changed before interruption");
        if (op.refreshPolicy?.continueScheduled) settleScheduledRun = this.schedules?.holdForRefresh(id, active);
        if (isAgy) {
          await adapter.stop(id, active, { persistStopped: false });
          // The adapter itself increments stopVersion. A second stop still cancels the reset.
          if (refresh.inputBoundary(id).stop === boundary.stop + 1 && !isStopped(readState())) boundary.stop++;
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
        resetQuestions: op.guided,
        refreshPolicy: op.refreshPolicy,
        operation: { ...row.refreshOperations[op.id], interruption: active ? { turnId: active, status: readState().turnStatus } : null },
        // No pending input/inbox allowances. Maintenance cannot consume them.
        allowsUser: () => false, ownsUserClaim: () => false, allowsInbox: () => false,
        guard, beforeCommit: async () => {},
      };
      const result = await refresh.run(row, { threadId: id, requestId: op.id, mode: "manual", expectedVersion: snap.version }, fence.hash, fence, null, continuationAdapter);
      return result;
    } catch (error) {
      return finish(error.nativeDispatchPrevented ? "cancelled" : "uncertain", { reason: String(error.message).slice(0, 1000), interrupted });
    } finally {
      settleScheduledRun?.();
    }
  }
}
module.exports = { CodexMaintenanceRefresh };
