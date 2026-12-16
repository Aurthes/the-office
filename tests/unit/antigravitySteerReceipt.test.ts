// @vitest-environment node
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime.js");
const { OfficeDelivery } = require("../../server/office-delivery.js");
const { findAgyTranscriptUserInputReceipt } = require("../../server/antigravity-step-errors.js");

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function makeFixture() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-steer-receipt-")));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const conversationsDir = path.join(dir, "agy", "conversations");
  const brainDir = path.join(dir, "agy", "brain");
  fs.mkdirSync(conversationsDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  const row = {
    id: "worker-1",
    name: "Worker-1",
    workspace: dir,
    agyBinding: "55555555-5555-4555-8555-555555555555",
    settings: {},
  };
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
    agyConversationsDir: conversationsDir,
    agyBrainDir: brainDir,
    publish: (fact: Record<string, unknown>) => published.push(fact),
    replyContext: {
      prepare: vi.fn(),
      record: vi.fn(),
      decorate: (_id: string, items: unknown[]) => items,
    },
    taskScope: () => ({
      todoId: null,
      runningPhaseId: null,
      handoffId: null,
      activityId: null,
      activityRole: null,
      activityTurnId: null,
    }),
  });

  const writeTranscript = (nativeId: string, filename: "transcript.jsonl" | "transcript_full.jsonl", lines: unknown[]) => {
    const logsDir = path.join(brainDir, nativeId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, filename),
      lines.map(line => JSON.stringify(line)).join("\n") + "\n",
      "utf8",
    );
  };

  return { dir, conversationsDir, brainDir, row, published, runtime, writeTranscript };
}

