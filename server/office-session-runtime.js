"use strict";

const { randomUUID } = require("node:crypto");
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
    this.enabled = new Set(store.data.runtimeSelection?.enabled ?? [this.backend]);
    this.enabled.add(this.backend);
    this.editing = new Set();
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
    return record?.adapter && !record.error && !record.closing ? record.adapter : inactiveRuntime(provider);
  }
  selected(id) {
    const adapter = this.forId(id);
    if (!adapter.ready()) throw unavailable(runtimeLabels.get(adapter.id) + " (not selected or still starting)");
    return adapter;
  }
  forCreation(provider = this.backend) {
    if (!this.ready(provider)) throw unavailable("The requested backend");
    return this.records.get(provider).adapter;
  }
  providers() {
    return [...this.enabled].filter(id => this.ready(id)).map(id => {
      const adapter = this.records.get(id).adapter;
      return { id, label: adapter.label || runtimeLabels.get(id), templates: adapter.templates === true };
    });
  }
  status() {
    const target = this.records.get(this.backend);
    const providers = [...runtimeLabels.keys()].map(id => {
      const record = this.records.get(id);
      return { id, enabled: this.enabled.has(id), ready: this.ready(id),
        ...(record ? { revision: record.revision } : {}), ...(record?.error ? { error: record.error } : {}) };
    });
    return { target: { id: this.backend, ready: this.ready() }, providers,
      draining: [...this.records.keys()].filter(id => !this.enabled.has(id)).map(id => ({ id })),
      ...(target?.error ? { error: target.error } : {}) };
  }
  changed() { this.options.changed?.(this.status()); }
  async start() {
    // The intent is marked sent durably before native I/O. Only preparing
    // proves no write could have happened before a crash.
    for (const row of this.store.data.sessions) {
      const intent = row.runtimeHandoff;
      if (intent?.state === "preparing" && intent.source) handoff.settle(this.store, row, intent, "prevented");
    }
    // A slow adapter cannot hold the Gateway closed after a sibling starts.
    // Even with no successful starts, expose status and retry.
    await Promise.any([...this.enabled].map(id => this.openTarget(id))).catch(() => {});
  }
  openTarget(id) {
    const record = { id, revision: randomUUID(), active: 0, pending: new Map(), started: false };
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
  select(provider) {
    return this.configure({ provider, enabled: true, makeDefault: true, retry: true });
  }
  configure({ provider, enabled, makeDefault, retry, targetRevision }) {
    if (targetRevision !== undefined) {
      const target = this.settingsTarget(provider);
      if (!target.ready || !targetRevision || target.revision !== targetRevision)
        throw Error("Backend unavailable or changed. Review again.");
    }
    if (!runtimeLabels.has(provider) || [enabled, makeDefault, retry].some(v => v !== undefined && typeof v !== "boolean"))
      throw unavailable("Invalid backend configuration");
    const next = new Set(this.enabled);
    if (enabled === false) next.delete(provider);
    if (enabled === true) next.add(provider);
    if (!next.size || (makeDefault || retry) && !next.has(provider)) throw unavailable("Enable a backend first");
    if (enabled === false && this.ready(provider) && ![...next].some(id => this.ready(id)))
      throw unavailable("Disabling the last ready backend");
    const chosen = makeDefault ? provider : next.has(this.backend) ? this.backend : [...next].find(id => this.ready(id));
    if (!chosen) throw unavailable("Choose another default backend first");
    const record = this.records.get(provider);
    const failed = record?.error || record?.started && !record.adapter.ready();
    const restart = next.has(provider) && (record?.closing || retry && failed);
    if (restart && (record.active || record.adapter?.queueOutstanding?.() || this.options.blockRetire?.(provider)))
      throw unavailable("Retry while there is outstanding work");
    this.options.selecting?.(provider);
    this.persistSelection(chosen, next);
    this.enabled = next;
    this.backend = this.store.defaultRuntimeProvider = chosen;
    if (record) record.drainReconciled = false;
    if (restart) {
      void this.retire(record).then(() => {
        if (!this.closed && this.enabled.has(provider) && !this.records.has(provider)) return this.openTarget(provider);
      }).catch(() => {});
    } else if (!record && next.has(provider)) void this.openTarget(provider).catch(() => {});
    this.changed();
    this.checkDrains();
    return this.status();
  }
  persistSelection(provider, enabled) {
    const previous = this.store.data.runtimeSelection;
    const selection = { provider, enabled: [...enabled] };
    this.store.data.runtimeSelection = selection;
    try { this.store.save({ durable: true }); }
    catch (error) {
      if (previous === undefined) delete this.store.data.runtimeSelection;
      else this.store.data.runtimeSelection = previous;
      throw error;
    }
  }
  ready(id = this.backend) {
    const record = this.records.get(id);
    return Boolean(this.enabled.has(id) && record?.started && !record.error && !record.closing && record.adapter.ready());
  }
  handle(id, frame) { this.records.get(id)?.adapter?.handle?.(frame); }
  exited(id) {
    const record = this.records.get(id);
    if (record && !record.closing) record.error = runtimeLabels.get(id) + " disconnected. An unconfirmed input was not resent.";
    this.changed(); this.checkDrains();
  }
  busy(adapter, id) {
    if (!adapter?.ready()) return false;
    const state = adapter.state(id);
    return Boolean(state.busy || state.retrying || state.approvalCount || state.waitingForInput || state.starting || state.activeTurnId || adapter.hasUnsettledExecution?.(id));
  }
  checkDrains() {
    if (this.checking || this.closed) return;
    this.checking = true;
    setImmediate(() => {
      this.checking = false;
      if (this.closed) return;
      for (const record of this.records.values()) {
        if (this.enabled.has(record.id) || record.closing || record.active || (!record.started && !record.error)) continue;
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
  inputProvider(id) { return this.store.get(id).inputProvider ?? this.providerOf(id); }
  revision(id) { return this.store.get(id).routeRevision ?? "0"; }
  supportsAccess(id, provider) {
    return provider === "codex" || this.store.get(id).settings?.accessMode !== ":read-only";
  }
  assertAccess(id, provider) {
    if (!this.supportsAccess(id, provider))
      throw Object.assign(new Error("The target cannot enforce this conversation's read-only access. Nothing was sent; keep your draft."), { nativeDispatchPrevented: true });
  }
  readyForInput(id, provider = this.providerOf(id)) {
    return this.ready(provider) && this.supportsAccess(id, provider) && !this.store.get(id).runtimeHandoff && !this.inflight.has(id);
  }
  assertIdle(id, updatingCodex = false, dispatchId) {
    const owner = this.forId(id);
    if (this.records.get(owner.id)?.pending.has(id) || owner.queueOutstanding?.(id) ||
        this.busy(owner, id) || this.options.unsettled?.(id, updatingCodex, dispatchId))
      throw Object.assign(new Error("Finish the current turn, approvals, voice call and queued inputs before switching. Nothing was sent."), { nativeDispatchPrevented: true });
  }
  assertCurrent(record) {
    if (!record || this.records.get(record.id) !== record || !this.ready(record.id))
      throw Object.assign(new Error("Backend unavailable. Nothing was sent; keep your draft."), { nativeDispatchPrevented: true });
  }
  assertProvider(provider, id, permit) {
    const record = this.records.get(provider);
    if (!record) throw unavailable(runtimeLabels.get(provider));
    this.assertCurrent(record);
    if (id && (this.providerOf(id) !== provider || this.store.get(id).runtimeHandoff && !permit))
      throw Object.assign(new Error("This backend handoff has not settled. Nothing was sent."), { nativeDispatchPrevented: true });
  }
  admissionState(id) {
    const adapter = this.forId(id);
    const state = adapter.ready() ? adapter.admissionState(id) : {};
    return { stop: this.stops.get(id) ?? state.stop ?? 0, generation: this.records.get(adapter.id), runtimeGeneration: state.generation };
  }
  capabilities(id, provider = this.providerOf(id)) {
    const owner = this.forId(id), source = owner.capabilities(id);
    const target = !this.ready(provider) ? inactiveCapabilities :
      provider === owner.id ? source : this.records.get(provider).adapter.capabilities(id);
    const allowed = !this.store.get(id).runtimeHandoff && this.supportsAccess(id, provider);
    return { ...source, send: allowed && Boolean(target.send), queue: allowed && Boolean(target.queue),
      queueWhenIdle: target.queueWhenIdle, schedules: this.ready(owner.id) && this.supportsAccess(id, owner.id) && Boolean(source.schedules ?? source.send),
      ...(owner.id !== provider || !this.ready(provider) ? { voice: false, dictation: false, claudeTools: false } : {}) };
  }
  canAuthenticateInput(id) { return this.readyForInput(id) ? this.forId(id).canAuthenticateInput(id) : false; }
  async requireInputAccount(id, provider = this.providerOf(id)) {
    const record = this.records.get(provider);
    this.assertCurrent(record);
    this.assertAccess(id, provider);
    await record.adapter.requireInputAccount(id);
    this.assertCurrent(record);
  }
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
    return { ...info, runtimeInactive: !owner.ready() && !this.ready(this.inputProvider(id)) };
  }
  attach(id) { const adapter = this.forId(id); return adapter.ready() ? adapter.attach(id) : undefined; }
  snapshot(id, since) {
    const adapter = this.forId(id);
    if (adapter.ready()) return adapter.snapshot(id, since);
    const row = this.store.get(id);
    return { connected: this.ready(this.inputProvider(id)), items: [], approvals: [], version: 0, historyEpoch: row.historyEpoch || "0",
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
  settingsTarget(provider = this.backend) {
    const record = this.records.get(provider), adapter = record?.adapter;
    return { provider, ready: Boolean(this.ready(provider) && (adapter.settingsReady?.() ?? true)), adapter, revision: record?.revision };
  }
  assertRoute(id, params, provider = this.inputProvider(id)) {
    const revision = this.revision(id);
    const record = this.records.get(provider);
    // Legacy clients may only address an untouched route on its original owner.
    const strict = revision !== "0" || provider !== this.providerOf(id);
    if ((strict || params.provider != null) && params.provider !== provider ||
        (strict || params.targetRevision != null) && params.targetRevision !== record?.revision ||
        (strict || params.routeRevision != null) && params.routeRevision !== revision)
      throw Object.assign(new Error("The session model changed. Reload before sending."), { nativeDispatchPrevented: true });
    this.assertCurrent(record);
  }
  userRoute(params) {
    const id = params.threadId, provider = this.inputProvider(id);
    this.assertRoute(id, params);
    if (this.editing.has(id))
      throw Object.assign(unavailable("Sending during a settings change"), { nativeDispatchPrevented: true });
    if (provider !== this.providerOf(id)) {
      this.assertIdle(id);
      if (params.refreshIntent) throw unavailable("Refresh during handoff");
      this.assertAccess(id, provider);
    }
    return { provider, revision: this.revision(id), record: this.records.get(provider) };
  }
  async updateSettings(params, target, checkTarget) {
    const { threadId: id, settings } = params;
    const row = this.store.get(id), provider = target.provider;
    const bound = this.providerOf(id) === provider;
    const switching = provider !== this.inputProvider(id);
    if (switching && !settings?.model) throw unavailable("Switching without an explicit model");
    if (this.editing.has(id)) throw unavailable("Concurrent settings update");
    const guard = () => {
      checkTarget();
      this.assertRoute(id, params, provider);
      if (row.runtimeHandoff || this.inflight.has(id)) throw unavailable("Settings during handoff");
      if (switching || !bound) {
        this.assertAccess(id, provider);
        this.assertIdle(id, this.editing.has(id) && provider === "codex");
      }
    };
    guard();
    this.editing.add(id);
    try {
      const result = await target.adapter.settingsUpdate(id, settings, guard, bound);
      guard();
      if (switching || params.routeRevision != null || row.routeRevision) {
        const previous = { inputProvider: row.inputProvider, routeRevision: row.routeRevision };
        if (bound) delete row.inputProvider;
        else row.inputProvider = provider;
        row.routeRevision = randomUUID();
        try { this.store.save({ durable: true }); }
        catch (error) { Object.assign(row, previous); throw error; }
      }
      return result;
    } finally { this.editing.delete(id); }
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
    const duplicate = this.options.userReceipt?.(id, requestId, message, attachments, options);
    if (duplicate) return duplicate;
    const { inputRoute, ...input } = options;
    return this.dispatch(id, requestId, [message, attachments, options.references], false, (adapter, details) =>
      adapter.send(id, message, requestId, attachments, { ...input, ...details, ...(details.runtimeHandoff ? { resumeInterrupted: false } : {}), dispatchGuard: () => {
        details.dispatchGuard(); options.dispatchGuard?.();
      } }), inputRoute);
  }
  enqueue(id, message, requestId, context, originals, guard, options = {}) {
    const provider = this.inputProvider(id);
    const route = { provider, revision: this.revision(id), record: this.records.get(provider) };
    return this.dispatch(id, requestId, [message, originals], true, (adapter, details) =>
      adapter.enqueue(id, message, requestId, context, originals, () => { details.dispatchGuard(); guard(); }, { ...details, ...(options?.steer ? { steer: true } : {}) }), route);
  }
  async dispatch(id, requestId, payload, inbox, invoke, route) {
    const row = this.store.get(id);
    const record = route ? route.record : this.records.get(this.providerOf(id));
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
    if (row.runtimeHandoff || prior) throw new Error("The previous backend handoff is unconfirmed. It was not resent.");
    const check = () => {
      this.assertCurrent(record);
      this.assertAccess(id, record.id);
      if (route && (route.provider !== this.inputProvider(id) || route.revision !== this.revision(id) || this.editing.has(id)) ||
          !route && record.id !== this.providerOf(id))
        throw Object.assign(unavailable("The previous input route"), { nativeDispatchPrevented: true });
    };
    check();
    const source = this.forId(id);
    const migrating = source.id !== record.id;
    // OfficeDelivery has already claimed this original as sending.
    const dispatchId = inbox ? requestId : undefined;
    if (migrating) this.assertIdle(id, false, dispatchId);
    record.active++;
    record.pending.set(id, (record.pending.get(id) || 0) + 1);
    const stopVersion = this.stops.get(id);
    let intent, wrote = false;
    const dispatchGuard = () => {
      check();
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
      source.refreshed?.(id, row.historyEpoch);
      this.options.committed?.(id, row.historyEpoch);
    };
    const run = async () => {
      let text;
      try {
        if (migrating) {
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
          this.assertIdle(id, false, dispatchId);
          intent = handoff.begin(this.store, row, record.id, requestId, fingerprint, text, old);
          this.options.prepare?.(record.id, id, row.historyEpoch);
        }
        const result = await invoke(record.adapter, { dispatchGuard, onDispatch, onAccepted, runtimeHandoff: migrating, handoffContext: text });
        if (intent && ["started", "steered", "accepted", "queued"].includes(result?.status)) onAccepted(result);
        return result;
      } catch (error) {
        if (migrating && !wrote && !row.runtimeHandoffReceipts?.some(entry => entry.requestId === requestId))
          error.nativeDispatchPrevented = true;
        throw error;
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
