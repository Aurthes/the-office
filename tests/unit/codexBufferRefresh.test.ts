// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { OfficeUserSends } = require("../../server/office-user-sends");
const { CodexSessionRefresh } = require("../../server/codex-session-refresh");
const { CodexBufferRefresh } = require("../../server/codex-buffer-refresh");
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
    workspace: "/work", projectId: "project", recovery: {}, refreshOperations: {} as Record<string, { status: string; oldConversationUsable?: boolean; continuation?: unknown }> };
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
  return { row, state, journal, controls, store, native, refresh, buffer, input, origin, complete, settle, validate, delivery };
}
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
