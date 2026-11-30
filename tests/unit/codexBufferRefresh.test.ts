// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { refreshFacts } = require("../../server/codex-session-refresh-facts");
const { OfficeUserSends } = require("../../server/office-user-sends");
const { CodexSessionRefresh } = require("../../server/codex-session-refresh");
const { CodexBufferRefresh } = require("../../server/codex-buffer-refresh");
const { CodexSessionControls } = require("../../server/codex-session-controls");
const { OfficeDelivery } = require("../../server/office-delivery");
const { OfficeReplyContext } = require("../../server/office-reply-context");
const { createTaskHandoffRefresh } = require("../../server/codex-task-handoff-refresh");
const roots: string[] = [], journals: Array<{ close(): void }> = [];
beforeEach(() => {
  const write = fs.writeFileSync;
  vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => write(file, data,
    roots.some(root => String(file).startsWith(root + path.sep)) && options && typeof options === "object" ? { ...options, flush: false } : options));
});
afterEach(() => { journals.splice(0).forEach(j => j.close()); roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })); vi.restoreAllMocks(); vi.useRealTimers(); });
const payload = (message: string) => ({ message, attachments: [], references: [], sourcePurpose: null });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "buffer-refresh-")); roots.push(root);
  const journal = new OfficeUserSends(root, { generation: () => 1 }); journals.push(journal);
  const row = { id: "employee", name: "Worker", codexThreadId: "old", conversationVersion: 1, historyEpoch: "0", settings: { accessMode: ":workspace" },
    workspace: "/work", projectId: "project", recovery: {}, refreshNextRequest: null as null | { id: string; operationId?: string; dispatchRequestId?: string; version?: number }, refreshOperations: {} as Record<string, { status: string; oldConversationUsable?: boolean; continuation?: unknown }> };
  const state = { turnStateKnown: true, activeTurnId: "old-turn" as string | null, lastTurnId: "old-turn" as string | null, turnStatus: "inProgress" as string | null,
    turnVersion: 1, historyEpoch: "0", inputStopVersion: 0, pendingSends: 0, startDispatch: null, retry: null, autoStarting: null, editCommit: null, editUncertain: null };
  const origin = { questions: [{ id: "original-q", sources: [{ threadId: row.id, turnId: "old-turn", itemId: "original-item" }] }] };
  const controls = { state: () => state, userSending: new Map(), sends: new Map(), attach: vi.fn(async () => false), refreshTurn: vi.fn(async () => ({})),
    approvalCount: () => 0, questions: () => [], prepareInput: vi.fn(async (_id: string, text: string) => [{ type: "text", text }]), send: vi.fn() };
  const store = { data: { sessions: [row] }, get: () => row, save: vi.fn(), starting: new Set(), inflight: new Map(), mutableOperations: new Map(),
    pendingQuestions: () => [], companyContext: () => ({ role: "Worker" }), todoContext: () => ({}), sessionFolders: () => ["/work"] };
  const native = { ready: true, scopeGeneration: 1, call: vi.fn(async (method: string, p: { threadId: string }) => {
    if (method === "thread/turns/list") return { data: p.threadId === "old" ? [{ id: "old-turn", status: "completed" }] : [] };
    if (method === "thread/resume") return { model: "pinned", modelProvider: "openai", reasoningEffort: "high" };
    if (method === "thread/start") return { thread: { id: "new" }, model: "pinned", modelProvider: "openai", reasoningEffort: "high" };
    if (method === "thread/inject_items") return {};
    throw Error("Unexpected native model call " + method);
  }) };
  const saved = { revision: 0, sections: {} };
  const refresh = new CodexSessionRefresh({ store, controls, native, states: { read: () => saved }, facts: () => [],
    context: { packet: () => ({ items: [] }), taskIds: () => [], taskRelated: () => false },
    committed: (_id: string, epoch: string) => Object.assign(state, { activeTurnId: null, lastTurnId: null, turnStatus: null, historyEpoch: epoch, turnVersion: state.turnVersion + 1 }),
  });
  const delivery = { pending: vi.fn((): object[] => []), inflight: new Map(), urgentInflight: new Map(), notify: vi.fn() };
  // These mechanics fixtures use a definite single-origin input and a positive
  // handoff receipt. They do not choose the production mixed/settlement policy.
  const settle = vi.fn(async () => {}), validate = vi.fn(() => {});
  const buffer = new CodexBufferRefresh({ refresh, journal, delivery, replyContext: { current: () => origin }, validate, settle,
    historyItems: vi.fn(async (_id: string, inputs: Array<{ uid: string; payload: { message: string } }>) => inputs.map(input => ({ type: "message", role: "user", content: [{ type: "input_text", text: input.payload.message + ":" + input.uid }] }))),
  });
  controls.send.mockImplementation(async (_id: string, _text: string, requestId: string, _attachments: string[], options: { userSend?: { queuedFor: string } }) => {
    expect(refresh.sendAllowed(row.id, requestId)).toBe(true);
    const result = { status: "started", turnId: "continued-turn" };
    if (options.userSend) { journal.bindQueued(row.id, requestId, options.userSend.queuedFor, { epoch: state.historyEpoch, nativeThreadId: row.codexThreadId }); journal.dispatch(row.id, requestId, result.turnId, row.codexThreadId); journal.accepted(row.id, requestId, result, row.codexThreadId); }
    return result;
  });
  journal.admit(row.id, "original", payload("First message"), { epoch: "0", nativeThreadId: "old" });
  journal.remember(row.id, "original", [{ uid: "original", sourceKind: "human", payload: payload("First message") }], { epoch: "0", nativeThreadId: "old" });
  journal.acknowledgeInput(row.id, "original", "old-turn", "old");
  journal.observe(row.id, [{ role: "user", id: "old-turn:original-item", clientId: "original", turnId: "old-turn", content: "First message" }], "0", "old");
  const input = { threadId: row.id, startUID: "original", requestId: "from-original", decision: "new-topic" };
  const complete = async () => { Object.assign(state, { activeTurnId: null, lastTurnId: "old-turn", turnStatus: "completed" }); buffer.terminal(row.id, { id: "old-turn", status: "completed" }); await refresh.inflight.get(`${row.id}:${input.requestId}`); };
  return { row, state, journal, controls, store, native, refresh, buffer, input, origin, complete, settle, validate, delivery, root };
}
function responsibilities(f: ReturnType<typeof fixture>) {
  const todos = { rows: new Map<string, unknown>() };
  const deps = { store: f.store, controls: f.controls, userSends: f.journal,
    delivery: { data: { messages: {}, batches: {} }, sources: () => [], inflight: new Map(), urgentInflight: new Map() },
    delegation: { inflight: new Map() }, schedules: { data: { tasks: [] } }, voice: {},
    workspace: { starts: new Map(), snapshot: () => null }, todos, reservation: {}, stopping: () => false };
  f.refresh.facts = (id: string, trigger: unknown, mode: string) => refreshFacts(deps, id, trigger, mode);
  return () => todos.rows.set("active", { id: "active", code: "T-active", ownerId: f.row.id, executionMode: "phases", phases: [{ id: "work", assigneeId: f.row.id, status: "running" }] });
}
it("rejects message refresh with employee responsibility without native, buffered-input or business side effects", async () => {
  const f = fixture(), add = responsibilities(f); add();
  const before = structuredClone(f.journal.data);
  await expect(f.buffer.request(f.input)).rejects.toThrow("Current task responsibility in T-active");
  expect(f.row.codexThreadId).toBe("old"); expect(f.row.conversationVersion).toBe(1);
  expect(f.native.call).not.toHaveBeenCalled(); expect(f.controls.send).not.toHaveBeenCalled();
  expect(f.journal.data).toEqual(before); expect(f.buffer.active.has(f.row.id)).toBeFalsy();
});
it("message refresh with no employee responsibility still continues original inputs and source", async () => {
  const f = fixture(); responsibilities(f);
  await expect(f.buffer.request(f.input)).resolves.toMatchObject({ status: "waiting" });
  await f.complete();
  expect(f.row.codexThreadId).toBe("new"); expect(f.controls.send).toHaveBeenCalledOnce();
  expect(f.controls.send.mock.calls[0][4].replyContext).toEqual(f.origin);
  expect(f.journal.recent(f.row.id)).toEqual([]);
});
it("responsibility acquired while awaiting normal completion blocks before creating a native", async () => {
  const f = fixture(), add = responsibilities(f); await f.buffer.request(f.input); add();
  await f.complete();
  expect(f.row.codexThreadId).toBe("old"); expect(f.native.call).not.toHaveBeenCalled();
  expect(f.controls.send).not.toHaveBeenCalled(); expect(f.journal.recent(f.row.id)[0].uid).toBe("original");
  expect(f.row.refreshOperations[f.input.requestId]).toMatchObject({ status: "failed", oldConversationUsable: true });
});
it("responsibility acquired during candidate preparation blocks the final message mapping commit", async () => {
  const f = fixture(), add = responsibilities(f), call = f.native.call.getMockImplementation()!;
  f.native.call.mockImplementation(async (method, params) => {
    const result = await call(method, params);
    if (method === "thread/inject_items" && params.threadId === "new") add();
    return result;
  });
  await f.buffer.request(f.input); await f.complete();
  expect(f.row.codexThreadId).toBe("old"); expect(f.row.conversationVersion).toBe(1);
  expect(f.controls.send).not.toHaveBeenCalled(); expect(f.journal.recent(f.row.id)[0].uid).toBe("original");
  expect(f.row.refreshOperations[f.input.requestId]).toMatchObject({ status: "failed", oldConversationUsable: true });
});
it("returns while the caller is active, ignores another completion and continues the inclusive suffix once after the exact normal completion", async () => {
  const f = fixture(); expect(await f.buffer.request(f.input)).toMatchObject({ status: "waiting", endTurnRequired: true });
  f.buffer.terminal(f.row.id, { id: "another-turn", status: "completed" }); expect(f.controls.send).not.toHaveBeenCalled();
  await f.complete(); expect(f.row.codexThreadId).toBe("new"); expect(f.controls.send).toHaveBeenCalledOnce();
  expect(f.controls.send.mock.calls[0][4]).toMatchObject({ continuation: true, replyContext: f.origin });
  expect(f.row.refreshOperations[f.input.requestId].status).toBe("completed"); expect(f.journal.recent(f.row.id)).toEqual([]);
  await f.buffer.request(f.input); expect(f.controls.send).toHaveBeenCalledOnce();
});
it("accepts human arrivals as healthy queued input and starts the new context with their original UID", async () => {
  const f = fixture(); await f.buffer.request(f.input);
  expect(await f.buffer.queueUser(f.row.id, "Second fragment", "second", [], { userSend: {} })).toMatchObject({ status: "queued", journalId: "second" });
  expect(f.journal.summary(f.row.id).reviewCount).toBe(0); expect(f.controls.send).not.toHaveBeenCalled();
  await f.complete(); expect(f.controls.send.mock.calls[0][2]).toBe("second");
  expect(f.journal.get(f.row.id, "second")).toMatchObject({ state: "accepted", payload: payload("Second fragment") });
});
it("throws before reset when the start UID is missing or an uncached input breaks range coverage", async () => {
  const f = fixture(); await expect(f.buffer.request({ ...f.input, startUID: "missing" })).rejects.toThrow(/missing/);
  f.journal.gap(f.row.id, "control", { epoch: "0", nativeThreadId: "old" });
  await expect(f.buffer.request(f.input)).rejects.toThrow(/complete message range/);
  expect(f.row.codexThreadId).toBe("old"); expect(f.native.call).not.toHaveBeenCalled();
});
it("rechecks expiry after the requesting old turn ends, without pinning or seeking history", async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); const f = fixture(); await f.buffer.request(f.input);
  vi.setSystemTime(Date.now() + 15 * 60 * 1000); await f.complete();
  expect(f.row.codexThreadId).toBe("old"); expect(f.row.refreshOperations[f.input.requestId].status).toBe("failed"); expect(f.native.call).not.toHaveBeenCalled();
});
it("failed or interrupted old turns cannot authorize a switch and accepted unsent input remains inspectable", async () => {
  const f = fixture(); await f.buffer.request(f.input); await f.buffer.queueUser(f.row.id, "Held", "held", [], { userSend: {} });
  f.buffer.terminal(f.row.id, { id: "old-turn", status: "interrupted" });
  expect(f.row.codexThreadId).toBe("old"); expect(f.controls.send).not.toHaveBeenCalled();
  expect(f.journal.list(f.row.id).items[0]).toMatchObject({ id: "held", state: "queued-paused" });
  expect(f.journal.read(f.row.id, "held").payload.message).toBe("Held");
});
it("a lost continuation ACK keeps the committed mapping and unconsumed source, never starting another candidate or replay", async () => {
  const f = fixture(); await f.buffer.request(f.input); f.controls.send.mockRejectedValueOnce(Error("ACK lost"));
  await f.complete(); expect(f.row.codexThreadId).toBe("new"); expect(f.row.refreshOperations[f.input.requestId]).toMatchObject({ status: "uncertain", oldConversationUsable: false });
  expect(f.journal.recent(f.row.id)).toHaveLength(1);
  await f.buffer.request(f.input); expect(f.controls.send).toHaveBeenCalledOnce();
});
it("consumption waits for the explicit settlement milestone, not mapping commit alone", async () => {
  const f = fixture(); let release!: () => void, entered!: () => void; const atSettlement = new Promise<void>(resolve => { entered = resolve; });
  f.settle.mockImplementationOnce(async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); });
  await f.buffer.request(f.input); const completed = f.complete(); await atSettlement;
  expect(f.row.codexThreadId).toBe("new"); expect(f.journal.recent(f.row.id)).toHaveLength(1);
  release(); await completed; expect(f.journal.recent(f.row.id)).toEqual([]);
});

