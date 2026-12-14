"use strict";
const crypto = require("node:crypto");
const { version } = require("./codex-conversations");

const GUIDED_REFRESH_POLICY = Object.freeze({
  replaceEmpty: true,
  keepTerminal: true,
  continueScheduled: true,
  ignoreUncertainDeliveries: true,
});
const REQUEST_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const UNFINISHED_STATUSES = new Set([
  "preparing", "waiting", "interrupting", "updating_state",
  "refreshing", "committed", "injecting", "continuing",
]);

const terminal = value => ["completed", "failed", "interrupted"].includes(value);
const currentNativeId = row => row?.runtimeProvider === "antigravity" ? (row.agyBinding || null) : (row?.codexThreadId || null);
const fail = message => Object.assign(new Error(message), { nativeDispatchPrevented: true });

const normalizeRevision = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

function stateUpdatePrompt(actorId, revision) {
  const rev = normalizeRevision(revision);
  return `Office is about to refresh your conversation. Do NOT read agent_state_save.json schema and do NOT call agent_state_get. Make a single direct call: office_tasks.agent_state_save({ actorId: ${JSON.stringify(actorId)}, revision: ${rev}, sections: { focus, decisions, followUp, links } }) (all 4 string fields required, <=2400 chars/section, <=6000 total). Do not run any other tools or start new work. After saving, reply only "Saved." (no recap prose).`;
}

const CONTINUE_PROMPT =
  "Continue the interrupted work from your refreshed Agent State, authoritative task context, and the previous conversation's read-only history. Preserve the original semantic questions and sources. First inspect existing process/job/tool evidence; do not repeat a previous tool call or restart a business job blindly. This is a guided refresh continuation, not a new user question.";

const PRIME_PROMPT =
  "Your conversation has been refreshed with the injected Agent State and Office context above. Do not call any tools or start new work; reply \"Ready.\" (or 1 short sentence confirming readiness) and wait for the next instruction.";

// One-click guided refresh pipeline:
//   Step 0 (interrupting if busy/retrying)
//   Step 1 (updating_state via short control turn, with timeout & graceful fallback)
//   Step 2 (refreshing via CodexSessionRefresh.run)
//   Step 3 (injecting via immediate continue or prime turn on the new conversation)
class OfficeGuidedRefresh {
  constructor({
    refresh,
    replyContext,
    account,
    schedules,
    delivery,
    agentState = null,
    now = Date.now,
    delay = ms => new Promise(resolve => setTimeout(resolve, ms)),
    stateUpdateTimeoutMs = 90000,
    interruptTimeoutMs = 30000,
  }) {
    Object.assign(this, {
      refresh,
      replyContext,
      account,
      schedules,
      delivery,
      agentState,
      now,
      delay,
      stateUpdateTimeoutMs,
      interruptTimeoutMs,
    });
    this.active = new Map();
    if (refresh && typeof refresh === "object") refresh.guided = this;
    for (const row of refresh.store.data.sessions) {
      for (const op of Object.values(row.refreshOperations || {})) {
        if (op.guided && UNFINISHED_STATUSES.has(op.status)) {
          refresh.put(row, {
            ...op,
            status: "uncertain",
            finishedAt: now(),
            reason: "Office restarted during guided refresh. Inspect this receipt; nothing was replayed.",
          });
        }
        const current = row.refreshOperations?.[op.id];
        if (op.guided && ["uncertain", "failed", "cancelled"].includes(current?.status)) {
          if (op.injectionRequestId) refresh.settleTrigger(row.id, op.injectionRequestId);
          if (op.stateUpdateRequestId) refresh.settleTrigger(row.id, op.stateUpdateRequestId);
          if (op.triggerRequestId) refresh.settleTrigger(row.id, op.triggerRequestId);
        }
      }
    }
  }

