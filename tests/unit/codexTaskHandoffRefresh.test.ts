// @vitest-environment node
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { CodexOfficeStore } = require("../../server/codex-office-store");
const { OfficeTodos, activeDelegation } = require("../../server/office-todos");
const { OfficeCompany } = require("../../server/office-company");
const { OfficeDelegation } = require("../../server/office-delegation");
const { OfficeDelivery } = require("../../server/office-delivery");
const { CodexSessionRefresh } = require("../../server/codex-session-refresh");
const { createTaskHandoffRefresh, alreadyHandled } = require("../../server/codex-task-handoff-refresh");
const { AgentStates } = require("../../server/agent-state");
const { preserveTaskState } = require("../../server/agent-task-continuation");
const { refreshFacts } = require("../../server/codex-session-refresh-facts");
const { ceo: CEO } = require("../../src/lib/office/identities.json");
const roots: string[] = [], closers: Array<() => void> = [];
afterEach(() => { closers.splice(0).forEach(fn => fn()); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
async function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "task-context-")); roots.push(root);
  const workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const client = { ready: true, call: vi.fn(async () => ({})) };
  const store = new CodexOfficeStore(path.join(root, "office"), client); store.ensureCeo();
  const manager = (await store.createSession({ name: "Manager", workspace, requestId: "manager" })).threadId;
  const worker = (await store.createSession({ name: "Worker", workspace, requestId: "worker" })).threadId;
  const graph = { [CEO]: { title: "CEO", reportsTo: [] }, [manager]: { title: "Head", reportsTo: [CEO] }, [worker]: { title: "Worker", reportsTo: [manager] } };
  const settingsFile = path.join(root, "settings.json");
  writeFileSync(settingsFile, JSON.stringify({ office: { "ws://localhost:18790": { organization: graph } } }));
  const company = new OfficeCompany(store, { settingsFile, gatewayUrl: "ws://localhost:18790" });
  const todos = new OfficeTodos(path.join(root, "office"), { projects: () => store.projects(), agents: () => store.list() }); closers.push(() => todos.close());
  const row = store.get(worker); Object.assign(row, { codexThreadId: "old", conversationVersion: 1, status: "idle", settings: { model: null, effort: null, accessMode: ":workspace" } });
  const state = { turnStateKnown: true, turnStatus: "completed", lastTurnId: "old-turn", turnVersion: 1, inputStopVersion: 0, pendingSends: 0 };
  const controls = { state: () => state, attach: vi.fn(async () => {}), refreshTurn: vi.fn(async () => {}), approvalCount: () => 0, questions: () => [] };
  let n = 0;
  const native = { ready: true, scopeGeneration: 1, call: vi.fn(async (m: string, p: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (m === "thread/turns/list") return { data: p.threadId === "old" ? [{ id: "old-turn", status: "completed" }] : [], nextCursor: null };
    if (m === "thread/resume") return { model: "model", modelProvider: "openai", reasoningEffort: "high" };
    if (m === "thread/start") return { thread: { id: "new-" + (++n) }, model: "model", modelProvider: "openai", reasoningEffort: "high" };
    if (m === "thread/inject_items") return {};
    throw Error("No model/business execution allowed: " + m);
  }) };
  const canSend = vi.fn(async () => true), send = vi.fn<(id: string, text: string, requestId: string) => Promise<{status: string; turnId: string}>>(async () => ({ status: "started", turnId: "accepted" }));
  const delegation = new OfficeDelegation({ store, todos, company, canSend, send });
  const delivery = new OfficeDelivery({ directory: path.join(root, "office"), sources: () => delegation.deliverySources(), update: (m: {taskId: string; id: string}, s: string, e: string) => todos.delivery(m.taskId, m.id, s, e), canSend, send, receipt: async () => null });
  closers.push(() => delivery.close()); delegation.deliveryCoordinator = delivery;
  Object.assign(store, { companyContext: () => ({ role: "worker", employeeId: worker }), todoContext: () => todos.context(worker) });
  const saved = { id: worker, revision: 0, sections: { focus: "", decisions: "", followUp: "", links: "" } };
  const deps = { store, controls, todos, delivery, delegation, userSends: { blocked: () => false }, voice: {} as {active?: {threadId: string}}, workspace: { starts: new Set(), snapshot: () => null }, schedules: { data: { tasks: [] } }, reservation: { held: false }, stopping: () => false };
  const refresh = new CodexSessionRefresh({ store, controls, native, states: { read: () => saved, context: () => saved }, facts: (id: string, trigger: unknown, mode: string) => refreshFacts(deps, id, trigger, mode), context: { tools: [], preserveState: (id: string, state: unknown, incoming: string) => { const states = new AgentStates(path.join(root, "agent-states"), (id: string) => store.get(id)); if (!states.read(id).revision && saved.revision) states.save(id, {revision: 0, sections: saved.sections}); const result = preserveTaskState({todos, states, store, controls}, id, states.read(id), incoming); Object.assign(saved, states.read(id)); return result; }, taskIds: () => [...todos.rows.keys()], packet: () => ({ items: [{ type: "developerMessage", content: [{type: "text", text: JSON.stringify({ identity: worker, agentState: saved })}] }] }) }, committed: () => Object.assign(state, { lastTurnId: null, turnStatus: null, turnVersion: 2 }) });
  const hook = createTaskHandoffRefresh({ store, todos, refresh }); delegation.beforeTaskDispatch = hook.run;
  delivery.beforeRefreshDispatch = (id: string, source: unknown, message: string) => hook.delivery(id, source, message, () => delivery.current(source));
  delivery.dispatchAllowed = (id: string, originalId?: string) => !refresh.held(id) && (originalId === undefined || !store.get(id).refreshNextRequest || store.get(id).refreshNextRequest.id === originalId && !store.get(id).refreshNextRequest.dispatchRequestId);
  delivery.claimRefreshTrigger = (id: string, originalId: string, batchId: string) => refresh.claimTrigger(id, originalId, batchId);
  delivery.settleRefreshTrigger = (id: string, batchId: string) => refresh.settleTrigger(id, batchId);
  const create = (assignee = manager) => todos.create({ requestId: crypto.randomUUID(), actorId: manager, title: "One actual task", ownerId: manager, executionMode: "phases", phases: [{ title: "Implement", assigneeId: assignee }, { title: "Follow through", assigneeId: assignee }, { title: "Accept", assigneeId: manager }] }).todo;
  const input = (task: {id: string; phases: Array<{id: string}>}, extra = {}) => ({ id: task.id, phaseId: task.phases[0].id, revision: todos.raw(task.id).revision, actorId: manager, requestId: crypto.randomUUID(), ...extra });
  const delegate = (task: {id: string; phases: Array<{id: string}>}) => delegation.delegate(input(task, { assigneeId: worker, instructions: "Implement actual request", acceptanceCriteria: "Retain original task and sources" }));
  return { root, row, store, todos, manager, worker, native, state, saved, deps, delivery, delegation, refresh, hook, send, create, input, delegate, count: () => n };
}
it.each([false, true])("actual durable handoff refreshes exactly once before dispatch; State saved=%s", async nonempty => {
  const f = await fixture(); if (nonempty) { f.saved.revision = 2; f.saved.sections.focus = "Retained decision"; }
  const task = f.create(); await f.delegate(task); await f.delivery.flush();
  expect(f.count()).toBe(1); expect(f.row.codexThreadId).toBe("new-1"); expect(f.send).toHaveBeenCalledOnce();
  expect(f.row.id).toBe(f.worker); expect(f.row.lastTaskAdmission.taskId).toBe(task.id); expect(f.row.refreshNextRequest).toBeNull();
  expect(f.row.previousConversations[0]).toMatchObject({ nativeThreadId: "old", turnIds: ["old-turn"] });
  expect(f.native.call.mock.calls.find(([m]) => m === "thread/inject_items")![1]).toMatchObject({ items: [expect.objectContaining({ content: [expect.objectContaining({ text: expect.stringContaining(f.worker) })] })] });
  expect(activeDelegation(f.todos.raw(task.id), task.phases[0].id).delivery.state).toBe("sent");
  await f.delivery.flush(); expect(f.count()).toBe(1); expect(f.send).toHaveBeenCalledOnce();
});
it.each(["queued", "paused", "owner", "acceptance"])("old %s responsibility keeps context while delivering new task", async kind => {
  const f = await fixture(), old = f.create(kind === "owner" || kind === "acceptance" ? f.manager : f.worker);
  if (kind === "paused") { f.todos.change(f.input(old, { actorId: f.worker }), "start"); f.todos.change(f.input(old, { actorId: f.worker }), "pause"); }
  if (kind === "owner") { f.todos.change(f.input(old, { ownerId: f.worker }), "edit"); f.todos.change(f.input(old), "start"); f.todos.change(f.input(old), "pause"); }
  if (kind === "acceptance") { f.todos.change(f.input(old, { phasePatch: { id: old.phases[0].id, acceptanceManagerId: f.worker } }), "edit"); f.todos.change(f.input(old), "start"); f.todos.change(f.input(old, { report: "Isolated fixture report", requestId: crypto.randomUUID() }), "submit"); }
  const task = f.create(); await f.delegate(task); await f.delivery.flush();
  expect(f.count()).toBe(kind === "acceptance" ? 0 : 1); expect(f.row.codexThreadId).toBe(kind === "acceptance" ? "old" : "new-1");
  if (["paused", "owner"].includes(kind)) expect(new AgentStates(path.join(f.root, "agent-states"), () => {}).read(f.worker).continuation.tasks.some((t: {taskId: string}) => t.taskId === old.id)).toBe(true); expect(f.send).toHaveBeenCalled();
});
it("direct Run refreshes before starting its phase and duplicate operation never sends twice", async () => {
  const f = await fixture(), task = f.create(f.worker), p = f.input(task);
  await f.delegation.run(p); expect(f.count()).toBe(1); expect(f.send).toHaveBeenCalledOnce();
  await f.delegation.run(p); expect(f.count()).toBe(1); expect(f.send).toHaveBeenCalledOnce();
});
it("Run on pending handoff preserves its original queue and dispatch identity", async () => {
  const f = await fixture(), task = f.create(); await f.delegate(task);
  await f.delegation.run(f.input(task)); await f.delivery.flush();
  expect(f.count()).toBe(1); expect(f.send).toHaveBeenCalledOnce();
});
it.each(["voice", "unknown execution", "inbox"])("runtime %s defers new task without loss or a candidate", async kind => {
  const f = await fixture(), task = f.create();
  if (kind === "voice") f.deps.voice.active = { threadId: f.worker };
  if (kind === "unknown execution") f.state.turnStateKnown = false;
  if (kind === "inbox") f.deps.userSends.blocked = () => true;
  await f.delegate(task); await f.delivery.flush();
  expect(f.count()).toBe(0); expect(f.send).not.toHaveBeenCalled();
  expect(activeDelegation(f.todos.raw(task.id), task.phases[0].id).delivery.state).toBe("pending");
});
it.each(["Stop", "generation", "changed task", "candidate failure", "unknown create"])("%s during prepare keeps task pending and never repeats refresh", async kind => {
  const f = await fixture(), task = f.create(), original = f.native.call.getMockImplementation()!;
  f.native.call.mockImplementation(async (m, p) => {
    if (kind === "unknown create" && m === "thread/start") throw Error("transport unknown");
    const result = await original(m, p);
    if (m === "thread/inject_items") {
      if (kind === "Stop") f.refresh.cancel(f.worker);
      if (kind === "generation") f.native.scopeGeneration++;
      if (kind === "changed task") f.todos.change(f.input(task, { documentation: "New scope" }), "edit");
      if (kind === "candidate failure") throw Error("candidate injection failed");
    }
    return result;
  });
  await f.delegate(task); await f.delivery.flush(); const count = f.native.call.mock.calls.length;
  expect(f.row.codexThreadId).toBe("old"); expect(f.send).not.toHaveBeenCalled();
  expect(activeDelegation(f.todos.raw(task.id), task.phases[0].id).delivery.state).toBe("pending");
  await f.delivery.flush(); expect(f.native.call.mock.calls.length).toBe(count); expect(f.send).not.toHaveBeenCalled();
});
it("unknown task send stays uncertain across queue restart without replay", async () => {
  const f = await fixture(), task = f.create(); f.send.mockRejectedValueOnce(Error("unknown ACK"));
  await f.delegate(task); await f.delivery.flush(); expect(f.count()).toBe(1);
  expect(activeDelegation(f.todos.raw(task.id), task.phases[0].id).delivery.state).toBe("uncertain");
  f.delivery.close(); const queue = new OfficeDelivery({ directory: path.join(f.root, "office"), sources: () => f.delegation.deliverySources(), update: () => {}, canSend: async () => true, send: f.send, receipt: async () => null }); closers.push(() => queue.close());
  await queue.flush(); expect(f.send).toHaveBeenCalledOnce(); expect(f.count()).toBe(1);
});
it("completed boundary survives restart before task dispatch and does not refresh twice", async () => {
  const f = await fixture(), task = f.create(), notify = f.delivery.notify; f.delivery.notify = () => {}; await f.delegate(task);
  const source = f.delegation.deliverySources()[0]; f.delivery.refreshPreparing.set(f.worker, source.id);
  expect(await f.hook.delivery(f.worker, source, source.message, () => f.delivery.current(source))).toBe(true); f.delivery.refreshPreparing.clear();
  expect(f.count()).toBe(1); expect(f.send).not.toHaveBeenCalled();
  const reload = new CodexOfficeStore(path.join(f.root, "office"), { ready: true });
  expect(reload.get(f.worker).lastTaskAdmission.taskId).toBe(task.id);
  f.delivery.notify = notify; await f.delivery.flush(); expect(f.count()).toBe(1); expect(f.send).toHaveBeenCalledOnce();
});
it("recorded participation rejects same-task phases/feedback; ordinary messages bypass task refresh", async () => {
  expect(alreadyHandled({ delegations: [{id: "previous", workerId: "employee"}], phases: [] }, "employee", "next")).toBe(true);
  const f = await fixture();
  expect(await f.hook.delivery(f.worker, {context: {}, id: "normal"}, "Continue", () => null)).toBe(true);
  expect(await f.hook.delivery(f.worker, {taskId: "not-read", context: {role: "worker", returnedForChanges: true}}, "feedback", () => null)).toBe(true);
  expect(f.native.call).not.toHaveBeenCalled();
});