it("throws for a mixed or uncertain normal-turn decision without changing the employee", async () => {
  const f = fixture();
  await expect(f.buffer.request({ ...f.input, decision: "uncertain" })).rejects.toThrow(/uncertain/);
  await expect(f.buffer.request({ ...f.input, decision: "mixed" })).rejects.toThrow(/mixed/);
  expect(f.native.call).not.toHaveBeenCalled(); expect(f.row.codexThreadId).toBe("old");
});
it("keeps known ingress order across human and Agent sources without sorting their timestamps", async () => {
  const f = fixture(); await f.buffer.request(f.input);
  const first = { id: "agent-first", recipient: f.row.id, sender: { source: "agent", id: "sender" }, message: "fragment", state: "pending", createdAt: Date.now() };
  f.delivery.pending.mockReturnValue([first]); f.buffer.captureInbox(f.row.id);
  await f.buffer.queueUser(f.row.id, "human next", "human-next", [], { userSend: {} });
  const last = { ...first, id: "agent-last", createdAt: first.createdAt - 100 };
  f.delivery.pending.mockReturnValue([last, first]); f.buffer.captureInbox(f.row.id);
  expect(f.buffer.selection(f.buffer.active.get(f.row.id)).ordered.map((input: { uid: string }) => input.uid)).toEqual(["agent-first", "human-next", "agent-last"]);
  f.buffer.terminal(f.row.id, { id: "old-turn", status: "interrupted" });
});
it("rejects an eleven-member requested range before creating a native candidate", async () => {
  const f = fixture(); await f.buffer.request(f.input);
  for (let i = 0; i < 10; i++) await f.buffer.queueUser(f.row.id, "fragment", "held-" + i, [], { userSend: {} });
  await f.complete(); expect(f.row.codexThreadId).toBe("old");
  expect(f.row.refreshOperations[f.input.requestId].status).toBe("failed"); expect(f.native.call).not.toHaveBeenCalled();
});
it("rejects specialized bindings and preserves the original source/question metadata in raw text history", async () => {
  const { validateBufferInputs, bufferHistoryItems } = require("../../server/codex-buffer-inputs");
  expect(() => validateBufferInputs([{ payload: { references: [{ kind: "skill", id: "s" }] } }])).toThrow(/Skill\/App/);
  expect(() => validateBufferInputs([{ payload: { references: [{ kind: "app", id: "a" }] } }])).toThrow(/Skill\/App/);
  const f = fixture(), inputs = f.journal.suffix(f.row.id, "original", { epoch: "0", nativeThreadId: "old" });
  const items = await bufferHistoryItems(f.controls, f.row.id, inputs, { operationId: f.input.requestId, context: f.origin });
  expect(items[0].content[0].text).toContain("original-q");
  expect(items[0].content[0].text).toContain("original-item");
  expect(items[1]).toMatchObject({ type: "message", role: "user" });
  expect(items[1].content[1].text).toContain('"uid":"original"');
});

