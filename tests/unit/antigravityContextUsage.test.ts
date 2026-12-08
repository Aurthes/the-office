// @vitest-environment node
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime.js");

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function createRuntime(dir: string, row: { id: string; name: string; workspace: string; agyBinding: string; settings: Record<string, unknown> }) {
  const published: Array<Record<string, unknown>> = [];
  const store = {
    data: { sessions: [row] },
    get: (id: string) => {
      if (id !== row.id) throw new Error("missing");
      return row;
    },
    list: () => [row],
    contextPacket: () => ({}),
  };
  const runtime = new AntigravitySessionRuntime({
    command: process.execPath,
    directory: dir,
    store,
    publish: (fact: Record<string, unknown>) => published.push(fact),
    replyContext: {
      prepare: vi.fn(),
      record: vi.fn(),
      decorate: (_id: string, items: unknown[]) => items,
    },
    taskScope: () => ({ todoId: null, runningPhaseId: null, handoffId: null, activityId: null, activityRole: null, activityTurnId: null }),
  });

  let resolvePrompt!: (value: Record<string, unknown>) => void;
  const fakeClient = {
    failure: null,
    call: vi.fn((method: string) => {
      if (method === "session/prompt") {
        return new Promise<Record<string, unknown>>(resolve => { resolvePrompt = resolve; });
      }
      return Promise.resolve({ sessionId: "native-usage-1", configOptions: [] });
    }),
    close: vi.fn(),
  };
  runtime.wire = fakeClient;
  runtime.agentCapabilities = { promptCapabilities: {}, sessionCapabilities: {} };
  runtime.connection = Promise.resolve({ client: fakeClient, capabilities: runtime.agentCapabilities });
  runtime.open = vi.fn(async (_r: unknown, st: { key: string; nativeId?: string }) => {
    st.nativeId = "native-usage-1";
    runtime.joined.set(st.key, fakeClient);
    runtime.byNative.set("native-usage-1", row);
    return fakeClient;
  });

  return { runtime, fakeClient, published, getResolvePrompt: () => resolvePrompt };
}

