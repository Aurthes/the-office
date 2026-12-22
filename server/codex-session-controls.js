"use strict";
const { publicProgress, shortProgress } = require("../src/lib/office/work-progress");
const crypto = require("node:crypto");
const { workAction, currentWorkActivity, progressAction } = require("./codex-work-activity");
const { modelErrorDetails } = require("./codex-native-retry");
const { sessionItem, realtimeSessionItem, clipText } = require("./codex-session-items");
const { interruptedInput } = require("./codex-session-edit");
const { answerQuestions } = require("./codex-session-questions");
const { messageInput } = require("./codex-session-uploads");
const { normalizeQueueMode, sessionSettings, sessionChoices, settingsPatch } = require("./codex-session-settings");
const { RETRY_DELAY_MS, MAX_AUTO_RETRIES, CONTINUE_PROMPT, recoverySnapshot } = require("./office-session-recovery");
const supportedApprovals = new Set(["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"]);

class CodexSessionControls {
  constructor(client, asyncQuestions = () => [], options = {}) { this.client = client; this.asyncQuestions = asyncQuestions; this.options = options; this.states = new Map(); this.requests = new Map(); this.sends = new Map(); this.attaching = new Map(); this.pendingNativeRetries = new Map(); this.userSending = new Map(); }
  state(id) {
    if (!this.states.has(id)) this.states.set(id, { version: 0, turnVersion: 0, turnStateKnown: false, activeTurnId: null, activeTurnStartedAt: null, items: new Map(), turnStatus: null, error: null, historyEpoch: this.options.history?.read(id) || "0", pendingSends: 0, discardedTurns: new Set(),
      recovery: { attempts: 0, stopped: false, ...this.options.recovery?.read(id) } });
    const state = this.states.get(id);
    if (!state.nativeRecoveryLoaded) {
      state.nativeRecoveryLoaded = true;
      // Persisted diagnostic state belongs to the old child generation.
      if (state.recovery.modelIssue?.source === "native-diagnostic") state.recovery.modelIssue = null;
      else if (state.recovery.modelIssue?.source === "native-error") state.recovery.modelIssue = { ...state.recovery.modelIssue, attempt: null, maxAttempts: null };
    }
    return state;
  }
  saveRecovery(id, patch) {

    const state = this.state(id), next = { ...state.recovery, ...patch };
    if (JSON.stringify(next) === JSON.stringify(state.recovery)) return;
    const resumed = state.recovery.stopped && !next.stopped;
    state.recovery = next; this.options.recovery?.write(id, next);
    if (resumed) this.options.resumed?.(id);
  }
  modelIssue(id, turnId, error, willRetry) {
    const info = error?.codexErrorInfo;
    const code = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0] : null;
    // Provider metadata, never error prose, determines special handling labels.
    const status = info && typeof info === "object" ? info[code]?.httpStatusCode : null;
    const phase = code === "unauthorized" || status === 401 || status === 403 ? "action_required"
      : code === "usageLimitExceeded" || status === 429 ? "rate_limited"
      : willRetry ? ["httpConnectionFailed", "responseStreamConnectionFailed"].includes(code) ? "reconnecting" : "retrying" : "failed";
    const previous = willRetry && this.state(id).recovery.modelIssue?.turnId === turnId ? this.state(id).recovery.modelIssue : null;
    const additionalDetails = modelErrorDetails(error?.additionalDetails) || previous?.additionalDetails || null;
    this.saveRecovery(id, { modelIssue: { layer: "model", turnId, phase, code: code || null,
      message: typeof error?.message === "string" ? error.message.slice(0, 2000) : "Model request failed",
      additionalDetails, source: "native-error",
      willRetry: willRetry === true, attempt: previous?.attempt ?? null, maxAttempts: previous?.maxAttempts ?? null, nextRetryAt: null } });
    return status;
  }
  clearModelIssue(id) { if (this.state(id).recovery.modelIssue) this.saveRecovery(id, { modelIssue: null }); }
  modelFaultAllowed(state, turnId) {
    return !this.closed && !!turnId && state.activeTurnId === turnId && state.turnStatus === "inProgress"
      && !state.recovery.stopped && !state.discardedTurns.has(turnId);
  }
  generation() { return typeof this.options.nativeGeneration === "function" ? this.options.nativeGeneration() : this.options.nativeGeneration; }
  nativeRetry(value) {
    const now = Date.now(), generation = this.generation();
    const counted = ["sampling", "compaction"].includes(value?.kind) && Number.isSafeInteger(value.attempt) && Number.isSafeInteger(value.maxAttempts)
      && value.attempt >= 1 && value.maxAttempts >= value.attempt && value.maxAttempts <= 10000;
    const connection = value?.kind === "connection" && value.attempt === null && value.maxAttempts === null;
    if (this.closed || !generation || value?.generation !== generation || typeof value.turnId !== "string" || !Number.isFinite(value.emittedAt)
      || !Number.isFinite(value.observedAt) || value.observedAt > now + 5000 || now - value.observedAt > 1000 || value.emittedAt > now + 5000
      || !(counted || connection)
      || typeof value.reason !== "string") return null;
    for (const [key, pending] of this.pendingNativeRetries) if (now - pending.observedAt > 1000) this.pendingNativeRetries.delete(key);
    const matches = [...this.states].filter(([, state]) => state.activeTurnId === value.turnId && state.nativeTurnId === value.turnId && state.nativeGeneration === generation);
    if (matches.length !== 1) {
      // Across stderr/stdout, a log may be read before its public turn identity.
      // Buffer only a tiny bounded set; never associate by time or activity.
      const known = [...this.states.values()].some(state => state.nativeGeneration === generation && (state.lastTurnId === value.turnId || state.discardedTurns.has(value.turnId)));
      if (!matches.length && !known) {
        if (this.pendingNativeRetries.size >= 32) this.pendingNativeRetries.delete(this.pendingNativeRetries.keys().next().value);
        this.pendingNativeRetries.set(value.turnId, value);
      }
      return null;
    }
    const [id, state] = matches[0]; this.pendingNativeRetries.delete(value.turnId);
    const key = `${value.kind}:${value.timestamp}:${value.attempt}:${value.maxAttempts}`;
    if (!this.modelFaultAllowed(state, value.turnId)
      || state.lastNativeRetryAt != null && value.emittedAt < state.lastNativeRetryAt || state.lastNativeRetryKey === key) return null;
    const reason = modelErrorDetails(value.reason); if (!reason) return null;
    const previous = state.recovery.modelIssue;
    // Public protocol errors are authoritative. A terminal error cannot be
    // resurrected by an older stderr line; retry metadata may only enrich it.
    if (previous?.turnId === value.turnId && previous.source === "native-error" && !previous.willRetry) return null;
    state.lastNativeRetryKey = key; state.lastNativeRetryAt = value.emittedAt;
    if (previous?.turnId === value.turnId && previous.source === "native-error") {
      this.saveRecovery(id, { modelIssue: { ...previous, additionalDetails: previous.additionalDetails || reason,
        attempt: value.attempt, maxAttempts: value.maxAttempts } });
    } else {
      // stdout and stderr have no shared emission sequence or sampling ID.
      // Output already received cannot date a later-read log. Preserve the
      // observation, but do not turn it into a claim that the model is waiting.
      const observedOnly = state.modelOutputObserved === true;
      this.saveRecovery(id, { modelIssue: { layer: "model", turnId: value.turnId,
        phase: observedOnly ? "retry_observed" : "retrying", code: null,
        message: "Native model request is retrying", additionalDetails: reason, source: "native-diagnostic", willRetry: true,
        attempt: value.attempt, maxAttempts: value.maxAttempts, nextRetryAt: null } });
    }
    // An old buffered diagnostic may still be useful to display, but must not
    // cancel work that has since recovered in the same turn.
    if (Math.abs(now - value.emittedAt) <= 1000) {
      // The validated warning proves a retry is scheduled, irrespective of its
      // cause. Only the pinned native HTTP formatter supplies an inferred status.
      const status = /^exceeded retry limit, last status: ([1-5]\d{2})\b/.exec(reason)?.[1];
      this.interruptNativeRetry(id, value.turnId, { message: reason,
        ...(status ? { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: Number(status) } } } : {}) });
    }
    state.turnVersion++; state.version++;
    return id;
  }
  acceptNativeTurn(state, turnId) {
    const sameTurn = state.nativeGeneration === this.generation() && state.nativeTurnId === turnId;
    state.nativeGeneration = this.generation(); state.nativeTurnId = turnId;
    if (!sameTurn) { state.modelOutputObserved = false; state.lastNativeRetryKey = null; state.lastNativeRetryAt = null; }
  }
  flushNativeRetry(state) {
    const pending = this.pendingNativeRetries.get(state.activeTurnId);
    if (pending) { this.pendingNativeRetries.delete(state.activeTurnId); this.nativeRetry(pending); }
  }
  interruptNativeRetry(id, turnId, error) {
    const state = this.state(id);
    if (this.closed || !this.client?.ready || state.activeTurnId !== turnId || state.turnStatus !== "inProgress"
      || state.nativeRetryInterrupt?.turnId === turnId) return;
    const interruption = { turnId, error };
    state.nativeRetryInterrupt = interruption;
    state.turnVersion++;
    this.modelIssue(id, turnId, error, true);
    this.retryChanged(id);
    // This is an error intervention, not a user's Stop. Preserve Office's
    // retry budget and wait for the native terminal event before retrying.
    void this.client.call("turn/interrupt", { threadId: id, turnId }).catch(failure => {
      if (state.activeTurnId !== turnId || state.nativeRetryInterrupt !== interruption) return;
      state.nativeRetryInterrupt = null;
      state.error = `Could not stop Codex's internal retry: ${failure.message}`;
      this.retryChanged(id);
    });
  }
  interruptedNativeRetry(id, turn) {
    if (turn?.status !== "interrupted") return null;
    const state = this.state(id);
    if (state.nativeRetryInterrupt?.turnId === turn.id) {
      this.modelIssue(id, turn.id, state.nativeRetryInterrupt.error, false);
      this.saveRecovery(id, { modelIssue: { ...state.recovery.modelIssue, interruptedByOffice: true } });
    }
    const issue = state.recovery.modelIssue;
    return issue?.turnId === turn.id && issue.interruptedByOffice ? issue.message : null;
  }
  requireReady() { if (!this.client?.ready) throw new Error("Codex is disconnected"); }
  retryChanged(id) { this.state(id).version++; this.options.changed?.(id); }
  cancelRetry(id) {
    const state = this.state(id);
    if (!state.retry) return;
    clearTimeout(state.retry.timer); state.retry = null; this.retryChanged(id);
  }
  scheduleRetry(id, turn) {
    const state = this.state(id);
    if (this.options.maintenanceHeld?.(id) || this.options.userJournal?.blocked(id) || this.closed || !turn?.id || !["failed", "interrupted"].includes(turn.status) || state.recovery.stopped
      || state.editCommit || state.editUncertain || state.recovery.attempts >= MAX_AUTO_RETRIES || state.retryHandledTurnId === turn.id) return;
    this.cancelRetry(id);
    const retry = { turnId: turn.id, attempt: state.recovery.attempts + 1, at: Date.now() + RETRY_DELAY_MS, dispatching: false };
    state.retryHandledTurnId = turn.id; state.retry = retry;
    retry.timer = setTimeout(() => {
      retry.dispatching = true; this.retryChanged(id);
      // Count before dispatch so a restart cannot reset the limit. Every attempt
      // rechecks the latest native turn; original inputs are never replayed.
      void Promise.resolve().then(() => {
        if (this.closed || state.retry !== retry) return;
        if (this.options.maintenanceHeld?.(id)) {
          state.retryHandledTurnId = null;
          return;
        }
        this.saveRecovery(id, { attempts: state.recovery.attempts + 1 });
        return this.send(id, CONTINUE_PROMPT, `retry-${crypto.randomUUID()}`, [], { automaticRetry: retry });
      }).catch(error => { if (state.retry === retry) { state.error = error.message; retry.failed = true; } })
        .finally(() => {
          if (state.retry !== retry) return;
          this.cancelRetry(id);
          if (retry.failed) {
            state.retryHandledTurnId = null;
            this.scheduleRetry(id, { id: state.lastTurnId, status: state.turnStatus });
          }
        });
    }, RETRY_DELAY_MS);
    retry.timer.unref?.(); this.retryChanged(id);
  }
  close() { this.closed = true; this.pendingNativeRetries.clear(); for (const id of this.states.keys()) this.cancelRetry(id); }
  async recover(id) {
    const turn = await this.refreshTurn(id);
    if (this.options.userJournal?.blocked(id)) await this.options.reconcileUserSends?.(id);
    if (turn) this.scheduleRetry(id, turn);
  }
  async attach(id) {
    this.requireReady();
    const conversation = this.options.conversationVersion?.(id);
    const generation = this.generation();
    if (!this.attaching.has(id) || this.attaching.get(id).generation !== generation) {
      // Native resume rejoins a loaded thread or restores the same stored
      // thread. A replacement process must resume it again, even for the same ID.
      const entry = { ready: false, generation };
      entry.pending = this.client.call("thread/resume", { threadId: id, excludeTurns: true }).then(async result => {
        if (generation !== this.generation() || conversation !== this.options.conversationVersion?.(id)) return;
        if (!this.state(id).settings) this.saveSettings(id, result);
        await this.refreshTurn(id);
        if (generation === this.generation() && conversation === this.options.conversationVersion?.(id)) entry.ready = true;
      }).catch(error => { if (this.attaching.get(id) === entry) this.attaching.delete(id); throw error; });
      this.attaching.set(id, entry);
    }
    const entry = this.attaching.get(id), refreshed = !entry.ready;
    await entry.pending;
    if (generation !== this.generation()) throw new Error("The Codex process changed while opening this chat. Try again.");
    return refreshed;
  }
  saveSettings(id, result) {
    const settings = this.options.settings ? this.options.settings.current(id, result) : sessionSettings(result);
    if (!settings) return;
    const state = this.state(id);
    state.predictionContext = { model: result.model ?? state.predictionContext?.model, modelProvider: result.modelProvider ?? state.predictionContext?.modelProvider,
      planMode: result.collaborationMode === undefined ? Boolean(state.predictionContext?.planMode) : result.collaborationMode?.mode === "plan" };
    if (result.cwd !== undefined) state.cwd = result.cwd;
    if (JSON.stringify(state.settings) !== JSON.stringify(settings)) { state.settings = settings; state.version++; }
  }
  queueMode(id) {
    return normalizeQueueMode(this.options.settings?.queueMode?.(id))
      || normalizeQueueMode(this.options.settings?.current?.(id)?.queueMode)
      || normalizeQueueMode(this.state(id).settings?.queueMode)
      || "steer";
  }
  async choices(id) {
    await this.attach(id);
    if (this.options.settings) { const result = await this.options.settings.choices(id); this.saveSettings(id, {}); return result; }
    return sessionChoices(this.client, this.state(id).cwd);
  }
  async updateSettings(id, input) {
    this.options.assertRefreshAvailable?.(id);
    if (this.options.settings) { const result = await this.options.settings.update(id, input); this.saveSettings(id, {}); return result; }
    const choices = await this.choices(id);
    if (!this.state(id).settings) throw new Error("原会话设置尚未就绪");
    const patch = settingsPatch(input, this.state(id).settings, choices);
    const { queueMode, ...nativePatch } = patch;
    if (Object.keys(nativePatch).length) await this.client.call("thread/settings/update", { threadId: id, ...nativePatch });
    if (queueMode) {
      const state = this.state(id);
      state.settings = { ...state.settings, queueMode };
      state.version++;
    }
    // The native settings notification is the source of truth, pushed to every
    // connected view. Never apply a guessed optimistic state or restart a turn.
    return { updated: true };
  }
  async refreshTurn(id) {
    const state = this.state(id);
    if (state.startDispatch) return;
    const version = state.turnVersion, conversation = this.options.conversationVersion?.(id), generation = this.generation();
    const progressRead = this.beginProgressRead(id);
    const result = await this.client.call("thread/turns/list", { threadId: id, limit: 1, itemsView: "notLoaded", sortDirection: "desc" });
    // Token usage, questions and item updates do not supersede a turn read.
    // Only newer lifecycle, model fault or model output can make its status obsolete.
    if (state.turnVersion !== version || this.states.get(id) !== state || conversation !== this.options.conversationVersion?.(id) || generation !== this.generation()) return;
    state.turnStateKnown = true;
    const turn = result.data[0];
    state.lastTurnId = turn?.id;
    const sameTurn = state.activeTurnId === turn?.id;
    state.activeTurnStartedAt = turn?.status === "inProgress"
      ? Number.isFinite(turn.startedAt) ? turn.startedAt * 1000 : sameTurn ? state.activeTurnStartedAt : null
      : null;
    state.activeTurnId = turn?.status === "inProgress" ? turn.id : null;
    if (state.activeTurnId) this.acceptNativeTurn(state, turn.id);
    if (turn?.id && ['completed','failed','interrupted'].includes(turn.status)) this.options.userJournal?.terminal(id, turn.id);
    state.turnStatus = turn?.status || null; state.error = turn?.error?.message || this.interruptedNativeRetry(id, turn) || null;
    if (turn?.status === "completed" || (turn?.id && state.recovery.modelIssue?.turnId !== turn.id)) this.clearModelIssue(id);
    if (turn?.error && turn.status === "failed") this.modelIssue(id, turn.id, turn.error, false);
    if (turn?.status === "completed") this.saveRecovery(id, { attempts: 0 });
    if (state.activeTurnId) this.flushNativeRetry(state);
    if (Array.isArray(turn?.items)) this.observeHistory(id, turn.items.map(item => sessionItem(item, turn.id, this.options.nativeThread?.(id), this.options.workContext)).filter(Boolean), state.historyEpoch, progressRead);
    state.version++;
    return turn;
  }
  // Reuse already requested public history. A historical in-progress item is
  // last-known evidence, never proof that its process is still executing.
  beginProgressRead(id) { const state = this.state(id); return state.progressReadSequence = (state.progressReadSequence || 0) + 1; }
  observeHistory(id, messages, epoch, readSequence) {
    const state = this.state(id); if (state.historyEpoch !== epoch || readSequence != null && readSequence <= (state.progressReadApplied || 0)) return;
    if (readSequence != null) state.progressReadApplied = readSequence;
    let changed = false;
    // The existing latest-history read may finish before attach's status read.
    // Stage its bounded last turn, but only native status can make it current.
    const historyTurnId = state.activeTurnId || (!state.turnStateKnown ? [...messages].reverse().find(item => item.turnId)?.turnId : null);
    const current = messages.slice(-100).filter(item => item.turnId === historyTurnId);
    const boundary = current.findLastIndex(item => item.role === "user");
    // A newly discovered steer supersedes earlier historical intent. Use the
    // native page order, not the time this page happened to arrive.
    if (boundary >= 0) for (const [key, existing] of state.items) {
      const index = current.findIndex(item => item.id === key);
      if (existing.turnId === historyTurnId && !existing.workSuppressed
        && (index >= 0 && index < boundary || !state.items.has(current[boundary].id) && existing.workObserved === false)) {
        state.items.set(key, { ...existing, workSuppressed: true, version: ++state.version }); changed = true;
      }
    }
    for (const [index, item] of current.entries()) {
      if (item.turnId !== historyTurnId || state.items.has(item.id)) continue;
      const version = ++state.version;
      state.items.set(item.id, { ...item, workSuppressed: index < boundary, workObserved: false, workProgressVersion: version, workStartedVersion: version, version }); changed = true;
    }
    while (state.items.size > 128) state.items.delete(state.items.keys().next().value);
    if (changed) this.options.changed?.(id);
  }
  handle(frame) {
    const p = frame.params || {}, id = p.threadId;
    if (frame.method === "connection/closed") { this.attaching.clear(); this.close(); return; }
    if (!id) return;
    if (frame.method === "thread/closed" || (frame.method === "thread/status/changed" && p.status?.type === "notLoaded")) this.attaching.delete(id);
    const state = this.state(id);
    if (state.discardedTurns.has(p.turnId || p.turn?.id)) return;
    if (frame.method === "thread/reverted") { state.revertCount = (state.revertCount || 0) + 1; state.editUncertain = null; this.resetHistory(id); return; }
    if (frame.method === "thread/tokenUsage/updated") { state.tokenUsage = p.tokenUsage; state.version++; return; }
    if (frame.method === "thread/settings/updated") { this.saveSettings(id, p.threadSettings); return; }
    if (frame.id !== undefined) {
      this.requests.set(String(frame.id), { requestId: String(frame.id), wireId: frame.id, ...(frame.method !== "item/tool/requestUserInput" ? { approvalId: crypto.randomUUID() } : {}), method: frame.method, params: p, supported: supportedApprovals.has(frame.method) });
      state.version++; return;
    }
    if (frame.method === "serverRequest/resolved") { this.requests.delete(String(p.requestId)); state.version++; return; }
    if (frame.method === "error") {
      // Only the exact current turn can report a model fault. Unscoped/old
      // notifications cannot replace a newer turn's status.
      if (!this.modelFaultAllowed(state, p.turnId)) return;
      state.turnVersion++; // Supersede a status read begun before this fault.
      this.modelIssue(id, p.turnId, p.error, p.willRetry);
      if (p.willRetry === true) this.interruptNativeRetry(id, p.turnId, p.error);
      state.version++; return;
    }
    if (frame.method === "turn/started") {
      state.turnStateKnown = true;
      state.turnVersion++;
      // Start notifications can follow their RPC response. They never reset
      // recovery metadata; only explicit new input or successful completion can.
      if (state.recovery.modelIssue?.turnId !== p.turn.id) this.clearModelIssue(id);
      this.cancelRetry(id); state.lastTurnId = p.turn.id;
      state.activeTurnStartedAt = Number.isFinite(p.turn.startedAt) ? p.turn.startedAt * 1000
        : state.activeTurnId === p.turn.id ? state.activeTurnStartedAt : Date.now();
      if (state.nativeRetryInterrupt?.turnId !== p.turn.id) state.nativeRetryInterrupt = null;
      this.acceptNativeTurn(state, p.turn.id);
      state.activeTurnId = p.turn.id; state.turnStatus = "inProgress"; state.error = null; this.flushNativeRetry(state); state.version++;
    }
    if (frame.method === "turn/completed") {
      this.options.userJournal?.terminal(id, p.turn.id);
      state.turnVersion++;
      if (state.activeTurnId === p.turn.id || (!state.activeTurnId && !state.lastTurnId)) {
        state.turnStateKnown = true;
        state.lastTurnId = p.turn.id; state.activeTurnId = null; state.activeTurnStartedAt = null; state.turnStatus = p.turn.status; state.error = p.turn.error?.message || this.interruptedNativeRetry(id, p.turn) || null;
        if (p.turn.status === "completed") { this.saveRecovery(id, { attempts: 0 }); this.clearModelIssue(id); }
        else if (p.turn.error) this.modelIssue(id, p.turn.id, p.turn.error, false);
        this.scheduleRetry(id, p.turn);
      }
      for (const [key, request] of this.requests) if (request.params.threadId === id && request.params.turnId === p.turn.id) this.requests.delete(key);
      state.version++;
    }
    if (frame.method === "item/mcpToolCall/progress") {
      const key = `${p.turnId}:${p.itemId}`, previous = state.items.get(key);
      if (p.turnId !== state.activeTurnId || previous?.status !== "inProgress" || previous.nativeItemType !== "mcpToolCall") return;
      const action = progressAction(p.message) || previous.workSummary;
      if (!action || action.key === previous.workAction?.key && action.target === previous.workAction?.target && action.text === previous.workAction?.text) return;
      state.items.set(key, { ...previous, workAction: action, version: ++state.version });
      return;
    }
    if (frame.method === "turn/plan/updated") {
      if (p.turnId !== state.activeTurnId || state.turnStatus !== "inProgress" || state.recovery.stopped) return;
      const key = `${p.turnId}:office-plan`, steps = Array.isArray(p.plan) ? p.plan.slice(0, 64).filter(step => ["inProgress", "in_progress"].includes(step?.status)) : [];
      const text = steps.length === 1 ? shortProgress(steps[0].step) : undefined;
      const version = ++state.version;
      state.items.set(key, { id: key, turnId: p.turnId, role: "assistant", phase: "commentary", content: text || "", status: "inProgress", publicProgress: text ? { source: "plan", text } : null, workProgressVersion: version, workObserved: true, workSuppressed: false, version });
      while (state.items.size > 128) state.items.delete(state.items.keys().next().value);
      return;
    }
    if (["item/plan/delta", "item/reasoning/summaryTextDelta"].includes(frame.method)) {
      if (p.turnId !== state.activeTurnId || state.turnStatus !== "inProgress" || state.recovery.stopped || typeof p.delta !== "string") return;
      const key = `${p.turnId}:${p.itemId}`, previous = state.items.get(key);
      if (previous?.status === "completed") return;
      const isPlan = frame.method === "item/plan/delta";
      if (!isPlan && (!Number.isSafeInteger(p.summaryIndex) || p.summaryIndex < 0 || p.summaryIndex >= 16)) return;
      const parts = { ...previous?.publicSummaryParts };
      const content = isPlan ? clipText((previous?.content || "") + p.delta, 8192).content : undefined;
      if (!isPlan) parts[p.summaryIndex] = clipText((parts[p.summaryIndex] || "") + p.delta, 8192).content;
      const summary = isPlan ? undefined : Object.keys(parts).sort((a, b) => Number(a) - Number(b)).map(index => parts[index]);
      const progress = publicProgress(isPlan ? { type: "plan", text: content } : { type: "reasoning", summary });
      const version = ++state.version;
      state.items.set(key, { ...previous, id: key, turnId: p.turnId, role: isPlan ? "assistant" : "tool", ...(isPlan ? { phase: "commentary" } : {}), content: content ?? clipText(summary.join("\n"), 2000).content, publicSummaryParts: isPlan ? undefined : parts, publicProgress: progress, workProgressVersion: version, workObserved: true, status: "inProgress", version });
      while (state.items.size > 128) state.items.delete(state.items.keys().next().value);
      return;
    }
    const item = p.item;
    // A matching newly received assistant output is evidence of model progress;
    // tool updates, token accounting and arbitrary thread events are not.
    if (p.turnId && p.turnId === state.activeTurnId && (frame.method === "item/agentMessage/delta" && p.delta
      || frame.method === "item/completed" && item?.type === "agentMessage" && state.items.get(`${p.turnId}:${item.id}`)?.status !== "completed")) {
      state.modelOutputObserved = true; state.turnVersion++;
      const issue = state.recovery.modelIssue;
      if (issue?.source === "native-diagnostic") {
        // A stdout output and a stderr retry have no shared source sequence.
        // Without a public error boundary, neither fd arrival order proves
        // recovery. Clear the *waiting claim*, retain an honest observation.
        this.saveRecovery(id, { modelIssue: { ...issue, phase: "retry_observed" } });
      } else if (!(issue?.source === "native-error" && !issue.willRetry)) this.clearModelIssue(id);
    }
    if (frame.method === "item/agentMessage/delta") {
      const key = `${p.turnId}:${p.itemId}`, previous = state.items.get(key);
      if (previous?.status === "completed" || typeof p.delta !== "string") return;
      const text = (previous?.content || "") + p.delta;
      const note = publicProgress({ type: "agentMessage", phase: previous?.phase, text });
      state.items.set(key, { ...previous, id: key, turnId: p.turnId, role: "assistant", publicProgress: note, workObserved: true, workProgressVersion: note?.text === previous?.publicProgress?.text ? previous?.workProgressVersion : state.version + 1, ...clipText(text, 64 * 1024), truncated: Buffer.byteLength(text) > 64 * 1024 || previous?.truncated, version: ++state.version });
      this.options.replyContext?.record(id, state.items.get(key));
    } else if (frame.method === "thread/realtime/item/completed") {
      const normalized = realtimeSessionItem(item);
      if (!normalized) return;
      state.items.set(normalized.id, { ...normalized, ...clipText(normalized.content, 64 * 1024), version: ++state.version });
    } else if (["item/started", "item/completed"].includes(frame.method) && item) {
      const previous = state.items.get(`${p.turnId}:${item.id}`);
      if (frame.method === "item/started" && previous?.status && previous.status !== "inProgress") return;
      const visibleItem = item.type === "reasoning" ? { type: item.type, id: item.id, summary: item.summary } : item;
      const normalized = sessionItem({ ...visibleItem, startedAtMs: item.startedAtMs ?? p.startedAtMs ?? previous?.timestamp,
        completedAtMs: item.completedAtMs ?? p.completedAtMs }, p.turnId, this.options.nativeThread?.(id), this.options.workContext || this.options.taskCode);
      const action = workAction(item, this.options.workContext || this.options.taskCode);
      if (!normalized && !action) return;
      const key = `${p.turnId}:${item.id}`;
      const projected = { ...(normalized || { id: key, turnId: p.turnId, role: "tool", content: "" }), ...(action ? { workSummary: action } : previous?.workSummary ? { workSummary: previous.workSummary } : {}) };
      if (item.type === "userMessage" && !previous) for (const [priorKey, prior] of state.items) {
        if (prior.turnId === p.turnId && !prior.workSuppressed) state.items.set(priorKey, { ...prior, workSuppressed: true });
      }
      this.options.replyContext?.record(id, projected, item.clientId);
      try { this.options.userJournal?.observe(id, [projected], state.historyEpoch, this.options.nativeThread?.(id)); } catch { this.options.userJournal.unavailable = true; this.options.changed?.(id); }
      const details = item.type === "fileChange" ? JSON.stringify(item.changes || []) : null;
      state.items.set(key, { ...projected, nativeItemType: item.type, workSuppressed: previous?.workSuppressed === true, ...(item.type === "reasoning" ? { publicSummaryParts: Object.fromEntries((item.summary || []).slice(0, 16).map((text, index) => [index, typeof text === "string" ? clipText(text, 8192).content : ""])) } : {}), workAction: action, workObserved: true, workProgressVersion: projected.publicProgress?.text === previous?.publicProgress?.text ? previous?.workProgressVersion : state.version + 1, workStartedVersion: previous?.workStartedVersion ?? state.version + 1, ...clipText(projected.content, projected.role === "tool" ? 2000 : 64 * 1024), status: item.status || (frame.method === "item/started" ? "inProgress" : "completed"), details: details?.slice(0, 4000), incompleteDetails: details ? Buffer.byteLength(details) > 16000 || details.length > 4000 : false, version: ++state.version });
    }
    while (state.items.size > 128) state.items.delete(state.items.keys().next().value);
  }
  questions(id) {
    return [...this.requests.values()].filter(r => r.params.threadId === id && r.method === "item/tool/requestUserInput").slice(0, 3).map(r => ({
      requestId: r.requestId, submitted: Boolean(r.submitted), questions: r.params.questions,
    })).filter(r => Array.isArray(r.questions) && r.questions.length > 0 && r.questions.length <= 3 && Buffer.byteLength(JSON.stringify(r)) <= 16000);
  }
  replyQuestions(id, requestId, answers) {
    this.requireReady();
    const request = this.requests.get(String(requestId)), visible = this.questions(id).find(q => q.requestId === String(requestId));
    if (!request || !visible || request.submitted) throw new Error("问题已结束或答案已提交，请核对当前会话");
    const validated = answerQuestions(visible, answers);
    this.client.respond(request.wireId, { answers: Object.fromEntries(validated.map(answer => [answer.questionItemId, { answers: [answer.answer] }])) });
    request.submitted = true; this.state(id).version++;
    return { status: "submitted" };
  }
  approvalCount(id) {
    let count = 0;
    for (const request of this.requests.values()) if (request.params.threadId === id && request.method !== "item/tool/requestUserInput") count++;
    return count;
  }
  snapshot(id, since = 0) {
    this.requireReady(); const state = this.state(id);
    const questions = []; let questionBytes = 0;
    for (const question of [...this.questions(id), ...this.asyncQuestions(id)]) {
      const bytes = Buffer.byteLength(JSON.stringify(question));
      if (questions.length >= 8 || questionBytes + bytes > 32000) break;
      questions.push(question); questionBytes += bytes;
    }
    const signature = JSON.stringify(questions);
    if (state.questionSignature !== signature) { if (state.questionSignature !== undefined || questions.length) state.version++; state.questionSignature = signature; }
    const changed = [...state.items.values()].filter(item => item.version > (since > state.version ? 0 : since)).sort((a, b) => a.version - b.version);
    const items = []; let bytes = 0;
    for (const item of changed) {
      const visible = { ...(this.options.replyContext?.decorate(id, [item])[0] || item) }; delete visible.details; delete visible.incompleteDetails; delete visible.workAction; delete visible.workStartedVersion; delete visible.nativeItemType; delete visible.workProgressVersion; delete visible.workObserved; delete visible.publicSummaryParts; delete visible.workSuppressed;
      const size = Buffer.byteLength(JSON.stringify(visible));
      if (items.length && bytes + size > 192 * 1024) break;
      items.push(visible); bytes += size;
    }
    const hasMore = items.length < changed.length;
    return { connected: true, userSends: this.options.userJournal?.summary(id), historyEpoch: state.historyEpoch, version: hasMore ? items.at(-1).version : state.version, hasMore, activeTurnId: state.activeTurnId, activeTurnStartedAt: state.activeTurnStartedAt, turnStatus: state.turnStatus, error: state.error,
      ...recoverySnapshot({ turnStatus: state.turnStatus, retry: state.retry, recovery: state.recovery }),
      workActivity: currentWorkActivity(state, [...this.requests.values()].filter(r => r.params.threadId === id && r.method !== "item/tool/requestUserInput"), questions),
      settings: state.settings, tokenUsage: state.tokenUsage, ...(this.options.features ? { features: { ...this.options.features, ...(this.options.composer ? { chatReferences: this.options.composer.canReference(id) } : {}) } } : {}), items,
      questions,
      approvalCount: this.approvalCount(id),
      approvals: [...this.requests.values()].filter(r => r.params.threadId === id && r.method !== "item/tool/requestUserInput").slice(0, 2).map(request => {
        const item = state.items.get(`${request.params.turnId}:${request.params.itemId}`);
        const oversized = Buffer.byteLength(JSON.stringify(request.params)) > 8000;
        const { command, cwd, reason, message, networkApprovalContext, permissions, additionalPermissions, grantRoot } = request.params;
        const kind = request.method === "item/fileChange/requestApproval" ? "file" : request.method === "item/commandExecution/requestApproval" ? "command" : "other";
        return { requestId: request.approvalId, kind, submitted: request.submitted,
          summary: oversized ? { reason: "Approval request is too large to display here" }
            : { command, cwd, reason, message, network: networkApprovalContext, permissions: permissions || additionalPermissions, grantRoot },
          decisions: request.params.availableDecisions?.filter(value => typeof value === "string") || ["accept", "decline"],
          details: item?.details, supported: request.supported && !oversized && (kind !== "file" || Boolean(item?.details && !item.incompleteDetails)) };
      }) };
  }
  async send(id, text, requestId, attachments = [], options = {}) {
    const refreshBlock = this.options.refreshBlocked?.(id, requestId);
    if (refreshBlock && options.userSend && !options.userSend.queuedFor) {
      const queued = this.options.queueUserInput?.(id, text, requestId, attachments, options);
      if (queued) return queued;
    }
    if (refreshBlock && !options.userSend) {
      if (options.agentSteer) throw Object.assign(new Error(typeof refreshBlock === "string" ? refreshBlock : "Session refresh holds this saved original"), { nativeDispatchPrevented: true });
      return { status: options.automaticRetry ? "cancelled" : "busy" };
    }
    const journal = this.options.userJournal;
    if (!options.userSend || !journal) {
      if (refreshBlock && options.userSend) throw Object.assign(new Error(typeof refreshBlock === "string" ? refreshBlock : "Session refresh is preparing. Nothing was sent; keep your draft."), { code: "SESSION_REFRESHING" });
      // Agent originals have their own durable inbox. Pending human messages
      // (including Queue) must not delay them or be acknowledged by them.
      if (options.agentSteer && journal?.unavailable) throw Object.assign(new Error("Input journal unavailable; holding agent steer"), { nativeDispatchPrevented: true });
      if (!options.agentSteer && journal?.blocked(id) && !this.options.heldInputAllowed?.(id, requestId)) {
        if (options.resumeInterrupted) throw Object.assign(new Error('Earlier user input is not confirmed. Review saved messages before continuing.'), { code: 'USER_INPUT_UNCONFIRMED' });
        return { status: options.automaticRetry ? 'cancelled' : 'busy' };
      }
      return this.sendCore(id, text, requestId, attachments, options).then(result => { if (result?.turnId) this.options.refreshSettled?.(id, requestId); return result; });
    }
    const payload = { message: text, attachments, references: options.references || [], sourcePurpose: options.userSend.sourcePurpose ?? null };
    const previous = journal.check(id, requestId, payload);
    const inFlight = this.userSending.get(requestId);
    if (inFlight) { if (inFlight.threadId !== id || (inFlight.recoveryOf || null) !== (options.userSend.recoveryOf || null) || inFlight.hash !== crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex')) throw new Error('Send request ID has different content'); return inFlight.promise; }
    const continuingQueue = previous && options.userSend.queuedFor && previous.queuedFor === options.userSend.queuedFor && previous.state === 'saved' && !previous.dispatchedAt && !journal.needsReview(previous);
    if (previous && !continuingQueue) { this.options.refreshSettled?.(id, requestId); if ((previous.recoveryOf || null) !== (options.userSend.recoveryOf || null)) throw Object.assign(new Error('Send request ID has a different recovery intent'), { code: 'USER_SEND_CONFLICT' }); return journal.receipt(previous); }
    if (!options.bufferContinuation && this.sends.has(requestId)) throw Object.assign(new Error('Send request ID already belongs to another dispatch'), { code: 'USER_SEND_CONFLICT' });
    if (refreshBlock) throw Object.assign(new Error(typeof refreshBlock === "string" ? refreshBlock : "Session refresh is preparing. Nothing was sent; keep your draft."), { code: "SESSION_REFRESHING" });
    if (continuingQueue) journal.bindQueued(id, requestId, options.userSend.queuedFor, { epoch: this.state(id).historyEpoch, nativeThreadId: this.options.nativeThread?.(id) });
    // Claim this exact request before lifecycle preparation can yield. No journal
    // entry is written yet: it would block its own automatic refresh.
    const dispatch = options.beforeUserSend ? Promise.resolve().then(async () => {
      this.requireReady();
      const boundary = { generation: this.generation(), stop: this.state(id).inputStopVersion || 0 };
      const preparedInput = await this.prepareInput(id, text, attachments, options.references || []);
      journal.preflight(id, requestId, payload, { epoch: this.state(id).historyEpoch, nativeThreadId: this.options.nativeThread?.(id), acknowledgeUnconfirmed: options.userSend.acknowledgeUnconfirmed === true, recoveryOf: options.userSend.recoveryOf });
      const refresh = await options.beforeUserSend();
      if (this.generation() !== boundary.generation || (this.state(id).inputStopVersion || 0) !== boundary.stop) throw Object.assign(new Error("Stop or native restart cancelled this pending input. Nothing was sent; keep your draft."), { code: "SESSION_REFRESH_CANCELLED" });
      const blocked = this.options.refreshBlocked?.(id, requestId);
      if (blocked) throw Object.assign(new Error(typeof blocked === "string" ? blocked : "Session refresh is preparing. Nothing was sent; keep your draft."), { code: "SESSION_REFRESHING" });
      const result = await this.sendCore(id, text, requestId, attachments, { ...options, preparedInput, journalPayload: payload });
      return { ...result, ...(refresh ? { refresh } : {}) };
    }) : this.sendCore(id, text, requestId, attachments, { ...options, journalPayload: payload });
    const promise = dispatch.then(result => {
      if (!['started','steered','queued'].includes(result.status)) return result;
      journal.accepted(id, requestId, result, this.options.nativeThread?.(id)); this.options.refreshSettled?.(id, requestId); const state = this.state(id);
      if (result.turnId && state.turnStateKnown && state.lastTurnId === result.turnId && !state.activeTurnId && ['completed','failed','interrupted'].includes(state.turnStatus)) journal.terminal(id,result.turnId);
      return result;
    }).catch(error => {
      if (error.nativeDispatchPrevented && options.userSend.queuedFor) throw error;
      const saved = journal.get(id, requestId); if (!saved) { this.options.refreshSettled?.(id, requestId); throw error; }
      if (saved.state === 'confirmed') return journal.receipt(saved);
      try { journal.unknown(id, requestId); this.options.refreshSettled?.(id, requestId); } catch { journal.unavailable = true; }
      this.options.changed?.(id);
      return { status: 'saved', journalId: requestId, error: 'Input is saved, but native delivery is unconfirmed. Review saved messages.' };
    }).finally(() => this.userSending.delete(requestId));
    this.userSending.set(requestId, { threadId: id, recoveryOf: options.userSend.recoveryOf || null, hash: crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex'), promise });
    return promise;
  }
  async queueReceipt(id, requestId) {
    const nativeThreadId = this.options.nativeThread?.(id);
    const local = [...this.state(id).items.values()].find(item => item.role === "user" && item.clientId === requestId);
    if (local?.turnId) {
      this.queuedInputAccepted(id, requestId, { turnId: local.turnId, nativeThreadId });
      this.options.userJournal?.observe(id, [local], this.state(id).historyEpoch, nativeThreadId);
      return { status: "accepted", turnId: local.turnId, nativeThreadId };
    }
    if (!nativeThreadId) return null;
    await this.attach(id);
    let cursor;
    do {
      const page = await this.client.call("thread/queue/list", { threadId: id, limit: 100, ...(cursor ? { cursor } : {}) });
      const queued = page.data.find(item => item.clientUserMessageId === requestId);
      if (queued) return { status: "queued", queueId: queued.id, nativeThreadId };
      cursor = page.nextCursor;
    } while (cursor);
    // Queue absence is not non-delivery. Bind only an exact historical item.
    const page = await this.client.call("thread/turns/list", { threadId: id, limit: 100, itemsView: "full", sortDirection: "desc" });
    for (const turn of page.data) {
      const item = turn.items?.find(item => item.type === "userMessage" && item.clientId === requestId);
      if (!item) continue;
      this.queuedInputAccepted(id, requestId, { turnId: turn.id, nativeThreadId });
      const normalized = sessionItem(item, turn.id, nativeThreadId, this.options.workContext || this.options.taskCode);
      this.options.userJournal?.observe(id, [normalized || { role: "user", clientId: requestId, turnId: turn.id }], this.state(id).historyEpoch, nativeThreadId);
      if (typeof this.client.observeQueuedInput === "function" && typeof this.client.get === "function") {
        this.client.observeQueuedInput(this.client.get(id), item, turn.id, turn.status);
      }
      return { status: "accepted", turnId: turn.id, nativeThreadId };
    }
    return null;
  }
  queuedInputAccepted(id, requestId, result) {
    this.options.userJournal?.acknowledgeInput(id, requestId, result.turnId, result.nativeThreadId || this.options.nativeThread?.(id));
    const state = this.state(id);
    // An explicit Stop can race an autonomous native start. Only interrupt
    // its exact still-active turn, never a newer unrelated turn.
    if (!state.recovery.stopped || state.activeTurnId !== result.turnId) return;
    return this.client.call("turn/interrupt", { threadId: id, turnId: result.turnId }).catch(error => {
      state.error = "Stopped queued turn could not be interrupted: " + error.message;
      this.options.changed?.(id);
    });
  }
  async enqueue(id, text, requestId, context, originals, guard = () => {}, runtimeDispatch) {
    this.requireReady();
    const stopVersion = this.state(id).inputStopVersion || 0;
    const assertUnstopped = () => {
      guard();
      if (this.state(id).recovery.stopped || stopVersion !== (this.state(id).inputStopVersion || 0)) {
        throw Object.assign(new Error("Explicit Stop holds this saved original"), { nativeDispatchPrevented: true });
      }
    };
    assertUnstopped();
    const attachments = originals?.[0]?.sourceKind === "human" ? originals[0].payload?.attachments || [] : [];
    if (runtimeDispatch?.steer) {
      const senderId = originals?.[0]?.senderId;
      return this.send(id, text, requestId, attachments, {
        agentSteer: true,
        replyContext: context,
        originalInputs: originals,
        usage: { purpose: "collaboration_mixed", trigger: "agentMessage", deliveryId: requestId, ...(senderId ? { senderId } : {}) },
        runtimeDispatch: { ...runtimeDispatch, dispatchGuard: assertUnstopped },
      });
    }
    let input;
    try { input = await this.prepareInput(id, text, attachments, []); }
    catch (error) { error.nativeDispatchPrevented = true; throw error; }
    try { await this.attach(id); } catch (error) { error.nativeDispatchPrevented = true; throw error; }
    assertUnstopped();
    this.options.replyContext?.prepare(id, requestId, context, "handoff");
    this.options.userJournal?.remember(id, requestId, originals, { epoch: this.state(id).historyEpoch, nativeThreadId: this.options.nativeThread?.(id) });
    const envelope = { type: "text", text: "<office_message_identity>" + JSON.stringify({ dispatchUID: requestId,
      messages: originals.map(({ uid, sourceKind, senderId }) => ({ uid, sourceKind, senderId })) }) + "</office_message_identity>" };
    return this.client.enqueue(id, [...input, envelope], requestId, context, assertUnstopped, runtimeDispatch);
  }
  async sendCore(id, text, requestId, attachments = [], options = {}) {
    const state = this.state(id);
    let counted = false;
    try {
      if (state.editCommit) {
        const error = new Error("An edit is being committed. Wait before sending.");
        if (options.agentSteer) error.nativeDispatchPrevented = true;
        throw error;
      }
      if (state.editUncertain && options.automaticRetry) return { status: "cancelled" };
      state.pendingSends++; counted = true;
      // Reconcile before a new native input, preserving the existing edit gate.
      if (state.editUncertain && !await this.reconcileEdit(id)) {
        const error = new Error("A previous rewind is still unconfirmed. No new input was sent; check the conversation before retrying.");
        if (options.agentSteer) error.nativeDispatchPrevented = true;
        throw error;
      }
      return await this.sendInput(id, text, requestId, attachments, options);
    } finally { if (counted) state.pendingSends--; }
  }
  async prepareInput(id, text, attachments, references) {
    const prepared = this.options.composer ? await this.options.composer.prepare(id, text, references) : { text, items: [] };
    return [...await messageInput(prepared.text, attachments, id), ...prepared.items];
  }
  async sendInput(id, text, requestId, attachments = [], { resumeInterrupted = false, onlyIfIdle = false, automaticRetry = null, references = [], replyContext = null, usage = null, editTransaction = null, userSend = null, journalPayload = null, preparedInput = null, originalInputs = null, continuation = false, dispatchGuard = null, runtimeDispatch = null, bufferContinuation = false, maintenanceContinuation = false, agentSteer = false } = {}) {
    this.requireReady();
    const assertDispatch = () => {
      try {
        dispatchGuard?.();
        runtimeDispatch?.dispatchGuard?.();
      } catch (error) { error.nativeDispatchPrevented = true; throw error; }
    };
    const userBoundary = userSend ? { epoch: this.state(id).historyEpoch, generation: this.generation(), stop: this.state(id).inputStopVersion || 0 } : null;
    if (editTransaction && this.state(id).editCommit !== editTransaction) throw new Error("This edit transaction is no longer current");
    const usageEntry = usage ? { ...usage, entryAt: Date.now(), entryId: requestId } : null;
    if (!automaticRetry && !onlyIfIdle && !agentSteer) this.cancelRetry(id);
    let input;
    try { input = preparedInput || await this.prepareInput(id, text, attachments, references); }
    catch (error) { if (agentSteer) error.nativeDispatchPrevented = true; throw error; }
    if (typeof requestId !== "string" || requestId.length > 100 || !requestId) throw new Error("缺少发送请求 ID");
    assertDispatch();
    // Buffered continuation accepts repeated messages. Keep the shared cache
    // for its normal consumers (including Edit), but never read it to dedupe this path.
    const prior = bufferContinuation ? null : this.sends.get(requestId);
    if (prior) {
      if (userSend) throw Object.assign(new Error('Send request ID already belongs to another dispatch'), { code: 'USER_SEND_CONFLICT' });
      if (prior.id !== id || prior.resumeInterrupted !== resumeInterrupted || prior.hash !== crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex")) throw new Error("发送请求 ID 冲突");
      if (!prior.result) throw new Error("这次发送已提交，结果需核对，未重复发送");
      return prior.result;
    }
    if (userSend && this.options.userJournal) {
      const saved = this.options.userJournal.admit(id, requestId, journalPayload, { epoch: this.state(id).historyEpoch, nativeThreadId: this.options.nativeThread?.(id), acknowledgeUnconfirmed: userSend.acknowledgeUnconfirmed === true, recoveryOf: userSend.recoveryOf });
      if (!saved.created && !(userSend.queuedFor && saved.row.queuedFor === userSend.queuedFor && saved.row.state === 'saved' && !saved.row.dispatchedAt && !this.options.userJournal.needsReview(saved.row))) return this.options.userJournal.receipt(saved.row);
    }
    const entry = { id, clientId: requestId, resumeInterrupted, hash: crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex") };
    this.sends.set(requestId, entry);
    if (this.sends.size > 128) this.sends.delete(this.sends.keys().next().value);
    if (!automaticRetry && !onlyIfIdle && !maintenanceContinuation && !agentSteer) this.saveRecovery(id, { attempts: 0, stopped: false });
    let refreshed;
    try {
      refreshed = await this.attach(id);
      // Live lifecycle notifications keep ordinary sends current. Exceptional
      // dispatches still verify native state; uncertain outcomes require a read.
      if (!this.state(id).startDispatch && (!this.state(id).turnStateKnown || (!refreshed && (automaticRetry || onlyIfIdle || resumeInterrupted)))) await this.refreshTurn(id);
    } catch (error) {
      if (agentSteer) { this.sends.delete(requestId); error.nativeDispatchPrevented = true; }
      throw error;
    }
    let active = this.state(id).activeTurnId;
    if (automaticRetry) {
      const allowed = !this.options.canRetry || await this.options.canRetry(id);
      const state = this.state(id);
      if (this.closed || !allowed || state.recovery.stopped || state.retry !== automaticRetry || active || state.activeTurnId) return { status: "cancelled" };
      if (state.lastTurnId !== automaticRetry.turnId || !["failed", "interrupted"].includes(state.turnStatus)) {
        this.cancelRetry(id);
        this.scheduleRetry(id, { id: state.lastTurnId, status: state.turnStatus });
        return { status: "cancelled" };
      }
    }
    if (onlyIfIdle && active) { this.sends.delete(requestId); return { status: "busy" }; }
    if (resumeInterrupted && (active || this.state(id).turnStatus !== "interrupted")) throw new Error("This task is no longer interrupted. Refresh the conversation before continuing.");
    // The desktop uses this identity to display external steering as a user
    // message. Reuse the send ID so duplicate requests keep the same identity.
    // Only the final start decision is reserved. Stop remains independent.
    const dispatch = this.state(id);
    while (dispatch.startDispatch && !dispatch.activeTurnId) {
      if (onlyIfIdle) { this.sends.delete(requestId); return { status: "busy" }; }
      await dispatch.startDispatch;
      if (!dispatch.startDispatch && !dispatch.turnStateKnown) await this.refreshTurn(id);
    }
    active = this.state(id).activeTurnId;
    if (onlyIfIdle && (active || dispatch.pendingSends > 1 || (dispatch.editCommit && dispatch.editCommit !== editTransaction) || dispatch.editUncertain ||
        (!editTransaction && (dispatch.retry || dispatch.recovery.stopped || this.options.idleDispatchAllowed?.(id) === false)))) {
      this.sends.delete(requestId); return { status: "busy" };
    }
    // Explicit edited input owns this thread's reservation. The stop flag and
    // idle-dispatch policy suppress background work, not its own user commit.
    // Clear recovery only after the final idle check, before native can finish.
    if (editTransaction) this.saveRecovery(id, { attempts: 0, stopped: false });
    if (userSend?.recoveryOf && this.options.userJournal.get(id, userSend.recoveryOf)?.state === 'confirmed') return this.options.userJournal.skipRecovery(id, requestId, userSend.recoveryOf);
    if (userSend?.recoveryOf && (active || !dispatch.turnStateKnown || dispatch.pendingSends > 1 || dispatch.editCommit || dispatch.editUncertain)) throw new Error('Execution changed before recovery dispatch. Input remains saved; inspect it before resending.');
    const assertUserBoundary = () => {
      if (userBoundary && (this.closed || userBoundary.epoch !== dispatch.historyEpoch || userBoundary.generation !== this.generation() || userBoundary.stop !== (dispatch.inputStopVersion || 0) || this.options.userJournal.unavailable || this.options.userJournal.get(id, requestId)?.state === 'unknown' || (!userSend.recoveryOf && !userSend.acknowledgeUnconfirmed && this.options.userJournal.reviewPending(id, requestId).length))) throw new Error('Delivery state changed before dispatch. Input remains saved; review it before sending.');
    };
    try { assertDispatch(); } catch (error) { if (agentSteer) this.sends.delete(requestId); throw error; }
    assertUserBoundary();
    const continuationStop = maintenanceContinuation ? (dispatch.inputStopVersion || 0) : null;
    const submittedAt = Date.now();
    const originals = userSend ? [{ uid: requestId, sourceKind: "human", origin: "user", payload: journalPayload }]: originalInputs;
    if (originals?.length && this.options.userJournal) {
      this.options.userJournal.remember(id, requestId, originals, { epoch: dispatch.historyEpoch, nativeThreadId: this.options.nativeThread?.(id) });
    } else if (this.options.userJournal) {
      this.options.userJournal.gap(id, requestId, { epoch: dispatch.historyEpoch, nativeThreadId: this.options.nativeThread?.(id) });
    }
    // Keep native clientUserMessageId unchanged. The model also needs the original
    // identities as text: native user role includes human, agent and control input.
    const dispatchInput = originals?.length ? [...input, { type: "text", text: "<office_message_identity>" + JSON.stringify({ dispatchUID: requestId,
      messages: originals.map(({ uid, sourceKind, senderId }) => ({ uid, sourceKind, ...(senderId ? { senderId } : {}) })) }) + "</office_message_identity>" }] : input;
    this.options.replyContext?.prepare(id, requestId, replyContext || ((continuation || automaticRetry || resumeInterrupted) ? this.options.replyContext.current(id) : null), (continuation || automaticRetry || resumeInterrupted) ? "continue" : (replyContext || agentSteer) ? "handoff" : "user");
    const queueActive = Boolean(active && this.queueMode(id) === "queue" && !onlyIfIdle && !automaticRetry && !resumeInterrupted && !editTransaction && !maintenanceContinuation && !agentSteer);
    if (queueActive) {
      let queuedResult;
      if (typeof this.client.enqueue === "function") {
        let queuedDispatched = false;
        const onDispatch = () => {
          if (!queuedDispatched) {
            queuedDispatched = true;
            if (userSend) this.options.userJournal?.dispatch(id, requestId, null, this.options.nativeThread?.(id));
            entry.dispatched = true;
          }
          runtimeDispatch?.onDispatch?.();
        };
        try {
          queuedResult = await this.client.enqueue(id, dispatchInput, requestId, replyContext, () => {
            assertDispatch();
            assertUserBoundary();
          }, { ...runtimeDispatch, onDispatch, ...(usageEntry ? { usage: usageEntry } : {}) });
        } catch (error) {
          if (error.nativeDispatchPrevented && !queuedDispatched) {
            entry.dispatched = false;
            if (userSend?.queuedFor) this.options.userJournal.update(id, requestId, { state: "saved", dispatchedAt: null, turnId: null });
          }
          throw error;
        }
      } else {
        if (userSend) this.options.userJournal?.dispatch(id, requestId, null, this.options.nativeThread?.(id));
        entry.dispatched = true;
        const raw = await this.client.call("thread/queue/add", { threadId: id, clientUserMessageId: requestId, input: dispatchInput });
        const queueId = raw?.queuedSubmission?.id;
        if (!queueId || raw.queuedSubmission.clientUserMessageId !== requestId) throw new Error("Native queue receipt did not match this original input");
        queuedResult = { status: "queued", queueId, ...(this.options.nativeThread?.(id) ? { nativeThreadId: this.options.nativeThread(id) } : {}) };
      }
      this.state(id).version++;
      return entry.result = {
        status: "queued",
        journalId: requestId,
        ...(queuedResult.queueId ? { queueId: queuedResult.queueId } : {}),
        ...(queuedResult.nativeThreadId ? { nativeThreadId: queuedResult.nativeThreadId } : {}),
      };
    }
    const current = this.state(id);
    const boundary = agentSteer && active ? {
      epoch: current.historyEpoch, generation: this.generation(), conversation: this.options.conversationVersion?.(id),
    } : null;
    let previousTurnId, result, releaseStart;
    if (automaticRetry) current.autoStarting = automaticRetry;
    try {
      // Only this explicit native rejection proves that the original was never accepted.
      // Reuse the prepared input and receipt identity for one fresh routing decision.
      for (let attempt = 0; ; attempt++) {
        previousTurnId = current.lastTurnId;
        if (!active) dispatch.startDispatch = new Promise(resolve => { releaseStart = resolve; });
        current.turnVersion++; current.turnStateKnown = false;
        if (userSend) this.options.userJournal?.dispatch(id, requestId, active, this.options.nativeThread?.(id));
        entry.dispatched = true;
        const metadata = automaticRetry || resumeInterrupted ? { trigger: automaticRetry ? "automaticRetry" : "continue", inheritTurnId: automaticRetry?.turnId || previousTurnId, entryId: requestId, entryAt: submittedAt } : usageEntry;
        const params = { threadId: id, input: dispatchInput, clientUserMessageId: requestId, ...(active ? { expectedTurnId: active } : this.options.settings?.overrides(id) || {}) };
        // The third argument belongs only to the local Office store. It is never
        // a native RPC parameter (or native client's timeout argument).
        try {
          result = await this.client.call(active ? "turn/steer" : "turn/start", params, ...(runtimeDispatch ? [metadata || null, dispatchGuard, runtimeDispatch] : this.options.usageMetadata ? (dispatchGuard ? [metadata || null, dispatchGuard] : metadata ? [metadata] : []) : []));
          break;
        } catch (error) {
          if (!boundary || !active || error.code !== -32600 || error.message !== "no active turn to steer") throw error;
          try {
            if (attempt) throw error;
            assertDispatch();
            await this.refreshTurn(id);
            assertDispatch();
            if (this.closed || this.states.get(id) !== current || current.historyEpoch !== boundary.epoch ||
                this.generation() !== boundary.generation || this.options.conversationVersion?.(id) !== boundary.conversation ||
                !current.turnStateKnown || current.startDispatch || current.activeTurnId === active) throw error;
            active = current.activeTurnId;
          } catch (blocked) {
            blocked.nativeDispatchPrevented = true;
            throw blocked;
          }
        }
      }
    } catch (error) {
      if (error.nativeDispatchPrevented) {
        entry.dispatched = false;
        if (agentSteer) this.sends.delete(requestId);
        if (userSend?.queuedFor) this.options.userJournal.update(id, requestId, { state: "saved", dispatchedAt: null, turnId: null });
      }
      current.turnStateKnown = false; throw error;
    } finally {
      if (releaseStart) { dispatch.turnVersion++; dispatch.startDispatch = null; releaseStart(); }
      if (current.autoStarting === automaticRetry) current.autoStarting = null;
    }
    const turnId = result.turn?.id || result.turnId;
    if (turnId && originals?.length) this.options.userJournal?.acknowledgeInput(id, requestId, turnId, this.options.nativeThread?.(id));
    const state = this.state(id);
    // Native completion can arrive before the start RPC resolves. Its terminal
    // state (and next retry timer) must win over the delayed start response.
    if (state.lastTurnId === previousTurnId || state.activeTurnId === turnId) {
      state.activeTurnStartedAt = Number.isFinite(result.turn?.startedAt) ? result.turn.startedAt * 1000
        : state.activeTurnId === turnId ? state.activeTurnStartedAt : active ? null : submittedAt;
      if (state.recovery.modelIssue?.turnId !== turnId) this.clearModelIssue(id);
      this.acceptNativeTurn(state, turnId);
      state.activeTurnId = turnId; state.turnStatus = "inProgress"; state.error = null;
      state.turnStateKnown = true; this.flushNativeRetry(state);
    }
    this.state(id).version++;
    // Stop can arrive after turn/start was sent but before its result. Interrupt
    // that exact returned turn rather than allowing the cancelled retry to run.
    if ((automaticRetry?.stopRequested && !automaticRetry.interruptRequested || maintenanceContinuation && continuationStop !== (state.inputStopVersion || 0)) && state.activeTurnId === turnId) {
      if (automaticRetry) automaticRetry.interruptRequested = true;
      state.turnStateKnown = false;
      await this.client.call("turn/interrupt", { threadId: id, turnId });
    }
    return entry.result = { status: active ? "steered" : "started", turnId };
  }
  refreshed(id, historyEpoch) {
    const before = this.state(id);
    this.cancelRetry(id); this.attaching.delete(id); this.states.delete(id);
    for (const [key, request] of this.requests) if (request.params?.threadId === id) this.requests.delete(key);
    const state = this.state(id);
    Object.assign(state, { historyEpoch, version: before.version + 1, turnVersion: before.turnVersion + 1,
      inputStopVersion: before.inputStopVersion || 0, turnStateKnown: true, settings: before.settings, cwd: before.cwd, predictionContext: before.predictionContext });
    this.options.changed?.(id);
  }
  resetHistory(id, targetTurnId) {
    const state = this.state(id);
    this.cancelRetry(id);
    const removedTurnId = targetTurnId || state.lastTurnId || state.edit?.turnId;
    if (removedTurnId) state.discardedTurns.add(removedTurnId);
    while (state.discardedTurns.size > 128) state.discardedTurns.delete(state.discardedTurns.values().next().value);
    this.options.userJournal?.rewind(id);
    state.historyEpoch = crypto.randomUUID(); state.items.clear(); state.turnVersion++;
    state.turnStateKnown = false; state.lastTurnId = null; state.activeTurnId = null; state.activeTurnStartedAt = null;
    state.turnStatus = null; state.error = null; state.tokenUsage = null; this.clearModelIssue(id);
    for (const [key, request] of this.requests) if (request.params.threadId === id) this.requests.delete(key);
    this.options.history?.reset(id, state.historyEpoch, removedTurnId);
    state.version++; this.options.changed?.(id);
  }
  async reconcileEdit(id) {
    const state = this.state(id), pending = state.editUncertain;
    if (!pending) return true;
    let cursor;
    for (let page = 0; page < 64; page++) {
      const result = await this.client.call("thread/turns/list", { threadId: id, limit: 100, itemsView: "notLoaded", sortDirection: "desc", ...(cursor ? { cursor } : {}) });
      if (state.editUncertain !== pending) return !state.editUncertain;
      if (result.data.some(turn => turn.id === pending.turnId)) return false;
      if (!result.nextCursor) {
        // Only a complete authoritative read proves the target is gone. A
        // different latest turn alone is insufficient (target may be older).
        state.editUncertain = null; state.edit = null;
        this.options.history?.reverted?.(id); this.resetHistory(id, pending.turnId);
        return true;
      }
      cursor = result.nextCursor;
    }
    return false;
  }
  async prepareEdit(id) {
    this.options.assertRefreshAvailable?.(id);
    this.requireReady();
    const state = this.state(id);
    if (state.editUncertain && !await this.reconcileEdit(id)) throw new Error("The previous rewind is not confirmed. Check the conversation before editing again.");
    if (state.editCommit || state.pendingSends || this.options.editBlocked?.(id)) throw new Error("Wait for pending input or the voice call to finish before editing.");
    await this.attach(id);
    const version = state.turnVersion;
    const input = await interruptedInput(this.client, id);
    if (version !== state.turnVersion || state.pendingSends) throw new Error("The conversation changed. Stop it and prepare the edit again.");
    for (const entry of this.sends.values()) if (entry.id === id && entry.dispatched && !entry.result && !input.clientIds.includes(entry.clientId)) throw new Error("A previous send is not confirmed. Check the conversation before editing.");
    this.saveRecovery(id, { stopped: true }); this.cancelRetry(id);
    const prepared = { ...input, token: crypto.randomUUID(), historyEpoch: state.historyEpoch };
    state.edit = prepared;
    return { token: prepared.token, turnId: input.turnId, text: input.text, inputCount: input.inputCount };
  }
  async commitEdit(id, { token, message, requestId }) {
    this.options.assertRefreshAvailable?.(id);
    this.requireReady();
    // Validate everything recoverable before the destructive RPC.
    await messageInput(message, [], id);
    if (typeof requestId !== "string" || !requestId || requestId.length > 100) throw new Error("An edit request ID is required");
    const state = this.state(id), prepared = state.edit;
    if (this.sends.has(requestId)) throw new Error("A fresh send identity is required for the edited turn");
    if (!prepared || prepared.token !== token) throw new Error("This edit has expired. Prepare it again.");
    if (state.editCommit || state.editUncertain || state.pendingSends || this.options.editBlocked?.(id)) throw new Error("Pending input or an unresolved edit prevents resending. Check the conversation.");
    const editTransaction = { requestId };
    state.editCommit = editTransaction;
    this.saveRecovery(id, { stopped: true }); this.cancelRetry(id);
    try {
      const version = state.turnVersion;
      const current = await interruptedInput(this.client, id);
      if (state.turnVersion !== version || state.historyEpoch !== prepared.historyEpoch || current.fingerprint !== prepared.fingerprint) throw new Error("The conversation changed. Nothing was rewound; prepare the edit again.");
      // Persist invalidation BEFORE dispatch, including crashes or an unknown
      // revert result. Re-reading unchanged history after refusal is harmless.
      this.resetHistory(id, prepared.turnId);
      const observedReverts = state.revertCount || 0;
      try { await this.client.call("thread/revert", { threadId: id, beforeTurnId: prepared.turnId }); }
      catch (error) {
        if (typeof error.code === "number") {
          state.discardedTurns.delete(prepared.turnId);
          this.options.history?.refused?.(id, prepared.turnId);
          await this.refreshTurn(id).catch(() => {});
          return { status: "revert_failed", message: `History was not rewound: ${error.message}` };
        }
        state.editUncertain = (state.revertCount || 0) > observedReverts ? null : { turnId: prepared.turnId };
        // Reconcile by native event or a complete read, never by resubmitting.
        const targetDeleted = !state.editUncertain || await this.reconcileEdit(id).catch(() => false);
        return { status: "revert_unknown", message: targetDeleted
          ? "History was rewound, but the revert receipt was lost. Edited text was not sent. Check the conversation before sending again."
          : "The rewind outcome is unknown. Edited text was not sent. Check the conversation before sending again." };
      }
      state.edit = null;
      this.options.history?.reverted?.(id);
      this.resetHistory(id, prepared.turnId);
      try {
        const result = await this.sendInput(id, message, requestId, [], { onlyIfIdle: true, editTransaction, usage: { purpose: "chat_work", trigger: "edit" } });
        if (result.status === "busy") return { status: "send_failed", message: "History was rewound; edited text was not sent because another turn or input became active. Keep this text and check the conversation before sending again." };
        return { ...result, status: "edited", historyEpoch: state.historyEpoch };
      } catch (error) {
        this.state(id).inputStopVersion = (this.state(id).inputStopVersion || 0) + 1;
      this.saveRecovery(id, { stopped: true }); this.cancelRetry(id);
        return { status: typeof error.code === "number" ? "send_failed" : "send_unknown", message: `History was rewound; ${typeof error.code === "number" ? "edited text was rejected" : "edited text delivery was not confirmed"}. Keep this text and check the conversation before sending again. ${error.message}` };
      }
    } finally {
      state.editCommit = false;
      this.scheduleRetry(id, { id: state.lastTurnId, status: state.turnStatus });
    }
  }
  async stop(id, expectedTurnId) {
    this.options.cancelRefresh?.(id);
    this.requireReady();
    if (this.state(id).editCommit) throw new Error("Wait for the edit to finish before stopping.");
    // Task controls carry the observed turn: a late click cannot stop newer work.
    if (expectedTurnId !== undefined) {
      if (typeof expectedTurnId !== "string" || !expectedTurnId) throw new Error("Choose the current execution turn.");
      if (!await this.attach(id)) await this.refreshTurn(id);
      if (this.state(id).activeTurnId !== expectedTurnId) throw new Error("This execution changed. Refresh before stopping.");
      const retry = this.state(id).retry || this.state(id).autoStarting;
      if (retry) { retry.stopRequested = true; retry.interruptRequested = true; }
      this.state(id).inputStopVersion = (this.state(id).inputStopVersion || 0) + 1;
      this.saveRecovery(id, { stopped: true }); this.cancelRetry(id);
      this.state(id).turnStateKnown = false;
      await this.client.call("turn/interrupt", { threadId: id, turnId: expectedTurnId });
      return { status: "interruptRequested", turnId: expectedTurnId };
    }
    const retry = this.state(id).retry || this.state(id).autoStarting;
    if (retry) retry.stopRequested = true;
    this.state(id).inputStopVersion = (this.state(id).inputStopVersion || 0) + 1;
    this.saveRecovery(id, { stopped: true });
    this.cancelRetry(id); if (!await this.attach(id)) await this.refreshTurn(id);
    const turnId = this.state(id).activeTurnId;
    if (!turnId) return { status: "idle" };
    if (retry) retry.interruptRequested = true;
    this.state(id).turnStateKnown = false;
    await this.client.call("turn/interrupt", { threadId: id, turnId });
    return { status: "interruptRequested", turnId };
  }
  async compact(id) {
    this.options.assertRefreshAvailable?.(id);
    this.requireReady();
    if (this.state(id).editCommit || this.state(id).editUncertain) throw new Error("Finish or reconcile the edit before compacting."); if (!await this.attach(id)) await this.refreshTurn(id);
    if (this.state(id).activeTurnId) throw new Error("Wait for the current task to finish before compacting");
    this.cancelRetry(id);
    this.state(id).turnStateKnown = false;
    await this.client.call("thread/compact/start", { threadId: id });
    return { status: "compactionRequested" };
  }
  reply(id, requestId, decision) {
    this.requireReady();
    const request = [...this.requests.values()].find(entry => entry.approvalId && entry.approvalId === requestId);
    if (!request || request.params.threadId !== id) throw new Error("审批已结束或不属于此会话");
    if (!request.supported || !["accept", "decline", "cancel"].includes(decision)) throw new Error("This approval is unsupported here; stop the task to cancel");
    if (Buffer.byteLength(JSON.stringify(request.params)) > 8000) throw new Error("Approval request is too large; stop the task to cancel");
    if (request.method === "item/fileChange/requestApproval") {
      const item = this.state(id).items.get(`${request.params.turnId}:${request.params.itemId}`);
      if (!item?.details || item.incompleteDetails) throw new Error("File changes cannot be fully displayed; stop the task to cancel");
    }
    if (request.params.availableDecisions && !request.params.availableDecisions.includes(decision)) throw new Error("后台未提供这个审批选项");
    if (request.submitted) throw new Error("审批答复已提交，等待原后台确认");
    this.client.respond(request.wireId, request.method === "item/permissions/requestApproval" ? { permissions: decision === "accept" ? request.params.permissions : {}, scope: "turn" } : { decision }); request.submitted = true;
    this.state(id).version++;
    return { status: "submitted" };
  }
}
module.exports = { CodexSessionControls };
