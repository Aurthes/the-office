"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { AntigravityAcpClient } = require("./antigravity-acp-client");
const { unavailable } = require("./office-session-runtime");

const stopReasons = new Set(["end_turn", "cancelled", "max_tokens", "max_turn_requests", "refusal"]);
const features = Object.freeze({ dictation: false, dictationHTTP: false, voice: false,
  prediction: false, composer: false, chatReferences: false, attachments: false });

class AntigravitySessionRuntime {
  id = "antigravity";
  label = "Antigravity";
  templates = false;
  constructor({ command, directory, store, publish, mcpServers = [] }) {
    this.command = command;
    this.directory = path.join(directory, "antigravity");
    this.store = store;
    this.publish = publish;
    this.mcpServers = mcpServers;
    this.sessions = new Map();
    this.joined = new Map();
    this.byNative = new Map();
  }
  available() {
    if (!this.command || !path.isAbsolute(this.command)) return false;
    try { fs.accessSync(this.command, fs.constants.X_OK); return fs.statSync(this.command).isFile(); } catch { return false; }
  }
  data(row) {
    if (this.sessions.has(row.id)) return this.sessions.get(row.id);
    const file = path.join(this.directory, `${row.id}.json`);
    const stored = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    const items = stored.items || [], uncertain = items.some(item => item.status === "inProgress");
    const state = { file, nativeId: stored.nativeId, items, epoch: stored.epoch || crypto.randomUUID(),
      version: items.reduce((version, item) => Math.max(version, item.version || 0), 0) + 1,
      stopped: Boolean(stored.stopped || uncertain), stopVersion: 0, turn: null, approvals: new Map(),
      turnStatus: uncertain ? "failed" : stored.turnStatus,
      error: uncertain ? "Office restarted before the previous turn was confirmed. It was not resent." : stored.error };
    for (const item of items) if (item.status === "inProgress") item.status = "failed";
    this.sessions.set(row.id, state);
    return state;
  }
  save(state) {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const next = state.file + ".tmp";
    fs.writeFileSync(next, JSON.stringify({ nativeId: state.nativeId, epoch: state.epoch, items: state.items,
      turnStatus: state.turnStatus, error: state.error, stopped: state.stopped }), { mode: 0o600, flush: true });
    fs.renameSync(next, state.file);
  }
  update(row, state, roster = false) {
    state.version++;
    this.publish({ type: "sessionChanged", threadId: row.id });
    if (roster) this.publish({ type: "rosterChanged" });
  }
  ready() { return this.available(); }
  capabilities() {
    const enabled = this.ready();
    return { send: enabled, stop: enabled, queue: enabled, approvals: enabled,
      nativeConversationTools: false, queueWhenIdle: true, voice: false, dictation: false };
  }
  admissionState(id) { return { stop: this.data(this.store.get(id)).stopVersion, generation: this.wire }; }
  async requireInputAccount() { if (!this.ready()) throw unavailable("Antigravity on this host"); }
  async canAuthenticateInput() { return this.ready(); }
  activeTurn(id) { return this.sessions.get(id)?.turn?.id; }
  state(id) {
    const state = this.data(this.store.get(id));
    return { status: state.turn ? "running" : "idle", historyEpoch: state.epoch,
      activeTurnId: state.turn?.id ?? null, turnKnown: true, stopped: state.stopped,
      busy: Boolean(state.turn), starting: Boolean(state.turn && !state.turn.client),
      waitingForInput: Boolean(state.approvals.size) };
  }
  sessionInfo(id) {
    return { status: this.state(id).status, statusSource: this.label, runtimeLabel: this.label, terminalAvailable: false };
  }
  attach() {}
  synchronize() {}
  // Only the result of the live ACP request can acknowledge an inbox input.
  // A fresh ACP connection has no original-ID lookup.
  receipt() { return null; }

