// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { CodexSessionControls } = require("../../server/codex-session-controls");
const { CodexSessionRefresh } = require("../../server/codex-session-refresh");
const { OfficeUserSends } = require("../../server/office-user-sends");
const { createUserSessionSend } = require("../../server/office-user-session-send");
const { refreshFacts } = require("../../server/codex-session-refresh-facts");
const { OFFICE_CHAT_TOOLS } = require("../../server/codex-session-composer");
const roots: string[] = [], owners: Array<{ close: () => void }> = [];
afterEach(() => { owners.splice(0).forEach(c => c.close()); roots.splice(0).forEach(p => fs.rmSync(p, { recursive: true, force: true })); });
const payload = (message = "new task") => ({ message, attachments: [], references: [], sourcePurpose: null });
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "refresh-admission-")); roots.push(directory);
  const row = { id: "employee", codexThreadId: "old", conversationVersion: 1, name: "Worker", workspace: "/fixture", settings: { model: null, effort: null, accessMode: ":workspace" }, refreshCheckpoint: null as unknown, refreshOperations: {} };
  let generation = 1, created = 0;
  const turns = new Map<string, Array<{ id: string; status: string }>>([["old", [{ id: "old-turn", status: "completed" }]]]);
  const native = { ready: true, get scopeGeneration() { return generation; }, call: vi.fn(async (method: string, p: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (method === "thread/turns/list") return { data: turns.get(String(p.threadId)) || [], nextCursor: null };
    if (method === "thread/resume") return { model: "model", modelProvider: "openai", reasoningEffort: "high" };
    if (method === "thread/start") { const id = "new-" + (++created); turns.set(id, []); return { thread: { id }, model: "model", modelProvider: "openai", reasoningEffort: "high" }; }
    if (method === "thread/inject_items") return {};
    if (method === "turn/start") { const turn = { id: "new-turn", status: "inProgress" }; turns.set(String(p.threadId), [turn]); return { turn }; }
    throw Error("Unexpected native RPC: " + method);
  }) };
  const store = { data: { sessions: [row] }, get: (id: string) => { if (id !== row.id) throw Error("Missing employee"); return row; }, save: vi.fn(), starting: new Set(), inflight: new Map(), mutableOperations: new Map(), companyContext: () => ({ role: "worker" }), todoContext: () => ({ tasks: [] }), sessionFolders: () => ["/fixture"], pendingQuestions: () => [], clearQuestions: vi.fn() };
  const journal = new OfficeUserSends(directory, { generation: () => generation });
  const client = { ready: true, call: (method: string, p: Record<string, unknown>) => native.call(method, { ...p, threadId: p.threadId === row.id ? row.codexThreadId : p.threadId }) };
  const controls = new CodexSessionControls(client, () => [], { userJournal: journal, nativeGeneration: () => generation, nativeThread: () => row.codexThreadId, conversationVersion: () => row.conversationVersion }); owners.push(controls);
  Object.assign(controls.state(row.id), { turnStateKnown: true, turnStatus: "completed", lastTurnId: "old-turn", inputStopVersion: 0 });
  const saved = { id: row.id, revision: 0, sections: { focus: "", decisions: "", followUp: "", links: "" } };
  const deps = { store, controls, userSends: journal, delivery: { data: { messages: {}, batches: {} }, sources: () => [], inflight: new Map(), urgentInflight: new Map() }, delegation: { inflight: new Map() }, schedules: { data: { tasks: [] } }, voice: {}, workspace: { starts: new Map(), snapshot: () => null }, todos: { rows: new Map() }, reservation: { held: false }, stopping: () => false };
  const refresh = new CodexSessionRefresh({ store, controls, native, states: { read: () => saved, context: () => saved }, facts: (id: string, trigger: unknown, mode: string) => refreshFacts(deps, id, trigger, mode), context: { tools: OFFICE_CHAT_TOOLS, packet: () => ({ items: [] }) }, committed: (id: string, epoch: string) => controls.refreshed(id, epoch) });
  controls.options.refreshBlocked = (id: string, requestId: string) => refresh.sendAllowed(id, requestId) ? false : "Refresh is preparing";
  controls.options.refreshSettled = (id: string, requestId: string) => refresh.settleTrigger(id, requestId);
  const automatic = vi.fn(async (id: string, intent: { checkpointId: string }, requestId: string) => {
    const cp = row.refreshCheckpoint as { version: number; stateRevision: number };
    return refresh.refresh({ threadId: id, mode: "automatic", requestId: "auto-" + requestId, expectedVersion: cp.version, stateRevision: cp.stateRevision, checkpointId: intent.checkpointId, independentNewTopic: true, triggerRequestId: requestId });
  });
  const account = vi.fn(async () => ({ loggedIn: true }));
  const rpc = createUserSessionSend({ store, runtime: { send: controls.send.bind(controls), requireInputAccount: async () => { if (!(await account()).loggedIn) throw Error("Sign in to Codex for Office before sending"); } }, refresh, automaticRefresh: automatic, userUsage: () => ({}) });
  const cp = refresh.checkpoint({ threadId: row.id, requestId: "checkpoint", expectedVersion: 1, stateRevision: 0, turnId: "old-turn", closedScope: { kind: "conversation" }, noUntrackedWork: true, noPendingReports: true });
  const input = { threadId: row.id, requestId: "new-input", message: "new task", refreshIntent: { checkpointId: cp.id, independentNewTopic: true } };
  return { row, controls, journal, refresh, automatic, account, native, rpc, input, deps, setGeneration: (n: number) => { generation = n; }, createCount: () => created };
}
it("a confirmed duplicate returns its existing receipt without refreshing or dispatching", async () => {
  const f = fixture(), p = f.input;
  f.journal.admit(p.threadId, p.requestId, payload(), { epoch: "0", nativeThreadId: "old" });
  f.journal.accepted(p.threadId, p.requestId, { status: "started", turnId: "old-turn" }, "old");
  f.journal.observe(p.threadId, [{ role: "user", clientId: p.requestId, turnId: "old-turn" }], "0", "old");
  expect(await f.rpc(p, p.message)).toEqual({ status: "started", turnId: "old-turn" });
  expect(f.createCount()).toBe(0); expect(f.automatic).not.toHaveBeenCalled(); expect(f.row.conversationVersion).toBe(1);
});
it.each(["conflict", "long ID", "oversized payload", "invalid attachment", "invalid reference", "prior dispatch"])("rejects %s before lifecycle effects", async kind => {
  const f = fixture(), p = { ...f.input, attachments: [] as string[], references: [] as unknown[] };
  if (kind === "conflict") f.journal.admit(p.threadId, p.requestId, payload("different"), { epoch: "0", nativeThreadId: "old" });
  if (kind === "long ID") p.requestId = "x".repeat(101);
  if (kind === "oversized payload") p.message = "x".repeat(130 * 1024);
  if (kind === "invalid attachment") p.attachments = ["not-an-upload"];
  if (kind === "invalid reference") { p.references = [{}]; f.controls.options.composer = { prepare: () => { throw Error("Invalid composer reference"); } }; }
  if (kind === "prior dispatch") f.controls.sends.set(p.requestId, { id: "other" });
  await expect(f.rpc(p, p.message)).rejects.toThrow();
  expect(f.createCount()).toBe(0); expect(f.automatic).not.toHaveBeenCalled(); expect(f.row.codexThreadId).toBe("old");
  expect(f.native.call.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
});
it("concurrent retries of one new RPC share one automatic refresh and one journal dispatch", async () => {
  const f = fixture();
  const result = await Promise.all([f.rpc(f.input, f.input.message), f.rpc(f.input, f.input.message)]);
  expect(result[0]).toEqual(result[1]); expect(result[0]).toMatchObject({ status: "started", refresh: { status: "completed" } });
  expect(f.automatic).toHaveBeenCalledOnce(); expect(f.createCount()).toBe(1);
  expect(f.native.call.mock.calls.filter(([m]) => m === "turn/start")).toHaveLength(1);
  expect(f.journal.get(f.row.id, f.input.requestId).nativeThreadId).toBe("new-1");
  expect(f.controls.userSending.size).toBe(0);
});
it("the exact input claim blocks manual refresh while auth/preparation yields without self-blocking automatic refresh", async () => {
  const f = fixture(); let release!: () => void; let entered!: () => void;
  const preparing = new Promise<void>(r => { entered = r; });
  f.controls.options.composer = { prepare: () => new Promise(r => { release = () => r({ text: "new task", items: [] }); entered(); }) };
  const send = f.rpc(f.input, f.input.message); await preparing;
  expect((await f.refresh.status(f.row.id)).blockers).toContain("A user input is being prepared");
  expect(await f.refresh.refresh({ threadId: f.row.id, requestId: "manual", mode: "manual", expectedVersion: 1, stateRevision: 0 })).toMatchObject({ status: "blocked" });
  release(); expect(await send).toMatchObject({ status: "started", refresh: { status: "completed" } });
});
it.each(["Stop", "restart"])("%s during prepared input cancels before dispatch and releases the claim", async change => {
  const f = fixture(); f.automatic.mockImplementation(async () => { if (change === "Stop") f.controls.state(f.row.id).inputStopVersion++; else f.setGeneration(2); return { status: "skipped" }; });
  await expect(f.rpc(f.input, f.input.message)).rejects.toThrow(/cancelled/);
  expect(f.native.call.mock.calls.some(([m]) => m === "turn/start")).toBe(false); expect(f.controls.userSending.size).toBe(0);
});
it("an earlier Stop counter survives a successful refresh without cancelling the new exact input", async () => {
  const f = fixture(); f.controls.state(f.row.id).inputStopVersion = 3;
  expect(await f.rpc(f.input, f.input.message)).toMatchObject({ status: "started", refresh: { status: "completed" } });
  expect(f.controls.state(f.row.id).inputStopVersion).toBe(3);
});

it("a retry delayed in account lookup returns the first receipt after the conversation version changes", async () => {
  const f = fixture(); let release!: () => void; let count = 0;
  f.account.mockImplementation(() => ++count === 1 ? Promise.resolve({ loggedIn: true }) : new Promise(r => { release = () => r({ loggedIn: true }); }));
  const first = f.rpc(f.input, f.input.message), second = f.rpc(f.input, f.input.message);
  const receipt = await first; expect(f.row.conversationVersion).toBe(2); release();
  expect(await second).toEqual(receipt); expect(f.createCount()).toBe(1); expect(f.automatic).toHaveBeenCalledOnce();
});
it.each(["pending", "bytes"])("known global journal %s capacity rejects before refresh with no lease, claim or writes", async kind => {
  const f = fixture(); f.journal.admit("other", "other-input", payload("retained other input"), { epoch: "0" });
  if (kind === "pending") f.journal.maxPending = 1;
  else f.journal.maxBytes = Buffer.byteLength(JSON.stringify(f.journal.data)) + 50;
  const before = fs.readFileSync(f.journal.file, "utf8"), revision = f.journal.data.revision;
  await expect(f.rpc(f.input, f.input.message)).rejects.toThrow("capacity is full");
  expect(f.automatic).not.toHaveBeenCalled(); expect(f.createCount()).toBe(0); expect(f.row.conversationVersion).toBe(1);
  expect(f.row).not.toHaveProperty("refreshNextRequest"); expect(f.controls.userSending.size).toBe(0);
  expect(f.journal.data.revision).toBe(revision); expect(fs.readFileSync(f.journal.file, "utf8")).toBe(before);
});
it("admission preflight is nonmutating and shares confirmed-receipt pruning with final commit", () => {
  const f = fixture(); f.journal.admit("other", "old", payload(), { epoch: "0", nativeThreadId: "other-native" });
  f.journal.accepted("other", "old", { status: "started", turnId: "other-turn" }, "other-native");
  f.journal.observe("other", [{ role: "user", clientId: "old", turnId: "other-turn" }], "0", "other-native");
  f.journal.admit("other", "old-two", payload(), { epoch: "0", nativeThreadId: "other-native" });
  f.journal.accepted("other", "old-two", { status: "started", turnId: "other-turn-two" }, "other-native");
  f.journal.observe("other", [{ role: "user", clientId: "old-two", turnId: "other-turn-two" }], "0", "other-native");
  f.journal.maxReceipts = 1;
  const before = fs.readFileSync(f.journal.file, "utf8"), revision = f.journal.data.revision;
  const prepared = f.journal.preflight(f.row.id, "new", payload(), { epoch: "0" });
  expect(f.journal.data.rows.filter((r: {state: string}) => r.state === "confirmed")).toHaveLength(2);
  expect(prepared.created).toBe(true); expect(f.journal.data.revision).toBe(revision); expect(fs.readFileSync(f.journal.file, "utf8")).toBe(before);
  f.journal.admit(f.row.id, "new", payload(), { epoch: "0" });
  expect(f.journal.get(f.row.id, "new")).toBeDefined();
  expect(f.journal.data.rows.filter((r: {state: string}) => r.state === "confirmed")).toHaveLength(1);
});
it("a cross-employee capacity race after valid preflight rejects final admit and releases only its exact reservation", async () => {
  const f = fixture(), automatic = f.automatic.getMockImplementation()!; f.journal.maxPending = 1;
  f.automatic.mockImplementation(async (...args) => { const result = await automatic(...args); f.journal.admit("other", "racing-input", payload(), { epoch: "0" }); return result; });
  await expect(f.rpc(f.input, f.input.message)).rejects.toThrow("capacity is full");
  expect(f.createCount()).toBe(1); expect(f.row.conversationVersion).toBe(2);
  expect(f.row).toHaveProperty("refreshNextRequest", null); expect(f.controls.userSending.size).toBe(0);
  expect(f.native.call.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
  expect(f.journal.get("other", "racing-input").payload.message).toBe("new task");
});