function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
function nativeHarness(f: ReturnType<typeof fixture>, firstACK = Promise.resolve(), entered = () => {}) {
  const requests: Array<{ method: string; id: string; uids: string[] }> = [];
  const client = { ready: true, call: vi.fn(async (method: string, p: { input?: Array<{ type: string; text?: string }>; clientUserMessageId?: string }) => {
    if (method === "thread/turns/list") return { data: f.row.codexThreadId === "old" ? [{ id: "old-turn", status: "completed" }] : [] };
    if (method !== "turn/start" && method !== "turn/steer") return {};
    const envelope = p.input?.find(part => part.text?.startsWith("<office_message_identity>"))?.text;
    const uids = envelope ? JSON.parse(envelope.replace("<office_message_identity>", "").replace("</office_message_identity>", "")).messages.map((m: { uid: string }) => m.uid) : [];
    requests.push({ method, id: p.clientUserMessageId!, uids });
    if (requests.length === 1) { entered(); await firstACK; }
    const turnId = "continued-turn";
    real.handle({ method: "item/started", params: { threadId: f.row.id, turnId, item: { type: "userMessage", id: "item-" + requests.length,
      content: p.input, clientId: p.clientUserMessageId } } });
    return { turn: { id: turnId } };
  }) };
  const real = new CodexSessionControls(client, () => [], { userJournal: f.journal, nativeGeneration: () => 1,
    nativeThread: () => f.row.codexThreadId, conversationVersion: () => f.row.conversationVersion,
    refreshBlocked: (id: string, requestId: string) => !f.refresh.sendAllowed(id, requestId),
    refreshSettled: (id: string, requestId: string) => f.refresh.settleTrigger(id, requestId), cancelRefresh: (id: string) => f.refresh.cancel(id),
    heldInputAllowed: (id: string, requestId: string) => f.buffer.active.get(id)?.dispatchRequestId === requestId && f.journal.reviewPending(id).length === 0,
  });
  const old = { ...f.state }; Object.assign(f.state, real.state(f.row.id), old); real.states.set(f.row.id, f.state);
  f.refresh.controls = real;
  f.refresh.committed = (id: string, epoch: string) => {
    real.refreshed(id, epoch);
    Object.assign(f.state, { lastTurnId: null }, real.state(id));
    real.states.set(id, f.state);
  };
  const delivery = new OfficeDelivery({ directory: f.root, sources: () => [], update: () => {}, canSend: async (id: string) => !real.state(id).recovery.stopped || Boolean(f.buffer.active.get(id)?.deliveryUID),
    send: (id: string, message: string, requestId: string, context: object, _urgent: boolean, originalInputs: object[]) => real.send(id, message, requestId, [], {
      originalInputs, replyContext: context, ...(f.buffer.active.get(id)?.deliveryUID ? { bufferContinuation: true, dispatchGuard: () => f.buffer.dispatchGuard(f.buffer.active.get(id)) } : {}),
    }), receipt: async () => null,
  });
  f.buffer.delivery = delivery;
  delivery.onPending = (id: string) => f.buffer.captureInbox(id);
  delivery.continuationSource = (id: string) => f.buffer.active.get(id)?.deliveryUID;
  delivery.dispatchAllowed = (id: string, uid?: string) => !f.buffer.held(id) || Boolean(f.buffer.active.get(id)?.deliveryUID && (!uid || uid === f.buffer.active.get(id).deliveryUID));
  delivery.claimRefreshTrigger = (id: string, uid: string, batch: string) => f.refresh.claimTrigger(id, uid, batch);
  delivery.settleRefreshTrigger = (id: string, batch: string) => f.refresh.settleTrigger(id, batch);
  const mail = (id: string) => delivery.enqueue({ requestId: id, recipient: f.row.id, sender: { source: "agent", id: "sender" }, message: "Agent fragment" });
  return { real, client, delivery, requests, mail };
}
it("uses real controls/inbox/journal to keep postcommit Agent A before later human B and exact native identities", async () => {
  const f = fixture(), gate = deferred(), entered = deferred(), h = nativeHarness(f, gate.promise, entered.resolve);
  await f.buffer.request(f.input); const complete = f.complete(); await entered.promise;
  h.mail("agent-a");
  await f.buffer.queueUser(f.row.id, "human b", "human-b", [], { userSend: {} });
  gate.resolve(); await complete;
  expect(h.requests.map(request => request.uids)).toEqual([[], ["agent-a"], ["human-b"]]);
  expect(f.row.refreshOperations[f.input.requestId].status).toBe("completed");
  expect(f.journal.get(f.row.id, "human-b").state).toBe("confirmed");
  h.delivery.close(); h.real.close();
});
it("refuses an existing inbox same-millisecond tie instead of treating lexical ID as known arrival order", async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); const f = fixture(), h = nativeHarness(f);
  h.delivery.dispatchAllowed = () => false;
  h.mail("z-first"); h.mail("a-second"); await h.delivery.flush();
  await expect(f.buffer.request(f.input)).rejects.toThrow(/arrival order/);
  expect(f.row.codexThreadId).toBe("old"); expect(h.requests).toEqual([]);
  h.delivery.close(); h.real.close();
});
it.each(["prepare", "attach"])("real non-user controls cancel unsent continuation after Stop during %s", async stage => {
  const gate = deferred(), entered = deferred(); let canceled = false, held = false;
  const client = { ready: true, call: vi.fn(async (method: string) => {
    if (stage === "attach" && method === "thread/resume" && !held) { held = true; entered.resolve(); await gate.promise; }
    if (method === "thread/turns/list") return { data: [] };
    return {};
  }) };
  const controls = new CodexSessionControls(client, () => [], { cancelRefresh: () => { canceled = true; } });
  if (stage === "prepare") controls.options.composer = { prepare: async () => { entered.resolve(); await gate.promise; return { text: "original", items: [] }; } };
  const boundary = controls.state("employee").inputStopVersion || 0;
  const sending = controls.send("employee", "continue", "continue-id", [], { continuation: true, dispatchGuard: () => {
    if (canceled || (controls.state("employee").inputStopVersion || 0) !== boundary) throw Error("Stop cancelled unsent continuation");
  } });
  const rejected = expect(sending).rejects.toThrow(/Stop cancelled/);
  await entered.promise; const stopping = controls.stop("employee"); gate.resolve(); await stopping; await rejected;
  expect(client.call.mock.calls.some(([method]) => ["turn/start", "turn/steer"].includes(method))).toBe(false);
  controls.close();
});
it("rechecks ten-message/fifteen-minute bounds after candidate preparation, preserving old mapping", async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); const f = fixture();
  const original = f.native.call.getMockImplementation()!;
  f.native.call.mockImplementation(async (method, params) => { const result = await original(method, params); if (method === "thread/start") vi.setSystemTime(Date.now() + 15 * 60 * 1000); return result; });
  await f.buffer.request(f.input); await f.complete();
  expect(f.row.codexThreadId).toBe("old"); expect(f.row.refreshOperations[f.input.requestId].status).toBe("failed"); expect(f.controls.send).not.toHaveBeenCalled();
});

