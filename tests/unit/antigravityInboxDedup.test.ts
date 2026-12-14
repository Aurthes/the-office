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

describe("Antigravity inbox message deduplication", () => {
  it.each(["live", "cancelled", "end_turn"])("confirms inbox delivery once and distinguishes work from terminal-only receipts (%s)", async outcome => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-inbox-dedup-")));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const row = { id: "infra-head", name: "Infra-Head", workspace: dir, agyBinding: "44444444-4444-4444-8444-444444444444", settings: {} };
    const published: Array<Record<string, unknown>> = [];
    const store = {
      data: { sessions: [row] },
      get: (id: string) => {
        if (id !== row.id) throw new Error("missing");
        return row;
      },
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

    let resolvePrompt!: (value: { stopReason: string }) => void;
    const fakeClient = {
      failure: null,
      call: vi.fn((method: string) => {
        if (method === "session/prompt") {
          return new Promise<{ stopReason: string }>(resolve => { resolvePrompt = resolve; });
        }
        return Promise.resolve({ sessionId: "native-infra-1", configOptions: [] });
      }),
      close: vi.fn(),
    };
    runtime.wire = fakeClient;
    runtime.agentCapabilities = { promptCapabilities: {}, sessionCapabilities: {} };
    runtime.connection = Promise.resolve({ client: fakeClient, capabilities: runtime.agentCapabilities });
    runtime.open = vi.fn(async (_r: unknown, st: { key: string; nativeId?: string }) => {
      st.nativeId = "native-infra-1";
      runtime.joined.set(st.key, fakeClient);
      runtime.byNative.set("native-infra-1", row);
      return fakeClient;
    });

    const batchId = "delivery-11111111-1111-4111-8111-111111111111";
    const promptPromise = runtime.prompt(row.id, "**From agent: Office-Head**\n\nForwarded task", batchId, {
      inbox: true,
      clientId: batchId,
    });

    // Wait until session/prompt has been dispatched, BEFORE any live ACP frame arrives.
    await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf("function"));

    // While unconfirmed, SessionInbox owns the bubble -> snapshot/history must NOT duplicate it.
    expect(runtime.snapshot(row.id, 0).items).toHaveLength(0);
    expect(runtime.history(row.id).messages).toHaveLength(0);
    expect(published.some(fact => fact.type === "deliveryObserved")).toBe(false);

    if (outcome !== "live") {
      resolvePrompt({ stopReason: outcome });
      await promptPromise;
      expect(published.filter(fact => fact.type === "deliveryObserved")).toEqual([
        expect.objectContaining({ startsTurn: false, requestId: batchId }),
      ]);
      return;
    }

    // First live ACP frame arrives (e.g. agent starts thinking/working while turn is still running).
    runtime.frame({
      method: "session/update",
      params: {
        sessionId: "native-infra-1",
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking live slots..." } },
      },
    }, fakeClient);

    // Immediately (without waiting for session/prompt to return!), the canonical user item appears with clientId=batchId
    // AND deliveryObserved is emitted so OfficeDelivery settles batch state from sending -> sent.
    const snap = runtime.snapshot(row.id, 0);
    const userItem = snap.items.find((item: { role: string }) => item.role === "user");
    expect(userItem).toMatchObject({
      role: "user",
      clientId: batchId,
      content: "**From agent: Office-Head**\n\nForwarded task",
    });
    expect(userItem.inboxPending).toBeUndefined();
    expect(published).toContainEqual(expect.objectContaining({
      type: "deliveryObserved",
      startsTurn: true,
      threadId: row.id,
      requestId: batchId,
      receipt: { turnId: userItem.turnId },
    }));

    // Complete the turn cleanly.
    resolvePrompt({ stopReason: "end_turn" });
    const result = await promptPromise;
    expect(result).toMatchObject({ status: "accepted", turnId: userItem.turnId });
    expect(runtime.history(row.id).messages.filter((m: { role: string }) => m.role === "user")).toHaveLength(1);
  });
});