  readStateRevision(id) {
    const candidates = [
      () => this.refresh?.states?.read?.(id),
      () => (typeof this.agentState === "function" ? this.agentState(id) : this.agentState?.read?.(id)),
      () => this.refresh?.store?.agentStateContext?.(id),
    ];
    for (const read of candidates) {
      try {
        const value = read();
        if (value && Number.isSafeInteger(value.revision) && value.revision >= 0) {
          return value.revision;
        }
      } catch {
        // Fall through to the next state source or default revision 0.
      }
    }
    return 0;
  }

  held(id) {
    return this.active.has(id);
  }

  request(p = {}) {
    const { refresh } = this;
    const targetId = p.threadId || p.actorId;
    const row = refresh.store.get(targetId);
    if (!REQUEST_ID_RE.test(p.requestId || "")) {
      throw new Error("Choose a stable guided refresh request ID (1–80 letters, digits, _ or -)");
    }
    const skipInjection = p.skipInjection === true;
    const allowBusy = p.allowBusy !== false;
    const triggerRequestId = typeof p.triggerRequestId === "string" && p.triggerRequestId ? p.triggerRequestId : null;
    const taskId = typeof p.taskId === "string" && p.taskId ? p.taskId : null;
    const triggerReason = typeof p.triggerReason === "string" && p.triggerReason ? p.triggerReason : null;
    const isHandoff = skipInjection || !allowBusy || Boolean(triggerRequestId || taskId || triggerReason);
    const hashPayload = isHandoff
      ? ["guided", row.id, { skipInjection, allowBusy, triggerRequestId, taskId, triggerReason }]
      : ["guided", row.id];
    const hash = crypto.createHash("sha256").update(JSON.stringify(hashPayload)).digest("hex");
    const old = row.refreshOperations?.[p.requestId];
    if (old) {
      if (!old.guided || old.guidedHash !== hash) throw new Error("Guided refresh request ID conflict");
      return (this.active.get(row.id)?.fence.id === p.requestId ? this.active.get(row.id).promise : null) || Promise.resolve(old);
    }
    if (refresh.held(row.id) || this.active.has(row.id) || row.refreshNextRequest) {
      return Promise.resolve({
        id: p.requestId,
        guided: true,
        mode: "guided",
        status: "blocked",
        reasons: ["Another refresh or reserved continuation owns this employee"],
      });
    }
    const initialState = refresh.readState ? refresh.readState(row.id) : refresh.controls.state(row.id);
    const fence = {
      id: p.requestId,
      employeeId: row.id,
      mode: "manual",
      guided: true,
      taskIds: new Set(),
      hash,
      cancelled: false,
      stopped: false,
      dispatchRequestId: null,
      boundary: refresh.inputBoundary(row.id),
      pendingRetry: Boolean(initialState.retry || initialState.retrying),
    };
    refresh.fences.set(row.id, fence);
    const op = {
      id: p.requestId,
      guided: true,
      guidedHash: hash,
      mode: "guided",
      refreshPolicy: GUIDED_REFRESH_POLICY,
      status: "preparing",
      phase: "preparing",
      startedAt: this.now(),
      oldVersion: version(row),
      oldNativeThreadId: currentNativeId(row),
      stateUpdateRequestId: `${p.requestId}-state`,
      injectionRequestId: `${p.requestId}-inject`,
      ...(triggerRequestId ? { triggerRequestId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(triggerReason ? { triggerReason } : {}),
      wasBusy: false,
    };
    try {
      refresh.put(row, op);
    } catch (error) {
      refresh.fences.delete(row.id);
      throw error;
    }
    const running = { fence };
    this.active.set(row.id, running);
    const validateAdmission = typeof p.validateAdmission === "function" ? p.validateAdmission : null;
    const handoffOptions = { skipInjection, allowBusy, triggerRequestId, taskId, triggerReason, validateAdmission };
    running.promise = this.run(row, fence, op, handoffOptions).finally(() => {
      this.active.delete(row.id);
      if (refresh.fences.get(row.id) === fence) refresh.fences.delete(row.id);
      refresh.changed(row.id, row.refreshOperations?.[p.requestId]);
    });
    return running.promise;
  }

  async isConversationEmpty(row, isAgy, adapter, state) {
    if (isAgy) {
      if (typeof adapter?.turnIds === "function") {
        const history = await Promise.resolve(adapter.turnIds(row.id));
        return !history?.turnIds?.length && !history?.hasItems;
      }
      return !state.lastTurnId && !row.lastTurnId;
    }
    if (!row.codexThreadId) return true;
    if (state.lastTurnId || row.lastTurnId) return false;
    if (typeof this.refresh.native?.call === "function") {
      try {
        const page = await this.refresh.native.call("thread/turns/list", {
          threadId: row.codexThreadId,
          limit: 1,
          itemsView: "notLoaded",
        });
        return Array.isArray(page?.data) && page.data.length === 0 && !page.nextCursor;
      } catch {
        return false;
      }
    }
    return false;
  }

  // Only Office's own readiness exchange can be ignored. A completed task,
  // a recent save or an idle runtime alone says nothing about unsaved work.
  async savedPrime(row, state, revision) {
    const turnVersion = state.turnVersion;
    if (!revision || !state.turnStateKnown || state.turnStatus !== "completed" || !state.lastTurnId ||
        state.activeTurnId || state.busy || state.retry || state.retrying || !row.codexThreadId ||
        this.refresh.store.pendingQuestions?.(row.id)?.length) return null;
    const prior = Object.values(row.refreshOperations).find(op =>
      op.guided && op.status === "completed" && op.nativeThreadId === row.codexThreadId &&
      op.conversationVersion === version(row) && op.historyEpoch === row.historyEpoch &&
      op.savedFingerprint && op.injection?.mode === "prime" && op.injection.status === "sent" &&
      op.injection.turnId === state.lastTurnId);
    if (!prior) return null;
    try {
      const page = await this.refresh.native.call("thread/turns/list", {
        threadId: row.codexThreadId, limit: 2, itemsView: "full", sortDirection: "desc",
      });
      const turn = page?.data?.[0];
      if (page?.nextCursor !== null || !Array.isArray(page.data) || page.data.length !== 1 ||
          turn?.id !== prior.injection.turnId || turn.status !== "completed" || turn.itemsView !== "full" ||
          !Array.isArray(turn.items) || turn.items.length !== 2) return null;
      const [input, reply] = turn.items;
      if (input.type !== "userMessage" || input.content?.length !== 1 ||
          input.content[0].type !== "text" || input.content[0].text !== PRIME_PROMPT ||
          reply.type !== "agentMessage" || reply.text !== "Ready." || reply.questions?.length) return null;
      const snap = this.refresh.snapshot(row.id);
      return snap.stateRevision === revision && snap.stateFingerprint === prior.savedFingerprint &&
        snap.lastTurnId === turn.id && snap.turnVersion === turnVersion &&
        snap.nativeThreadId === prior.nativeThreadId && snap.version === prior.conversationVersion ? snap : null;
    } catch {
      return null;
    }
  }

  async run(row, fence, op, handoffOptions = {}) {
    const allowBusy = handoffOptions.allowBusy !== false;
    const skipInjection = handoffOptions.skipInjection === true;
    const { refresh } = this;
    const { controls } = refresh;
    const id = row.id;
    const isAgy = refresh.isAgy ? refresh.isAgy(row) : row?.runtimeProvider === "antigravity";
    const adapter = isAgy ? (refresh.adapterOf ? refresh.adapterOf(id) : refresh.runtime?.forId?.(id) || null) : null;
    const readState = () => (refresh.readState ? refresh.readState(id) : controls.state(id));
    const cancelPendingRetry = () => {
      if (isAgy) adapter?.cancelRecovery?.(id);
      else controls?.cancelRetry?.(id);
    };
    const update = patch => refresh.put(row, { ...row.refreshOperations[op.id], guided: true, mode: "guided", ...patch });
    const finish = (status, extra = {}) => refresh.put(row, {
      ...row.refreshOperations[op.id],
      guided: true,
      mode: "guided",
      status,
      finishedAt: this.now(),
      ...extra,
    });

    const boundary = { ...fence.boundary };
    const guard = () => {
      const current = refresh.inputBoundary(id);
      if (fence.cancelled || fence.stopped || current.stop !== boundary.stop || current.generation !== boundary.generation) {
        const stopError = fail("Stop or runtime change cancelled guided refresh");
        if (fence.stopped || current.stop !== boundary.stop) stopError.triggerCancelled = true;
        throw stopError;
      }
      if (!fence.committed && handoffOptions.validateAdmission && !handoffOptions.validateAdmission()) {
        throw fail("Task admission changed before refresh commit");
      }
    };
    const stopAgyTurn = async turnId => {
      try {
        await adapter.stop(id, turnId, { persistStopped: false });
      } catch (error) {
        if (readState().activeTurnId) throw error;
      }
      if (fence.cancelled || fence.stopped) throw fail("Stop or runtime change cancelled guided refresh");
      boundary.stop = refresh.inputBoundary(id).stop;
    };
    const waitForTerminal = async (timeoutMs, { onCodexRefresh = true } = {}) => {
      const until = this.now() + timeoutMs;
      while (true) {
        guard();
        if (!isAgy && onCodexRefresh && typeof controls?.refreshTurn === "function") {
          await controls.refreshTurn(id);
          guard();
        }
        const current = readState();
        if (!current.activeTurnId && (!current.turnStatus || terminal(current.turnStatus))) {
          return { settled: true, state: current };
        }
        if (this.now() >= until) {
          return { settled: false, state: current };
        }
        await this.delay(100);
      }
    };
    const sendTurn = async (prompt, requestId, sendOptions) => (isAgy
      ? refresh.runtime.send(id, prompt, requestId, [], sendOptions)
      : controls.send(id, prompt, requestId, [], sendOptions));
    const isAccepted = receipt => (isAgy
      ? Boolean(receipt?.turnId && ["started", "accepted", "submitted"].includes(receipt.status))
      : Boolean(receipt?.turnId && receipt.status === "started"));

    let wasBusy = false;
    let originContext = null;
    let stateUpdate = null;
    let settleScheduledRun;
    let savedPendingQuestions = null;

    const restorePendingQuestions = () => {
      if (!savedPendingQuestions || fence.committed) return;
      row.pendingQuestions = savedPendingQuestions;
      try { refresh.store.save?.(); } catch { /* Best-effort restore on pre-commit abort. */ }
      savedPendingQuestions = null;
    };

    try {
      // Preflight: check ONLY hard blockers (stopping/reservation, voice, backend not ready, live sending).
      const preflightContinuation = {
        allowsUser: () => true,
        ownsUserClaim: () => false,
        allowsInbox: m => m.state !== "sending",
      };
      const rawReasons = await refresh.blockers(id, {
        continuation: preflightContinuation,
        refreshPolicy: GUIDED_REFRESH_POLICY,
      }, true, "manual");
      const state = readState();
      const pendingRetry = Boolean(state.retry || state.retrying || fence.pendingRetry);
      const hardReasons = rawReasons.filter(reason =>
        (allowBusy ? reason !== "Current execution is active or unconfirmed" : true) &&
        (allowBusy ? reason !== "An approval or question is unresolved" : true) &&
        !(allowBusy && pendingRetry && !state.pendingSends && !state.startDispatch && !state.autoStarting &&
          !state.editCommit && !state.editUncertain &&
          !refresh.store.starting?.has(id) && !refresh.store.inflight?.has(id) &&
          reason === "A send, retry, edit or native startup is in flight"));
      if (!allowBusy && (state.activeTurnId || state.busy || pendingRetry)) {
        hardReasons.push("Current execution is active or unconfirmed");
      }
      if (this.delivery?.isSending?.(id)) {
        hardReasons.push("A native delivery is currently sending; wait for it to finish before refresh");
      }
      if (!isAgy && row.codexThreadId && state.turnStateKnown === false) {
        hardReasons.push("Current execution is unconfirmed");
      }
      if (!isAgy && typeof this.account === "function") {
        const acct = await this.account();
        if (acct && acct.loggedIn === false) {
          hardReasons.push("Sign in before refreshing this conversation");
        }
      }
      if (hardReasons.length) {
        return finish("blocked", {
          phase: "blocked",
          reasons: [...new Set(hardReasons)],
          oldConversationUsable: currentNativeId(row) === op.oldNativeThreadId,
        });
      }
      guard();

      // Step 0: Interrupt active turn / cancel pending retry if busy or retrying.
      const active = state.activeTurnId;
      let interruptedStatus = null;
      if (active || pendingRetry) {
        wasBusy = Boolean(active);
        originContext = active ? (this.replyContext?.current?.(id) ?? null) : null;
        update({
          phase: "interrupting",
          wasBusy,
          ...(active ? { oldTurnId: active, interruptRequestedAt: this.now(), originContext } : {}),
        });
        cancelPendingRetry();
        if (active) {
          if (readState().activeTurnId === active) {
            settleScheduledRun = this.schedules?.holdForRefresh?.(id, active);
            if (isAgy) {
              await stopAgyTurn(active);
            } else {
              await controls.client.call("turn/interrupt", { threadId: id, turnId: active });
            }
            const waited = await waitForTerminal(this.interruptTimeoutMs);
            if (!waited.settled) {
              return finish("uncertain", {
                phase: "interrupting",
                wasBusy,
                reason: "Exact interrupted turn has no terminal confirmation; inspect this receipt, do not replay",
                interruption: { turnId: active, status: "unconfirmed" },
              });
            }
            interruptedStatus = waited.state.turnStatus || "interrupted";
          }
          cancelPendingRetry();
        }
      }
      guard();

      // Step 1: Pre-refresh Agent State update turn (with timeout & graceful fallback).
      const beforeRevision = this.readStateRevision(id);
      const empty = await this.isConversationEmpty(row, isAgy, adapter, readState());
      guard();
      const prime = !empty && !isAgy && !active && !pendingRetry
        ? await this.savedPrime(row, readState(), beforeRevision) : null;
      guard();
      if (empty || prime) {
        stateUpdate = {
          status: prime ? "unchanged" : "skipped",
          reason: prime ? "already_saved_prime" : "empty_conversation",
          beforeRevision,
          afterRevision: beforeRevision,
        };
        update({ phase: "updating_state", stateUpdate, wasBusy });
      } else {
        update({ phase: "updating_state", stateUpdate: { status: "running", beforeRevision }, wasBusy });
        if (!isAgy && readState().recovery?.stopped && !fence.stopped && !fence.cancelled) {
          controls?.saveRecovery?.(id, { attempts: 0, stopped: false });
        }
        fence.dispatchRequestId = op.stateUpdateRequestId;
        try {
          let receipt;
          let sendError = null;
          try {
            receipt = await sendTurn(
              stateUpdatePrompt(id, beforeRevision),
              op.stateUpdateRequestId,
              {
                continuation: false,
                maintenanceContinuation: true,
                replyContext: null,
                dispatchGuard: guard,
                usage: { purpose: "chat_work", trigger: "guidedRefreshStateUpdate", originId: op.id },
              },
            );
          } catch (error) {
            if (fence.cancelled || fence.stopped || error?.nativeDispatchPrevented) throw error;
            sendError = error;
          }

          if (sendError) {
            const afterRevision = this.readStateRevision(id);
            stateUpdate = {
              status: "skipped",
              reason: String(sendError.message || "send_failed").slice(0, 300),
              beforeRevision,
              afterRevision,
            };
          } else if (!isAccepted(receipt)) {
            const afterRevision = this.readStateRevision(id);
            stateUpdate = {
              status: "skipped",
              reason: String(receipt?.reason || receipt?.status || "unaccepted").slice(0, 300),
              beforeRevision,
              afterRevision,
            };
          } else {
            const stateTurnId = receipt.turnId;
            const waited = await waitForTerminal(this.stateUpdateTimeoutMs);
            if (waited.settled) {
              const afterRevision = this.readStateRevision(id);
              const turnStatus = waited.state.turnStatus;
              if (!turnStatus || turnStatus === "completed") {
                stateUpdate = {
                  status: afterRevision > beforeRevision ? "updated" : "unchanged",
                  beforeRevision,
                  afterRevision,
                  turnId: stateTurnId,
                };
              } else {
                stateUpdate = {
                  status: "skipped",
                  reason: String(waited.state.error || waited.state.recovery?.message || `turn_${turnStatus}`).slice(0, 300),
                  beforeRevision,
                  afterRevision,
                  turnId: stateTurnId,
                };
              }
            } else {
              // Timeout: stop the state-update turn cleanly and wait for terminal state before refreshing.
              if (isAgy) {
                try { await stopAgyTurn(stateTurnId); } catch { /* Turn may already be ending. */ }
              } else {
                try { await controls.client.call("turn/interrupt", { threadId: id, turnId: stateTurnId }); } catch { /* Turn may already be ending. */ }
              }
              const stopped = await waitForTerminal(this.interruptTimeoutMs);
              if (!stopped.settled) {
                return finish("uncertain", {
                  phase: "updating_state",
                  wasBusy,
                  reason: "Timed-out state update turn did not reach terminal state before refresh",
                  stateUpdate: {
                    status: "skipped",
                    reason: "timeout_unconfirmed",
                    beforeRevision,
                    afterRevision: this.readStateRevision(id),
                    turnId: stateTurnId,
                  },
                });
              }
              const afterRevision = this.readStateRevision(id);
              stateUpdate = {
                status: "skipped",
                reason: "timeout",
                beforeRevision,
                afterRevision,
                turnId: stateTurnId,
              };
            }
          }
        } finally {
          cancelPendingRetry();
          fence.dispatchRequestId = null;
        }
        update({ phase: "updating_state", stateUpdate, wasBusy });
      }
      guard();

      // Step 2: Refresh conversation via CodexSessionRefresh.run.
      update({ phase: "refreshing", stateUpdate, wasBusy });
      const pendingQuestions = refresh.store.pendingQuestions?.(id) || [];
      if (pendingQuestions.length) {
        savedPendingQuestions = [...pendingQuestions];
        if (typeof refresh.store.clearQuestions === "function") {
          refresh.store.clearQuestions(id, pendingQuestions.map(q => q.requestId));
        } else {
          row.pendingQuestions = [];
        }
      }
      const snap = refresh.snapshot(id);
      const continuationAdapter = {
        refreshPolicy: GUIDED_REFRESH_POLICY,
        savedPrime: prime,
        operation: {
          ...row.refreshOperations[op.id],
          guided: true,
          guidedHash: fence.hash,
          mode: "guided",
          phase: "refreshing",
          stateUpdate,
          wasBusy,
          ...(originContext ? { originContext } : {}),
          ...(active ? { interruption: { turnId: active, status: interruptedStatus || readState().turnStatus } } : {}),
        },
        allowsUser: () => true,
        ownsUserClaim: () => false,
        allowsInbox: m => m.state !== "sending",
        guard,
        inject: async () => {},
        beforeCommit: async () => {},
        ...(handoffOptions.taskId ? { taskId: handoffOptions.taskId } : {}),
        dispatchRequestId: skipInjection ? handoffOptions.triggerRequestId : op.injectionRequestId,
      };
      const result = await refresh.run(
        row,
        {
          threadId: id,
          requestId: op.id,
          mode: "manual",
          expectedVersion: snap.version,
          stateRevision: snap.stateRevision,
        },
        fence.hash,
        fence,
        null,
        continuationAdapter,
      );
      const committedOrEmpty = result.status === "committed" || (result.status === "completed" && result.noChange);
      if (!committedOrEmpty) {
        restorePendingQuestions();
        return refresh.put(row, { ...result, guided: true, mode: "guided", stateUpdate, wasBusy });
      }
      fence.committed = true;
      savedPendingQuestions = null;
      guard();

      if (skipInjection) {
        return finish("completed", {
          phase: "completed",
          conversationVersion: version(row),
          stateRevision: snap.stateRevision,
          stateUpdate,
          injection: {
            status: "skipped",
            mode: "handoff",
            reason: handoffOptions.triggerReason || "delegated_handoff_pending",
          },
          wasBusy,
        });
      }

      // Step 3: Immediate injection on the new conversation (continue if wasBusy, else prime).
      const injectionMode = wasBusy ? "continue" : "prime";
      if (!isAgy && readState().recovery?.stopped && !fence.stopped && !fence.cancelled) {
        controls?.saveRecovery?.(id, { attempts: 0, stopped: false });
      }
      fence.dispatchRequestId = op.injectionRequestId;
      update({
        status: "preparing",
        phase: "injecting",
        conversationVersion: version(row),
        stateRevision: snap.stateRevision,
        stateUpdate,
        wasBusy,
        injection: { status: "reserved", mode: injectionMode, requestId: op.injectionRequestId },
      });
      const prompt = wasBusy ? CONTINUE_PROMPT : PRIME_PROMPT;
      const sendOptions = {
        continuation: wasBusy,
        maintenanceContinuation: true,
        replyContext: wasBusy ? originContext : null,
        dispatchGuard: guard,
        usage: { purpose: "chat_work", trigger: "guidedRefresh", originId: op.id },
      };
      const receipt = await sendTurn(prompt, op.injectionRequestId, sendOptions);
      if (!isAccepted(receipt)) {
        return finish("uncertain", {
          phase: "injecting",
          conversationVersion: version(row),
          stateRevision: snap.stateRevision,
          stateUpdate,
          wasBusy,
          injection: { ...receipt, status: "failed", nativeStatus: receipt?.status, mode: injectionMode, requestId: op.injectionRequestId },
          reason: "No positive native start receipt for guided refresh injection; nothing will be resent",
        });
      }
      settleScheduledRun?.(receipt.turnId);
      settleScheduledRun = undefined;
      if (wasBusy && originContext?.questions?.length) {
        row.questionConversationVersion = version(row);
      }
      const injection = { ...receipt, status: "sent", nativeStatus: receipt?.status, mode: injectionMode, requestId: op.injectionRequestId };
      return finish("completed", {
        phase: "completed",
        conversationVersion: version(row),
        stateRevision: snap.stateRevision,
        stateUpdate,
        injection,
        wasBusy,
      });
    } catch (error) {
      restorePendingQuestions();
      return finish(error?.nativeDispatchPrevented ? "cancelled" : "uncertain", {
        reason: String(error?.message || error).slice(0, 1000),
        stateUpdate,
        wasBusy,
        ...(error?.triggerCancelled ? { triggerCancelled: true } : {}),
        oldConversationUsable: currentNativeId(row) === op.oldNativeThreadId,
      });
    } finally {
      fence.dispatchRequestId = null;
      settleScheduledRun?.();
      if (skipInjection) {
        if (!fence.committed && handoffOptions.triggerRequestId) {
          refresh.settleTrigger(id, handoffOptions.triggerRequestId);
        }
      } else {
        refresh.settleTrigger(id, op.injectionRequestId);
      }
    }
  }
}

module.exports = { OfficeGuidedRefresh, GUIDED_REFRESH_POLICY, stateUpdatePrompt, PRIME_PROMPT, CONTINUE_PROMPT };