it("consumes the original suffix only for the selected UID's exact archived native batch ACK", async () => {
  const f = fixture(), h = nativeHarness(f);
  await f.buffer.request(f.input); h.mail("selected-kickoff"); await f.complete();
  const op = f.row.refreshOperations[f.input.requestId] as unknown as { continuation: { originalUID: string; dispatchRequestId: string; turnId: string }; actualDispatchRequestId: string };
  expect(op.continuation.originalUID).toBe("selected-kickoff");
  expect(op.actualDispatchRequestId).toBe(op.continuation.dispatchRequestId);
  const batch = h.delivery.archive.get("batch", op.actualDispatchRequestId);
  expect(batch.members.map((m: { id: string }) => m.id)).toEqual(["selected-kickoff"]);
  expect(batch.result.turnId).toBe(op.continuation.turnId);
  expect(h.delivery.accepted(f.row.id, "another-uid", batch.id, batch.members[0].hash)).toBeNull();
  expect(f.journal.recent(f.row.id).some((input: { uid: string }) => input.uid === "original")).toBe(false);
  h.delivery.close(); h.real.close();
});
it("keeps the original semantic Q and exact original source through a real internal continuation reply", async () => {
  const f = fixture(), h = nativeHarness(f), context = new OfficeReplyContext(f.root);
  context.record(f.row.id, { id: "old-turn:original-item", turnId: "old-turn", role: "user", content: "Original request" }, "original");
  const selected = await context.context(f.row.id, { questions: [{ key: "original", summary: "Original question" }], answering: ["original"], requestId: "select-q" });
  h.real.options.replyContext = context; f.buffer.replyContext = context;
  await f.buffer.request(f.input); await f.complete();
  expect(context.current(f.row.id).questions[0].id).toBe(selected.answering[0]);
  expect(context.current(f.row.id).questions[0].sources[0]).toMatchObject({ turnId: "old-turn", itemId: "original-item" });
  expect(context.sources(f.row.id)).toHaveLength(1);
  h.delivery.close(); h.real.close();
});
it("rejects new overflow admitted while candidate creation awaits, with old mapping and all saved inputs intact", async () => {
  const f = fixture(), gate = deferred(), entered = deferred(), original = f.native.call.getMockImplementation()!;
  f.native.call.mockImplementation(async (method, params) => { const result = await original(method, params); if (method === "thread/start") { entered.resolve(); await gate.promise; } return result; });
  await f.buffer.request(f.input); const complete = f.complete(); await entered.promise;
  for (let i = 0; i < 10; i++) await f.buffer.queueUser(f.row.id, "held", "late-" + i, [], { userSend: {} });
  gate.resolve(); await complete;
  expect(f.row.codexThreadId).toBe("old"); expect(f.controls.send).not.toHaveBeenCalled();
  expect(f.journal.pending(f.row.id).filter((r: { queuePaused?: boolean }) => r.queuePaused)).toHaveLength(10);
});

