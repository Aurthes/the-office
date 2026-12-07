"use strict";

const runtimeLabels = new Map([["codex", "Codex"], ["antigravity", "Antigravity"]]);

function unavailable(action) {
  return Object.assign(new Error(`${action} is unavailable for this conversation`), { code: "RUNTIME_FEATURE_UNAVAILABLE" });
}

function selectedOfficeBackend(value = "codex") {
  if (!runtimeLabels.has(value)) throw new Error("Set CLAW3D_OFFICE_RUNTIME to codex or antigravity");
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
  constructor(store, backend, active) {
    this.store = store;
    this.backend = selectedOfficeBackend(backend);
    this.active = active;
    this.inactive = new Map([...runtimeLabels.keys()].filter(id => id !== backend).map(id => [id, inactiveRuntime(id)]));
  }
  providerOf(id) { return sessionProvider(this.store.data.sessions.find(row => row.id === id)); }
  forId(id) {
    const provider = this.providerOf(id);
    return provider === this.backend ? this.active : this.inactive.get(provider) || inactiveRuntime(provider);
  }
  selected(id) {
    const adapter = this.forId(id);
    if (adapter !== this.active) throw unavailable((runtimeLabels.get(adapter.id) || "Its backend") + " (not selected on this Office server)");
    return adapter;
  }
  forCreation(provider) {
    if (provider != null && provider !== this.backend) throw unavailable("The requested backend (not selected on this Office server)");
    return { id: this.backend, templates: this.active.templates };
  }
  providers() {
    return this.ready() ? [{ id: this.backend, label: this.active.label || runtimeLabels.get(this.backend), templates: this.active.templates === true }] : [];
  }
  start() { return this.active.start(); }
  ready() { return this.active.ready(); }
  restore(stopping) { return this.active.restore?.(stopping); }
  handle(frame) { this.active.handle?.(frame); }
  close() { return this.active.close(); }
  admissionState(id) { return this.selected(id).admissionState(id); }
  capabilities(id) { return this.forId(id).capabilities(id); }
  canAuthenticateInput(id) { return this.selected(id).canAuthenticateInput(id); }
  requireInputAccount(id) { return this.selected(id).requireInputAccount(id); }
  state(id) { return this.forId(id).state(id); }
  sessionInfo(id) { return this.forId(id).sessionInfo(id); }
  attach(id) { return this.selected(id).attach(id); }
  snapshot(id, since) { return this.selected(id).snapshot(id, since); }
  history(id, page) { return this.selected(id).history(id, page); }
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
  synchronize(id) { return this.selected(id).synchronize(id); }
  send(id, ...args) { return this.selected(id).send(id, ...args); }
  enqueue(id, ...args) { return this.selected(id).enqueue(id, ...args); }
  receipt(id, requestId) { return this.forId(id).receipt?.(id, requestId) ?? null; }
  stop(id, turnId) { return this.selected(id).stop(id, turnId); }
  replyApproval(id, requestId, decision) { return this.selected(id).replyApproval(id, requestId, decision); }
}

module.exports = { OfficeSessionRuntime, selectedOfficeBackend, unavailable };
