// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { OfficeUserSends } = require("../../server/office-user-sends");
const { CodexSessionControls } = require("../../server/codex-session-controls");
const { visibleUserText } = require("../../src/lib/text/codex-visible-text");
const roots: string[] = [], owners: Array<{ close(): void }> = [];
// Unit fixtures exercise byte contents and atomic rename without paying an OS
// durability barrier per assertion. Real flushed storage is checked separately.
beforeEach(() => {
  const write = fs.writeFileSync;
  vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
    const local = roots.some(root => String(file).startsWith(root + path.sep));
    return write(file, data, local && options && typeof options === "object" ? { ...options, flush: false } : options);
  });
});
afterEach(() => { owners.splice(0).forEach(owner => owner.close()); roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })); vi.useRealTimers(); vi.restoreAllMocks(); });
function journal(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-recent-")); roots.push(root);
  const value = new OfficeUserSends(root, options); owners.push(value); return value;
}
const payload = (message = "original text") => ({ message, attachments: ["original-upload-reference"], references: [{ type: "file", path: "/original/file" }], sourcePurpose: null });
const original = (uid: string, sourceKind = "human") => ({ uid, sourceKind, payload: payload(uid) });
const boundary = { epoch: "0", nativeThreadId: "native-a" };

it("keeps the last ten per employee in dispatch order, including individual Agent batch members", () => {
  const j = journal();
  j.remember("a", "batch", Array.from({ length: 11 }, (_, n) => original(String(n), n % 2 ? "agent" : "human")), boundary);
  j.remember("b", "b-batch", [original("b")], boundary);
  expect(j.recent("a").map((row: { uid: string }) => row.uid)).toEqual(Array.from({ length: 10 }, (_, n) => String(n + 1)));
  expect(j.recent("b")).toHaveLength(1);
  expect(j.recent("a")[0]).toMatchObject({ sourceKind: "agent", dispatchId: "batch", ...boundary });
});
it("expires original input text and attachment references from disk at fifteen minutes, without waiting for new traffic", () => {
  vi.useFakeTimers(); const j = journal();
  j.remember("a", "one", [original("one")], boundary);
  vi.advanceTimersByTime(15 * 60 * 1000 - 1); expect(j.recent("a")).toHaveLength(1);
  vi.advanceTimersByTime(1); expect(j.recent("a")).toEqual([]);
  expect(JSON.parse(fs.readFileSync(j.file, "utf8")).recentInputs).toEqual([]);
});
it("confirmation clears the recovery body but keeps the short original text and unchanged attachment references", () => {
  const j = journal(); j.admit("a", "one", payload(), boundary);
  j.remember("a", "one", [{ uid: "one", sourceKind: "human", payload: payload() }], boundary);
  j.observe("a", [{ role: "user", clientId: "one", turnId: "turn" }], "0", "native-a");
  expect(j.get("a", "one").payload).toBeUndefined(); expect(j.blocked("a")).toBe(false);
  expect(j.recent("a")[0].payload).toEqual(payload());
  expect(j.read("a", "one")).toEqual({ threadId: "a", id: "one", state: "confirmed" });
});
it("TTL and ten-message eviction never remove unknown or unconfirmed recovery payloads", () => {
  vi.useFakeTimers(); const j = journal(); j.admit("a", "unknown", payload(), boundary); j.unknown("a", "unknown");
  j.remember("a", "one", [original("unknown"), ...Array.from({ length: 10 }, (_, n) => original(String(n)))], boundary);
  vi.advanceTimersByTime(15 * 60 * 1000);
  expect(j.recent("a")).toEqual([]); expect(j.read("a", "unknown").payload).toEqual(payload()); expect(j.blocked("a")).toBe(true);
});
it("reclaims the optional cache before the existing total byte cap can reject normal saved input", () => {
  const j = journal({ maxBytes: 1500 });
  j.remember("a", "batch", Array.from({ length: 10 }, (_, n) => original(String(n))), boundary);
  expect(j.recent("a").length).toBeLessThan(10);
  j.admit("a", "protected", payload("x".repeat(600)), boundary);
  expect(j.read("a", "protected").payload.message).toHaveLength(600);
  expect(fs.statSync(j.file).size).toBeLessThanOrEqual(1500);
});
it("persists the same UID, source and order across restart and does not extend TTL on a duplicate", () => {
  vi.useFakeTimers(); const j = journal(); j.remember("a", "batch", [original("one"), original("two", "agent")], boundary);
  j.close(); const loaded = new OfficeUserSends(path.dirname(j.file)); owners.push(loaded);
  expect(loaded.recent("a")).toEqual(j.recent("a"));
  vi.advanceTimersByTime(14 * 60 * 1000); loaded.remember("a", "other", [original("one")], boundary);
  vi.advanceTimersByTime(60 * 1000); expect(loaded.recent("a")).toEqual([]);
});
it("loads existing version-one journals without requiring a new cache or migration", () => {
  const j = journal(); j.admit("a", "pending", payload(), boundary); j.close();
  const data = JSON.parse(fs.readFileSync(j.file, "utf8")); delete data.recentInputs; fs.writeFileSync(j.file, JSON.stringify(data));
  const loaded = new OfficeUserSends(path.dirname(j.file)); owners.push(loaded);
  expect(loaded.recent("a")).toEqual([]); expect(loaded.read("a", "pending").payload).toEqual(payload());
});
it("does not turn a failed expiry write into a recurring millisecond retry", () => {
  vi.useFakeTimers(); const j = journal(); j.remember("a", "one", [original("one")], boundary);
  const write = vi.spyOn(fs, "writeFileSync").mockClear().mockImplementation(() => { throw new Error("disk unavailable"); });
  try {
    vi.advanceTimersByTime(15 * 60 * 1000 + 1000);
    expect(write).toHaveBeenCalledTimes(1); expect(j.unavailable).toBe(true); expect(j.recent("a")).toEqual([]);
  } finally { write.mockRestore(); }
});
it("removes transport identity from Edit's raw prose without dropping the original input identities", async () => {
  const { interruptedInput } = require("../../server/codex-session-edit");
  const client = { call: vi.fn(async (method: string) => method === "thread/turns/list" ? { data: [{ id: "turn", status: "interrupted" }] } : {
    data: [{ type: "turnStarted", turnId: "turn" }, { type: "item", turnId: "turn", item: { type: "userMessage", clientId: "uid", content: [
      { type: "text", text: "Original prose" }, { type: "text", text: '<office_message_identity>{"dispatchUID":"uid","messages":[{"uid":"uid","sourceKind":"human"}]}</office_message_identity>' },
    ] } }], nextCursor: null,
  }) };
  expect(await interruptedInput(client, "a")).toMatchObject({ text: "Original prose", clientIds: ["uid"], inputCount: 1 });
});
function controls() {
  const j = journal(), client = { ready: true, call: vi.fn(async (method: string) => method === "thread/turns/list" ? { data: [] } : { turn: { id: "turn" }, turnId: "turn" }), respond: vi.fn() };
  const c = new CodexSessionControls(client, () => [], { userJournal: j, nativeThread: () => "native-a" }); owners.push(c);
  return { j, client, c };
}
it("makes original human UID visible in the actual start and steer inputs, retaining raw prose unchanged", async () => {
  const { j, client, c } = controls();
  await c.send("a", "first", "uid-1", [], { userSend: {} });
  c.state("a").turnStateKnown = true; c.state("a").activeTurnId = "turn";
  await c.send("a", "second", "uid-2", [], { userSend: {} });
  const sends = client.call.mock.calls.filter(([method]) => ["turn/start", "turn/steer"].includes(method)) as unknown as Array<[string, { input: Array<{ text: string }>; clientUserMessageId: string }]>;
  expect(sends.map(([method]) => method)).toEqual(["turn/start", "turn/steer"]);
  sends.forEach(([, p], n) => {
    expect(p.clientUserMessageId).toBe(`uid-${n + 1}`);
    expect(p.input.at(-1)?.text).toContain(JSON.stringify({ dispatchUID: `uid-${n + 1}`, messages: [{ uid: `uid-${n + 1}`, sourceKind: "human" }] }));
    expect(visibleUserText(p.input.map(i => i.text).join("\n"))).toBe(n ? "second" : "first");
  });
  expect(j.recent("a").map((r: { payload: { message: string } }) => r.payload.message)).toEqual(["first", "second"]);
});
it("keeps Agent member UIDs distinct from their batch and sender identity; control sends do not become human messages", async () => {
  const { j, client, c } = controls();
  const originals = [{ ...original("member-a", "agent"), senderId: "worker" }, original("member-b", "agent")];
  await c.send("a", "combined text", "batch", [], { onlyIfIdle: true, originalInputs: originals });
  expect(j.recent("a").map((r: { uid: string }) => r.uid)).toEqual(["member-a", "member-b"]);
  const p = (client.call.mock.calls.find(([method]) => method === "turn/start") as unknown as [string, { input: Array<{ text: string }> }])[1];
  expect(p.input.at(-1)?.text).toContain('"senderId":"worker"'); expect(p.input.at(-1)?.text).not.toContain('"sourceKind":"human"');
  c.state("a").turnStateKnown = true; c.state("a").activeTurnId = "turn";
  await c.send("a", "control action", "control", []);
  expect(j.recent("a")).toHaveLength(2);
});