it("ordinary queued input is reconciled before a new-task singleton admission", async () => {
  const f = await fixture(), task = f.create(), notify = f.delivery.notify; f.delivery.notify = () => {};
  await f.delegate(task);
  f.delivery.enqueue({ recipient: f.worker, requestId: "plain-message", message: "Ordinary pending input", sender: {source: "agent", id: f.manager, name: "Manager"} });
  f.delivery.notify = notify;
  await f.delivery.flush();
  expect(f.send).toHaveBeenCalledOnce(); expect(f.send.mock.calls[0][1]).toContain("Ordinary pending input");
  expect(activeDelegation(f.todos.raw(task.id), task.phases[0].id).delivery.state).toBe("pending");
  await f.delivery.flush(); expect(f.count()).toBe(1); expect(f.send).toHaveBeenCalledTimes(2);
});
it("simultaneous distinct task handoffs each pass admission without a merged bypass", async () => {
  const f = await fixture(), a = f.create(), b = f.create(), notify = f.delivery.notify; f.delivery.notify = () => {};
  await f.delegate(a); await f.delegate(b); f.delivery.notify = notify;
  const admission = vi.spyOn(f.delivery, "beforeRefreshDispatch");
  await f.delivery.flush(); await f.delivery.flush();
  expect(admission).toHaveBeenCalledTimes(2); expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.count()).toBe(1); // First queued input keeps old context; second carries its responsibility.
  expect(f.send.mock.calls[0][1]).not.toContain(b.id);
});
it.each(["Stop", "restart"])("%s during async eligibility preflight cannot refresh or send", async kind => {
  const f = await fixture(), task = f.create();
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  f.deps.controls.attach.mockImplementationOnce(() => new Promise<void>(r => { release = r; entered(); }));
  const delegated = f.delegate(task); await started;
  if (kind === "Stop") f.state.inputStopVersion++; else f.native.scopeGeneration++;
  release(); await delegated; await f.delivery.flush();
  await f.delivery.flush();
  expect(Object.values(f.row.refreshOperations)).toContainEqual(expect.objectContaining({ status: "failed", triggerCancelled: true }));
  expect(f.count()).toBe(0); expect(f.send).not.toHaveBeenCalled();
  expect(activeDelegation(f.todos.raw(task.id), task.phases[0].id).delivery.state).toBe("pending");
});

