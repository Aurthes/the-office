// @vitest-environment node
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { CodexSubagents } = require("../../server/codex-subagents");
const { sessionItem } = require("../../server/codex-session-items");
const { boundHistoryMessages, loadSessionHistoryPage } = require("../../server/codex-session-history");
const spawn = () => ({ id: "spawn", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed", senderThreadId: "parent", receiverThreadIds: ["child"], prompt: "Review permissions", agentsStates: { child: { status: "running", message: "PRIVATE_RESULT_NOT_FOR_CARD" } } });
function fixture() {
  const row = { id: "employee", codexThreadId: "parent", conversationVersion: 1, previousConversations: [] as { version: number; nativeThreadId: string; turnIds: string[] }[] };
  const raw = spawn();
  const store = { data: { sessions: [row] }, get: (id: string) => { if (id !== row.id) throw Error("Missing employee"); return row; } };
  const native = { call: vi.fn(async (method: string, p: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (method === "thread/items/read") return { data: [{ turnId: "parent-turn", item: raw }] };
    if (method === "thread/read") return { thread: { id: p.threadId, parentThreadId: "parent" } };
    if (method === "thread/timeline/list") return { data: [
      { type: "item", turnId: "ct", item: { id: "private", type: "reasoning", summary: ["HIDDEN"], content: ["SECRET"] } },
      { type: "item", turnId: "ct", item: { id: "answer", type: "agentMessage", phase: "final_answer", text: "Reviewed permissions" } },
    ], nextCursor: p.cursor ? null : "older" };
    if (method === "thread/turns/list") return { data: [{ id: "ct", status: "completed" }] };
    throw Error("Unexpected RPC: " + method);
  }) };
  const publish = vi.fn(), service = new CodexSubagents(store, native, publish);
  const p = { threadId: row.id, parentThreadId: "parent", turnId: "parent-turn", itemId: "spawn", childThreadId: "child" };
  return { row, raw, store, native, publish, service, p };
}
it("retains spawn task and agent status without confusing tool completion with child completion", () => {
  const message = sessionItem(spawn(), "parent-turn");
  expect(message.status).toBe("completed"); expect(message.collaboration.agents).toEqual([{ threadId: "child", status: "running" }]);
  expect(JSON.stringify(message)).not.toContain("PRIVATE_RESULT");
});
it("reads only the proved child, keeps IDs and pagination, and omits reasoning and writable actions", async () => {
  const f = fixture(), page = await f.service.history(f.p);
  expect(page).toMatchObject({ readOnly: true, status: "completed", conversationVersion: 1, messages: [{ id: "ct:answer", role: "assistant", content: "Reviewed permissions" }] });
  const older = await f.service.history({ ...f.p, cursor: page.nextCursor }); expect(older.nextCursor).toBeNull();
  expect(f.native.call).toHaveBeenCalledWith("thread/timeline/list", { threadId: "child", limit: 50, cursor: "older" });
  expect(f.native.call.mock.calls.every(([method]) => ["thread/read", "thread/items/read", "thread/timeline/list", "thread/turns/list"].includes(method))).toBe(true);
  expect(f.store.data.sessions).toHaveLength(1); expect(JSON.stringify(page)).not.toContain("HIDDEN");
});
it.each(["foreign parent", "foreign child", "wrong item", "wrong sender", "not child", "conflicting spawn parent"])("denies %s without reading a foreign timeline", async kind => {
  const f = fixture(), p = { ...f.p };
  if (kind === "foreign parent") p.parentThreadId = "outside";
  if (kind === "foreign child") p.childThreadId = "outside";
  if (kind === "wrong item") p.itemId = "outside";
  if (kind === "wrong sender") f.raw.senderThreadId = "outside";
  if (["not child", "conflicting spawn parent"].includes(kind)) { if (kind === "not child") f.raw.tool = "wait"; f.native.call.mockImplementation(async method => method === "thread/items/read" ? { data: [{ turnId: "parent-turn", item: f.raw }] } : { thread: { id: "child", parentThreadId: "outside" } }); }
  await expect(f.service.history(p)).rejects.toThrow();
  expect(f.native.call.mock.calls.some(([method]) => method === "thread/timeline/list")).toBe(false);
});
it("binds cursor to the complete source and reads a retained old version after parent refresh", async () => {
  const f = fixture(), page = await f.service.history(f.p);
  f.row.previousConversations = [{ version: 1, nativeThreadId: "parent", turnIds: ["parent-turn"] }]; f.row.conversationVersion = 2; f.row.codexThreadId = "new-parent";
  expect(await f.service.history({ ...f.p, cursor: page.nextCursor })).toMatchObject({ conversationVersion: 1 });
  const saved = JSON.parse(Buffer.from(page.nextCursor, "base64url").toString()); saved.child = "another";
  await expect(f.service.history({ ...f.p, cursor: Buffer.from(JSON.stringify(saved)).toString("base64url") })).rejects.toThrow(/cursor/);
});
it("uses true spawn edges for child events, rejects stale completion/start and preserves parent ownership", () => {
  const f = fixture();
  const event = (method: string, id: string, status = "completed") => ({ method, params: { threadId: "child", turn: { id, status } } });
  f.service.observe(event("turn/completed", "one")); expect(f.publish).not.toHaveBeenCalled();
  f.service.observe({ method: "item/completed", params: { threadId: "parent", item: f.raw } });
  f.service.observe(event("turn/started", "one")); f.service.observe(event("turn/completed", "one"));
  const completed = f.publish.mock.calls.length; f.service.observe(event("turn/started", "one")); expect(f.publish).toHaveBeenCalledTimes(completed);
  f.service.observe(event("turn/started", "two")); const current = f.publish.mock.calls.length;
  f.service.observe(event("turn/completed", "one")); expect(f.publish).toHaveBeenCalledTimes(current);
  f.service.observe(event("turn/started", "one")); expect(f.publish).toHaveBeenCalledTimes(current);
  expect(f.publish.mock.calls.at(-1)?.[1]).toMatchObject({ threadId: "employee", parentThreadId: "parent", status: "running" });
  f.service.observe(event("turn/completed", "two")); expect(f.publish.mock.calls.at(-1)?.[1]).toMatchObject({ status: "completed" });
  const settled = f.publish.mock.calls.length;
  f.service.observe({ method: "connection/closed" }); f.service.observe(event("turn/completed", "two")); expect(f.publish).toHaveBeenCalledTimes(settled);
});
it("recovers event relationships from native thread metadata without polling or changing the roster", () => {
  const f = fixture(); f.service.observe({ method: "thread/started", params: { thread: { id: "child", source: { subAgent: { thread_spawn: { parent_thread_id: "parent" } } } } } });
  f.service.observe({ method: "turn/completed", params: { threadId: "child", turn: { id: "ct", status: "failed" } } });
  expect(f.publish).toHaveBeenCalledWith("session.subagent.status", expect.objectContaining({ status: "errored", parentThreadId: "parent" }));
  expect(f.native.call).not.toHaveBeenCalled(); expect(f.store.data.sessions).toHaveLength(1);
});
it("bounds collaboration metadata as well as ordinary text for a full native history page", () => {
  const raw = { ...spawn(), prompt: "x".repeat(10000), receiverThreadIds: Array.from({ length: 32 }, (_, n) => `${n}-` + "a".repeat(180)) };
  const items = Array.from({ length: 100 }, (_, i) => sessionItem({ ...raw, id: String(i) }, "t"));
  const page = boundHistoryMessages(items);
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(200 * 1024);
  expect(page.some((item: { collaboration: { truncated: boolean } }) => item.collaboration.truncated)).toBe(true);
});

it("projects native subAgentActivity only with a trusted container parent, without inventing completion", () => {
  const raw = { id: "activity", type: "subAgentActivity", kind: "started", agentThreadId: "child", agentPath: "/root/reviewer" };
  expect(sessionItem(raw, "t", "parent").collaboration).toMatchObject({ parentThreadId: "parent", tool: "spawnAgent", source: "activity", activityKind: "started", prompt: "/root/reviewer", agents: [{ threadId: "child", status: "unknown" }] });
  expect(sessionItem(raw, "t")?.collaboration).toBeUndefined();
  expect(sessionItem({ ...raw, kind: "completed" }, "t", "parent").collaboration.agents[0].status).toBe("unknown");
});
it("requires explicit native parent metadata for activity-derived child reads", async () => {
  const f = fixture();
  f.native.call.mockImplementation(async (method, p) => {
    if (method === "thread/items/read") return { data: [{ turnId: "parent-turn", item: { id: "spawn", type: "subAgentActivity", kind: "started", agentThreadId: "child", agentPath: "/root/reviewer" } }] };
    if (method === "thread/read") return { thread: { id: "child", source: { subAgent: { thread_spawn: { parent_thread_id: "parent" } } } } };
    if (method === "thread/timeline/list") return { data: [], nextCursor: null };
    if (method === "thread/turns/list") return { data: [{ status: "completed" }] };
    throw Error(String(p));
  });
  expect(await f.service.history(f.p)).toMatchObject({ readOnly: true, status: "completed" });
  const implementation = f.native.call.getMockImplementation()!;
  f.native.call.mockImplementation((method,p) => method === "thread/read" ? Promise.resolve({ thread: { id: "child" } }) : implementation(method,p));
  await expect(f.service.history(f.p)).rejects.toThrow("not a child");
});

it("keeps the selected native parent on paginated activity history", async () => {
  const call = vi.fn(async () => ({ data: [{ type: "item", turnId: "t", item: { id: "a", type: "subAgentActivity", kind: "started", agentThreadId: "child", agentPath: "/root/reviewer" } }], nextCursor: null }));
  const page = await loadSessionHistoryPage(call, { id: "employee" }, undefined, undefined, 2, "retained-parent");
  expect(page.messages[0].collaboration.parentThreadId).toBe("retained-parent");
  expect(call).toHaveBeenCalledWith("thread/timeline/list", { threadId: "employee", limit: 100, conversationVersion: 2 });
});
