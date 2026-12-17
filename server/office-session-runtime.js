"use strict";

const handoff = require("./office-runtime-handoff");
const { clipText } = require("./codex-session-items");
const { conversations, version: rowVersion, versionChanged } = require("./codex-conversations");

const runtimeLabels = new Map([["codex", "Codex"], ["antigravity", "Antigravity"], ["deepseek", "Claude Code · DeepSeek"]]);

function unavailable(action) {
  return Object.assign(new Error(`${action} is unavailable for this conversation`), { code: "RUNTIME_FEATURE_UNAVAILABLE" });
}

function selectedOfficeBackend(value = "codex") {
  if (!runtimeLabels.has(value)) throw new Error("Set CLAW3D_OFFICE_RUNTIME to codex, antigravity or deepseek");
  return value;
}

// Rows from before the selector were created by Codex. The deployment's
// selection is a default for *new* rows, never for a legacy conversation.
const sessionProvider = row => row?.runtimeProvider ?? "codex";

const inactiveCapabilities = Object.freeze({
  send: false, queue: false, stop: false, approvals: false, nativeConversationTools: false,
  subagents: false, schedules: false, voice: false, dictation: false,
});
const inactiveState = Object.freeze({
  status: "unknown", activeTurnId: null, turnKnown: false, stopped: true,
  busy: false, starting: false, waitingForInput: false,
});
function inactiveRuntime(id) {
  const label = runtimeLabels.get(id) || "Unknown backend";
  return {
    id, ready: () => false, state: () => inactiveState, capabilities: () => inactiveCapabilities,
    sessionInfo: () => ({ statusSource: label, runtimeLabel: label, runtimeInactive: true }),
  };
}