it.each([false, true])("rechecks Stop at the real Store native boundary after context injection; held human=%s", async heldHuman => {
  const { CodexOfficeStore } = require("../../server/codex-office-store");
  const f = fixture(), h = nativeHarness(f), gate = deferred(), entered = deferred(), original = h.client.call.getMockImplementation()!;
  h.client.call.mockImplementation(async (method, params) => { if (method === "thread/inject_items") { entered.resolve(); await gate.promise; } return original(method, params); });
  const store = new CodexOfficeStore(f.root, h.client); store.data.sessions = [f.row];
  store.sessionFolders = () => ["/work"]; store.contextPacket = () => ({ contextText: "fixture context", questionText: "fixture Q", contextHash: "context", questionHash: "q" });
  store.refreshFence = () => f.refresh.held(f.row.id); store.refreshDispatchAllowed = (id: string, requestId: string) => f.refresh.sendAllowed(id, requestId);
  h.real.client = store; h.real.options.usageMetadata = true;
  await f.buffer.request(f.input); if (heldHuman) await f.buffer.queueUser(f.row.id, "held body", "held-before-stop", [], { userSend: {} });
  const completed = f.complete(); await entered.promise;
  await h.real.stop(f.row.id); gate.resolve(); await completed;
  expect(h.requests).toEqual([]); expect(f.row.codexThreadId).toBe("new");
  expect(f.row.refreshOperations[f.input.requestId]).toMatchObject({ status: "cancelled", oldConversationUsable: false });
  expect(f.journal.recent(f.row.id).map((input: { uid: string }) => input.uid)).toContain("original");
  if (heldHuman) expect(f.journal.get(f.row.id, "held-before-stop")).toMatchObject({ state: "saved", queuePaused: true, payload: { message: "held body" } });
  h.delivery.close(); h.real.close();
});
it("formal real-task routing uses the same buffer entry, skips semantics, and bypasses no pending distinct task", async () => {
  const f = fixture(), entry = { id: "handoff", state: "working", workerId: f.row.id, managerId: "head", phaseId: "phase", delivery: { state: "pending" } };
  const task = { id: "task", executionMode: "phases", phases: [{ id: "phase" }], delegations: [entry] };
  const second = { id: "other-task", delegations: [{ state: "working", workerId: f.row.id, delivery: { state: "pending" } }] };
  const shared = { active: new Map(), request: vi.fn<(input: object, admission: object) => Promise<{ status: string }>>(async () => ({ status: "waiting" })) };
  const hook = createTaskHandoffRefresh({ store: f.store, todos: { raw: () => task, rows: new Map([[task.id, task], [second.id, second]]) }, refresh: f.refresh, buffer: shared });
  const source = { id: "assignment-uid", taskId: task.id, phaseId: "phase", hash: "source-hash", state: "pending", context: { role: "worker" } };
  expect(await hook.delivery(f.row.id, source, "formal assignment", () => source)).toBe(false);
  expect(shared.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: f.row.id, startUID: "assignment-uid" }), expect.objectContaining({ taskId: "task", handoffId: "handoff" }));
  expect(shared.request.mock.calls[0][0]).not.toHaveProperty("decision");
  expect(await hook.delivery(f.row.id, { id: "plain", context: {} }, "Mention task", () => null)).toBe(true);
  expect(shared.request).toHaveBeenCalledOnce();
});

