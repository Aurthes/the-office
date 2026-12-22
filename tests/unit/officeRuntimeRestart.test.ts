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
  expect(restored.runtime.status()).toMatchObject({ target: { id: "antigravity", ready: true }, draining: [] });
  expect(restored.opened).toEqual(["codex", "antigravity"]);
  expect(restored.store.defaultRuntimeProvider).toBe("antigravity");
  expect(restored.store.get(row.id)).toEqual(row);
  expect(restored.runtime.readyForInput(row.id)).toBe(true);
  expect(restored.sends).not.toHaveBeenCalled();
  await restored.runtime.close();
});

it("preserves enabled chat owners after restart, without granting it on first boot", async () => {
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
  expect(JSON.parse(readFileSync(fresh.store.file, "utf8")).runtimeSelection).toEqual({ provider: "antigravity", enabled: ["antigravity"] });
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

it("persists a pending input provider independently of enabled backends and the new-chat default", async () => {
  const first = fixture();
  first.store.data.sessions.push({ id: "legacy", settings: { accessMode: ":workspace" } });
  await first.runtime.start();
  first.runtime.configure({ provider: "antigravity", enabled: true });
  await first.runtime.records.get("antigravity").opening;
  const target = first.runtime.settingsTarget("antigravity");
  target.adapter.settingsUpdate = (_id: string, input: { model: string }, guard: () => void) => {
    guard();
    first.store.get("legacy").antigravityModel = input.model;
  };
  await first.runtime.updateSettings({ threadId: "legacy", provider: "antigravity",
    targetRevision: target.revision, routeRevision: "0", settings: { model: "chosen" } }, target, () => {});
  const revision = first.runtime.revision("legacy");
  await first.runtime.close();
  const next = fixture(first.directory, "deepseek");
  await next.runtime.start();
  expect(next.opened).toEqual(["codex", "antigravity"]);
  expect(next.runtime.backend).toBe("codex");
  expect(next.runtime.providerOf("legacy")).toBe("codex");
  expect(next.runtime.inputProvider("legacy")).toBe("antigravity");
  expect(next.runtime.revision("legacy")).toBe(revision);
  expect(next.store.get("legacy").antigravityModel).toBe("chosen");
  expect(() => next.runtime.userRoute({ threadId: "legacy", provider: "antigravity",
    routeRevision: revision, targetRevision: target.revision })).toThrow(/changed/);
  expect(next.sends).not.toHaveBeenCalled();
  await next.runtime.close();
});

it("rolls back only pre-write handoffs at startup and blocks uncertain or sent input", async () => {
  const { store, runtime, sends } = fixture();
  for (const state of ["preparing", "sent", "unknown"]) {
    store.data.sessions.push({ id: state, runtimeProvider: "codex", inputProvider: "codex",
      runtimeHandoff: { state, source: { runtimeProvider: "deepseek", agyBinding: "original" }, target: "codex" } });
  }
  await runtime.start();
  expect(store.get("preparing")).toMatchObject({ runtimeProvider: "deepseek", agyBinding: "original", inputProvider: "codex" });
  expect(store.get("preparing").runtimeHandoff).toBeUndefined();
  for (const id of ["sent", "unknown"]) {
    expect(store.get(id).runtimeHandoff.state).toBe(id);
    await expect(runtime.send(id, "no retry", "retry", [])).rejects.toThrow(/unconfirmed/);
  }
  expect(sends).not.toHaveBeenCalled();
  await runtime.close();
});
