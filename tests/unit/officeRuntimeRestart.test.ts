import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { OfficeSessionRuntime } = require("../../server/office-session-runtime");
const { CodexOfficeStore } = require("../../server/codex-office-store");
const directories: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function fixture(directory = mkdtempSync(join(tmpdir(), "office-restart-")), bootstrap = "codex") {
  if (!directories.includes(directory)) directories.push(directory);
  const store = new CodexOfficeStore(directory, null);
  const opened: string[] = [], sends = vi.fn();
  const runtime = new OfficeSessionRuntime(store, bootstrap, (id: string) => {
    opened.push(id);
    return { id, start() {}, close() {}, ready: () => true, state: () => ({ busy: false }), capabilities: () => ({ send: true }), send: sends };
  });
  return { directory, store, runtime, opened, sends };
}

it("restores the explicit target ahead of bootstrap without changing chat ownership, settings or history", async () => {
  const first = fixture();
  const row = { id: "agy-chat", runtimeProvider: "antigravity", agyBinding: "native-agy", antigravityModel: "gemini-4-hydrogen", antigravityEffort: "high", antigravityAccessMode: "auto", runtimeHistory: [{ runtimeProvider: "codex", nativeThreadId: "old-codex" }] };
  first.store.data.sessions.push(row);
  await first.runtime.start();
  first.runtime.select("antigravity");
  await first.runtime.records.get("antigravity").opening;
  await first.runtime.close();
  const restored = fixture(first.directory);
  await restored.runtime.start();
  expect(restored.runtime.status()).toEqual({ target: { id: "antigravity", ready: true }, draining: [] });
  expect(restored.opened).toEqual(["antigravity"]);
  expect(restored.store.defaultRuntimeProvider).toBe("antigravity");
  expect(restored.store.get(row.id)).toEqual(row);
  expect(restored.runtime.readyForInput(row.id)).toBe(true);
  expect(restored.sends).not.toHaveBeenCalled();
  await restored.runtime.close();
});

it("preserves explicit switch eligibility for an idle chat after restart, without granting it on first boot", async () => {
  const first = fixture();
  first.store.data.sessions.push({ id: "legacy", runtimeProvider: "codex" });
  await first.runtime.start();
  first.runtime.select("antigravity");
  await first.runtime.records.get("antigravity").opening;
  await first.runtime.close();
  const restored = fixture(first.directory);
  await restored.runtime.start();
  expect(restored.runtime.readyForInput("legacy")).toBe(true);
  restored.store.get("legacy").runtimeHandoff = { state: "unknown", requestId: "unconfirmed" };
  expect(restored.runtime.readyForInput("legacy")).toBe(false);
  await expect(restored.runtime.send("legacy", "Do not replay", "new", [])).rejects.toThrow(/unconfirmed|not settled/);
  expect(restored.sends).not.toHaveBeenCalled();
  await restored.runtime.close();
  const fresh = fixture(undefined, "antigravity");
  fresh.store.data.sessions.push({ id: "legacy", runtimeProvider: "codex" });
  await fresh.runtime.start();
  fresh.runtime.select("antigravity");
  expect(fresh.runtime.readyForInput("legacy")).toBe(false);
  expect(JSON.parse(readFileSync(fresh.store.file, "utf8")).runtimeSelection).toEqual({ provider: "antigravity", handoffAllowed: false });
  await fresh.runtime.close();
});

it("leaves the current backend running when the selected target cannot be saved", async () => {
  const { runtime, store, opened } = fixture();
  await runtime.start();
  vi.spyOn(store, "save").mockImplementation(() => { throw Error("disk full"); });
  expect(() => runtime.select("antigravity")).toThrow("disk full");
  expect(runtime.status().target).toEqual({ id: "codex", ready: true });
  expect(store.defaultRuntimeProvider).toBe("codex");
  expect(store.data.runtimeSelection).toBeUndefined();
  expect(opened).toEqual(["codex"]);
  await runtime.close();
});

it("retains the target on native child exit and retries it without sending conversation input", async () => {
  const { runtime, opened, sends } = fixture(undefined, "antigravity");
  await runtime.start();
  runtime.target().ready = () => false;
  runtime.exited("antigravity");
  expect(runtime.status().target).toEqual({ id: "antigravity", ready: false });
  runtime.select("antigravity");
  await setImmediate();
  await runtime.records.get("antigravity").opening;
  expect(runtime.status().target).toEqual({ id: "antigravity", ready: true });
  expect(opened).toEqual(["antigravity", "antigravity"]);
  expect(sends).not.toHaveBeenCalled();
  await runtime.close();
});