class OfficeSessionRuntime {
  constructor(store, backend, open, options = {}) {
    this.store = store;
    this.backend = selectedOfficeBackend(store.data.runtimeSelection?.provider ?? backend);
    this.switched = store.data.runtimeSelection?.handoffAllowed === true;
    store.defaultRuntimeProvider = this.backend;
    this.open = open;
    this.options = options;
    this.records = new Map();
    this.inflight = new Map();
    this.stops = new Map();
    this.checking = false;
  }
  providerOf(id) { return sessionProvider(this.store.get(id)); }
  target() { return this.records.get(this.backend)?.adapter; }
  get active() { return this.target(); }
  forId(id) {
    // Until a candidate is admitted, only dispatch and its controls see it.
    const provider = this.providerOf(id);
    const record = this.records.get(provider);
    return record?.adapter && !record.closing ? record.adapter : inactiveRuntime(provider);
  }
  selected(id) {
    const adapter = this.forId(id);
    if (!adapter.ready()) throw unavailable(runtimeLabels.get(adapter.id) + " (not selected or still starting)");
    return adapter;
  }
  forCreation(provider) {
    if (provider != null && provider !== this.backend) throw unavailable("The requested backend is not selected as the Office target");
    return { id: this.backend, templates: this.target()?.templates };
  }
  providers() {
    const adapter = this.target();
    return this.ready() ? [{ id: this.backend, label: adapter.label || runtimeLabels.get(this.backend), templates: adapter.templates === true }] : [];
  }
  status() {
    const target = this.records.get(this.backend);
    return { target: { id: this.backend, ready: this.ready() },
      draining: [...this.records.values()].filter(record => record.id !== this.backend).map(({ id }) => ({ id })),
      ...(target?.error ? { error: target.error } : {}) };
  }
  changed() { this.options.changed?.(this.status()); }
  async start() { await this.openTarget(this.backend); }
  openTarget(id) {
    const record = { id, active: 0, pending: new Map(), started: false };
    this.records.set(id, record);
    record.opening = Promise.resolve().then(() => {
      record.adapter = this.open(id);
      return record.adapter.start();
    }).then(() => {
      record.started = true;
      this.options.started?.(id, record.adapter);
    }).catch(error => {
      record.error = error.message;
      throw error;
    }).finally(() => {
      this.changed();
      this.checkDrains();
    });
    return record.opening;
  }
  select(id) {
    selectedOfficeBackend(id);
    const record = this.records.get(id);
    if (record?.error && record.adapter?.queueOutstanding?.())
      throw unavailable("The requested backend has unconfirmed queued input");
    this.options.selecting?.(id);
    this.persistSelection(id);
    if (id === this.backend && record && !record.error) return this.status();
    const previous = this.records.get(this.backend);
    this.switched ||= id !== this.backend;
    this.backend = id;
    this.store.defaultRuntimeProvider = id;
    if (previous) previous.drainReconciled = false;
    this.changed();
    // A draining process still owns its work. Selecting it again reuses that
    // process; closing/reopening it would interrupt the very work being drained.
    const opening = record && !record.error && !record.closing ? record.opening :
      record ? this.retire(record).then(() => this.openTarget(id)) : this.openTarget(id);
    void opening.catch(() => {});
    this.checkDrains();
    return this.status();
  }
  persistSelection(provider) {
    const previous = this.store.data.runtimeSelection;
    const selection = { provider, handoffAllowed: this.switched === true || provider !== this.backend };
    if (previous?.provider === provider && previous.handoffAllowed === selection.handoffAllowed) return;
    this.store.data.runtimeSelection = selection;
    try { this.store.save({ durable: true }); }
    catch (error) {
      if (previous === undefined) delete this.store.data.runtimeSelection;
      else this.store.data.runtimeSelection = previous;
      throw error;
    }
  }
  ready() { const record = this.records.get(this.backend); return Boolean(record?.started && !record.closing && record.adapter.ready()); }
  restore(stopping) { return this.target()?.restore?.(stopping); }
  handle(id, frame) { this.records.get(id)?.adapter?.handle?.(frame); }
  exited(id) {
    const record = this.records.get(id);
    if (record && !record.closing) record.error = runtimeLabels.get(id) + " disconnected. An unconfirmed input was not resent.";
    this.changed(); this.checkDrains();
  }
  busy(adapter, id) {
    if (!adapter?.ready()) return false;
    const state = adapter.state(id);
    return Boolean(state.busy || state.starting || state.activeTurnId || adapter.hasUnsettledExecution?.(id));
  }
  checkDrains() {
    if (this.checking || this.closed) return;
    this.checking = true;
    setImmediate(() => {
      this.checking = false;
      if (this.closed) return;
      for (const record of this.records.values()) {
        if (record.id === this.backend || record.closing || record.active || (!record.started && !record.error)) continue;
        if (!record.drainReconciled && record.adapter?.reconcileDrain) {
          record.drainReconciled = true;
          record.active++;
          void Promise.resolve().then(() => record.adapter.reconcileDrain()).catch(error => {
            this.options.drainError?.(record.id, error);
          }).finally(() => { record.active--; this.checkDrains(); });
          continue;
        }
        if (record.adapter?.queueOutstanding?.() || this.options.blockRetire?.(record.id)) continue;
        if (this.store.data.sessions.some(row => !row.archived && sessionProvider(row) === record.id && this.busy(record.adapter, row.id))) continue;
        void this.retire(record).catch(error => { record.error = error.message; this.changed(); });
      }
      this.changed();
    });
  }
  retire(record) {
    return record.closing ||= Promise.resolve().then(() => record.adapter?.close()).then(() => {
      if (this.records.get(record.id) === record) this.records.delete(record.id);
      this.options.retired?.(record.id, record.adapter);
      this.changed();
    });
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.records.values()].map(async record => {
      await record.opening?.catch(() => {});
      await this.retire(record);
    }));
  }
  readyForInput(id) {
    const row = this.store.get(id);
    if (!this.ready() || row.runtimeHandoff || this.inflight.has(id)) return false;
    const owner = this.forId(id);
    return owner.id === this.backend || (this.switched === true && !this.records.get(owner.id)?.pending.has(id) &&
      !owner.queueOutstanding?.(id) && !this.busy(owner, id) && !this.options.unsettled?.(id));
  }
  assertCurrent(record) {
    if (this.records.get(this.backend) !== record || !this.ready())
      throw Object.assign(new Error("Office is switching backends. Nothing was sent; keep your draft."), { nativeDispatchPrevented: true });
  }
  assertProvider(provider, id, permit) {
    const record = this.records.get(provider);
    if (!record) throw unavailable(runtimeLabels.get(provider));
    this.assertCurrent(record);
    if (id && this.store.get(id).runtimeHandoff && !permit)
      throw Object.assign(new Error("This backend handoff has not settled. Nothing was sent."), { nativeDispatchPrevented: true });
  }
  admissionState(id) {
    const adapter = this.forId(id);
    const state = adapter.ready() ? adapter.admissionState(id) : {};
    return { stop: this.stops.get(id) ?? state.stop ?? 0, generation: this.records.get(this.backend), runtimeGeneration: state.generation };
  }
  capabilities(id) {
    const owner = this.forId(id), source = owner.capabilities(id), target = (owner.id === this.backend || this.switched) && this.target()?.capabilities(id);
    return { ...source, send: Boolean(target?.send), queue: Boolean(target?.queue),
      queueWhenIdle: target?.queueWhenIdle, schedules: Boolean(target?.schedules ?? target?.send),
      ...(owner.id !== this.backend ? { voice: false, dictation: false, claudeTools: false } : {}) };
  }
  canAuthenticateInput(id) { return this.readyForInput(id) ? this.target().canAuthenticateInput(id) : false; }
  async requireInputAccount(id) { this.store.get(id); if (!this.ready()) throw unavailable("The target backend"); await this.target().requireInputAccount(id); }
  state(id) {
    const owner = this.forId(id), row = this.store.get(id);
    if (owner.ready()) return owner.state(id);
    const cold = this.options.coldState?.(owner.id, id, row);
    return { ...inactiveState, status: row.status === "running" ? "unknown" : row.status || "idle",
      historyEpoch: row.historyEpoch || "0", ...cold };
  }
  sessionInfo(id) {
    const owner = this.forId(id), info = owner.sessionInfo(id);
    // A saved cold conversation can send to the target, without reporting
    // its source adapter as available for native-only operations.
    return { ...info, runtimeInactive: !owner.ready() && !(this.switched && this.ready()) };
  }
  attach(id) { const adapter = this.forId(id); return adapter.ready() ? adapter.attach(id) : undefined; }
  snapshot(id, since) {
    const adapter = this.forId(id);
    if (adapter.ready()) return adapter.snapshot(id, since);
    const row = this.store.get(id);
    return { connected: Boolean(this.switched && this.ready()), items: [], approvals: [], version: 0, historyEpoch: row.historyEpoch || "0",
      stopped: Boolean(row.recovery?.stopped), activeTurnId: null, features: {} };
  }
  async readCold(binding, id, limit) {
    return this.options.readCold(sessionProvider(binding), binding, id, limit);
  }
  async progress(actorId, threadId) {
    this.store.get(actorId);
    const row = this.store.get(threadId), adapter = this.selected(threadId);
    const version = row.conversationVersion, epoch = row.historyEpoch;
    const messages = await adapter.progressMessages(row);
    if (this.store.get(threadId) !== row || this.forId(threadId) !== adapter ||
        row.conversationVersion !== version || row.historyEpoch !== epoch) {
      throw new Error("Conversation changed during the progress check.");
    }
    const updates = messages.filter(item => typeof item.content === "string" && item.content.trim())
      .slice(-3).map(item => ({
        ...clipText(item.content, 800),
        ...(Number.isFinite(item.timestamp) ? { timestamp: item.timestamp } : {}),
        ...(item.truncated ? { truncated: true } : {}),
      }));
    const state = adapter.state(threadId);
    return { threadId, name: row.name, status: state.retrying ? "running" : state.status, updates };
  }
  async history(id, page = {}) {
    const row = this.store.get(id), owner = this.forId(id);
    const archived = [...(row.runtimeHistory || []), ...(row.runtimeHandoff ? [row.runtimeHandoff.source] : [])];
    if (!owner.ready() && !this.switched && !archived.length) throw unavailable(runtimeLabels.get(owner.id) + " (not selected)");
    const rootEpoch = this.state(id).historyEpoch || "0", rootBinding = row.codexThreadId || row.agyBinding || row.runtimeProvider;
    const rootVersion = Number.isSafeInteger(row.conversationVersion) && row.conversationVersion >= 1 ? row.conversationVersion : 1;
    const cursor = page.cursor || "";
    if (!archived.length && owner.ready()) {
      const result = await owner.history(id, page);
      return page.continuous ? {
        ...result,
        runtimeIndex: 0,
        runtimeProvider: owner.id,
        runtimeLabel: runtimeLabels.get(owner.id) || owner.id,
      } : result;
    }
    let pageIndex = archived.length, inner = page.cursor, cursorVersion = null;
    if (cursor.startsWith("office-runtime:")) {
      try {
        const data = JSON.parse(Buffer.from(cursor.slice(15), "base64url"));
        if (data.id !== id || data.epoch !== rootEpoch || !Number.isSafeInteger(data.index) || data.index < 0 || data.index > archived.length
          || (data.version != null && (!Number.isSafeInteger(data.version) || data.version < 1))) throw new Error();
        pageIndex = data.index;
        inner = data.cursor;
        cursorVersion = data.version ?? null;
      } catch { throw versionChanged("Runtime history changed. Reload this view."); }
    }
    const token = (index, cursor = null, version = null) =>
      "office-runtime:" + Buffer.from(JSON.stringify({ id, epoch: rootEpoch, index, cursor, ...(version == null ? {} : { version }) })).toString("base64url");
    const assertRootUnchanged = () => {
      const latestVersion = Number.isSafeInteger(row.conversationVersion) && row.conversationVersion >= 1 ? row.conversationVersion : 1;
      if ((this.state(id).historyEpoch || "0") !== rootEpoch ||
          (row.codexThreadId || row.agyBinding || row.runtimeProvider) !== rootBinding ||
          latestVersion !== rootVersion)
        throw versionChanged("Runtime history changed. Reload this view.");
    };
    if (pageIndex === archived.length && owner.ready()) {
      const result = await owner.history(id, { ...page, cursor: inner ?? undefined });
      const nextCursor = result.nextCursor ? token(pageIndex, result.nextCursor)
        : (pageIndex && result.historyEnd !== "unavailable") ? token(pageIndex - 1) : null;
      assertRootUnchanged();
      return {
        ...result,
        historyEpoch: rootEpoch,
        nextCursor,
        runtimeIndex: pageIndex,
        runtimeProvider: owner.id,
        runtimeLabel: runtimeLabels.get(owner.id) || owner.id,
        historyEnd: nextCursor ? undefined : result.historyEnd || "start",
      };
    }
    const source = pageIndex === archived.length ? this.options.describe?.(row) ?? row : archived[pageIndex];
    const provider = sessionProvider(source);
    const providerLabel = runtimeLabels.get(provider) || provider;
    let versions;
    try {
      const list = conversations(source);
      versions = list.length ? list : [{ version: rowVersion(source), current: true }];
    } catch {
      return {
        threadId: id, messages: [], nextCursor: null, nextPageVersion: null,
        historyEpoch: rootEpoch, conversationVersion: rootVersion,
        runtimeIndex: pageIndex, runtimeProvider: provider, runtimeLabel: providerLabel,
        readOnly: true, historyEnd: "unavailable",
      };
    }
    const topVersion = versions.at(-1).version;
    const selectedVersion = cursorVersion ?? topVersion;
    const selectedPos = versions.findIndex(entry => entry.version === selectedVersion);
    if (selectedPos < 0) throw new Error("Invalid runtime history cursor");
    const isReadOnly = pageIndex < archived.length || selectedVersion < topVersion;
    let messages;
    try {
      messages = versions.length > 1
        ? await this.readCold(source, id, { conversationVersion: selectedVersion })
        : await this.readCold(source, id);
    } catch {
      return {
        threadId: id, messages: [], nextCursor: null, nextPageVersion: null,
        historyEpoch: rootEpoch, conversationVersion: pageIndex === archived.length ? topVersion : rootVersion,
        pageVersion: selectedVersion, runtimeIndex: pageIndex, runtimeProvider: provider, runtimeLabel: providerLabel,
        readOnly: true, historyEnd: "unavailable",
      };
    }
    const end = inner == null ? messages.length : Number(inner);
    if (!Number.isSafeInteger(end) || end < 0 || end > messages.length) throw new Error("Invalid runtime history cursor");
    const start = Math.max(0, end - 12);
    const innerNext = start ? String(start) : null;
    const prevVersion = selectedPos > 0 ? versions[selectedPos - 1].version : null;
    const nextCursor = innerNext ? token(pageIndex, innerNext, selectedVersion)
      : prevVersion != null ? token(pageIndex, null, prevVersion)
      : pageIndex > 0 ? token(pageIndex - 1)
      : null;
    const nextPageVersion = innerNext ? selectedVersion : prevVersion;
    assertRootUnchanged();
    return {
      threadId: id,
      messages: messages.slice(start, end).map(item => ({
        ...item,
        conversationVersion: selectedVersion,
        readOnly: isReadOnly,
      })),
      nextCursor,
      nextPageVersion,
      historyEpoch: rootEpoch,
      conversationVersion: pageIndex === archived.length ? topVersion : rootVersion,
      pageVersion: selectedVersion,
      runtimeIndex: pageIndex,
      runtimeProvider: provider,
      runtimeLabel: providerLabel,
      readOnly: isReadOnly,
      historyEnd: nextCursor ? undefined : "start",
    };
  }
  settingsTarget() {
    const adapter = this.active;
    return { provider: this.backend, ready: Boolean(adapter && this.ready() && (adapter.settingsReady?.() ?? true)), adapter };
  }
  listSubagents(params) {
    const adapter = this.selected(params.threadId);
    if (!adapter.listSubagents) throw unavailable("Subagents");
    return adapter.listSubagents(params);
  }
  subagentHistory(params) {
    const adapter = this.selected(params.threadId);
    if (!adapter.subagentHistory) throw unavailable("Subagent history");
    return adapter.subagentHistory(params);
  }
  synchronize(id) { const owner = this.forId(id); return owner.ready() ? owner.synchronize(id) : undefined; }
  send(id, message, requestId, attachments, options = {}) {
    if (options.resumeInterrupted && this.providerOf(id) !== this.backend && this.state(id).turnStatus !== "interrupted")
      throw unavailable("Continuing a previous execution that is not interrupted");
    const duplicate = this.options.userReceipt?.(id, requestId, message, attachments, options);
    if (duplicate) return duplicate;
    return this.dispatch(id, requestId, [message, attachments, options.references], false, (adapter, details) =>
      adapter.send(id, message, requestId, attachments, { ...options, ...details, ...(details.runtimeHandoff ? { resumeInterrupted: false } : {}), dispatchGuard: () => {
        details.dispatchGuard(); options.dispatchGuard?.();
      } }));
  }
  enqueue(id, message, requestId, context, originals, guard, options = {}) {
    return this.dispatch(id, requestId, [message, originals], true, (adapter, details) =>
      adapter.enqueue(id, message, requestId, context, originals, () => { details.dispatchGuard(); guard(); }, { ...details, ...(options?.steer ? { steer: true } : {}) }));
  }
  async dispatch(id, requestId, payload, inbox, invoke) {
    const row = this.store.get(id);
    const record = this.records.get(this.backend);
    const fingerprint = handoff.digest(payload);
    const receipt = row.runtimeHandoffReceipts?.find(entry => entry.requestId === requestId);
    if (receipt) {
      if (receipt.fingerprint !== fingerprint) throw new Error("Operation ID conflict");
      return { status: inbox ? "accepted" : "submitted", turnId: receipt.turnId };
    }
    const prior = this.inflight.get(id);
    if (prior && prior.requestId === requestId) {
      if (prior.fingerprint !== fingerprint) throw new Error("Operation ID conflict");
      return prior.promise;
    }
    this.assertCurrent(record);
    if (row.runtimeHandoff) throw new Error("The previous backend handoff is unconfirmed. It was not resent.");
    const source = this.forId(id);
    const migrating = source.id !== record.id;
    if (migrating && !this.switched) throw unavailable(runtimeLabels.get(source.id) + " (not selected)");
    if (migrating && !this.readyForInput(id)) throw Object.assign(new Error("This conversation is still finishing on its previous backend. Nothing was sent; keep your draft."), { nativeDispatchPrevented: true });
    record.active++;
    record.pending.set(id, (record.pending.get(id) || 0) + 1);
    const stopVersion = this.stops.get(id);
    let intent, wrote = false;
    const dispatchGuard = () => {
      this.assertCurrent(record);
      if (stopVersion !== this.stops.get(id)) throw Object.assign(new Error("Stop cancelled this input. Nothing was sent; keep your draft."), { nativeDispatchPrevented: true });
    };
    const onDispatch = () => {
      dispatchGuard();
      if (intent && !wrote) { intent.state = "sent"; this.store.save({ durable: true }); }
      wrote = true;
    };
    const onAccepted = result => {
      if (!intent || !result?.turnId && !result?.queueId) return;
      handoff.settle(this.store, row, intent, "accepted", result.turnId);
      intent = null;
      this.options.committed?.(id, row.historyEpoch);
    };
    const run = async () => {
      let text;
      if (migrating) {
        this.options.validateHandoff?.(row, record.id);
        const old = this.options.describe?.(row) ?? handoff.binding(row);
        // No provider process is opened to build the source packet.
        const messages = [];
        const versions = [...(row.runtimeHistory || []), old].reverse();
        for (let index = 0; index < versions.length; index++) {
          const version = versions[index];
          try {
            messages.unshift(await this.readCold(version, id, 24));
          } catch {
            // The current active binding (index === 0) must be verified; older
            // retired runtimeHistory entries only backfill up to 24 excerpt items.
            if (index === 0) throw handoff.unavailableContext();
            break;
          }
          if (messages.flat().filter(handoff.isExcerptMessage).length >= 24) break;
        }
        if (!inbox) {
          const existing = messages.flat().find(item => item.role === "user" && item.clientId === requestId);
          if (existing) {
            if (existing.delivery === "unknown") throw handoff.unavailableContext();
            if (existing.content !== payload[0] || JSON.stringify(existing.attachments || []) !== JSON.stringify(payload[1] || [])) throw new Error("Operation ID conflict");
            return { status: "submitted", turnId: existing.turnId };
          }
        }
        text = handoff.packet(messages);
        dispatchGuard();
        if (source.queueOutstanding?.(id) || this.busy(source, id) || this.options.unsettled?.(id)) throw Object.assign(unavailable("A handoff while the previous execution is unsettled"), { nativeDispatchPrevented: true });
        intent = handoff.begin(this.store, row, record.id, requestId, fingerprint, text, old);
        this.options.prepare?.(record.id, id, row.historyEpoch);
      }
      try {
        const result = await invoke(record.adapter, { dispatchGuard, onDispatch, onAccepted, runtimeHandoff: migrating, handoffContext: text });
        if (intent && ["started", "steered", "accepted", "queued"].includes(result?.status)) onAccepted(result);
        return result;
      } finally {
        if (intent) {
          handoff.settle(this.store, row, intent, wrote ? "unknown" : "prevented");
          if (!wrote) this.options.rollback?.(id, source.id, row.historyEpoch);
        }
      }
    };
    const promise = Promise.resolve().then(run).finally(() => {
      record.active--;
      if (record.pending.get(id) === 1) record.pending.delete(id);
      else record.pending.set(id, record.pending.get(id) - 1);
      if (this.inflight.get(id)?.promise === promise) this.inflight.delete(id);
      this.checkDrains();
    });
    if (migrating) this.inflight.set(id, { requestId, fingerprint, promise });
    return promise;
  }
  receipt(id, requestId, batch) { return this.forId(id).receipt?.(id, requestId, batch) ?? null; }
  stop(id, turnId) {
    this.store.get(id);
    this.stops.set(id, (this.stops.get(id) || 0) + 1);
    return this.selected(id).stop(id, turnId);
  }
  replyApproval(id, requestId, decision) { return this.selected(id).replyApproval(id, requestId, decision); }
  replyQuestions(id, promptId, answers) { return this.selected(id).replyQuestions(id, promptId, answers); }
}

module.exports = { OfficeSessionRuntime, selectedOfficeBackend, unavailable };