it("phase history belonging to a different worker does not masquerade as new recipient participation", () => {
  const task = { id: "task", executionMode: "phases", ownerId: "head", phases: [{ id: "phase", assigneeId: "new-worker", lastStartedAt: 5, elapsedMs: 10, activity: { agentId: "previous-worker" } }], delegations: [{ id: "current", phaseId: "phase", workerId: "new-worker", managerId: "head", createdAt: 10 }] };
  expect(alreadyHandled(task, "new-worker", "current")).toBe(false);
  expect(alreadyHandled(task, "previous-worker", "current")).toBe(true);
});
it("a definite queue batch write failure releases its lease and preserves one admission for retry", async () => {
  const f = await fixture(), task = f.create(), save = f.delivery.save.bind(f.delivery), notify = f.delivery.notify;
  f.delivery.notify = () => {};
  let once = true;
  f.delivery.save = () => { if (once && Object.keys(f.delivery.data.batches).length) { once = false; throw Error("fixture disk failure before send"); } return save(); };
  await f.delegate(task); await expect(f.delivery.drain(f.worker)).rejects.toThrow("fixture disk failure");
  expect(f.count()).toBe(1); expect(f.send).not.toHaveBeenCalled(); expect(f.row.refreshNextRequest).toBeNull();
  f.delivery.notify = notify;
  await f.delivery.flush(); expect(f.count()).toBe(1); expect(f.send).toHaveBeenCalledOnce();
});

