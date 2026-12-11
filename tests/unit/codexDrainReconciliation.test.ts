// @vitest-environment node
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { CodexSessionRuntime } = require("../../server/codex-session-runtime");
const { CodexOfficeStore } = require("../../server/codex-office-store");

it("settles only the exact terminal queued turn, including turns older than the latest", async () => {
  const row = { id: "office", codexThreadId: "native", queuedInputs: {
    finished: { turnId: "old-terminal", binding: { nativeThreadId: "native" } },
    active: { turnId: "active", binding: { nativeThreadId: "native" } },
    unknown: { turnId: "unseen", binding: { nativeThreadId: "native" } },
  } };
  const store = { data: { sessions: [row] }, nativeQueueOutstanding: () => true,
    call: vi.fn(async () => ({ data: [{ id: "newer", status: "completed" }, { id: "old-terminal", status: "interrupted" }, { id: "active", status: "inProgress" }] })),
    settleQueuedTurn: CodexOfficeStore.prototype.settleQueuedTurn, save: vi.fn() };
  const runtime = new CodexSessionRuntime({ store, native: { call: store.call } });
  await runtime.reconcileDrain();
  expect(Object.keys(row.queuedInputs)).toEqual(["active", "unknown"]);
  expect(store.save).toHaveBeenCalledWith({ durable: true });
});

it("settles a retained conversation's exact terminal queue without changing the current context or another owner", async () => {
  const row = { id: "office", codexThreadId: "version-4", conversationVersion: 4,
    queuedInputs: {
      finished: { turnId: "same-turn", binding: { nativeThreadId: "version-2" } },
      active: { turnId: "same-turn", binding: { nativeThreadId: "version-4" } },
      unknown: { turnId: "missing", binding: { nativeThreadId: "version-2" } },
      unbound: { binding: { nativeThreadId: "version-1" } },
    } };
  const call = vi.fn(async (_method: string, params: { threadId: string }) => ({ data: [
    { id: "same-turn", status: params.threadId === "version-2" ? "completed" : "inProgress" },
  ] }));
  const store = { data: { sessions: [row] }, nativeQueueOutstanding: CodexOfficeStore.prototype.nativeQueueOutstanding,
    settleQueuedTurn: CodexOfficeStore.prototype.settleQueuedTurn, save: vi.fn() };
  const runtime = new CodexSessionRuntime({ store, native: { call } });
  await runtime.reconcileDrain();
  expect(row.codexThreadId).toBe("version-4"); expect(row.conversationVersion).toBe(4);
  expect(Object.keys(row.queuedInputs)).toEqual(["active", "unknown", "unbound"]);
  expect(store.nativeQueueOutstanding(row.id)).toBe(true);
  expect(call.mock.calls.map(([method, params]) => [method, params.threadId])).toEqual([
    ["thread/turns/list", "version-2"], ["thread/turns/list", "version-4"],
  ]);
  expect(store.save).toHaveBeenCalledExactlyOnceWith({ durable: true });
});

it("keeps a replacement queue receipt when the original owner's read returns late", async () => {
  const row = { id: "office", codexThreadId: "current", queuedInputs: {
    queued: { turnId: "original", binding: { nativeThreadId: "old" } },
  } };
  const call = vi.fn(async () => {
    row.queuedInputs.queued = { turnId: "replacement", binding: { nativeThreadId: "current" } };
    return { data: [{ id: "original", status: "completed" }] };
  });
  const store = { data: { sessions: [row] }, nativeQueueOutstanding: CodexOfficeStore.prototype.nativeQueueOutstanding,
    settleQueuedTurn: CodexOfficeStore.prototype.settleQueuedTurn, save: vi.fn() };
  await new CodexSessionRuntime({ store, native: { call } }).reconcileDrain();
  expect(row.queuedInputs.queued).toEqual({ turnId: "replacement", binding: { nativeThreadId: "current" } });
  expect(store.save).not.toHaveBeenCalled();
});

it("keeps historical ownership when the native read fails", async () => {
  const row = { id: "office", codexThreadId: "current", queuedInputs: {
    queued: { turnId: "unknown", binding: { nativeThreadId: "old" } },
  } };
  const store = { data: { sessions: [row] }, nativeQueueOutstanding: CodexOfficeStore.prototype.nativeQueueOutstanding,
    settleQueuedTurn: CodexOfficeStore.prototype.settleQueuedTurn, save: vi.fn() };
  const call = vi.fn(async () => { throw Error("read unavailable"); });
  await expect(new CodexSessionRuntime({ store, native: { call } }).reconcileDrain()).rejects.toThrow("read unavailable");
  expect(store.nativeQueueOutstanding(row.id)).toBe(true);
  expect(store.save).not.toHaveBeenCalled();
});
