"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const active = run => ["waiting", "dispatching", "running"].includes(run?.status);
const latest = task => task.runs.at(-1);
const specified = task => Object.hasOwn(task, "invocations");
const nextInvocation = task => task.invocations.find(time => task.lastInvocationAt == null || time > task.lastInvocationAt) ?? null;

// One scheduler belongs to the Office gateway, independent of browser clients.
// Persist the claim before sending. An ambiguous send is never retried blindly.
class OfficeSchedules {
  constructor(directory, { getSession, canSend, dispatchAllowed = () => true, send, changed = () => {}, now = Date.now }) {
    this.file = path.join(directory, "scheduled-tasks.json");
    this.dispatchAllowed = dispatchAllowed; this.getSession = getSession; this.canSend = canSend; this.send = send; this.changed = changed; this.now = now;
    this.data = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, "utf8")) : { version: 1, tasks: [] };
    if (this.data.version !== 1 || !Array.isArray(this.data.tasks)) throw new Error("Invalid scheduled task state; refusing to overwrite it");
    this.completions = new Map(); this.refreshingTurns = new Set(); this.ticking = false; this.closed = false;
    let recovered = false;
    for (const task of this.data.tasks) {
      if (specified(task)) {
        task.lastInvocationAt ??= null;
        task.nextRunAt = nextInvocation(task);
      }
      if (["dispatching", "running"].includes(latest(task)?.status)) {
        Object.assign(latest(task), { status: "unknown", error: "Office restarted during this run. Check the conversation before resuming.", finishedAt: this.now() });
        task.enabled = false; recovered = true;
      }
    }
    if (recovered) this.save();
  }
  save() {
    const temporary = this.file + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(this.data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(temporary, this.file); this.changed();
  }
  list() {
    return { tasks: this.data.tasks.map(task => {
      let session = null;
      try { session = this.getSession(task.threadId); } catch { /* Retain tasks for missing targets. */ }
      return { ...task, sessionName: session?.name ?? null, targetAvailable: !!session };
    }) };
  }
  pendingThreadIds() {
    const ids = new Set();
    for (const task of this.data.tasks) {
      if (task.enabled && (!specified(task) || task.nextRunAt != null)) ids.add(task.threadId);
      const run = latest(task);
      if (["waiting", "dispatching"].includes(run?.status) || (specified(task) && run?.status === "running")) ids.add(run.threadId);
    }
    return ids;
  }
  get(id) {
    const task = this.data.tasks.find(item => item.id === id);
    if (!task) throw new Error("Scheduled task not found");
    return task;
  }
  validate(input) {
    if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 120) throw new Error("Name must contain 1–120 characters");
    if (typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 32768) throw new Error("Task instructions must contain 1–32768 characters");
    if (typeof input.threadId !== "string") throw new Error("Choose an Office session");
    this.getSession(input.threadId);
    if (typeof input.enabled !== "boolean") throw new Error("Choose whether the task is enabled");
    let timing;
    if (specified(input)) {
      if (Object.hasOwn(input, "intervalMinutes") || Object.hasOwn(input, "firstRunAt")) throw new Error("Choose invocations or recurring fields, not both");
      if (!Array.isArray(input.invocations) || input.invocations.length > 1000 || input.invocations.some(time => !Number.isSafeInteger(time) || time < 0 || time > 8e15)) throw new Error("Invocations must be at most 1000 UTC epoch millisecond times");
      const invocations = [...input.invocations].sort((a, b) => a - b);
      if (new Set(invocations).size !== invocations.length) throw new Error("Duplicate invocation time");
      timing = { invocations };
    } else {
      if (!Number.isSafeInteger(input.intervalMinutes) || input.intervalMinutes < 1 || input.intervalMinutes > 525600) throw new Error("Repeat interval must be 1–525600 minutes");
      if (!Number.isSafeInteger(input.firstRunAt) || input.firstRunAt < 0 || input.firstRunAt > 8e15) throw new Error("Choose a valid first run time");
      timing = { intervalMinutes: input.intervalMinutes, firstRunAt: input.firstRunAt };
    }
    return { name: input.name.trim(), prompt: input.prompt.trim(), threadId: input.threadId, ...timing, enabled: input.enabled };
  }
  futureSlot(task) {
    const step = task.intervalMinutes * 60000;
    return task.firstRunAt > this.now() ? task.firstRunAt : task.firstRunAt + (Math.floor((this.now() - task.firstRunAt) / step) + 1) * step;
  }
  create(input) {
    const config = this.validate(input);
    if (this.data.tasks.length >= 100) throw new Error("At most 100 scheduled tasks are supported");
    const task = { ...config, id: crypto.randomUUID(), ...(specified(config) ? { lastInvocationAt: null, nextRunAt: config.invocations[0] ?? null } : { nextRunAt: config.firstRunAt }), createdAt: this.now(), scheduleVersion: 0, runs: [] };
    this.data.tasks.push(task); this.save(); return { task };
  }
  update(input) {
    const task = this.get(input.id);
    if (specified(task) && !specified(input)) throw new Error("Include invocations when updating a specified-time task");
    const config = this.validate(input);
    const timingChanged = specified(config)
      ? !specified(task) || JSON.stringify(config.invocations) !== JSON.stringify(task.invocations)
      : config.firstRunAt !== task.firstRunAt || config.intervalMinutes !== task.intervalMinutes;
    const targetChanged = task.threadId !== config.threadId;
    const resumed = !task.enabled && config.enabled;
    // Preserve an unsent specified occurrence (including a confirmed busy claim)
    // on ordinary text edits. A changed plan or pause intentionally cancels it.
    if (latest(task)?.status === "waiting" && (!specified(task) || timingChanged || targetChanged || !config.enabled)) task.runs.pop();
    if (latest(task)?.status === "waiting") Object.assign(latest(task), { name: config.name, prompt: config.prompt });
    Object.assign(task, config);
    if (specified(task)) {
      delete task.firstRunAt; delete task.intervalMinutes;
      task.lastInvocationAt ??= null;
      task.nextRunAt = nextInvocation(task);
      if (timingChanged || targetChanged || resumed) task.scheduleVersion++;
    } else if (timingChanged) { task.nextRunAt = config.firstRunAt; task.scheduleVersion++; }
    else if (resumed) { task.nextRunAt = this.futureSlot(task); task.scheduleVersion++; }
    this.save(); return { task };
  }
  pauseForSession(threadId) {
    let changed = false;
    for (const task of this.data.tasks) {
      if (task.threadId !== threadId) continue;
      if (task.enabled) { task.enabled = false; changed = true; }
      // Match manual pause: discard unsent work, keep actual run history.
      if (latest(task)?.status === "waiting") { task.runs.pop(); changed = true; }
    }
    if (changed) this.save();
  }
  remove(input) {
    const task = this.get(input.id);
    if (["dispatching", "running"].includes(latest(task)?.status)) throw new Error("Wait for this run to finish before deleting the task");
    this.data.tasks = this.data.tasks.filter(item => item !== task); this.save(); return { deleted: true };
  }
  runNow(input) {
    const task = this.get(input.id); this.getSession(task.threadId);
    if (active(latest(task))) throw new Error("This task already has a pending run");
    this.enqueue(task, this.now(), true); return { queued: true };
  }
  enqueue(task, scheduledAt, manual = false) {
    const run = { id: crypto.randomUUID(), threadId: task.threadId, prompt: task.prompt, name: task.name, scheduleVersion: task.scheduleVersion, scheduledAt, manual, status: "waiting", turnId: null, error: null, startedAt: null, finishedAt: null };
    task.runs.push(run); task.runs = task.runs.slice(-10); this.save(); return run;
  }
  finish(run, status, error = null) {
    Object.assign(run, { status, error, finishedAt: this.now() });
    delete run.prompt; this.save();
  }
  holdForRefresh(threadId, turnId) {
    const run = this.data.tasks.map(latest).find(run => run?.status === "running" && run.threadId === threadId && run.turnId === turnId);
    if (!run) return;
    const key = `${threadId}:${turnId}`;
    this.refreshingTurns.add(key);
    return continuedTurnId => {
      this.refreshingTurns.delete(key);
      if (continuedTurnId) run.turnId = continuedTurnId;
      const done = this.completions.get(`${threadId}:${run.turnId}`);
      if (done) this.finish(run, done.status, done.error);
      else if (continuedTurnId) this.save();
    };
  }
  turnEnded({ threadId, turnId, status, error, uncertain }) {
    if (!turnId) return;
    const result = { status: uncertain ? "unknown" : status === "completed" ? "completed" : "failed", error: error || (status === "interrupted" ? "The run was interrupted" : status === "completed" ? null : "The run failed") };
    const key = `${threadId}:${turnId}`;
    this.completions.set(key, result);
    if (this.completions.size > 128) this.completions.delete(this.completions.keys().next().value);
    if (this.refreshingTurns.has(key)) return;
    for (const task of this.data.tasks) {
      const run = latest(task);
      if (run?.status === "running" && run.threadId === threadId && run.turnId === turnId) {
        if (result.status === "unknown") task.enabled = false;
        this.finish(run, result.status, result.error);
      }
    }
  }
  async tick() {
    if (this.ticking || this.closed) return;
    this.ticking = true;
    try {
      for (const task of [...this.data.tasks]) {
        if (this.closed) break;
        let run = latest(task);
        if (run?.status === "running" || run?.status === "dispatching") continue;
        if (run?.status !== "waiting") {
          if (!task.enabled || task.nextRunAt == null || task.nextRunAt > this.now()) continue;
          run = this.enqueue(task, task.nextRunAt);
        }
        try { this.getSession(run.threadId); }
        catch (error) { task.enabled = false; this.finish(run, "failed", error.message); continue; }
        // Read-only checks may yield. Recheck ownership after edits/deletion.
        let ready;
        try { ready = await this.canSend(run.threadId); } catch { continue; }
        if (this.closed || !this.data.tasks.includes(task) || latest(task) !== run || !ready || !this.dispatchAllowed(run.threadId)) continue;
        run.status = "dispatching"; run.startedAt = this.now();
        if (!run.manual && specified(task)) {
          task.lastInvocationAt = Math.max(task.lastInvocationAt ?? -1, run.scheduledAt);
          task.nextRunAt = nextInvocation(task);
        }
        this.save();
        try {
          const message = `[Scheduled task: ${run.name}]\nScheduled occurrence: ${new Date(run.scheduledAt).toISOString()}\nActual dispatch: ${new Date(this.now()).toISOString()}\n${run.manual ? "Manual run." : "Use the scheduled occurrence when determining the report window. Late delivery does not change that window."}\n\n${run.prompt}`;
          const result = await this.send(run.threadId, message, `schedule-${run.id}`, { purpose: "automation", trigger: "schedule", originId: run.id });
          if (result.status === "busy") {
            run.status = "waiting"; run.startedAt = null;
            if (latest(task) === run && (task.scheduleVersion !== run.scheduleVersion || (!run.manual && !task.enabled))) task.runs.pop();
            this.save(); continue;
          }
          if (!["started", "submitted"].includes(result.status) || !result.turnId) throw new Error("Scheduled message acceptance could not be confirmed");
          run.status = "running"; run.turnId = result.turnId;
          if (!run.manual && !specified(task) && task.scheduleVersion === run.scheduleVersion) task.nextRunAt = run.scheduledAt + task.intervalMinutes * 60000;
          this.save();
          const done = this.completions.get(`${run.threadId}:${run.turnId}`);
          if (done) {
            if (done.status === "unknown") task.enabled = false;
            this.finish(run, done.status, done.error);
          }
        } catch (error) {
          task.enabled = false; this.finish(run, "unknown", `${error.message}. Check the conversation before resuming; the message was not retried.`);
        }
      }
    } finally { this.ticking = false; }
  }
  start() {
    if (this.timer) return;
    const tick = () => { void this.tick().catch(error => console.error("Office scheduled task tick failed:", error.message)); };
    this.timer = setInterval(tick, 10000); this.timer.unref(); tick();
  }
  close() { this.closed = true; clearInterval(this.timer); }
}
module.exports = { OfficeSchedules };