describe("Antigravity ACP context usage", () => {
  it("tracks live usage_update frames, preserves context occupancy over cumulative prompt usage, persists across reloads, and resets on refresh", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-context-usage-")));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const row = { id: "office-head", name: "Office-Head", workspace: dir, agyBinding: "11111111-1111-4111-8111-111111111111", settings: {} };
    const { runtime, fakeClient, published, getResolvePrompt } = createRuntime(dir, row);

    expect(runtime.snapshot(row.id, 0).tokenUsage).toBeNull();

    const sendPromise = runtime.send(row.id, "Check status", "usage-req-1", [], { userSend: {} });
    await vi.waitFor(() => expect(fakeClient.call).toHaveBeenCalledWith("session/prompt", expect.anything(), 0));

    // Initial 0/1M usage_update from agy acp on a brand-new session
    runtime.frame({
      method: "session/update",
      params: { sessionId: "native-usage-1", update: { sessionUpdate: "usage_update", used: 0, size: 1_048_576 } },
    }, fakeClient);
    expect(runtime.snapshot(row.id, 0).tokenUsage).toEqual({
      last: { inputTokens: 0, outputTokens: 0 },
      modelContextWindow: 1_048_576,
    });

    // Multi-step live usage_update during turn
    const beforeCount = published.filter(p => p.type === "sessionChanged").length;
    runtime.frame({
      method: "session/update",
      params: { sessionId: "native-usage-1", update: { sessionUpdate: "usage_update", used: 24_500, size: 1_048_576 } },
    }, fakeClient);
    expect(runtime.snapshot(row.id, 0).tokenUsage).toEqual({
      last: { inputTokens: 24_500, outputTokens: 0 },
      modelContextWindow: 1_048_576,
    });
    expect(published.filter(p => p.type === "sessionChanged").length).toBeGreaterThan(beforeCount);

    // Mismatched sessionId is ignored
    runtime.frame({
      method: "session/update",
      params: { sessionId: "other-session", update: { sessionUpdate: "usage_update", used: 999_999, size: 1_048_576 } },
    }, fakeClient);
    expect(runtime.snapshot(row.id, 0).tokenUsage.last.inputTokens).toBe(24_500);

    // Prompt completion returns cumulative usage; keep usage_update's context occupancy (24,500) and record outputTokens
    getResolvePrompt()({
      stopReason: "end_turn",
      usage: { inputTokens: 60_000, outputTokens: 150, totalTokens: 60_150 },
    });
    await sendPromise;

    expect(runtime.snapshot(row.id, 0).tokenUsage).toEqual({
      last: { inputTokens: 24_500, outputTokens: 150 },
      modelContextWindow: 1_048_576,
    });

    // Reloading from persisted JSON restores tokenUsage
    const reloaded = createRuntime(dir, row);
    expect(reloaded.runtime.snapshot(row.id, 0).tokenUsage).toEqual({
      last: { inputTokens: 24_500, outputTokens: 150 },
      modelContextWindow: 1_048_576,
    });

    // Out-of-turn transient used=0 does not flash a resumed session back to 0%,
    // while a real post-compaction drop (used=6200) updates and persists immediately.
    const reloadedState = reloaded.runtime.data(row);
    reloaded.runtime.joined.set(reloadedState.key, reloaded.fakeClient);
    reloaded.runtime.byNative.set("native-usage-1", row);

    reloaded.runtime.frame({
      method: "session/update",
      params: { sessionId: "native-usage-1", update: { sessionUpdate: "usage_update", used: 0, size: 1_048_576 } },
    }, reloaded.fakeClient);
    expect(reloaded.runtime.snapshot(row.id, 0).tokenUsage.last.inputTokens).toBe(24_500);

    reloaded.runtime.frame({
      method: "session/update",
      params: { sessionId: "native-usage-1", update: { sessionUpdate: "usage_update", used: 6_200, size: 1_048_576 } },
    }, reloaded.fakeClient);
    expect(reloaded.runtime.snapshot(row.id, 0).tokenUsage).toEqual({
      last: { inputTokens: 6_200, outputTokens: 150 },
      modelContextWindow: 1_048_576,
    });

    const persisted = JSON.parse(fs.readFileSync(path.join(dir, "antigravity", `${row.agyBinding}.json`), "utf8"));
    expect(persisted.tokenUsage).toEqual({
      last: { inputTokens: 6_200, outputTokens: 150 },
      modelContextWindow: 1_048_576,
    });

    // Refreshing the conversation (new agyBinding) starts with tokenUsage: null
    row.agyBinding = "22222222-2222-4222-8222-222222222222";
    expect(reloaded.runtime.snapshot(row.id, 0).tokenUsage).toBeNull();
  });

  it("falls back to session/prompt response.usage when no usage_update notification was emitted", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-context-fallback-")));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const row = { id: "worker1", name: "worker1", workspace: dir, agyBinding: "33333333-3333-4333-8333-333333333333", settings: {} };
    const { runtime, fakeClient, getResolvePrompt } = createRuntime(dir, row);

    const sendPromise = runtime.send(row.id, "Hello", "usage-fallback-1", [], { userSend: {} });
    await vi.waitFor(() => expect(fakeClient.call).toHaveBeenCalledWith("session/prompt", expect.anything(), 0));

    getResolvePrompt()({
      stopReason: "end_turn",
      usage: { inputTokens: 10_918, outputTokens: 22, totalTokens: 10_940 },
    });
    await sendPromise;

    expect(runtime.snapshot(row.id, 0).tokenUsage).toEqual({
      last: { inputTokens: 10_940, outputTokens: 22 },
      modelContextWindow: null,
    });
  });
});
