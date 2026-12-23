"use strict";
const { activeDelegation, handlingAgentId, isPhaseTask, canTransferOwnHandoff } = require("./office-todos");
const { hash, urgency } = require("./office-delivery");
const { taskReplyContext } = require("./office-reply-context");

function taskNotification(row, entry = activeDelegation(row), _phaseId, sender = entry?.delivery?.sender) {
  // Execution metadata travels in the existing task context captured at dispatch.
  // Do not turn it into prose the recipient must read or query to recover.
  const content = entry?.state === "review" ? entry.report : entry?.review?.accepted === false ? entry.review.notes
    : entry ? [entry.instructions, entry.acceptanceCriteria].filter(Boolean).join("\n\n") : "";
  // Use the validated action's recorded actor, never the task's current assignee.
  // The first line survives native history, reloads and existing browser bundles.
  const task = [row.code, row.title].filter(Boolean).join(" · ").replace(/\s+/g, " ").replace(/[\\`*_[\]<>]/g, "\\$&");
  return `${senderHeading(sender)}\n\n[${task}](task://${row.id})${content ? `\n\n${content}` : ""}`;
}

// Shared display convention, not per-person authentication: Office tools use an
// explicit actorId on the existing service-authenticated connection.
function senderHeading(sender) {
  const name = String(sender?.name || sender?.id || "Sender not recorded").replace(/\s+/g, " ").trim().slice(0, 120).replace(/[\\`*_[\]<>]/g, "\\$&");
  const from = sender?.source === "agent" ? `From agent: ${name}` : `From: ${sender?.source === "user" ? "User" : sender?.source === "system" ? "Office" : name}`;
  return `**${from}**`;
}
function directMessage(store, input) {
  if (!Object.hasOwn(input, "actorId")) return input.message;
  if (typeof input.actorId !== "string" || !input.actorId.trim()) throw new Error("Choose an existing Office sender actor");
  const actor = store.get(input.actorId);
  if (actor.archived) throw new Error("Choose an active Office sender actor");
  if (typeof input.message !== "string" || !input.message.trim()) throw new Error("Enter a message");
  return `${senderHeading({ source: "agent", id: actor.id, name: actor.name })}\n\n${input.message}`;
}

// Handoffs use the same task and normal session sender. The task itself is the
// durable inbox; only pending, definitely unsent deliveries may be dispatched.
class OfficeDelegation {
  constructor({ store, todos, company, canSend, send, canRecall = async id => !store.isBusy(id) && store.get(id).status !== "running", stopping = () => false }) {
    Object.assign(this, { store, todos, company, canSend, send, canRecall, stopping });
    this.inflight = new Set();
  }
  async delegate(input) {
    if (Object.hasOwn(this.store.data.requests, input.requestId || "")) return this.onceForChange(input, () => {}, "delegate");
    const row = this.todos.raw(input.id);
    const manager = input.actorId || (isPhaseTask(row) ? (!activeDelegation(row, input.phaseId) && row.ownerId) || handlingAgentId(row, input.phaseId) : null);
    if (isPhaseTask(row)) { if (!row.ownerId) throw new Error("Assign an Owner before starting work"); if (!row.phases.some(p => p.id === input.phaseId)) throw new Error("Choose an explicit task phase"); this.todos.assertPhaseAvailable(input.assigneeId, row.id, input.phaseId); }
    // Definitive preflight refusals must not consume the retry ID. Once dispatch
    // begins, the existing durable operation guard prevents uncertain replay.
    this.company.assertDelegate(manager, input.assigneeId);
    if (this.inflight.has(input.assigneeId)) throw new Error("This employee is busy or waiting for input; no work was delegated");
    this.inflight.add(input.assigneeId);
    try {
      if (!await this.canSend(input.assigneeId)) throw new Error("This employee is busy or waiting for input; no work was delegated");
      return await this.onceForChange(input, async () => {
        // Recheck that both conversations still exist after asynchronous readiness checks.
        this.company.assertDelegate(manager, input.assigneeId);
        const result = this.todos.change(input, "delegate", { postReservation: true });
        await this.deliver(result.todo.id, isPhaseTask(result.todo) ? input.phaseId : undefined, { inflightHeld: true });
        return this.todos.get({ id: result.todo.id });
      }, "delegate");
    } finally {
      this.inflight.delete(input.assigneeId);
    }
  }
  async onceForChange(input, change, action) {
    // Reject stale requests before reserving an ID. Known IDs must reach
    // once() for replay checks. change() rechecks the revision at commit.
    if (!Object.hasOwn(this.store.data.requests, input.requestId || "")) {
      const row = this.todos.raw(input.id);
      if (row.revision !== input.revision && !this.todos.canToleratePhaseRevisionDrift(row, input, action)) {
        throw this.todos.revisionConflict(row, input, action);
      }
    }
    return this.store.once(input, change);
  }
  submit(input) {
    return this.onceForChange(input, () => {
      const result = this.todos.change(input, "submit", { postReservation: true });
      // The worker's tool must return even if its manager is still working.
      void this.flush(input.id);
      return result;
    }, "submit");
  }
  review(input) {
    return this.onceForChange(input, async () => {
      const result = this.todos.change(input, "review", { postReservation: true });
      if (!input.accept) await this.deliver(result.todo.id, isPhaseTask(result.todo) ? input.phaseId : undefined);
      return this.todos.get({ id: result.todo.id });
    }, "review");
  }
  recall(input) {
    return this.onceForChange(input, async () => {
      const task = this.todos.raw(input.id), entry = activeDelegation(task, isPhaseTask(task) ? input.phaseId : undefined);
      const transfer = canTransferOwnHandoff(task, entry, input.actorId);
      if (!entry || entry.managerId !== input.actorId && !transfer || isPhaseTask(task) && entry.id !== input.handoffId) throw new Error("Only the delegating manager can recall this handoff");
      // Transferring one's own responsibility does not stop another employee.
      // Ordinary manager recall retains its existing active-turn safety gate.
      if (this.inflight.has(entry.workerId) || this.inflight.has(entry.managerId) || !transfer && !await this.canRecall(entry.workerId) || this.inflight.has(entry.workerId) || this.store.starting.has(entry.workerId)) throw new Error("Stop the worker's active turn before recalling this handoff");
      return this.todos.change(input, "recall", { postReservation: true });
    }, "recall");
  }
  deliverySources() {
    return [...this.todos.rows.values()].flatMap(row => (row.delegations || []).filter(entry =>
      activeDelegation(row, entry.phaseId)?.id === entry.id && entry.delivery && !row.archived && row.status !== "done"
    ).map(entry => {
      const context = { ...(entry.replyContext || taskReplyContext(row, null, entry.phaseId)),
        notice: { revision: row.revision }, managerId: entry.managerId, workerId: entry.workerId,
        role: entry.state === "review" ? "reviewer" : "worker", handoffState: entry.state,
        returnedForChanges: entry.state === "working" && entry.review?.accepted === false };
      const source = { id: entry.delivery.requestId, recipient: entry.delivery.recipientId,
        sender: entry.delivery.sender, message: taskNotification(row, entry, entry.phaseId),
        context, ...(entry.delivery.refreshIntent ? { refreshIntent: entry.delivery.refreshIntent } : {}), taskId: row.id, phaseId: entry.phaseId, handoffId: entry.id,
        createdAt: entry.createdAt, state: entry.delivery.state, error: entry.delivery.error, ...urgency(entry.delivery) };
      const stableContext = { ...context };
      delete stableContext.notice;
      return { ...source, hash: hash({ message: source.message, context: stableContext, handoffId: entry.id, sender: source.sender, urgency: source.urgency, urgentReason: source.urgentReason, ...(source.refreshIntent ? { refreshIntent: source.refreshIntent } : {}) }) };
    }));
  }
  async deliver(id, phaseId, { inflightHeld = false } = {}) {
    if (this.deliveryCoordinator) {
      const source = this.deliverySources().find(row => row.taskId === id && row.phaseId === phaseId);
      if (source) this.deliveryCoordinator.notify(source.recipient);
      return;
    }
    const row = this.todos.raw(id), entry = activeDelegation(row, phaseId), delivery = entry?.delivery;
    const owned = !inflightHeld;
    if (!delivery || delivery.state !== "pending" || row.archived || row.status === "done" || this.stopping() || (owned && this.inflight.has(delivery.recipientId))) return;
    const recipient = delivery.recipientId, requestId = delivery.requestId;
    if (owned) this.inflight.add(recipient);
    try {
      if (!await this.canSend(recipient) || this.stopping()) return;
      const current = this.todos.raw(id), currentEntry = activeDelegation(current, phaseId);
      if (current.archived || current.status === "done" || handlingAgentId(current, phaseId) !== recipient || currentEntry?.id !== entry.id || currentEntry?.delivery?.requestId !== requestId || currentEntry.delivery.state !== "pending") return;
      if (currentEntry.state === "working") this.company.assertDelegate(currentEntry.managerId, recipient);
      if (isPhaseTask(current)) this.todos.assertPhaseAvailable(recipient, current.id, phaseId);
      this.todos.delivery(id, requestId, "sending");
      const started = this.todos.startForAgent(recipient, id, phaseId, requestId, true);
      const message = taskNotification(started, activeDelegation(started, phaseId), phaseId);
      try {
        const usage = { senderId: currentEntry.delivery?.sender?.source === "agent" ? currentEntry.delivery.sender.id : null, purpose: "collaboration_mixed", trigger: currentEntry.state === "review" ? "managerReview" : currentEntry.review?.accepted === false ? "returned" : currentEntry.trigger || "delegate", originId: currentEntry.id, deliveryId: requestId };
        const submitted = await this.send(recipient, message, requestId, currentEntry.replyContext || taskReplyContext(current, null, phaseId), usage);
        const result = submitted.confirmation ? await submitted.confirmation : submitted;
        if (result.status === "busy") { this.todos.delivery(id, requestId, "pending"); this.pauseAttempt(id, phaseId, recipient, requestId, "waiting for an available session"); }
        else { this.bindResult(id, phaseId, recipient, requestId, result); this.todos.delivery(id, requestId, "sent"); }
      } catch (error) {
        // A timeout may mean the model already received the message. Preserve
        // the report for the next context; never replay an uncertain dispatch.
        this.todos.delivery(id, requestId, "uncertain", error.message);
        this.pauseAttempt(id, phaseId, recipient, requestId, "dispatch outcome uncertain");
      }
    } finally { if (owned) this.inflight.delete(recipient); }
  }
  pauseAttempt(id, phaseId, recipient, requestId, reason) {
    const row = this.todos.raw(id);
    if (!isPhaseTask(row)) {
      if (row.activity?.agentId !== recipient || row.activity.requestId !== requestId || this.todos.bound(recipient)?.id !== row.id) return;
      return this.todos.change({ id, revision: row.revision, source: "system", reason }, "pause");
    }
    if (row.phases.find(p => p.id === phaseId)?.activity?.requestId !== requestId) return;
    this.todos.change({ id, phaseId, activityId: requestId, revision: row.revision, source: "system", reason }, "pause");
  }
  bindResult(id, phaseId, recipient, requestId, result) {
    const row = this.todos.raw(id), a = row.phases.find(p => p.id === phaseId)?.activity;
    if (a) this.todos.recordTurn({ agentId: recipient, taskId: id, phaseId, activityId: requestId, activityRole: a.role, handoffId: a.handoffId, turnId: result.turnId }, this.store.get(recipient));
  }
  settleDirectDispatch({ id, phaseId, recipient, requestId, deliveryId }, result) {
    const accepted = receipt => {
      if (phaseId) this.bindResult(id, phaseId, recipient, requestId, receipt);
      if (deliveryId) this.todos.delivery(id, deliveryId, "sent");
    };
    if (!result.confirmation) return accepted(result);
    // Some adapters can acknowledge local admission before the runtime proves
    // it started. Keep the request fast and settle the existing task on proof.
    void result.confirmation.then(accepted, error => {
      if (deliveryId) this.todos.delivery(id, deliveryId, "uncertain", error.message);
      this.pauseAttempt(id, phaseId, recipient, requestId, "dispatch outcome uncertain");
    }).catch(error => console.warn("Office task dispatch receipt:", error.message));
  }
  async run(input) {
    if (Object.hasOwn(this.store.data.requests, input.requestId || "")) return this.store.once(input, () => {});
    const row = this.todos.raw(input.id), phase = row.phases.find(p => p.id === input.phaseId), entry = activeDelegation(row, input.phaseId);
    const sender = this.todos.actor(input);
    if (!isPhaseTask(row) || !phase) throw new Error("Choose an explicit task phase");
    if (!row.ownerId) throw new Error("Assign an Owner before starting work");
    const recipient = entry ? handlingAgentId(row, phase.id) : phase.assigneeId;
    if (!recipient) throw new Error("Assign an agent to this phase before starting work");
    if (row.revision !== input.revision) throw new Error("This to-do changed. Refresh it before starting");
    this.todos.assertPhaseAvailable(recipient, row.id, phase.id);
    if (this.inflight.has(recipient) || !await this.canSend(recipient)) throw new Error("This agent is busy or waiting for input");
    return this.store.once(input, async () => {
      if (row.revision !== input.revision) throw new Error("This to-do changed. Refresh it before starting");
      if (input.actorId && input.actorId !== handlingAgentId(row, phase.id) && input.actorId !== row.ownerId) throw new Error("Only this phase's responsible agent or Owner can start it");
      if (this.inflight.has(recipient)) throw new Error("This agent is receiving another task");
      if (entry?.delivery?.state === "pending" && this.deliveryCoordinator) {
        await this.deliver(row.id, phase.id);
        return { ...this.todos.get({ id: row.id }), threadId: recipient };
      }
      this.inflight.add(recipient);
      try {
        if (this.store.isBusy(recipient) || this.store.starting.has(recipient)) throw new Error("This agent is busy or waiting for input");
        const current = this.todos.raw(row.id), currentEntry = activeDelegation(current, phase.id);
        if (current.revision !== input.revision || currentEntry?.id !== entry?.id) throw new Error("This to-do changed. Refresh it before starting");
        if (["sending", "uncertain"].includes(currentEntry?.delivery?.state)) throw new Error("Delivery outcome uncertain. Check the conversation before retrying");
        this.todos.assertPhaseAvailable(recipient, row.id, phase.id);
        this.todos.change({ ...input, activityId: input.requestId, notice: true }, "start");
        const started = this.todos.raw(row.id);
        if (entry) { const next = structuredClone(started); activeDelegation(next, phase.id).delivery = { recipientId: recipient, requestId: input.requestId, state: "sending", sender }; this.todos.save(next); }
        try {
          const result = await this.send(recipient, taskNotification(started, currentEntry, phase.id, sender), input.requestId, taskReplyContext(started, currentEntry?.replyContext, phase.id), { senderId: sender?.source === "agent" ? sender.id : null, purpose: "collaboration_mixed", trigger: "todoRun", originId: entry?.id || row.id });
          if (result.status === "busy") throw new Error("Agent became busy; the phase was not sent");
          this.settleDirectDispatch({ id: row.id, phaseId: phase.id, recipient, requestId: input.requestId,
            deliveryId: entry ? input.requestId : null }, result);
          return { ...this.todos.get({ id: row.id }), threadId: recipient };
        } catch (error) {
          if (entry) this.todos.delivery(row.id, input.requestId, "uncertain", error.message);
          this.pauseAttempt(row.id, phase.id, recipient, input.requestId, "dispatch outcome uncertain"); throw error;
        }
      } finally { this.inflight.delete(recipient); }
    });
  }
  async flush(id) {
    if (this.deliveryCoordinator) return this.deliveryCoordinator.flush();
    try {
      const rows = id ? [this.todos.raw(id)] : [...this.todos.rows.values()];
      await Promise.all(rows.flatMap(row => isPhaseTask(row) ? row.phases.filter(p => activeDelegation(row, p.id)?.delivery?.state === "pending").map(p => this.deliver(row.id, p.id)) : activeDelegation(row)?.delivery?.state === "pending" ? [this.deliver(row.id)] : []));
    } catch (error) { console.warn("Office handoff remains in the task inbox:", error.message); }
  }
}
module.exports = { OfficeDelegation, taskNotification, senderHeading, directMessage };
