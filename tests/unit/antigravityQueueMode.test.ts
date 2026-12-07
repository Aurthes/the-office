// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime");
const { OfficeDelivery } = require("../../server/office-delivery");
const { OfficeReplyContext } = require("../../server/office-reply-context");
const { saveUpload } = require("../../server/codex-session-uploads");

const dirs: string[] = [];
const runtimes: Array<{ close: () => Promise<unknown> }> = [];
const savedEnv = { uploadDir: process.env.CLAW3D_UPLOAD_DIR, token: process.env.CLAW3D_GATEWAY_TOKEN };
afterEach(async () => {
  while (runtimes.length) await runtimes.pop()?.close();
  dirs.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true }));
  if (savedEnv.uploadDir === undefined) delete process.env.CLAW3D_UPLOAD_DIR;
  else process.env.CLAW3D_UPLOAD_DIR = savedEnv.uploadDir;
  if (savedEnv.token === undefined) delete process.env.CLAW3D_GATEWAY_TOKEN;
  else process.env.CLAW3D_GATEWAY_TOKEN = savedEnv.token;
  vi.restoreAllMocks();
});

const select = (id: string, currentValue: string, entries: string[]) => ({
  id, type: "select", currentValue, options: entries.map(value => ({ value, name: value })),
});

type PromptGate = {
  params: { sessionId: string; prompt: Array<{ type: string; text?: string; mimeType?: string; data?: string }> };
  resolve: (result: { stopReason: string }) => void;
  reject: (error: Error) => void;
};

function createRuntimeFixture({ refreshHeld = false }: { refreshHeld?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t384-agy-queue-"));
  dirs.push(root);
  const row = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Worker AGY",
    workspace: root,
    runtimeProvider: "antigravity",
    settings: { model: "codex", effort: "medium", accessMode: ":workspace" },
    antigravityModel: undefined as string | undefined,
    antigravityEffort: undefined as string | undefined,
    antigravityAccessMode: undefined as string | undefined,
    antigravityQueueMode: undefined as string | undefined,
  };
  let held = refreshHeld;
  let ready = true;
  const prompts: PromptGate[] = [];
  const notifications: Array<{ method: string; params: unknown }> = [];
  const answers: Array<{ id: unknown; result: unknown }> = [];
  const replyContext = new OfficeReplyContext(root);
  const events: Array<{ type: string; [key: string]: unknown }> = [];

  let mode = "default";
  const currentConfig = () => ({
    configOptions: [
      select("model", "neon", ["neon"]),
      select("thought_level", "high", ["high"]),
      select("mode", mode, ["default", "auto"]),
    ],
  });
  const wire: {
    failure: Error | null;
    call: ReturnType<typeof vi.fn>;
    notify: ReturnType<typeof vi.fn>;
    answer: ReturnType<typeof vi.fn>;
    reject: ReturnType<typeof vi.fn>;
  } = {
    failure: null,
    call: vi.fn((method: string, params: Record<string, unknown>) => {
      if (method === "session/new") return Promise.resolve({ sessionId: "native-agy-1", ...currentConfig() });
      if (method === "session/resume") return Promise.resolve({ sessionId: params.sessionId, ...currentConfig() });
      if (method === "session/set_config_option") {
        if (params.configId === "mode" && typeof params.value === "string") mode = params.value;
        return Promise.resolve(currentConfig());
      }
      if (method === "session/close") return Promise.resolve({});
      if (method === "session/prompt") {
        return new Promise((resolve, reject) => {
          prompts.push({ params: params as PromptGate["params"], resolve, reject });
        });
      }
      throw new Error("Unexpected ACP method: " + method);
    }),
    notify: vi.fn((method: string, params: unknown) => {
      notifications.push({ method, params });
    }),
    answer: vi.fn((id: unknown, result: unknown) => {
      answers.push({ id, result });
    }),
    reject: vi.fn(),
  };

  const ref: { runtime?: InstanceType<typeof AntigravitySessionRuntime> } = {};
  const delivery = new OfficeDelivery({
    directory: root,
    sources: () => [],
    update: () => {},
    send: (id: string, message: string, requestId: string, context: unknown, _urgent: boolean, originalInputs: unknown[], assertOriginal: () => void) =>
      ref.runtime!.enqueue(id, message, requestId, context, originalInputs, () => {
        assertOriginal();
        if (held) throw Object.assign(new Error("Refresh holds original"), { nativeDispatchPrevented: true });
      }),
    receipt: () => null,
  });

  const capabilities = {
    sessionCapabilities: { close: true, resume: true },
    promptCapabilities: { image: true, embeddedContext: true },
  };
  const runtime = new AntigravitySessionRuntime({
    directory: root,
    store: {
      get: (id: string) => {
        if (id !== row.id) throw new Error("Missing session");
        return row;
      },
      save: vi.fn(),
      contextPacket: () => ({ contextText: "", questionText: "" }),
      data: { sessions: [row] },
    },
    publish: (fact: { type: string; threadId?: string }) => {
      events.push(fact);
      if (fact.type === "turnEnded" && fact.threadId) {
        setImmediate(() => delivery.notify(fact.threadId));
      }
    },
    mcpForSession: () => ({ server: { name: "fixture" } }),
    replyContext,
    taskScope: () => ({}),
    instructions: "",
    queueUser: (input: unknown) => delivery.enqueue(input),
    hasQueued: (id: string) => delivery.pending(id).length > 0,
    queuedReceipt: (id: string, requestId: string) => delivery.receiptFor(id, requestId),
  });
  ref.runtime = runtime;
  runtimes.push(runtime);

  Object.assign(runtime, {
    wire,
    agentCapabilities: capabilities,
    ready: () => ready && Boolean(runtime.wire && !runtime.wire.failure),
    client: async () => ({ client: wire, capabilities }),
  });

  delivery.dispatchReady = (id: string) =>
    runtime.ready() && !runtime.state(id).busy && !runtime.state(id).retrying && !runtime.state(id).waitingForInput && !delivery.isSending(id);
  delivery.dispatchAllowed = (id: string) =>
    runtime.capabilities(id).queue && !runtime.state(id).stopped && !held;

  const userSend = (message: string, requestId: string, attachments: string[] = [], extra: Record<string, unknown> = {}) =>
    runtime.send(row.id, message, requestId, attachments, {
      userSend: { sourcePurpose: null, acknowledgeUnconfirmed: false },
      ...extra,
    });

  return {
    root,
    row,
    wire,
    runtime,
    delivery,
    replyContext,
    prompts,
    notifications,
    answers,
    events,
    userSend,
    setRefreshHeld: (value: boolean) => { held = value; },
    disconnect: () => {
      ready = false;
      wire.failure = new Error("Antigravity ACP exited");
      runtime.wire = null;
      runtime.connection = null;
      runtime.joined.clear();
      runtime.byNative.clear();
      for (const gate of prompts.splice(0)) gate.reject(wire.failure);
    },
    reconnect: () => {
      wire.failure = null;
      ready = true;
      runtime.wire = wire;
    },
  };
}