it("dispatches both existing queue identities when inbox and human original UIDs are equal", async () => {
  const f = fixture(), gate = deferred(), entered = deferred(), h = nativeHarness(f, gate.promise, entered.resolve);
  await f.buffer.request(f.input); const complete = f.complete(); await entered.promise;
  h.mail("shared-uid"); await f.buffer.queueUser(f.row.id, "human body", "shared-uid", [], { userSend: {} });
  gate.resolve(); await complete;
  expect(h.requests.map(request => request.uids)).toEqual([[], ["shared-uid"], ["shared-uid"]]);
  expect(h.requests[1].id).toMatch(/^delivery-/); expect(h.requests[2].id).toBe("shared-uid");
  expect(f.journal.get(f.row.id, "shared-uid")).toMatchObject({ state: "confirmed" });
  expect(h.delivery.archive.get("message", "shared-uid").state).toBe("sent");
  expect(f.row.refreshOperations[f.input.requestId].status).toBe("completed");
  expect(f.journal.queued(f.row.id, f.input.requestId)).toEqual([]);
  h.delivery.close(); h.real.close();
});
it.each(["prepare", "attach"])("keeps held human definitely unsent and paused after Stop during %s", async stage => {
  const f = fixture(), h = nativeHarness(f), gate = deferred(), entered = deferred(); let held = false;
  await f.buffer.request(f.input); await f.buffer.queueUser(f.row.id, "saved human body", "human-stop", [], { userSend: {} });
  if (stage === "prepare") h.real.options.composer = { prepare: async (_id: string, text: string) => { entered.resolve(); await gate.promise; return { text, items: [] }; } };
  else {
    const original = h.client.call.getMockImplementation()!;
    h.client.call.mockImplementation(async (method, params) => { if (method === "thread/resume" && f.row.codexThreadId === "new" && !held) { held = true; entered.resolve(); await gate.promise; } return original(method, params); });
  }
  const complete = f.complete(); await entered.promise;
  const stopping = h.real.stop(f.row.id); gate.resolve(); await stopping; await complete;
  expect(h.requests).toEqual([]);
  expect(f.journal.get(f.row.id, "human-stop")).toMatchObject({ state: "saved", queuePaused: true, payload: { message: "saved human body" } });
  expect(f.row.refreshOperations[f.input.requestId]).toMatchObject({ status: "cancelled", oldConversationUsable: false });
  expect(f.journal.recent(f.row.id).some((input: { uid: string }) => input.uid === "original")).toBe(true);
  h.delivery.close(); h.real.close();
});
it.each(["prepare", "store"])("keeps selected inbox definitely pending and original buffer intact after Stop during %s", async stage => {
  const f = fixture(), h = nativeHarness(f), gate = deferred(), entered = deferred();
  await f.buffer.request(f.input); h.mail("inbox-stop");
  if (stage === "prepare") h.real.options.composer = { prepare: async (_id: string, text: string) => { entered.resolve(); await gate.promise; return { text, items: [] }; } };
  else {
    const { CodexOfficeStore } = require("../../server/codex-office-store");
    const original = h.client.call.getMockImplementation()!;
    h.client.call.mockImplementation(async (method, params) => { if (method === "thread/inject_items") { entered.resolve(); await gate.promise; } return original(method, params); });
    const store = new CodexOfficeStore(f.root, h.client); store.data.sessions = [f.row]; store.sessionFolders = () => ["/work"];
    store.contextPacket = () => ({ contextText: "fixture", questionText: "Q", contextHash: "context", questionHash: "q" });
    store.refreshFence = () => f.refresh.held(f.row.id); store.refreshDispatchAllowed = (id: string, requestId: string) => f.refresh.sendAllowed(id, requestId);
    h.real.client = store; h.real.options.usageMetadata = true;
  }
  const complete = f.complete(); await entered.promise;
  await h.real.stop(f.row.id); gate.resolve(); await complete;
  expect(h.requests).toEqual([]); expect(h.delivery.data.messages["inbox-stop"]).toMatchObject({ state: "pending", message: "Agent fragment" });
  expect(Object.values(h.delivery.data.batches)).toEqual([]);
  expect(f.row.refreshOperations[f.input.requestId]).toMatchObject({ status: "cancelled", oldConversationUsable: false });
  expect(f.journal.recent(f.row.id).some((input: { uid: string }) => input.uid === "original")).toBe(true);
  h.delivery.close(); h.real.close();
});
it("keeps a genuinely attempted inbox native send with lost ACK unknown, including when Stop also arrives", async () => {
  const f = fixture(), h = nativeHarness(f), original = h.client.call.getMockImplementation()!;
  h.client.call.mockImplementation(async (method, params) => { if (method === "turn/start") { f.refresh.cancel(f.row.id); throw Error("Native ACK lost after transport invocation"); } return original(method, params); });
  await f.buffer.request(f.input); h.mail("unknown-inbox"); await f.complete();
  expect(h.delivery.data.messages["unknown-inbox"].state).toBe("uncertain");
  expect(f.row.refreshOperations[f.input.requestId]).toMatchObject({ status: "uncertain", oldConversationUsable: false });
  const before = h.client.call.mock.calls.filter(([method]) => method === "turn/start").length;
  await h.delivery.flush(); expect(h.client.call.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(before);
  expect(f.journal.recent(f.row.id).some((input: { uid: string }) => input.uid === "original")).toBe(true);
  h.delivery.close(); h.real.close();
});

it.each([false, true])("lost ACK stays honestly unknown when the bounded send entry is evicted; Stop=%s", async stop => {
  const f = fixture(), h = nativeHarness(f), entered = deferred(), release = deferred(), original = h.client.call.getMockImplementation()!;
  h.client.call.mockImplementation(async (method, params) => { if (method === "turn/start") { entered.resolve(); await release.promise; throw Error("Native EOF/lost ACK"); } return original(method, params); });
  await f.buffer.request(f.input); h.mail("evicted-ack"); const complete = f.complete(); await entered.promise;
  const dispatchId = f.buffer.active.get(f.row.id).dispatchRequestId;
  for (let i = 0; i < 129; i++) { h.real.sends.set("other-send-" + i, { id: "another-employee" }); if (h.real.sends.size > 128) h.real.sends.delete(h.real.sends.keys().next().value); }
  expect(h.real.sends.has(dispatchId)).toBe(false); expect(h.real.sends.size).toBe(128);
  if (stop) await h.real.stop(f.row.id);
  release.resolve(); await complete;
  expect(h.delivery.data.messages["evicted-ack"].state).toBe("uncertain");
  expect(h.delivery.data.batches[dispatchId]).toMatchObject({ state: "uncertain" });
  expect(f.row.refreshOperations[f.input.requestId]).toMatchObject({ status: "uncertain", oldConversationUsable: false });
  expect(f.row.refreshNextRequest).toBeNull();
  expect(f.journal.recent(f.row.id).some((input: { uid: string }) => input.uid === "original")).toBe(true);
  h.delivery.close(); h.real.close();
});

it("T273 continuation delivers selected inputs despite stale shared-cache records", async () => {
  const f = fixture(), h = nativeHarness(f);
  h.real.sends.set("cache-independent-human", { id: f.row.id, dispatched: true, hash: "stale", result: { status: "started", turnId: "stale-turn" } });
  await f.buffer.request(f.input); h.mail("cache-independent");
  await f.buffer.queueUser(f.row.id, "human fragment", "cache-independent-human", [], { userSend: {} });
  await f.complete();
  expect(f.row.refreshOperations[f.input.requestId].status).toBe("completed");
  expect(h.requests.map(request => request.uids)).toEqual([["cache-independent"], ["cache-independent-human"]]);
  h.delivery.close(); h.real.close();
});
it("the scoped continuation sender permits repeat payloads while normal send dedup remains in place", async () => {
  const { CodexSessionControls } = require("../../server/codex-session-controls");
  const calls: string[] = [], client = { ready: true, call: vi.fn(async (method: string) => {
    if (method === "thread/turns/list") return { data: [] };
    if (["turn/start", "turn/steer"].includes(method)) { calls.push(method); return { turn: { id: "turn" }, turnId: "turn" }; }
    return {};
  }) };
  const controls = new CodexSessionControls(client);
  await controls.send("employee", "selected payload", "same-message", [], { bufferContinuation: true });
  await controls.send("employee", "selected payload", "same-message", [], { bufferContinuation: true });
  expect(calls).toHaveLength(2);
  await controls.send("employee", "normal", "normal-message"); await controls.send("employee", "normal", "normal-message");
  expect(calls).toHaveLength(3);
  controls.close();
});

it.each(["continuing", "uncertain"])("recovered %s T273 operation releases only its reservation and keeps unknown payload without auto sending", status => {
  const f = fixture();
  f.journal.queue(f.row.id, "retry-body", payload("protected selected payload"), f.input.requestId, { epoch: "0", nativeThreadId: "old" });
  f.journal.unknown(f.row.id, "retry-body");
  f.refresh.put(f.row, { id: f.input.requestId, bufferFrom: true, status, oldNativeThreadId: "old" });
  f.row.refreshNextRequest = { id: "retry-body", operationId: f.input.requestId };
  new CodexBufferRefresh({ refresh: f.refresh, journal: f.journal, delivery: f.delivery, replyContext: { current: () => f.origin },
    validate: f.validate, settle: f.settle, historyItems: async () => [] });
  expect(f.row.refreshOperations[f.input.requestId].status).toBe("uncertain");
  expect(f.row.refreshNextRequest).toBeNull();
  expect(f.journal.get(f.row.id, "retry-body")).toMatchObject({ state: "unknown", payload: { message: "protected selected payload" } });
  expect(f.controls.send).not.toHaveBeenCalled();
});