  async client() {
    if (!this.available()) throw unavailable("Antigravity on this host");
    if (this.connection) return this.connection;
    const client = new AntigravityAcpClient(this.command, (frame, source) => this.frame(frame, source), source => {
      if (this.wire !== source) return;
      this.wire = null; this.connection = null; this.joined.clear(); this.byNative.clear();
    });
    this.wire = client;
    this.connection = client.call("initialize", { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: "The Office", version: "1" } }).then(result => {
      if (result.protocolVersion !== 1) throw new Error("Unsupported Antigravity ACP protocol version");
      return { client, capabilities: result.agentCapabilities || {} };
    }).catch(error => { client.close(); throw error; });
    return this.connection;
  }
  async open(row, state) {
    const { client, capabilities } = await this.client();
    if (this.joined.get(row.id) === client) return client;
    const params = { cwd: row.workspace, mcpServers: this.mcpServers };
    if (state.nativeId) {
      if (!capabilities.sessionCapabilities?.resume) throw unavailable("resume");
      await client.call("session/resume", { ...params, sessionId: state.nativeId });
    } else {
      const result = await client.call("session/new", params);
      if (typeof result.sessionId !== "string" || !result.sessionId) throw new Error("Antigravity did not return a conversation ID");
      state.nativeId = result.sessionId;
      this.save(state);
    }
    this.joined.set(row.id, client);
    this.byNative.set(state.nativeId, row);
    return client;
  }
  history(id, p = {}) {
    const row = this.store.get(id);
    const state = this.data(row), size = 40;
    const end = p.cursor == null ? state.items.length : Number(p.cursor);
    if (!Number.isSafeInteger(end) || end < 0 || end > state.items.length || (p.historyEpoch && state.epoch !== p.historyEpoch)) throw new Error("Invalid Antigravity history cursor");
    let start = end, bytes = 0;
    while (start && end - start < size && bytes < 120_000) bytes += Buffer.byteLength(JSON.stringify(state.items[--start]));
    return { threadId: row.id, historyEpoch: state.epoch, messages: state.items.slice(start, end),
      nextCursor: start ? String(start) : null, historyEnd: start ? undefined : "start" };
  }
  snapshot(id, since) {
    const state = this.data(this.store.get(id));
    const changes = since > 0 ? state.items.filter(item => item.version > since).sort((a, b) => a.version - b.version) : state.items.slice(-4);
    const items = changes.slice(0, 6);
    const hasMore = changes.length > items.length;
    return { connected: this.ready(), version: hasMore ? items.at(-1).version : state.version, hasMore, historyEpoch: state.epoch,
      activeTurnId: state.turn?.id ?? null, activeTurnStartedAt: state.turn?.startedAt ?? null,
      turnStatus: state.turnStatus, error: state.error, stopped: state.stopped,
      items: items.map(item => ({ ...item })), approvals: [...state.approvals.values()].slice(0, 2).map(({ ui }) => ui),
      approvalCount: state.approvals.size, features };
  }
  send(id, message, requestId, attachments, options = {}) {
    if (attachments?.length || options.references?.length || options.beforeUserSend ||
      options.userSend?.sourcePurpose) throw unavailable("attachments, references, or special dispatch");
    return this.prompt(id, message, requestId, { onlyIfIdle: options.onlyIfIdle || options.resumeInterrupted });
  }
  enqueue(id, message, requestId, _context, _originalInputs, guard) {
    return this.prompt(id, message, requestId, { onlyIfIdle: true, guard, inbox: true });
  }
  prompt(id, message, requestId, { onlyIfIdle, guard, inbox } = {}) {
    if (!this.ready()) throw unavailable("Antigravity on this host");
    if (typeof message !== "string" || !message.trim() || Buffer.byteLength(message) > 16_000) {
      throw Object.assign(new Error("Enter message text of 1–16000 bytes."), { code: "INVALID_PARAMS" });
    }
    if (typeof requestId !== "string" || !requestId || requestId.length > 128) {
      throw Object.assign(new Error("An operation ID is required"), { code: "INVALID_PARAMS" });
    }
    const row = this.store.get(id), state = this.data(row);
    const prevented = message => Object.assign(new Error(message), { nativeDispatchPrevented: true });
    if (inbox && (state.turn || state.stopped)) throw prevented("Wait for the conversation to become eligible");
    if (onlyIfIdle && state.turn) return { status: "busy" };
    const prior = !inbox && state.items.find(item => item.role === "user" && item.clientId === requestId);
    if (prior) {
      if (prior.content !== message) throw Object.assign(new Error("Operation ID conflict"), { code: "USER_SEND_CONFLICT" });
      return { status: "submitted", turnId: prior.turnId };
    }
    if (state.approvals.size) throw unavailable("Steer while Antigravity is waiting for approval");
    if (state.turn?.stopped) throw unavailable("sending while Antigravity is stopping");
    const startedAt = Date.now(), previous = state.turn;
    const turn = previous || { id: crypto.randomUUID(), startedAt, client: null, stopped: false,
      pending: new Set(), sequence: 0, latest: null, chunks: new Map(), tools: new Map() };
    const input = { id: crypto.randomUUID(), turnId: turn.id, ...(!inbox ? { clientId: requestId } : {}),
      role: "user", content: message, timestamp: startedAt, status: "inProgress", version: state.version + 1 };
    const operation = { input, order: ++turn.sequence, inboxRequestId: inbox ? requestId : null };
    const before = { turn: state.turn, turnStatus: state.turnStatus, error: state.error, stopped: state.stopped };
    state.turn = turn; state.items.push(input); state.turnStatus = "inProgress"; state.error = null; state.stopped = false;
    try { this.save(state); }
    catch (error) {
      state.items.pop(); Object.assign(state, before);
      if (inbox) throw prevented(error.message);
      throw error;
    }
    turn.pending.add(operation);
    this.update(row, state, true);
    // Register the opening promise and each prompt before yielding to the wire.
    // A busy human input uses the same ACP session and the same Office turn.
    turn.opening ||= this.open(row, state);
    const result = this.run(row, state, turn, operation, guard);
    if (inbox) return result;
    void result.catch(() => {}); // Human send is accepted locally; outcome is streamed.
    return { status: "submitted", turnId: turn.id };
  }
  async run(row, state, turn, operation, guard) {
    let result, failure, written = false;
    try {
      turn.client = await turn.opening;
      if (turn.stopped) throw Object.assign(new Error("Stopped before submission"), { nativeDispatchPrevented: true });
      guard?.();
      written = true;
      const response = await turn.client.call("session/prompt",
        { sessionId: state.nativeId, prompt: [{ type: "text", text: operation.input.content }] }, 0);
      if (!stopReasons.has(response.stopReason)) throw new Error("Antigravity returned no recognized prompt outcome");
      result = response;
      // The projection uses Office's dispatch ID to replace the Inbox card
      // only after the corresponding live prompt result arrives.
      if (operation.inboxRequestId) operation.input.clientId = operation.inboxRequestId;
      if (!turn.latest || operation.order > turn.latest.order) turn.latest = { order: operation.order, reason: result.stopReason };
    } catch (error) {
      failure = error;
      if (!written) error.nativeDispatchPrevented = true;
      if (!turn.stopped) state.error = error.message;
      // Losing the wire leaves native execution unknown. Explicit human input
      // can resume it later; pending Agent originals are held in the Inbox.
      if (written && turn.client.failure) state.stopped = true;
      if (!written && guard) state.items.splice(state.items.indexOf(operation.input), 1);
    } finally {
      turn.pending.delete(operation);
      operation.input.status = result ? (result.stopReason === "cancelled" ? "interrupted" : "completed") : "failed";
      operation.input.version = ++state.version;
      if (turn.pending.size) {
        this.update(row, state, true);
      } else {
        this.finish(row, state, turn);
      }
    }
    if (failure) throw failure;
    // Return the Office turn ID after agy proves this request ran. No ACP
    // queue ID, original-message ID or reconnect receipt is invented.
    return { status: "accepted", turnId: turn.id };
  }
  finish(row, state, turn) {
    const reason = turn.latest?.reason;
    const status = reason === "cancelled" || (turn.stopped && !reason && !turn.client?.failure) ? "interrupted"
      : reason === "end_turn" && !turn.stopped && !turn.client?.failure ? "completed" : "failed";
    if (status === "failed") {
      state.stopped = true;
      state.error ||= turn.stopped ? "Antigravity did not confirm cancellation." : `Antigravity ended the turn: ${reason || "unknown result"}.`;
    }
    if (status === "interrupted") state.stopped = true;
    state.turnStatus = status;
    state.approvals.clear();
    for (const item of [...turn.chunks.values(), ...turn.tools.values()]) {
      if (item.status === "inProgress") item.status = status;
      item.version = ++state.version;
    }
    state.turn = null;
    try { this.save(state); }
    catch { state.stopped = true; state.error = "Antigravity result could not be saved. Check the conversation before retrying."; }
    this.update(row, state, true);
    this.publish({ type: "turnEnded", threadId: row.id, turnId: turn.id, status, error: state.error });
  }
  stop(id, turnId) {
    const row = this.store.get(id), state = this.data(row), turn = state.turn;
    if (turnId && turn?.id !== turnId) throw unavailable("Stop for a turn that is no longer running");
    if (turn?.stopped) return { status: "stopping" };
    state.stopped = true;
    state.stopVersion++;
    if (turn) turn.stopped = true;
    this.save(state);
    if (turn?.client && !turn.client.failure) {
      turn.client.notify("session/cancel", { sessionId: state.nativeId });
      for (const approval of state.approvals.values()) turn.client.answer(approval.id, { outcome: { outcome: "cancelled" } });
      state.approvals.clear();
    }
    this.update(row, state, true);
    return { status: turn ? "stopping" : "stopped" };
  }
  replyApproval(id, requestId, decision) {
    const row = this.store.get(id);
    const state = this.data(row), approval = state.approvals.get(requestId);
    if (!approval || !state.turn?.client || !approval.ui.decisions.includes(decision)) throw new Error("This approval or decision is no longer available");
    const selected = approval.options.find(o => o.kind === (decision === "accept" ? "allow_once" : "reject_once"));
    state.turn.client.answer(approval.id, { outcome: selected ?
      { outcome: "selected", optionId: selected.optionId } : { outcome: "cancelled" } });
    state.approvals.delete(requestId);
    if (!selected) return this.stop(id, state.turn.id);
    this.update(row, state, true);
    return { submitted: true };
  }
  frame(frame, source) {
    if (source !== this.wire || source.failure) return;
    const params = frame.params || {}, row = this.byNative.get(params.sessionId);
    const state = row && this.data(row), turn = state?.turn;
    if (frame.method === "session/request_permission" && frame.id !== undefined) {
      if (!turn || turn.stopped) return source.answer(frame.id, { outcome: { outcome: "cancelled" } });
      const requestId = crypto.randomUUID(), options = Array.isArray(params.options) ? params.options : [];
      const title = typeof params.toolCall?.title === "string" ? params.toolCall.title : "";
      const detail = JSON.stringify(params.toolCall?.rawInput ?? null);
      const subject = title.slice(0, 2000);
      const decisions = [options.some(o => o.kind === "reject_once") ? "decline" : "cancel"];
      if (subject && title.length <= 2000 && detail.length <= 4000 && options.some(o => o.kind === "allow_once")) decisions.unshift("accept");
      state.approvals.set(requestId, { id: frame.id, options, ui: { requestId, method: "runtime/toolPermission",
        params: { message: subject || "Antigravity did not identify this tool request." }, details: detail === "null" ? undefined : detail.slice(0, 4000), supported: true, decisions } });
      this.update(row, state, true); return;
    }
    if (frame.id !== undefined) { source.reject(frame.id); return; }
    if (!turn || frame.method !== "session/update") return;
    const update = params.update || {}, version = state.version + 1;
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
      const key = update.messageId || "response";
      let item = turn.chunks.get(key);
      if (!item) {
        item = { id: turn.id + "-msg-" + turn.chunks.size, turnId: turn.id, role: "assistant",
          content: "", status: "inProgress", timestamp: Date.now() };
        turn.chunks.set(key, item); state.items.push(item);
      }
      item.content = (item.content + update.content.text).slice(0, 32_000); item.version = version;
      this.update(row, state);
    } else if (["tool_call", "tool_call_update"].includes(update.sessionUpdate) && typeof update.toolCallId === "string") {
      let item = turn.tools.get(update.toolCallId);
      if (!item && update.sessionUpdate === "tool_call") {
        item = { id: turn.id + "-tool-" + turn.tools.size, turnId: turn.id, role: "tool", content: "",
          status: "inProgress", timestamp: Date.now() };
        turn.tools.set(update.toolCallId, item); state.items.push(item);
      }
      if (!item) return;
      if (typeof update.title === "string") item.content = update.title.slice(0, 1000);
      if (update.status === "completed" || update.status === "failed") item.status = update.status;
      item.version = version; this.update(row, state);
    }
  }
  async closeSession(row) {
    const state = this.sessions.get(row.id), client = this.joined.get(row.id);
    if (!state?.nativeId || !client || client.failure) return;
    await client.call("session/close", { sessionId: state.nativeId }).catch(() => {});
    this.joined.delete(row.id); this.byNative.delete(state.nativeId); this.sessions.delete(row.id);
  }
  close() { this.wire?.close(); }
}
module.exports = { AntigravitySessionRuntime };
