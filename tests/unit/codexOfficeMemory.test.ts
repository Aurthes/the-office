// @vitest-environment node
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { hasRecordedSummary, officeThreadParams, LEGACY_NOTICE } = require("../../server/codex-office-memory");
const { CodexOfficeStore } = require("../../server/codex-office-store");
const id = "10000000-0000-4000-8000-000000000001";
const roots: string[] = [];
function fixture() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "office-memory-test-")));
  roots.push(home);
  fs.mkdirSync(path.join(home, "sessions"));
  return { home, thread: { id, path: path.join(home, "sessions", "rollout-" + id + ".jsonl") } };
}
afterEach(() => roots.splice(0).forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));

it.each(["thread/start", "thread/fork", "thread/resume"])("pins memory off without changing unrelated %s config", method => {
  const params = { config: { features: { memories: true, extra: true }, "features.memories": true, model: "test" } };
  const original = structuredClone(params);
  expect(officeThreadParams(method, params)).toEqual({ config: {
    features: { memories: false, extra: true }, "features.memories": false, model: "test",
  } });
  expect(officeThreadParams("turn/start", params)).toBe(params);
  expect(params).toEqual(original);
});

it("limits detection to the matching native developer prefix and rejects user quotations and linked or mismatched rollouts", async () => {
  const { home, thread } = fixture();
  const meta = { type: "session_meta", payload: { id } };
  const message = (role: string) => ({ type: "response_item", payload: { role, type: "message",
    content: [{ type: "input_text", text: "## Memory\n\n========= MEMORY_SUMMARY BEGINS =========\nprivate" }] } });
  const write = (...lines: unknown[]) => fs.writeFileSync(thread.path, lines.map(line => JSON.stringify(line)).join("\n"));
  write(meta, message("developer"));
  expect(await hasRecordedSummary(home, thread)).toBe(true);
  const outside = path.join(home, path.basename(thread.path));
  fs.renameSync(thread.path, outside);
  fs.symlinkSync(outside, thread.path);
  expect(await hasRecordedSummary(home, thread)).toBe(false);
  fs.unlinkSync(thread.path);
  write({ ...meta, payload: { id: "other" } }, message("developer"));
  expect(await hasRecordedSummary(home, thread)).toBe(false);
  write(meta, message("user"), message("developer"));
  expect(await hasRecordedSummary(home, thread)).toBe(false);
  write(meta, { type: "turn_context" }, message("developer"));
  expect(await hasRecordedSummary(home, thread)).toBe(false);
});

it("retries only an unacknowledged legacy notice and never transfers it to a new native identity", async () => {
  const { home } = fixture();
  const call = vi.fn(async (method: string, params: unknown) => {
    void params;
    if (method === "turn/start") return { turn: { id: "turn" } };
    return {};
  });
  const store = new CodexOfficeStore(home, { call, ready: true, recordedSummaries: new Map([[id, true]]) });
  const row = { codexThreadId: id, id: "office", workspace: home, settings: { accessMode: ":read-only" } };
  store.data.sessions = [row];
  const send = () => store.call("turn/start", { threadId: row.id, input: [] });
  call.mockRejectedValueOnce(new Error("Rejected injection"));
  await expect(send()).rejects.toThrow("Rejected injection");
  expect(call.mock.calls.map(([method]) => method)).toEqual(["thread/inject_items"]);
  await send();
  await send();
  row.codexThreadId = "clean";
  await send();
  const notices = call.mock.calls.filter(([, request]) => JSON.stringify(request).includes(LEGACY_NOTICE));
  expect(notices).toHaveLength(2);
  for (const [, request] of notices) expect(request).toMatchObject({ threadId: id });
  store.flush();
});
