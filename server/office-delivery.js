"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { refreshIntent } = require("./codex-refresh-intent");
const { DeliveryReceipts, compactReceipt } = require("./office-delivery-receipts");

const hash = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
function sameTaskNotice(original, current) {
  return original.id === current.id && original.recipient === current.recipient &&
    original.taskId === current.taskId && original.phaseId === current.phaseId && original.handoffId === current.handoffId;
}
function urgency(input) {
  const value = input.urgency === undefined ? "normal" : input.urgency;
  if (!["normal", "urgent"].includes(value)) throw new Error("Choose normal or urgent delivery");
  if (value === "urgent" && (typeof input.urgentReason !== "string" || !input.urgentReason.trim() || input.urgentReason.length > 500)) throw new Error("Explain the action that must change now in urgentReason");
  return { urgency: value, ...(value === "urgent" ? { urgentReason: input.urgentReason.trim() } : {}) };
}

class OfficeDelivery {
  constructor({ directory, sources, update, send, receipt, onWorkTurn, stopping = () => false, changed = () => {} }) {
    Object.assign(this, { sources, update, send, receipt, onWorkTurn, stopping, changed });
    this.file = path.join(directory, "delivery-inbox.json");
    this.archive = new DeliveryReceipts(directory);
    this.data = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, "utf8")) : { version: 1, messages: {}, batches: {} };
    if (this.data.version !== 1) throw new Error("Unsupported Office delivery inbox");
    this.inflight = new Map();
    this.refreshPreparing = new Map();
    this.closed = false;
    // Sending never becomes pending merely because the process restarted.
    for (const batch of Object.values(this.data.batches)) if (batch.state === "sending") batch.state = "uncertain";
    for (const source of this.sources()) if (source.state === "sending" &&
        !Object.values(this.data.batches).some(batch => batch.members.some(member => member.id === source.id && member.handoffId === source.handoffId))) {
      this.update(source, "uncertain", "Recovered an unconfirmed pre-batch send; inspect the original conversation");
    }
    this.pruneOrphanedWaits();
    this.save();
  }
  pruneOrphanedWaits() {
    if (!Array.isArray(this.data.waits) || !this.data.waits.length) return;
    const live = new Set();
    for (const row of Object.values(this.data.messages || {})) {
      if (row && row.state !== "sent" && row.recipient && row.id) live.add(`${row.recipient}\0${row.id}`);
    }
    let sources = [];
    if (typeof this.sources === "function") {
      try {
        const result = this.sources();
        if (Array.isArray(result)) sources = result;
      } catch {
        return;
      }
    }
    for (const source of sources) {
      if (source && source.state !== "sent" && source.recipient && source.id) live.add(`${source.recipient}\0${source.id}`);
    }
    this.data.waits = this.data.waits.filter(wait => wait && live.has(`${wait.recipient}\0${wait.sourceUID}`));
  }
  save() {
    // Archive only after the positive native receipt AND every source update
    // have committed. Uncertain/sending and partial task-file updates stay live.
    const settled = Object.values(this.data.batches).filter(batch => batch.state === "sent" && batch.appliedState === "sent" && batch.result?.turnId);
    const messages = settled.flatMap(batch => batch.members.filter(member => !member.taskId)
      .map(member => this.data.messages[member.id]).filter(row => row?.state === "sent"));
    this.archive.put([...messages.map(row => ["message", compactReceipt(row)]), ...settled.map(row => ["batch", compactReceipt(row)]), ...settled.flatMap(batch => batch.members.filter(member => member.taskId).map(member => ["source", { id: member.id, recipient: batch.recipient, state: "sent", batchId: batch.id, result: batch.result }]))]);
    for (const row of messages) delete this.data.messages[row.id];
    for (const row of settled) delete this.data.batches[row.id];
    this.pruneOrphanedWaits();
    if (Buffer.byteLength(JSON.stringify(this.data)) > 8 * 1024 * 1024) throw new Error("Office delivery storage is full; message was not accepted");
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = this.file + ".tmp";
    fs.writeFileSync(temp, JSON.stringify(this.data), { mode: 0o600, flush: true });
    fs.renameSync(temp, this.file);
  }
  recordWait(recipient, sources, gate, reasons) {
    const waits = this.data.waits ||= [];
    let changed = false;
    for (const source of sources) {
      const previous = waits.find(row => row.recipient === recipient && row.sourceUID === source.id);
      if (previous?.gate === gate && JSON.stringify(previous.reasons) === JSON.stringify(reasons)) continue;
      if (previous) waits.splice(waits.indexOf(previous), 1);
      waits.push({ recipient, sourceUID: source.id, gate, reasons, time: Date.now() });
      changed = true;
    }
    if (changed) { this.data.waits = waits.slice(-100); this.save(); this.changed(recipient); }
  }
  waitFor(recipient, sourceUID) {
    return this.data.waits?.find(row => row.recipient === recipient && row.sourceUID === sourceUID);
  }
  receipts(actorId) {
    return this.records("batch", this.data.batches).filter(batch => batch.recipient === actorId ||
      batch.members.some(member => member.sender?.id === actorId)).slice(-100)
      .map(({ id, recipient, state, members, result, error }) => ({ batchId: id, recipient, status: state,
        deliveryIds: members.map(member => member.id), result, error }));
  }
  dismissUnconfirmed(batchIds, { recipient } = {}) {
    if (!Array.isArray(batchIds) || !batchIds.length || batchIds.length > 20 ||
        new Set(batchIds).size !== batchIds.length || batchIds.some(id => typeof id !== "string" || !/^delivery-[0-9a-f-]{36}$/.test(id))) {
      throw new Error("Specify exact delivery batch IDs");
    }
    const records = [], removed = [];
    const recipients = new Set();
    for (const id of batchIds) {
      const batch = this.data.batches[id];
      if (!batch) {
        const archived = this.archive.get("batch", id);
        if (archived?.state === "dismissed" && (!recipient || archived.recipient === recipient)) continue;
      }
      if (batch && recipient && batch.recipient !== recipient) {
        throw new Error("Delivery batch does not belong to this conversation");
      }
      if (!batch || batch.state !== "uncertain" || batch.appliedState !== "uncertain" || batch.result ||
          this.inflight.has(batch.recipient) || !batch.members.length) {
        throw new Error("Only fully recorded, unconfirmed deliveries without native acknowledgements can be dismissed");
      }
      for (const member of batch.members) {
        const row = this.data.messages[member.id];
        if (member.taskId || row?.state !== "uncertain" || row.batchId !== id ||
            row.hash !== member.hash || row.recipient !== batch.recipient) {
          throw new Error("An original no longer matches the unconfirmed delivery");
        }
        records.push(["message", compactReceipt({ ...row, state: "dismissed" })]);
        removed.push(["messages", row]);
      }
      records.push(["batch", compactReceipt({ ...batch, state: "dismissed", appliedState: "dismissed" })]);
      removed.push(["batches", batch]);
      recipients.add(batch.recipient);
    }
    if (records.length) {
      // Keep request IDs and the original unknown outcome as historical receipts.
      this.archive.put(records);
      for (const [kind, row] of removed) delete this.data[kind][row.id];
      try { this.save(); } catch (error) {
        for (const [kind, row] of removed) this.data[kind][row.id] = row;
        throw error;
      }
      for (const recipient of recipients) this.changed(recipient);
    }
    return { dismissedBatchIds: batchIds };
  }
  retireUncertainBatches(recipient) {
    const records = [], removed = [], retiredBatchIds = [], seenMessages = new Set();
    for (const batch of Object.values(this.data.batches)) {
      if (batch.recipient !== recipient || batch.state !== "uncertain") continue;
      for (const member of batch.members || []) {
        if (member.taskId || seenMessages.has(member.id)) continue;
        const row = this.data.messages[member.id];
        if (!row || row.recipient !== recipient || row.state !== "uncertain") continue;
        seenMessages.add(row.id);
        records.push(["message", compactReceipt({ ...row, state: "dismissed" })]);
        removed.push(["messages", row]);
      }
      records.push(["batch", compactReceipt({ ...batch, state: "dismissed", appliedState: "dismissed" })]);
      removed.push(["batches", batch]);
      retiredBatchIds.push(batch.id);
    }
    if (records.length) {
      this.archive.put(records);
      for (const [kind, row] of removed) delete this.data[kind][row.id];
      try { this.save(); } catch (error) {
        for (const [kind, row] of removed) this.data[kind][row.id] = row;
        throw error;
      }
      this.changed(recipient);
    }
    return { retiredBatchIds };
  }
  accepted(recipient, uid, batchId, sourceHash) {
    const batch = this.data.batches[batchId] || this.archive.get("batch", batchId);
    return batch?.recipient === recipient && batch.state === "sent" && batch.members.some(member => member.id === uid && member.hash === sourceHash)
      && batch.result?.turnId ? { ...batch.result, dispatchRequestId: batchId, originalUID: uid } : null;
  }
  incoming(recipient, before, known = []) {
    const rows = [...Object.values(this.data.messages), ...this.sources().map(row => { const batch = Object.values(this.data.batches).find(b => b.members.some(m => m.id === row.id)); return batch ? { ...row, batchId: batch.id, result: batch.result } : row; })]
      .filter(row => row.recipient === recipient && row.state !== "sent")
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    // Resolve only the caller's already-visible originals, using exact receipt
    // keys rather than scanning historical archives or retaining payload copies.
    const settled = known.slice(0, 40).flatMap(uid => {
      const row = this.data.messages[uid] || this.archive.get("message", uid) || this.archive.get("source", uid);
      return row?.recipient === recipient && row.state === "sent" ? [{ uid, state: "sent", batchId: row.sender?.source === "user" ? row.id : row.batchId, result: row.result }] : [];
    });
    const start = before ? rows.findIndex(row => row.id === before) + 1 : 0;
    const page = rows.slice(start, start + 40);
    return { recipient, settled, messages: page.map(row => ({ uid: row.id, message: row.message,
      sender: row.sender, state: row.state, result: row.result || this.data.batches[row.batchId]?.result, timestamp: row.createdAt,
      taskId: row.taskId, phaseId: row.phaseId, handoffId: row.handoffId,
      batchId: row.sender?.source === "user" ? row.id : row.batchId,
      ...(row.batchId ? { deliveryBatchId: row.batchId } : {}),
      ...(row.context?.escalation ? { context: { escalation: row.context.escalation } } : {}),
      lastWait: this.waitFor(recipient, row.id), error: row.error })),
      nextCursor: start + page.length < rows.length ? page.at(-1)?.id : null };
  }
  summary(recipient) {
    const sources = typeof this.sources === "function" ? (this.sources() || []) : [];
    const rows = [...Object.values(this.data.messages || {}), ...sources].filter(row => row && row.recipient === recipient);
    const activeWaitUIDs = new Set(
      rows.filter(row => ["pending", "sending", "uncertain"].includes(row.state)).map(row => row.id)
    );
    const waits = (this.data.waits || [])
      .filter(row => row && row.recipient === recipient && activeWaitUIDs.has(row.sourceUID))
      .slice(-5)
      .map(({ sourceUID, gate, reasons }) => ({ sourceUID, gate, reasons }));
    const pending = rows.filter(row => row.state === "pending").length;
    const queued = rows.filter(row => row.state === "queued").length;
    const uncertain = rows.filter(row => ["sending", "uncertain"].includes(row.state)).length;
    const hasActivity = pending > 0 || queued > 0 || uncertain > 0 || waits.length > 0 || Boolean(this.lastError);
    return {
      pending,
      queued,
      uncertain,
      ...(hasActivity ? { statusTool: "office_tasks.delivery_status" } : {}),
      ...(waits.length ? { waits } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }
  status(actorId, recipient) {
    const direct = this.records("message", this.data.messages).filter(row => row.sender.id === actorId && (!recipient || row.recipient === recipient));
    return direct.slice(-100).map(({ id, recipient, state, batchId, result, error }) => ({ deliveryId: id, recipient, status: state, batchId, result, error, ...(this.waitFor(recipient, id) ? { lastWait: this.waitFor(recipient, id) } : {}) }));
  }
  records(kind, live) {
    // A crash between archive and inbox commit can leave both copies. Prefer
    // the live source and expose one receipt, never two deliveries.
    return [...new Map([...this.archive.list(kind), ...Object.values(live)].map(row => [row.id, row])).values()]
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }
  receiptFor(recipient, id) {
    if (typeof id !== "string" || !id || ["__proto__", "prototype", "constructor"].includes(id)) return null;
    const row = this.data.messages[id] || this.archive.get("message", id);
    if (!row) return null;
    if (row.recipient !== recipient) throw Object.assign(new Error("Operation ID conflict"), { code: "USER_SEND_CONFLICT" });
    return row;
  }
  enqueue(input) {
    const human = input.sender?.source === "user";
    const attachments = human && Array.isArray(input.attachments) ? [...input.attachments] : [];
    const maxRequestId = human ? 128 : 100;
    if (typeof input.requestId !== "string" || !input.requestId || input.requestId.length > maxRequestId || ["__proto__", "prototype", "constructor"].includes(input.requestId)) {
      throw human ? Object.assign(new Error("An operation ID is required"), { code: "INVALID_PARAMS" }) : new Error("Choose a stable delivery requestId");
    }
    if (human) {
      if (typeof input.message !== "string" || (!input.message.trim() && !attachments.length) || Buffer.byteLength(input.message) > 32_000) {
        throw Object.assign(new Error("Enter message text or attachments, up to 32000 bytes of text."), { code: "INVALID_PARAMS" });
      }
    } else if (typeof input.message !== "string" || !input.message.trim() || Buffer.byteLength(input.message) > 16000) {
      throw new Error("Agent messages must contain 1–16000 bytes");
    }
    const intent = refreshIntent(input.refreshIntent);
    const payload = { ...(intent ? { refreshIntent: intent } : {}), recipient: input.recipient, sender: input.sender, message: input.message,
      ...(attachments.length ? { attachments } : {}), context: input.context || null, ...urgency(input) };
    const fingerprint = hash({ recipient: input.recipient, senderId: input.sender.id, message: input.originalMessage || input.message,
      ...(attachments.length ? { attachments } : {}), ...urgency(input), ...(intent ? { refreshIntent: intent } : {}) });
    const previous = this.data.messages[input.requestId] || this.archive.get("message", input.requestId);
    if (previous) {
      if (previous.hash !== fingerprint) {
        throw human ? Object.assign(new Error("Operation ID conflict"), { code: "USER_SEND_CONFLICT" }) : new Error("Delivery requestId conflict; reuse the original payload");
      }
      return { deliveryId: previous.id, status: previous.state, ...(previous.result || {}), deliveryState: previous.state, error: previous.error };
    }
    if (Object.keys(this.data.messages).length >= 2048 || Buffer.byteLength(JSON.stringify(this.data)) > 6 * 1024 * 1024) {
      throw Object.assign(new Error("Office inbox is full; message was not accepted"), human ? { code: "USER_SEND_NOT_SAVED" } : {});
    }
    const row = { ...payload, id: input.requestId, hash: fingerprint, createdAt: Date.now(), state: "pending" };
    this.data.messages[row.id] = row;
    try { this.save(); } catch (error) {
      delete this.data.messages[row.id];
      if (human && !error.code) error.code = "USER_SEND_NOT_SAVED";
      throw error;
    }
    this.notify(row.recipient);
    return { deliveryId: row.id, status: "saved", deliveryState: row.state };
  }
  pending(recipient) {
    return [...Object.values(this.data.messages).filter(row => row.state === "pending"),
      ...this.sources().filter(row => row.state === "pending")].filter(row => row.recipient === recipient)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }
  current(member) {
    if (!member.taskId) return this.data.messages[member.id];
    return this.sources().find(source => sameTaskNotice(member, source));
  }
  apply(batch, liveTurnId) {
    if (batch.appliedState === batch.state) return;
    let changed = false;
    for (const member of batch.members) {
      const current = this.current(member);
      if (!current || (current.state === batch.state && current.error === batch.error)) continue; // A recalled/replaced handoff remains historical.
      changed = true;
      // The task can advance after dispatch. A turn receipt confirms the same
      // notice even when its current task metadata has a different hash.
      const acceptedNotice = member.taskId && batch.state === "sent" && batch.result?.turnId;
      if (!acceptedNotice && current.hash !== member.hash) {
        if (member.taskId) this.update(member, "uncertain", "Source changed after dispatch; inspect its original delivery receipt");
        continue;
      }
      if (member.taskId) {
        // Only a fresh, unambiguous native start can open a clock. Recovery
        // and receipt reconciliation settle transport without replaying work.
        const liveStart = liveTurnId && acceptedNotice && batch.members.length === 1 &&
          current.hash === member.hash && ["sending", "queued"].includes(current.state);
        this.update(member, batch.state, batch.error);
        if (liveStart && !this.closed && !this.stopping()) {
          try { this.onWorkTurn?.(member, liveTurnId); }
          catch (error) { console.warn("Phase timer did not start:", error.message); }
        }
      } else Object.assign(current, { state: batch.state, batchId: batch.id, result: batch.result, error: batch.error });
    }
    if (["queued", "sent"].includes(batch.state)) this.data.waits = (this.data.waits || []).filter(wait => !batch.members.some(member => member.id === wait.sourceUID));
    batch.appliedState = batch.state;
    this.save();
    if (changed) this.changed(batch.recipient);
  }
  // Native queues accept while busy. An idle-only adapter leaves originals
  // pending in this same inbox until it reports the turn ended.
  notify(recipient) {
    this.changed(recipient);
    this.onPending?.(recipient);
    if (this.closed || this.stopping()) return;
    const pending = this.pending(recipient);
    const jobs = pending.map(row => this.submit(recipient, row));
    const previous = this.inflight.get(recipient);
    const promise = Promise.all([previous, ...jobs].filter(Boolean)).then(results =>
      results.find(result => result?.nativeDispatchPrevented) || results.find(result => result?.turnId)).catch(error => {
      this.lastError = error.message; this.changed(recipient);
    }).finally(() => { if (this.inflight.get(recipient) === promise) this.inflight.delete(recipient); });
    this.inflight.set(recipient, promise);
    return promise;
  }
  async submit(recipient, source) {
    // Claim synchronously, before preparation yields. No merging or priority.
    if (this.current(source)?.state !== "pending" || this.dispatchReady?.(recipient, source) === false) return;
    if (this.dispatchAllowed && !this.dispatchAllowed(recipient, source.id)) {
      this.recordWait(recipient, [source], "explicit-hold", ["refresh-or-stop"]); return;
    }
    let activeSource = source;
    if (this.beforeSubmit) {
      const proceed = await this.beforeSubmit(recipient, source, () => this.current(source));
      if (!proceed) return;
      const latest = this.current(source);
      if (latest?.state !== "pending" || latest.hash !== source.hash || this.dispatchReady?.(recipient, latest) === false) return;
      activeSource = latest;
    }
    const members = [structuredClone(activeSource)];
    const id = "delivery-" + crypto.randomUUID();
    const batch = { id, recipient, members, state: "sending", createdAt: Date.now() };
    this.data.batches[id] = batch;
    try { this.save(); } catch (error) { delete this.data.batches[id]; throw error; }
    this.apply(batch);
    this.claimRefreshTrigger?.(recipient, activeSource.id, id);
    const human = activeSource.sender?.source === "user";
    const attachments = Array.isArray(activeSource.attachments) ? activeSource.attachments : [];
    const context = human ? (activeSource.context || null) : { questions: activeSource.context?.questions || [], deliveries: [{ ...(activeSource.context || {}), deliveryId: activeSource.id,
      sender: activeSource.sender, ...(activeSource.taskId ? { taskId: activeSource.taskId, phaseId: activeSource.phaseId, handoffId: activeSource.handoffId } : {}) }] };
    const originals = [{ uid: activeSource.id, sourceKind: activeSource.sender?.source === "agent" ? "agent" : human ? "human" : "office",
      ...(activeSource.sender?.id ? { senderId: activeSource.sender.id } : {}), origin: "inbox", context: activeSource.context || null,
      payload: { message: activeSource.message, attachments, references: [] } }];
    try {
      const result = await this.send(recipient, activeSource.message, id, context, false, originals, () => {
        const current = this.current(activeSource);
        if (!current || current.hash !== activeSource.hash || current.state !== "sending") throw Object.assign(new Error("Original delivery changed before native submission"), { nativeDispatchPrevented: true });
      }, activeSource);
      // A native user item can arrive before the queue/add response.
      if (batch.state === "sent") return batch.result;
      if (!result?.queueId && !result?.turnId) throw new Error("Native queue acceptance is unconfirmed; do not resend");
      batch.state = result.turnId ? "sent" : "queued"; batch.result = result; delete batch.error;
      this.save(); this.apply(batch, result.status === "started" ? result.turnId : null);
      if (result.turnId) this.settleRefreshTrigger?.(recipient, id);
      return result;
    } catch (error) {
      if (batch.state === "sent") return batch.result;
      if (error.nativeDispatchPrevented) {
        batch.state = "pending"; delete batch.error; this.apply(batch);
        delete this.data.batches[id]; this.save(); this.settleRefreshTrigger?.(recipient, id);
        return { nativeDispatchPrevented: true, dispatchRequestId: id, members: members.map(({ id, hash }) => ({ id, hash })), error };
      }
      batch.state = "uncertain"; batch.error = String(error.message).slice(0, 500);
      this.save(); this.apply(batch);
    }
  }
  observe(recipient, clientId, result, startsTurn = false) {
    const batch = this.data.batches[clientId];
    if (!batch || batch.recipient !== recipient || batch.state === "sent") return;
    if (!result?.turnId && !result?.queueId) return;
    batch.state = result.turnId ? "sent" : "queued";
    batch.result = { ...batch.result, ...result }; delete batch.error;
    this.save(); this.apply(batch, startsTurn ? result.turnId : null);
    if (result.turnId) this.settleRefreshTrigger?.(recipient, clientId);
  }
  async reconcile(recipient) {
    for (const batch of Object.values(this.data.batches).filter(row => row.recipient === recipient)) {
      if (["queued", "uncertain"].includes(batch.state)) {
        const result = await this.receipt(recipient, batch.id, batch);
        if (result) this.observe(recipient, batch.id, result);
        else if (batch.state === "queued") { batch.state = "uncertain"; batch.error = "Native queue no longer lists this original; turn receipt not confirmed. Do not resend."; this.save(); }
      }
      this.apply(batch);
    }
    let changed = false;
    const orphaned = Object.values(this.data.batches).filter(batch =>
      batch.recipient === recipient && batch.state === "uncertain" &&
      Array.isArray(batch.members) && batch.members.length > 0 &&
      batch.members.every(member => member.taskId && !this.current(member)));
    if (orphaned.length) {
      this.archive.put(orphaned.map(batch => ["batch", compactReceipt({ ...batch, state: "dismissed", appliedState: "dismissed" })]));
      for (const batch of orphaned) delete this.data.batches[batch.id];
      try { this.save(); } catch (error) {
        for (const batch of orphaned) this.data.batches[batch.id] = batch;
        throw error;
      }
      changed = true;
    }
    for (const source of this.sources()) {
      if (source.recipient !== recipient || source.state !== "uncertain") continue;
      const receipt = this.archive.get("source", source.id);
      if (receipt?.recipient !== recipient || receipt.state !== "sent" || !receipt.result?.turnId) continue;
      const batch = this.archive.get("batch", receipt.batchId);
      if (batch?.recipient !== recipient || batch.state !== "sent" || batch.result?.turnId !== receipt.result.turnId ||
          !batch.members.some(member => sameTaskNotice(member, source))) continue;
      this.update(source, "sent");
      changed = true;
    }
    if (changed) this.changed(recipient);
  }
  isSending(recipient) {
    return Object.values(this.data.batches).some(row => row.recipient === recipient && row.state === "sending");
  }
  hasNativeInput(recipient, ownDispatchId) {
    return Object.values(this.data.batches).some(row => row.recipient === recipient &&
      (row.state === "sending" ? !ownDispatchId || row.id !== ownDispatchId : ["queued", "uncertain"].includes(row.state)));
  }
  async flush() {
    const recipients = new Set([...this.sources(), ...Object.values(this.data.messages), ...Object.values(this.data.batches)].map(row => row.recipient));
    await Promise.all([...recipients].map(async id => {
      const unsent = this.pending(id).map(row => row.id);
      await this.reconcile(id);
      if (this.pending(id).some(row => unsent.includes(row.id))) this.notify(id);
      await this.inflight.get(id);
    }));
  }
  close() { this.closed = true; }
}
module.exports = { OfficeDelivery, urgency, hash };