it("in Queue mode, busy human sends reuse OfficeDelivery and drain FIFO as fresh turns on turnEnded", async () => {
  const f = createRuntimeFixture();
  await f.runtime.settingsUpdate(f.row.id, { queueMode: "queue" }, () => {}, true);
  const first = await f.userSend("First turn", "req-1");
  expect(first).toMatchObject({ status: "submitted" });
  await vi.waitFor(() => expect(f.prompts).toHaveLength(1));

  // Emit a chunk on Turn 1 so Antigravity confirms the user item and records it in replyContext, then open Q1.
  f.runtime.frame({
    method: "session/update",
    params: { sessionId: "native-agy-1", update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Working..." } } },
  }, f.wire);
  const opened = await f.replyContext.context(f.row.id, {
    questions: [{ key: "q1", summary: "Turn 1 question" }],
    answering: ["q1"],
    requestId: "open-q1",
  });
  expect(opened.answering).toHaveLength(1);

  // Busy sends in Queue mode do NOT inject into Turn 1.
  const q1 = await f.userSend("Queued follow-up 1", "req-2");
  const q1Dup = await f.userSend("Queued follow-up 1", "req-2");
  expect(q1).toEqual({ status: "queued", journalId: "req-2" });
  expect(q1Dup).toEqual({ status: "queued", journalId: "req-2" });
  await expect(async () => f.userSend("Conflicting payload", "req-2")).rejects.toMatchObject({ code: "USER_SEND_CONFLICT" });
  const q2 = await f.userSend("Queued follow-up 2", "req-3");
  expect(q2).toEqual({ status: "queued", journalId: "req-3" });

  expect(f.prompts).toHaveLength(1);
  expect(f.delivery.pending(f.row.id).map((entry: { id: string }) => entry.id)).toEqual(["req-2", "req-3"]);
  expect(f.delivery.incoming(f.row.id).messages.map((entry: { uid: string; batchId: string }) => [entry.uid, entry.batchId]))
    .toEqual([["req-3", "req-3"], ["req-2", "req-2"]]);

  // Finish Turn 1 cleanly -> Q1 drains as a fresh session/prompt turn (Q2 still waits).
  f.prompts[0].resolve({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(f.prompts).toHaveLength(2));
  expect(f.prompts[1].params.prompt[0].text).toContain("Queued follow-up 1");
  expect(f.delivery.pending(f.row.id).map((entry: { id: string }) => entry.id)).toEqual(["req-3"]);
  const turn2Id = f.runtime.activeTurn(f.row.id);
  expect(turn2Id).toBeTruthy();
  expect(turn2Id).not.toBe(first.turnId);

  // Finish Turn 2 -> Q2 drains as Turn 3, and Q1 reconciles with original human clientId + cleared Q focus.
  f.prompts[1].resolve({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(f.prompts).toHaveLength(3));
  expect(f.prompts[2].params.prompt[0].text).toContain("Queued follow-up 2");
  const turn3Id = f.runtime.activeTurn(f.row.id);
  expect(turn3Id).toBeTruthy();
  expect(turn3Id).not.toBe(turn2Id);

  f.prompts[2].resolve({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(f.runtime.activeTurn(f.row.id)).toBeUndefined());

  const userItems = f.runtime.data(f.row).items.filter((item: { role: string }) => item.role === "user");
  expect(userItems.map((item: { clientId: string; content: string }) => [item.clientId, item.content])).toEqual([
    ["req-1", "First turn"],
    ["req-2", "Queued follow-up 1"],
    ["req-3", "Queued follow-up 2"],
  ]);
  expect(new Set(userItems.map((item: { turnId: string }) => item.turnId)).size).toBe(3);
  expect(f.replyContext.state(f.row.id).answering).toEqual([]);
  expect(f.delivery.incoming(f.row.id, undefined, ["req-2", "req-3"]).settled).toMatchObject([
    { uid: "req-2", state: "sent", batchId: "req-2" },
    { uid: "req-3", state: "sent", batchId: "req-3" },
  ]);
});

it("defaults to Steer mode and preserves active-turn Steer behavior", async () => {
  const f = createRuntimeFixture();
  expect(f.runtime.queueModeOf(f.row)).toBe("steer");

  const first = await f.userSend("Initial prompt", "steer-1");
  await vi.waitFor(() => expect(f.prompts).toHaveLength(1));

  const steered = await f.userSend("Steer correction", "steer-2");
  expect(steered).toEqual({ status: "submitted", turnId: first.turnId });
  await vi.waitFor(() => expect(f.prompts).toHaveLength(2));
  expect(f.prompts[1].params.prompt[0].text).toContain("Steer correction");
  expect(f.delivery.pending(f.row.id)).toEqual([]);

  // Steer remains blocked while waiting for an approval.
  f.runtime.frame({
    id: 42,
    method: "session/request_permission",
    params: {
      sessionId: "native-agy-1",
      toolCall: { title: "Run command", rawInput: { cmd: "ls" } },
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
    },
  }, f.wire);
  expect(() => f.userSend("Steer during approval", "steer-3")).toThrow("waiting for approval");

  f.prompts[0].resolve({ stopReason: "end_turn" });
  f.prompts[1].resolve({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(f.runtime.activeTurn(f.row.id)).toBeUndefined());
});

it("queues attachments while busy in Queue mode and dispatches them as blocks on the next fresh turn", async () => {
  const f = createRuntimeFixture();
  await f.runtime.settingsUpdate(f.row.id, { queueMode: "queue" }, () => {}, true);
  process.env.CLAW3D_UPLOAD_DIR = path.join(f.root, "uploads");
  process.env.CLAW3D_GATEWAY_TOKEN = "test-upload-token";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRfkAAAAASUVORK5CYII=", "base64");
  const upload = await saveUpload(new Request("http://local", { method: "POST", body: png }), f.row.id, "dot.png", {
    root: process.env.CLAW3D_UPLOAD_DIR,
    key: process.env.CLAW3D_GATEWAY_TOKEN,
  });

  await f.userSend("Turn 1", "att-1");
  await vi.waitFor(() => expect(f.prompts).toHaveLength(1));

  // Invalid attachment fails fast before enqueueing.
  await expect(f.userSend("Bad ref", "att-bad", ["invalid-ref"])).rejects.toThrow();
  expect(f.delivery.pending(f.row.id)).toEqual([]);

  // Empty text + image attachment queues cleanly while busy.
  const queued = await f.userSend("", "att-2", [upload.ref]);
  expect(queued).toEqual({ status: "queued", journalId: "att-2" });
  expect(f.prompts).toHaveLength(1);

  f.prompts[0].resolve({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(f.prompts).toHaveLength(2));
  expect(f.prompts[1].params.prompt).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "image", mimeType: "image/png" }),
  ]));

  f.prompts[1].resolve({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(f.runtime.activeTurn(f.row.id)).toBeUndefined());
});

it("respects pending approvals, Stop, disconnect, and refresh fences for queued human messages", async () => {
  const f = createRuntimeFixture();
  await f.runtime.settingsUpdate(f.row.id, { queueMode: "queue" }, () => {}, true);
  const first = await f.userSend("Turn 1", "safe-1");
  await vi.waitFor(() => expect(f.prompts).toHaveLength(1));

  // Approval arrives mid-turn: Queue mode accepts follow-up without touching approval or injecting into Turn 1.
  f.runtime.frame({
    id: 77,
    method: "session/request_permission",
    params: {
      sessionId: "native-agy-1",
      toolCall: { title: "Edit file", rawInput: { path: "a.txt" } },
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
    },
  }, f.wire);
  expect(f.runtime.state(f.row.id).waitingForInput).toBe(true);
  expect(await f.userSend("After approval", "safe-2")).toEqual({ status: "queued", journalId: "safe-2" });
  expect(f.prompts).toHaveLength(1);
  expect(f.answers).toHaveLength(0);

  // Explicit Stop cancels Turn 1 and holds queued message instead of auto-dispatching.
  f.runtime.stop(f.row.id, first.turnId);
  expect(() => f.userSend("While stopping", "safe-stopping")).toThrow("stopping");
  f.prompts[0].resolve({ stopReason: "cancelled" });
  await vi.waitFor(() => expect(f.runtime.activeTurn(f.row.id)).toBeUndefined());
  await new Promise(resolve => setImmediate(resolve));
  expect(f.prompts).toHaveLength(1);
  expect(f.runtime.state(f.row.id).stopped).toBe(true);
  expect(f.delivery.pending(f.row.id).map((entry: { id: string }) => entry.id)).toEqual(["safe-2"]);
  expect(f.delivery.waitFor(f.row.id, "safe-2")).toMatchObject({ gate: "explicit-hold", reasons: ["refresh-or-stop"] });

  // Explicit human send on an idle stopped session starts immediately rather than deadlocking behind held queue.
  const resumed = await f.userSend("Explicit resume", "safe-3");
  expect(resumed).toMatchObject({ status: "submitted" });
  await vi.waitFor(() => expect(f.prompts).toHaveLength(2));

  // Hold refresh fence while resumed turn completes -> queued message stays held until fence lifts.
  f.setRefreshHeld(true);
  f.prompts[1].resolve({ stopReason: "end_turn" });
  await vi.waitFor(() => expect(f.runtime.activeTurn(f.row.id)).toBeUndefined());
  await new Promise(resolve => setImmediate(resolve));
  expect(f.prompts).toHaveLength(2);
  expect(f.delivery.pending(f.row.id).map((entry: { id: string }) => entry.id)).toEqual(["safe-2"]);

  // Lift refresh fence -> held message drains cleanly.
  f.setRefreshHeld(false);
  f.delivery.notify(f.row.id);
  await vi.waitFor(() => expect(f.prompts).toHaveLength(3));
  expect(f.prompts[2].params.prompt[0].text).toContain("After approval");

  // Queue another message then disconnect wire -> interrupted turn is NOT marked userStopped, arms retry, and reconnect does NOT auto-dispatch queued safe-4.
  expect(await f.userSend("Hold on disconnect", "safe-4")).toEqual({ status: "queued", journalId: "safe-4" });
  f.disconnect();
  await vi.waitFor(() => expect(f.runtime.activeTurn(f.row.id)).toBeUndefined());
  expect(f.runtime.state(f.row.id)).toMatchObject({ stopped: false, retrying: true, status: "running" });
  expect(f.runtime.snapshot(f.row.id, 0)).toMatchObject({ turnStatus: "interrupted", stopped: false, retryStopped: false });
  f.reconnect();
  await f.delivery.flush();
  expect(f.prompts).toHaveLength(0);
  expect(f.delivery.pending(f.row.id).map((entry: { id: string }) => entry.id)).toEqual(["safe-4"]);
});
