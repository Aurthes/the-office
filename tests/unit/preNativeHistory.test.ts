// @vitest-environment node
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, afterAll, expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { CodexOfficeStore } = require("../../server/codex-office-store");
const { loadConversationHistoryPage: ordinary, loadContinuousHistoryPage: continuous } = require("../../server/codex-session-history");
function historyDeps(store: InstanceType<typeof CodexOfficeStore>) {
  return { store, controls: { state: () => ({ historyEpoch: "0" }), observeHistory: vi.fn() }, userSends: { observe: vi.fn() } };
}
function nativeFixture() {
  return { call: vi.fn(async (method: string, ..._params: [{ threadId: string }?]) => {
    void _params;
    if (method === "thread/start") return { thread: { id: "first-native" } };
    if (method === "thread/timeline/list") return { data: [{ type: "item", turnId: "first-turn", item: { id: "answer", type: "agentMessage", text: "First answer" } }], nextCursor: null };
    throw Error(`Unexpected native call: ${method}`);
  }) };
}
let directory: string, store: InstanceType<typeof CodexOfficeStore>, id: string;
let native: ReturnType<typeof nativeFixture>, deps: ReturnType<typeof historyDeps>;
beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "office-pre-native-"));
  native = nativeFixture();
  store = new CodexOfficeStore(directory, native);
  id = (await store.createSession({ name: "New employee", workspace: directory, requestId: "fixture-recruit", templateId: null })).threadId;
  deps = historyDeps(store);
});
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));
it("both history owners return an honest empty page without native, save or journal effects", async () => {
  const before = fs.readFileSync(store.file, "utf8"), row = JSON.stringify(store.get(id)), save = vi.spyOn(store, "save");
  const empty = { threadId: id, messages: [], nextCursor: null, historyEpoch: "0", readOnly: false };
  expect(await ordinary(deps, id)).toEqual(empty);
  expect(await continuous(deps, id)).toEqual({ ...empty, historyEnd: "start" });
  expect(native.call).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
  expect(deps.controls.observeHistory).not.toHaveBeenCalled(); expect(deps.userSends.observe).not.toHaveBeenCalled();
  expect(JSON.stringify(store.get(id))).toBe(row); expect(fs.readFileSync(store.file, "utf8")).toBe(before);
  save.mockRestore();
});
it("pre-native default reads do not accept explicit versions, cursors or invalid directories", async () => {
  for (const selector of [1, 2, 0, "bad", null]) await expect(ordinary(deps, id, undefined, undefined, selector)).rejects.toThrow();
  for (const cursor of ["bad", "", null, Buffer.from(JSON.stringify({ employee: "foreign" })).toString("base64url")]) {
    await expect(ordinary(deps, id, cursor)).rejects.toThrow(); await expect(continuous(deps, id, cursor)).rejects.toThrow();
  }
  const row = store.get(id);
  for (const patch of [{ conversationVersion: 2 }, { previousConversations: [{}] }, { conversationVersion: 0 }]) {
    Object.assign(row, patch);
    await expect(ordinary(deps, id)).rejects.toThrow(); await expect(continuous(deps, id)).rejects.toThrow();
    delete row.conversationVersion; delete row.previousConversations;
  }
  expect(native.call).not.toHaveBeenCalled();
});
it("first native binding preserves identity and derived v1 works without stored version metadata", async () => {
  const row = store.get(id);
  await store.ensureThread(row);
  expect(row.id).toBe(id); expect(row.codexThreadId).toBe("first-native"); expect(row.conversationVersion).toBeUndefined();
  expect(await ordinary(deps, id)).toMatchObject({ conversationVersion: 1, readOnly: false, messages: [{ content: "First answer" }] });
  expect(await continuous(deps, id)).toMatchObject({ conversationVersion: 1, pageVersion: 1, historyEnd: "start", messages: [{ conversationVersion: 1, readOnly: false }] });
  expect(native.call.mock.calls.filter(([method]) => method === "thread/start")).toHaveLength(1);
  expect(native.call.mock.calls.filter(([method]) => method === "thread/timeline/list").every(([, params]) => params?.threadId === "first-native")).toBe(true);
});