it("two pending phase handoffs of the same new task get exactly one task boundary", async () => {
  const f = await fixture(), task = f.create(), notify = f.delivery.notify; f.delivery.notify = () => {};
  await f.delegate(task);
  await f.delegation.delegate(f.input(task, { phaseId: task.phases[1].id, assigneeId: f.worker, instructions: "Second part of same goal", acceptanceCriteria: "No duplicate task boundary" }));
  f.delivery.notify = notify;
  await f.delivery.flush(); await f.delivery.flush();
  expect(f.count()).toBe(1); expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.row.lastTaskAdmission.taskId).toBe(task.id);
});

it("new task carries paused task State into the actual refresh injection and preserves its task record", async () => {
  const f = await fixture(), old = f.create(f.worker);
  f.todos.change(f.input(old, {actorId:f.worker}), "start"); f.todos.change(f.input(old, {actorId:f.worker}), "pause");
  const before = JSON.stringify(f.todos.raw(old.id)), task = f.create();
  await f.delegate(task); await f.delivery.flush();
  expect(f.count()).toBe(1); expect(JSON.stringify(f.todos.raw(old.id))).toBe(before);
  const saved = new AgentStates(path.join(f.root, "agent-states"), () => {}).read(f.worker);
  expect(saved.continuation.tasks[0].taskId).toBe(old.id);
  const inject = f.native.call.mock.calls.find(([m]) => m === "thread/inject_items")![1];
  expect(JSON.stringify(inject)).toContain("continuation"); expect(JSON.stringify(inject)).toContain(old.id);
});
it("a State continuation save failure blocks candidate creation and preserves queued work", async () => {
  const f = await fixture(), old = f.create(f.worker);
  f.todos.change(f.input(old, {actorId:f.worker}), "start"); f.todos.change(f.input(old, {actorId:f.worker}), "pause");
  f.todos.change(f.input(old, {phasePatch:{id:old.phases[0].id, notes:"x".repeat(3000)}}), "edit");
  f.todos.change(f.input(old, {phasePatch:{id:old.phases[1].id, notes:"y".repeat(3000)}}), "edit");
  // Both begun phases together exceed the existing bounded State contract.
  const raw = f.todos.raw(old.id); raw.phases[1].status="paused";raw.phases[1].lastStartedAt=1;
  const task=f.create(); await f.delegate(task); await f.delivery.flush();
  expect(f.count()).toBe(0);expect(f.row.codexThreadId).toBe("old");expect(f.send).not.toHaveBeenCalled();
  expect(activeDelegation(f.todos.raw(task.id),task.phases[0].id).delivery.state).toBe("pending");
});
