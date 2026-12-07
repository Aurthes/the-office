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