describe("Antigravity receipt reconciliation & anti-spoofing", () => {
  it("reconciles an uncertain batch from native transcript.jsonl USER_INPUT and backfills clientId without duplicating items", async () => {
    const f = makeFixture();
    const nativeId = "native-reconcile-1";
    const uid = "steer-t1007-no-compat-sidepath-001";
    const senderId = "78bad9e9-4dc9-493d-8d8d-dfeb70142ac9";
    const message = "**From agent: Office-Head**\n\nPlease tighten the steer check.";

    const state = f.runtime.data(f.row);
    state.nativeId = nativeId;
    state.lastTurnId = "turn-original-1";
    state.items.push({
      id: "turn-original-1:u-steer",
      turnId: "turn-original-1",
      inboxPending: true,
      role: "user",
      content: message,
      timestamp: Date.now(),
      status: "interrupted",
      version: 2,
    });
    f.runtime.save(state);

    const delivery = new OfficeDelivery({
      directory: f.dir,
      sources: () => [],
      update: () => {},
      send: vi.fn().mockRejectedValueOnce(new Error("Antigravity runtime disconnected")),
      receipt: (id: string, requestId: string, batch: unknown) => f.runtime.receipt(id, requestId, batch),
    });

    delivery.enqueue({
      recipient: f.row.id,
      requestId: uid,
      message,
      sender: { source: "agent", id: senderId, name: "Office-Head" },
    });
    await delivery.flush();

    expect(delivery.incoming(f.row.id).messages).toHaveLength(1);
    const batchId = delivery.incoming(f.row.id).messages[0].batchId;
    expect(delivery.incoming(f.row.id).messages[0].state).toBe("uncertain");
    // Hidden from snapshot while inboxPending
    expect(f.runtime.snapshot(f.row.id, 0).items).toHaveLength(0);

    // Without transcript.jsonl, reconcile must NOT fabricate a receipt
    await delivery.reconcile(f.row.id);
    expect(delivery.incoming(f.row.id).messages[0].state).toBe("uncertain");

    // Write native USER_INPUT step matching exact uid + sourceKind + senderId
    f.writeTranscript(nativeId, "transcript.jsonl", [
      {
        step_index: 4,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-16T10:00:00Z",
        content: `<USER_REQUEST>\n${message}\n\nOriginal Office message identities: ${JSON.stringify([{ uid, sourceKind: "agent", senderId }])}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
      },
    ]);

    await delivery.reconcile(f.row.id);
    expect(delivery.incoming(f.row.id).messages).toHaveLength(0);
    expect(delivery.status(senderId, f.row.id)[0]).toMatchObject({
      deliveryId: uid,
      status: "sent",
      result: { status: "accepted", turnId: "turn-original-1" },
    });

    // Matching state.items entry now has clientId=batchId and no inboxPending, without duplicating items
    const visible = f.runtime.history(f.row.id).messages;
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({
      id: "turn-original-1:u-steer",
      role: "user",
      clientId: batchId,
      content: message,
    });
    expect(visible[0].inboxPending).toBeUndefined();
  });

  it("rejects spoofed identities in tool output, assistant responses, mid-body quotes, or mismatched sender metadata", () => {
    const f = makeFixture();
    const nativeId = "native-spoof-1";
    const uid = "steer-spoof-001";
    const senderId = "head-1";
    const identityLine = `Original Office message identities: ${JSON.stringify([{ uid, sourceKind: "agent", senderId }])}`;

    f.writeTranscript(nativeId, "transcript.jsonl", [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: `Echoing:\n${identityLine}`,
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: `<USER_REQUEST>\nTool output:\n${identityLine}\n</USER_REQUEST>`,
      },
      {
        step_index: 3,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        // Identity quoted in the middle of the body, not the trailing identity line
        content: `<USER_REQUEST>\nLook at this log:\n${identityLine}\nNow do something else.\n\nOriginal Office message identities: ${JSON.stringify([{ uid: "other-uid", sourceKind: "agent", senderId }])}\n</USER_REQUEST>`,
      },
      {
        step_index: 4,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        // Mismatched senderId
        content: `<USER_REQUEST>\nHello\n\nOriginal Office message identities: ${JSON.stringify([{ uid, sourceKind: "agent", senderId: "wrong-sender" }])}\n</USER_REQUEST>`,
      },
    ]);

    expect(
      findAgyTranscriptUserInputReceipt(
        nativeId,
        [{ uid, sourceKind: "agent", senderId }],
        { conversationsDir: f.conversationsDir, brainDir: f.brainDir },
      ),
    ).toBeNull();
  });

  it("falls back to transcript_full.jsonl when transcript.jsonl has truncated_fields omitting the identity tail", () => {
    const f = makeFixture();
    const nativeId = "native-trunc-1";
    const uid = "steer-t1012-optin-detail-001";
    const senderId = "head-1";

    f.writeTranscript(nativeId, "transcript.jsonl", [
      {
        step_index: 7,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\nLong truncated prompt... [truncated]",
        truncated_fields: ["content"],
      },
    ]);
    f.writeTranscript(nativeId, "transcript_full.jsonl", [
      {
        step_index: 7,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: `<USER_REQUEST>\nLong full prompt...\n\nOriginal Office message identities: ${JSON.stringify([{ uid, sourceKind: "agent", senderId }])}\n</USER_REQUEST>`,
      },
    ]);

    const match = findAgyTranscriptUserInputReceipt(
      nativeId,
      [{ uid, sourceKind: "agent", senderId }],
      { conversationsDir: f.conversationsDir, brainDir: f.brainDir },
    );
    expect(match).toMatchObject({ matched: true, stepIndex: 7, source: "transcript_full" });
  });
});

describe("Antigravity earlier Steer confirmation & disconnect recovery", () => {
  it("confirms Steer promptly on live ACP frame once USER_INPUT appears in transcript.jsonl, and never before", async () => {
    const f = makeFixture();
    const nativeId = "native-steer-live";
    const promptResolvers: Array<(value: { stopReason: string }) => void> = [];
    const fakeClient = {
      failure: null as Error | null,
      call: vi.fn((method: string) => {
        if (method === "session/prompt") {
          return new Promise<{ stopReason: string }>(resolve => { promptResolvers.push(resolve); });
        }
        return Promise.resolve({ sessionId: nativeId, configOptions: [] });
      }),
      close: vi.fn(),
    };
    f.runtime.wire = fakeClient;
    f.runtime.agentCapabilities = { promptCapabilities: {}, sessionCapabilities: {} };
    f.runtime.connection = Promise.resolve({ client: fakeClient, capabilities: f.runtime.agentCapabilities });
    f.runtime.open = vi.fn(async (_r: unknown, st: { key: string; nativeId?: string }) => {
      st.nativeId = nativeId;
      f.runtime.joined.set(st.key, fakeClient);
      f.runtime.byNative.set(nativeId, f.row);
      return fakeClient;
    });

    // Op 1 (turn.sequence === 1)
    const op1Promise = f.runtime.prompt(f.row.id, "Initial task", "delivery-11111111-1111-4111-8111-111111111111", {
      inbox: true,
      originalInputs: [{ uid: "u1", sourceKind: "agent", senderId: "head-1" }],
    });
    await vi.waitFor(() => expect(promptResolvers).toHaveLength(1));

    // Confirm op1 via first live ACP frame
    f.runtime.frame({
      method: "session/update",
      params: { sessionId: nativeId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Working..." } } },
    }, fakeClient);
    expect(f.published.filter(e => e.type === "deliveryObserved")).toHaveLength(1);

    // Op 2 Steer (turn.sequence === 2)
    const steerBatchId = "delivery-22222222-2222-4222-8222-222222222222";
    const op2Promise = f.runtime.prompt(f.row.id, "Steer correction", steerBatchId, {
      inbox: true,
      steer: true,
      originalInputs: [{ uid: "steer-uid-1", sourceKind: "agent", senderId: "head-1" }],
    });
    await vi.waitFor(() => expect(promptResolvers).toHaveLength(2));

    // Live frame BEFORE USER_INPUT is written to transcript.jsonl -> must NOT confirm steer
    f.runtime.frame({
      method: "session/update",
      params: { sessionId: nativeId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Still on op1..." } } },
    }, fakeClient);
    expect(f.published.filter(e => e.type === "deliveryObserved" && e.requestId === steerBatchId)).toHaveLength(0);

    // Now Antigravity writes steer USER_INPUT to transcript.jsonl
    f.writeTranscript(nativeId, "transcript.jsonl", [
      {
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: `<USER_REQUEST>\nSteer correction\n\nOriginal Office message identities: ${JSON.stringify([{ uid: "steer-uid-1", sourceKind: "agent", senderId: "head-1" }])}\n</USER_REQUEST>`,
      },
    ]);

    // Next live ACP frame triggers stat change -> steer confirms immediately BEFORE session/prompt resolves!
    f.runtime.frame({
      method: "session/update",
      params: { sessionId: nativeId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Got the steer." } } },
    }, fakeClient);

    expect(f.published.filter(e => e.type === "deliveryObserved" && e.requestId === steerBatchId)).toEqual([
      expect.objectContaining({
        type: "deliveryObserved",
        threadId: f.row.id,
        requestId: steerBatchId,
        startsTurn: false,
      }),
    ]);

    promptResolvers[0]({ stopReason: "end_turn" });
    promptResolvers[1]({ stopReason: "end_turn" });
    await Promise.all([op1Promise, op2Promise]);
  });

  it("confirms Steer on live disconnect when USER_INPUT is in transcript.jsonl, and stays uncertain when absent", async () => {
    const f = makeFixture();
    const nativeId = "native-steer-disconnect";
    const pendingCalls: Array<{ resolve: (v: { stopReason: string }) => void; reject: (e: Error) => void }> = [];
    const fakeClient = {
      failure: null as Error | null,
      call: vi.fn((method: string) => {
        if (method === "session/prompt") {
          return new Promise<{ stopReason: string }>((resolve, reject) => { pendingCalls.push({ resolve, reject }); });
        }
        return Promise.resolve({ sessionId: nativeId, configOptions: [] });
      }),
      close: vi.fn(),
    };
    f.runtime.wire = fakeClient;
    f.runtime.agentCapabilities = { promptCapabilities: {}, sessionCapabilities: {} };
    f.runtime.connection = Promise.resolve({ client: fakeClient, capabilities: f.runtime.agentCapabilities });
    f.runtime.open = vi.fn(async (_r: unknown, st: { key: string; nativeId?: string }) => {
      st.nativeId = nativeId;
      f.runtime.joined.set(st.key, fakeClient);
      f.runtime.byNative.set(nativeId, f.row);
      return fakeClient;
    });

    const delivery = new OfficeDelivery({
      directory: f.dir,
      sources: () => [],
      update: () => {},
      send: (id: string, message: string, requestId: string, context: unknown, _u: unknown, originalInputs: unknown, guard: unknown) =>
        f.runtime.enqueue(id, message, requestId, context, originalInputs, guard, { steer: true }),
      receipt: (id: string, requestId: string, batch: unknown) => f.runtime.receipt(id, requestId, batch),
    });

    // Wire deliveryObserved -> delivery.observe
    const origPublish = f.runtime.publish;
    f.runtime.publish = (fact: Record<string, unknown>) => {
      origPublish(fact);
      if (fact.type === "deliveryObserved") {
        delivery.observe(fact.threadId, fact.requestId, fact.receipt, fact.startsTurn);
      }
    };

    // Start Op 1
    delivery.enqueue({
      recipient: f.row.id,
      requestId: "op1-uid",
      message: "First turn",
      sender: { source: "agent", id: "head-1", name: "Office-Head" },
    });
    await vi.waitFor(() => expect(pendingCalls).toHaveLength(1));
    f.runtime.frame({
      method: "session/update",
      params: { sessionId: nativeId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Start" } } },
    }, fakeClient);

    // Enqueue Op 2 (verified in transcript.jsonl before disconnect) and Op 3 (NOT in transcript.jsonl)
    delivery.enqueue({
      recipient: f.row.id,
      requestId: "steer-verified-uid",
      message: "Verified steer",
      sender: { source: "agent", id: "head-1", name: "Office-Head" },
    });
    delivery.enqueue({
      recipient: f.row.id,
      requestId: "steer-missing-uid",
      message: "Missing steer",
      sender: { source: "agent", id: "head-1", name: "Office-Head" },
    });
    await vi.waitFor(() => expect(pendingCalls).toHaveLength(3));

    // Only steer-verified-uid made it to native transcript.jsonl before wire dropped
    f.writeTranscript(nativeId, "transcript.jsonl", [
      {
        step_index: 5,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: `<USER_REQUEST>\nVerified steer\n\nOriginal Office message identities: ${JSON.stringify([{ uid: "steer-verified-uid", sourceKind: "agent", senderId: "head-1" }])}\n</USER_REQUEST>`,
      },
    ]);

    const disconnectErr = Object.assign(new Error("Antigravity runtime disconnected"), { wireDisconnected: true });
    fakeClient.failure = disconnectErr;
    for (const call of pendingCalls) call.reject(disconnectErr);
    await delivery.inflight.get(f.row.id);

    const statuses = delivery.status("head-1", f.row.id);
    expect(statuses.find((s: { deliveryId: string }) => s.deliveryId === "steer-verified-uid")?.status).toBe("sent");
    expect(statuses.find((s: { deliveryId: string }) => s.deliveryId === "steer-missing-uid")?.status).toBe("uncertain");
  });
});

describe("OfficeDelivery.dismissUnconfirmed ownership and state guards", () => {
  it("enforces thread ownership, rejects non-uncertain states, and preserves archived audit receipts", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "office-dismiss-guard-")));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    let resolvePendingSend: ((v: { status: string; queueId: string }) => void) | null = null;
    const send = vi.fn()
      .mockRejectedValueOnce(new Error("wire lost"))
      .mockImplementationOnce(() => new Promise(resolve => { resolvePendingSend = resolve; }))
      .mockResolvedValueOnce({ status: "queued", queueId: "q-1" });

    const delivery = new OfficeDelivery({
      directory: dir,
      sources: () => [],
      update: () => {},
      send,
      receipt: async () => null,
    });

    // 1. Uncertain batch on thread-a
    delivery.enqueue({
      recipient: "thread-a",
      requestId: "u-uncertain",
      message: "Lost steer",
      sender: { source: "agent", id: "head", name: "Head" },
    });
    await delivery.inflight.get("thread-a");
    const uncertainBatchId = delivery.incoming("thread-a").messages[0].deliveryBatchId;
    expect(uncertainBatchId).toMatch(/^delivery-/);

    // Wrong thread ownership MUST fail
    expect(() => delivery.dismissUnconfirmed([uncertainBatchId], { recipient: "thread-b" })).toThrow(/does not belong/);
    expect(delivery.incoming("thread-a").messages).toHaveLength(1);

    // 2. Sending batch on thread-b MUST fail
    delivery.enqueue({
      recipient: "thread-b",
      requestId: "u-sending",
      message: "In flight",
      sender: { source: "agent", id: "head", name: "Head" },
    });
    await vi.waitFor(() => expect(resolvePendingSend).toBeTypeOf("function"));
    const sendingBatchId = delivery.incoming("thread-b").messages[0].deliveryBatchId;
    expect(() => delivery.dismissUnconfirmed([sendingBatchId], { recipient: "thread-b" })).toThrow(/Only fully recorded, unconfirmed deliveries/);

    // 3. Queued batch on thread-b MUST fail
    resolvePendingSend!({ status: "queued", queueId: "q-sending" });
    await delivery.inflight.get("thread-b");
    expect(delivery.incoming("thread-b").messages[0].state).toBe("queued");
    expect(() => delivery.dismissUnconfirmed([sendingBatchId], { recipient: "thread-b" })).toThrow(/Only fully recorded, unconfirmed deliveries/);

    // 4. Correct thread ownership on uncertain batch succeeds and preserves archive audit trail
    expect(delivery.dismissUnconfirmed([uncertainBatchId], { recipient: "thread-a" })).toEqual({
      dismissedBatchIds: [uncertainBatchId],
    });
    expect(delivery.incoming("thread-a").messages).toHaveLength(0);
    // Archived audit trail preserved; wrong recipient cannot claim idempotent success on another thread's archived batch
    expect(() => delivery.dismissUnconfirmed([uncertainBatchId], { recipient: "thread-b" })).toThrow();
    expect(delivery.dismissUnconfirmed([uncertainBatchId], { recipient: "thread-a" })).toEqual({
      dismissedBatchIds: [uncertainBatchId],
    });
    expect(delivery.enqueue({
      recipient: "thread-a",
      requestId: "u-uncertain",
      message: "Lost steer",
      sender: { source: "agent", id: "head", name: "Head" },
    })).toMatchObject({ deliveryState: "dismissed", error: "wire lost" });
  });
});
