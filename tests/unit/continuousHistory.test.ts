// @vitest-environment node
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { loadContinuousHistoryPage } = require("../../server/codex-session-history");
function fixture() {
  const row = { id: "employee", codexThreadId: "native3", conversationVersion: 3, previousConversations: [1,2].map(version => ({ version, nativeThreadId: `native${version}`, historyEpoch: `e${version}`, turnIds: [`t${version}`] })) };
  const state = { historyEpoch: "e3" };
  const call = vi.fn(async (_method: string, p: { conversationVersion: number; cursor?: string }) => ({ data: [{ type: "item", turnId: `t${p.conversationVersion}`, item: { id: "a", type: "agentMessage", phase: "final_answer", text: `v${p.conversationVersion}${p.cursor ? " older" : " tail"}` } }], nextCursor: null as string | null }));
  const deps = { store: { get: (id: string) => { if (id !== row.id) throw Error("Unknown employee"); return row; }, call }, controls: { state: () => state, observeHistory: vi.fn() }, userSends: { observe: vi.fn() } };
  return { deps, row, state, call, read: (cursor?: string, id = row.id) => loadContinuousHistoryPage(deps, id, cursor) };
}
it("loads only the current tail, then lazily walks retained versions with exact provenance", async () => {
  const f = fixture(); const a = await f.read();
  expect(f.call).toHaveBeenCalledTimes(1); expect(a).toMatchObject({ conversationVersion: 3, pageVersion: 3, readOnly: false, nextPageVersion: 2, messages: [{ conversationVersion: 3, readOnly: false, turnId: "t3", id: "t3:a" }] });
  const b = await f.read(a.nextCursor), c = await f.read(b.nextCursor);
  expect(b).toMatchObject({ historyEpoch: "e3", pageVersion: 2, readOnly: true, messages: [{ id: "t2:a", conversationVersion: 2, readOnly: true }] });
  expect(c).toMatchObject({ pageVersion: 1, nextCursor: null, historyEnd: "start" });
  expect(f.deps.userSends.observe).toHaveBeenCalledTimes(1); expect(f.deps.controls.observeHistory).toHaveBeenCalledTimes(1);
  expect(f.call.mock.calls.every(([m]) => m === "thread/timeline/list")).toBe(true);
});
it("exhausts a native page cursor before crossing a version, including empty public pages", async () => {
  const f = fixture(); f.call.mockImplementation(async (_m,p) => ({ data: [], nextCursor: p.cursor ? null : "native-page" }));
  const a = await f.read(); expect(a.nextPageVersion).toBe(3); expect(f.call).toHaveBeenCalledTimes(1);
  const b = await f.read(a.nextCursor); expect(b.nextPageVersion).toBe(2); expect(f.call.mock.calls[1][1].cursor).toBe("native-page");
});
it.each(["employee", "root", "rootVersion", "rootEpoch", "version"])("rejects changed %s bindings before any native page read", async field => {
  const f=fixture(),a=await f.read();const cursor=JSON.parse(Buffer.from(a.nextCursor,"base64url").toString());cursor[field]=field.endsWith("Version")||field==="version"?99:"foreign";f.call.mockClear();
  await expect(f.read(Buffer.from(JSON.stringify(cursor)).toString("base64url"))).rejects.toThrow("cursor changed");expect(f.call).not.toHaveBeenCalled();
});
it("rejects an employee switch and a context refresh during an old page read", async () => {
  const f=fixture(),a=await f.read();await expect(f.read(a.nextCursor,"other")).rejects.toThrow("Unknown employee");
  f.call.mockImplementation(async()=>{f.state.historyEpoch="new";return {data:[],nextCursor:null};});
  await expect(f.read(a.nextCursor)).rejects.toThrow("changed during");
});
it("shows missing old storage as a terminal but keeps network failures retryable", async () => {
  const f=fixture(),a=await f.read();f.call.mockRejectedValue(Object.assign(Error("Thread not found"),{code:"THREAD_NOT_FOUND"}));
  expect(await f.read(a.nextCursor)).toMatchObject({pageVersion:2,readOnly:true,messages:[],nextCursor:null,historyEnd:"unavailable"});
  f.call.mockRejectedValue(Error("network disconnected"));await expect(f.read(a.nextCursor)).rejects.toThrow("network disconnected");
});
