// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { OfficeSessionRuntime } = require("../../server/office-session-runtime");
const { coldAntigravityHistory } = require("../../server/antigravity-cold-history");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const unknown = { role: "user", status: "interrupted", delivery: "unknown", content: "unconfirmed input",
  turnId: "old-turn", clientId: "old-request" };
const reply = (content: string) => ({ role: "assistant", status: "completed", content });

async function chat(items: object[]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cold-handoff-")));
  dirs.push(dir);
  const id = "3e8ad16d-e596-4e85-bd21-dc44c6f60c06";
  mkdirSync(join(dir, "antigravity"));
  const file = join(dir, "antigravity", id + ".json");
  const transcript = JSON.stringify({ items });
  writeFileSync(file, transcript);
  const row = { id, runtimeProvider: "antigravity", inputProvider: "codex" };
  const store = { get: () => row, save() {}, data: { runtimeSelection: { provider: "codex", handoffAllowed: true }, sessions: [row] } };
  const send = vi.fn(async (_id: string, _message: string, _requestId: string, _files: unknown[], _details: { handoffContext: string }) => ({ status: "started", turnId: "new-turn" }));
  const runtime = new OfficeSessionRuntime(store, "codex", () => ({
    id: "codex", start() {}, ready: () => true, send,
  }), { readCold: (_provider: string, binding: object) => coldAntigravityHistory(dir, id, binding) });
  await runtime.start();
  const inputRoute = runtime.userRoute({ threadId: id, provider: "codex", routeRevision: "0", targetRevision: runtime.settingsTarget().revision });
  return { runtime, inputRoute, send, id, row, unchanged: () => expect(readFileSync(file, "utf8")).toBe(transcript) };
}

it("displays the delivery status and hands off only the newer messages when the count limit is reached", async () => {
  const replies = Array.from({ length: 24 }, (_, i) => reply("reply " + i));
  const { runtime, inputRoute, send, id, unchanged } = await chat([unknown, ...replies]);
  let page = await runtime.history(id);
  expect(page.messages.at(-1)).toMatchObject(replies.at(-1)!);
  while (page.nextCursor) page = await runtime.history(id, { cursor: page.nextCursor });
  expect(page.messages[0]).toMatchObject(unknown);
  await expect(runtime.send(id, "Continue", "fresh-request", [], { inputRoute })).resolves.toMatchObject({ status: "started" });
  const excerpt = JSON.parse(send.mock.calls[0][4].handoffContext.split("\n")[1]);
  expect(excerpt).toEqual(replies.map(({ role, content }) => ({ role, text: content })));
  expect(send).toHaveBeenCalledTimes(1);
  unchanged();
});

it("uses the verified suffix when it fills the byte budget before the count limit", async () => {
  const { runtime, inputRoute, send, id } = await chat([unknown, ...["a", "b", "c"].map(x => reply(x.repeat(4000)))]);
  await expect(runtime.send(id, "Continue", "fresh-request", [], { inputRoute })).resolves.toMatchObject({ status: "started" });
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([unknown.content, ""])("omits an unconfirmed input from a fresh handoff even when recent (%s)", async content => {
  const { runtime, inputRoute, send, id, unchanged } = await chat([reply("verified"), { ...unknown, content }]);
  await expect(runtime.send(id, "Continue", "fresh-request", [], { inputRoute })).resolves.toMatchObject({ status: "started" });
  const excerpt = JSON.parse(send.mock.calls[0][4].handoffContext.split("\n")[1]);
  expect(excerpt).toEqual([{ role: "assistant", text: "verified" }]);
  unchanged();
});

it.each([
  ["a retry of the old uncertain request", [unknown, ...Array(24).fill(reply("new"))], unknown.clientId],
  ["an active input", [{ ...unknown, status: "inProgress", delivery: "sending" }, ...Array(24).fill(reply("new"))], "new-request"],
] as const)("keeps %s from dispatching to the new backend", async (_case, items, requestId) => {
  const { runtime, inputRoute, send, row, id, unchanged } = await chat([...items]);
  await expect(runtime.send(id, unknown.content, requestId, [], { inputRoute })).rejects.toMatchObject({ nativeDispatchPrevented: true });
  expect(send).not.toHaveBeenCalled();
  expect(row.runtimeProvider).toBe("antigravity");
  unchanged();
});
