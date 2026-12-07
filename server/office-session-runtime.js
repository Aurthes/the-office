"use strict";

function unavailable(action) {
  return Object.assign(new Error(`${action} is unavailable for this conversation`), { code: "RUNTIME_FEATURE_UNAVAILABLE" });
}

// Persisted Office session identity chooses an adapter for the lifetime of
// the session. Rows created before the registry use the default adapter.
class OfficeSessionRuntimes {
  constructor(store, primary, additional = []) {
    this.store = store;
    this.primary = primary;
    this.adapters = new Map([primary, ...additional].map(runtime => [runtime.id, runtime]));
  }
  forId(id) { return this.byProvider(this.store.data.sessions.find(row => row.id === id)?.runtimeProvider); }
  byProvider(provider) {
    const adapter = provider == null ? this.primary : this.adapters.get(provider);
    if (!adapter) throw unavailable("Selected runtime");
    return adapter;
  }
  providers() {
    return [...this.adapters.values()].filter(runtime => runtime.id && runtime.ready()).map(runtime => ({
      id: runtime.id, label: runtime.label, templates: runtime.templates === true,
    }));
  }
  forCreation(provider) {
    return provider == null ? (this.primary.ready() ? this.primary : [...this.adapters.values()].find(adapter => adapter.ready()) || this.primary)
      : this.byProvider(provider);
  }
  hasAlternative() { return [...this.adapters.values()].some(adapter => adapter !== this.primary && adapter.enabled?.()); }
  async start(onReady) {
    await Promise.any([...this.adapters.values()].filter(adapter => adapter.enabled?.() !== false).map(async adapter => {
      await adapter.start();
      onReady(adapter);
    })).catch(error => { throw new Error(error.errors.map(reason => reason.message).join("; ") || "No Office runtime is available"); });
  }
  ready() { return [...this.adapters.values()].some(adapter => adapter.ready()); }
  handle(frame) { this.primary.handle(frame); }
  async close() { await Promise.all([...this.adapters.values()].map(adapter => adapter.close())); }
  admissionState(id) { return this.forId(id).admissionState(id); }
  capabilities(id) { return this.forId(id).capabilities(id); }
  canAuthenticateInput(id) { return (id ? this.forId(id) : this.primary).canAuthenticateInput(id); }
  requireInputAccount(id) { return (id ? this.forId(id) : this.primary).requireInputAccount(id); }
  state(id) { return this.forId(id).state(id); }
  sessionInfo(id) { return this.forId(id).sessionInfo(id); }
  attach(id) { return this.forId(id).attach(id); }
  snapshot(id, since) { return this.forId(id).snapshot(id, since); }
  history(id, page) { return this.forId(id).history(id, page); }
  listSubagents(params) {
    const adapter = this.forId(params.threadId);
    if (!adapter.listSubagents) throw unavailable("Subagents");
    return adapter.listSubagents(params);
  }
  subagentHistory(params) {
    const adapter = this.forId(params.threadId);
    if (!adapter.subagentHistory) throw unavailable("Subagent history");
    return adapter.subagentHistory(params);
  }
  synchronize(id) { return this.forId(id).synchronize(id); }
  send(id, ...args) { return this.forId(id).send(id, ...args); }
  enqueue(id, ...args) { return this.forId(id).enqueue(id, ...args); }
  receipt(id, requestId) { return this.forId(id).receipt(id, requestId); }
  stop(id, turnId) { return this.forId(id).stop(id, turnId); }
  replyApproval(id, requestId, decision) { return this.forId(id).replyApproval(id, requestId, decision); }
}

module.exports = { OfficeSessionRuntimes, unavailable };
