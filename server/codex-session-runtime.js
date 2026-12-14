"use strict";
const { loadConversationHistoryPage, loadContinuousHistoryPage, PAGE_ENTRIES } = require("./codex-session-history");
const { QUEUE_MODES, normalizeQueueMode } = require("./codex-session-settings");

const capabilities = Object.freeze({ send: true, queue: true, stop: true, approvals: true, subagents: true, voice: true, dictation: true });
// Keep the Office ledger's stages distinct. An absent receipt is inconclusive,
// and the ledger keeps its existing no-replay rule.
const receipt = result => result && {
  status: result.status,
  ...(result.queueId ? { queueId: result.queueId } : {}),
  ...(result.turnId ? { turnId: result.turnId } : {}),
};

class CodexSessionRuntime {
  id = "codex";
  label = "Codex";
  templates = true;

  constructor({ native, store, controls, historyContext, account, publish, observeVoice, subagents, usage }) {
    Object.assign(this, { native, store, controls, historyContext, account, publish, observeVoice, subagents, usage });
    store.onQueuedInput = (threadId, requestId, result) => {
      void controls.queuedInputAccepted(threadId, requestId, result);
      publish({ type: "deliveryObserved", threadId, requestId, startsTurn: true, receipt: receipt(result) });
    };
    store.onTurnDispatch = value => {
      usage.bindTurn(value);
      const { agentId, turnId, previousTurnId, taskId, phaseId, activityId, handoffId, activityRole, mode, dispatchedAt } = value;
      const state = controls.state(agentId);
      const { lastTurnId, turnStatus } = state.lastTurnId === turnId ? state : store.get(agentId);
      publish({ type: "turnDispatched", binding: { agentId, turnId, previousTurnId, taskId, phaseId, activityId, handoffId, activityRole, mode, dispatchedAt }, lastTurn: { lastTurnId, turnStatus } });
    };
  }
  handle(frame) {
    this.usage.observeNative(frame, this.native.scopeGeneration);
    this.subagents.observe(frame);
    if (["thread/tokenUsage/updated", "turn/started", "turn/completed"].includes(frame.method)) this.usage.hint(frame.params?.threadId);
    const mapped = this.store.handle(frame);
    if (!mapped) return;
    this.observeVoice(mapped);
    this.controls.handle(mapped);
    const { threadId, turn } = mapped.params || {};
    if (threadId) this.publish({ type: "sessionChanged", threadId });
    if (mapped.method === "turn/completed") this.publish({ type: "turnEnded", threadId, turnId: turn?.id, status: turn?.status, error: turn?.error?.message });
    if (mapped.method === "thread/queue/changed") this.publish({ type: "deliveryChanged", threadId });
    if (mapped.id !== undefined || ["serverRequest/resolved", "turn/completed"].includes(mapped.method)) this.publish({ type: "rosterChanged" });
  }
  start() { return this.native.initialize(); }
  close() { return this.native.close(); }
  ready() { return this.native.ready; }
  admissionState(id) { return { stop: this.controls.state(id).inputStopVersion || 0, generation: this.native.scopeGeneration }; }
  capabilities() {
    return this.ready() ? capabilities : { send: false, queue: false, stop: false, approvals: false, voice: false, dictation: false };
  }
  canAuthenticateInput() { return this.account().then(status => status.loggedIn); }
  async requireInputAccount() {
    if (!await this.canAuthenticateInput()) throw new Error("Sign in to Codex for Office before sending");
  }
  async settingsChoices(id, isBound) {
    const row = this.store.get(id);
    const [choices, config] = await Promise.all([
      this.store.choices(id), this.native.call("config/read", { cwd: row.workspace }),
    ]);
    const effective = isBound ? this.store.currentNativeSettings().get(row.codexThreadId) : null;
    const access = { readOnly: ":read-only", workspaceWrite: ":workspace", dangerFullAccess: ":danger-full-access" };
    const policy = effective?.sandboxPolicy?.type;
    const approval = policy === "dangerFullAccess" ? "never" : "on-request";
    const defaultQueueMode = normalizeQueueMode(config?.config?.followUpQueueMode ?? config?.config?.follow_up_queue_mode) || "steer";
    this.store.defaultQueueMode = defaultQueueMode;
    const queueMode = normalizeQueueMode(row.settings?.queueMode) || defaultQueueMode;
    const model = this.store.modelSettings(row);
    return { ...choices, modelAvailable: choices.models.length > 0, accessAvailable: choices.accessModes.length > 0,
      queueModes: QUEUE_MODES.map(mode => ({ ...mode })), queueModeAvailable: true,
      current: { ...row.settings, ...(model.defaults ? model.current : {}), queueMode },
      modelOverride: model.modelOverride,
      effective: { fastMode: effective?.serviceTier === "priority", model: effective?.model ?? null, effort: effective?.effort ?? null,
        accessMode: effective ? (effective.approvalPolicy === approval && access[policy] || "custom") : null,
        queueMode },
      defaults: { model: config?.config?.model ?? choices.models.find(model => model.isDefault)?.id ?? null, ...model.defaults, accessMode: null, queueMode: defaultQueueMode } };
  }
  settingsUpdate(id, input, guard, isBound) {
    const live = isBound && (this.controls.attaching.get(id)?.ready || this.activeTurn(id) ||
      this.store.currentNativeSettings().has(this.store.get(id).codexThreadId) || this.store.nativeQueueOutstanding(id));
    return this.store.update(id, input, { guard, sync: Boolean(live), allowResume: false }).then(result => {
      this.controls?.saveSettings?.(id, {});
      return result;
    });
  }
  activeTurn(id) { return this.controls.state(id).activeTurnId; }
  state(id) {
    const state = this.controls.state(id);
    return {
      status: this.store.get(id).status, historyEpoch: state.historyEpoch, activeTurnId: state.activeTurnId, turnKnown: state.turnStateKnown,
      stopped: state.recovery.stopped, retrying: Boolean(state.retry), busy: this.store.isBusy(id), starting: this.store.starting.has(id),
      waitingForInput: Boolean(this.controls.approvalCount(id) || this.controls.questions(id).some(question => !question.submitted)),
    };
  }
  listSubagents(params) { return this.subagents.list(params); }
  subagentHistory(params) { return this.subagents.history(params); }
  sessionInfo() { return { statusSource: "Office Codex runtime", terminalAvailable: true }; }
  attach(id) { return this.controls.attach(id); }
  snapshot(id, since) {
    const snapshot = this.controls.snapshot(id, since);
    const row = this.store.get(id);
    const effective = this.store.currentNativeSettings().get(row.codexThreadId);
    const model = this.store.modelSettings(row);
    const settings = model.defaults ? { ...snapshot.settings, ...model.current, accessMode: row.settings.accessMode, queueMode: this.store.queueMode(id) } : snapshot.settings;
    return { ...snapshot, settings, settingsRevision: JSON.stringify([settings, model.defaults, model.modelOverride, row.settings?.queueMode ?? null, effective?.model, effective?.effort, effective?.serviceTier, effective?.approvalPolicy, effective?.sandboxPolicy?.type]) };
  }
  // A peer read must not attach, restore a turn, or reconcile the UI's delivery receipts.
  async progressMessages(row) {
    if (!row.codexThreadId) return [];
    const { data } = await this.native.call("thread/timeline/list", {
      threadId: row.codexThreadId, limit: PAGE_ENTRIES,
    });
    return data.filter(entry => entry.type === "item" && entry.item.type === "agentMessage")
      .map(({ item }) => ({ content: item.text, timestamp: item.completedAtMs ?? item.startedAtMs }));
  }
  history(id, { continuous, cursor, historyEpoch, conversationVersion } = {}) {
    const context = { ...this.historyContext, journalUnavailable: () => this.historyContext.journalUnavailable(id) };
    return continuous ? loadContinuousHistoryPage(context, id, cursor)
      : loadConversationHistoryPage(context, id, cursor, historyEpoch, conversationVersion);
  }
  async synchronize(id) { if (!this.ready()) throw new Error("Codex is unavailable"); await this.attach(id); await this.controls.refreshTurn(id); }
  send(id, message, requestId, attachments, options) {
    const { onDispatch, onAccepted, handoffContext, dispatchGuard, ...other } = options;
    return this.controls.send(id, message, requestId, attachments, { ...other,
      dispatchGuard: other.bufferContinuation || other.maintenanceContinuation ? dispatchGuard : null,
      runtimeDispatch: { onDispatch, onAccepted, handoffContext, dispatchGuard } });
  }
  queueOutstanding(id) { return this.store.nativeQueueOutstanding(id); }
  async reconcileDrain() {
    for (const row of this.store.data.sessions) {
      if (!this.store.nativeQueueOutstanding(row.id)) continue;
      // A context refresh can move the row while an older native conversation
      // still owns a queue receipt. Reconcile the captured owner, not the row's
      // current conversation, and keep entries with no exact turn identity.
      const bindings = new Set(Object.values(row.queuedInputs || {})
        .filter(queued => queued.turnId && queued.binding?.nativeThreadId)
        .map(queued => queued.binding.nativeThreadId));
      for (const binding of bindings) {
        const page = await this.native.call("thread/turns/list", {
          threadId: binding, limit: 100, itemsView: "notLoaded", sortDirection: "desc",
        });
        let changed = false;
        for (const turn of page.data) changed = this.store.settleQueuedTurn(row, turn.id, turn.status, binding) || changed;
        if (changed) this.store.save({ durable: true });
      }
    }
  }
  hasUnsettledExecution(id) {
    const state = this.controls.states.get(id);
    return Boolean(state?.startDispatch || state?.pendingSends || this.controls.approvalCount(id));
  }
  async enqueue(...args) { return receipt(await this.controls.enqueue(...args)); }
  async receipt(...args) { return receipt(await this.controls.queueReceipt(...args)); }
  stop(id, turnId) { return this.controls.stop(id, turnId); }
  replyApproval(id, requestId, decision) { return this.controls.reply(id, requestId, decision); }
  replyQuestions(id, promptId, answers) { return this.controls.replyQuestions(id, promptId, answers); }
  recover(id) { return this.controls.recover(id); }
  scheduleRecovery(id) {
    const state = this.controls.state(id);
    if (state.turnStateKnown && !state.activeTurnId) this.controls.scheduleRetry(id, { id: state.lastTurnId, status: state.turnStatus });
  }
  cancelRecovery(id) { this.controls.cancelRetry(id); }
  recoverAll() {
    for (const [id] of this.controls.states) this.scheduleRecovery(id);
  }
  async restore(stopping) {
    // The existing native binding and retry budget survive Gateway restart.
    const rows = this.store.list().filter(row => row.codexThreadId);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, rows.length) }, async () => {
      while (next < rows.length && !stopping()) {
        const row = rows[next++];
        try { await this.controls.recover(row.id); this.publish({ type: "sessionChanged", threadId: row.id }); }
        catch (error) { console.warn(`Could not restore Office session status ${row.id}: ${error.message}`); }
      }
    }));
  }
}

module.exports = { CodexSessionRuntime };
