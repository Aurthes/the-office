// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { CodexOfficeStore } = require("../../server/codex-office-store.js");
const { CodexSessionControls } = require("../../server/codex-session-controls.js");
const { CodexSessionRuntime } = require("../../server/codex-session-runtime.js");
const { OfficeUserSends } = require("../../server/office-user-sends.js");
const { OfficeReplyContext } = require("../../server/office-reply-context.js");
const { createUserSessionSend } = require("../../server/office-user-session-send.js");
const { sessionSettings, settingsPatch } = require("../../server/codex-session-settings.js");
const { userUsage } = require("../../server/office-token-usage.js");

const roots: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  while (closers.length) closers.pop()?.();
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function createFixture({ config = {} as Record<string, unknown>, activeTurnId = "turn-active" as string | null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-queue-mode-"));
  roots.push(root);
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const write = fs.writeFileSync;
  vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, opts) =>
    write(file, data, opts && typeof opts === "object" ? { ...opts, flush: false } : opts),
  );

  let generation = "gen-1";
  let queueSerial = 0;
  let turnSerial = 0;
  const nativeQueue: Array<{ id: string; clientUserMessageId: string; input: unknown[] }> = [];
  const nativeTurns: Array<{ id: string; status: string; items?: unknown[] }> = activeTurnId
    ? [{ id: activeTurnId, status: "inProgress", items: [] }]
    : [];

  const storeRef: { current?: InstanceType<typeof CodexOfficeStore> } = {};
  const native = {
    ready: true,
    scopeGeneration: generation,
    call: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "model/list") {
        return {
          data: [
            {
              model: "gpt-6.3-astra",
              displayName: "GPT-6.3 Astra",
              serviceTiers: [{ id: "priority", name: "Fast" }],
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
              defaultReasoningEffort: "high",
            },
            {
              model: "gpt-5.4",
              displayName: "GPT-5.4",
              serviceTiers: [{ id: "flex", name: "Flex" }],
              supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
              defaultReasoningEffort: "high",
            },
            {
              model: "gpt-5.4-mini",
              displayName: "GPT-5.4 Mini",
              supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }],
              defaultReasoningEffort: "medium",
            },
          ],
        };
      }
      if (method === "permissionProfile/list") {
        return {
          data: [
            { id: ":read-only", allowed: true, description: "Read only" },
            { id: ":workspace", allowed: true, description: "Workspace write" },
            { id: ":danger-full-access", allowed: true, description: "Full access" },
          ],
        };
      }
      if (method === "config/read") {
        return { config: { model: "gpt-5.4", ...config } };
      }
      if (method === "thread/start") {
        return { thread: { id: "native-thread-1" }, model: "gpt-5.4", reasoningEffort: "high", approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" } };
      }
      if (method === "thread/resume") {
        return {
          model: "gpt-5.4",
          reasoningEffort: "high",
          cwd: workspace,
          approvalPolicy: "on-request",
          sandbox: { type: "workspaceWrite", writableRoots: [fs.realpathSync(workspace)], networkAccess: false },
          activePermissionProfile: { id: ":workspace" },
        };
      }
      if (method === "thread/turns/list") {
        return { data: nativeTurns, nextCursor: null };
      }
      if (method === "thread/settings/update") {
        storeRef.current!.handle({
          method: "thread/settings/updated",
          params: { threadId: params.threadId, threadSettings: { ...params } },
        });
        return {};
      }
      if (method === "turn/start") {
        const turn = { id: `turn-started-${++turnSerial}`, status: "inProgress", items: [] };
        nativeTurns.unshift(turn);
        return { turn };
      }
      if (method === "turn/steer") {
        return { turnId: params.expectedTurnId };
      }
      if (method === "thread/queue/add") {
        const queued = {
          id: `queue-${++queueSerial}`,
          clientUserMessageId: String(params.clientUserMessageId),
          input: params.input as unknown[],
        };
        nativeQueue.push(queued);
        return { queuedSubmission: queued };
      }
      if (method === "thread/queue/list") {
        return { data: [...nativeQueue], nextCursor: null };
      }
      return {};
    }),
    respond: vi.fn(),
    initialize: vi.fn(async () => ({})),
    close: vi.fn(async () => {}),
  };

  const store = new CodexOfficeStore(root, native);
  storeRef.current = store;
  const journal = new OfficeUserSends(root, { generation: () => generation });
  closers.push(() => journal.close());
  const replyContext = new OfficeReplyContext(root);
  const controls = new CodexSessionControls(store, () => [], {
    settings: store,
    userJournal: journal,
    replyContext,
    nativeGeneration: () => generation,
    nativeThread: (id: string) => store.get(id).codexThreadId,
    conversationVersion: (id: string) => store.conversationVersion(id),
  });
  closers.push(() => controls.close());

  const publish = vi.fn();
  const usage = { bindTurn: vi.fn(), observeNative: vi.fn(), hint: vi.fn() };
  const runtime = new CodexSessionRuntime({
    native,
    store,
    controls,
    historyContext: { journalUnavailable: () => false },
    account: async () => ({ loggedIn: true }),
    publish,
    observeVoice: () => {},
    subagents: { observe: () => {}, list: () => [], history: () => ({}) },
    usage,
  });

  const refresh = {
    inputBoundary: () => ({}),
    assertInputBoundary: () => {},
  };
  const userSessionSend = createUserSessionSend({
    store,
    runtime,
    refresh,
    automaticRefresh: async () => null,
    userUsage,
    buffer: null,
  });

  return {
    root,
    workspace,
    native,
    store,
    journal,
    replyContext,
    controls,
    runtime,
    publish,
    usage,
    nativeQueue,
    nativeTurns,
    userSessionSend,
    async createBoundSession() {
      const { threadId } = await store.createSession({ name: "Worker", projectId: null, workspace, requestId: `create-${Math.random()}` });
      const row = store.get(threadId);
      row.codexThreadId = "native-thread-1";
      row.hasTurns = Boolean(activeTurnId);
      store.save();
      if (activeTurnId) {
        await controls.attach(threadId);
      }
      return threadId;
    },
    setGeneration(next: string) {
      generation = next;
      native.scopeGeneration = next;
    },
  };
}

describe("Codex native Steer and Queue mode settings", () => {
  it("exposes queueModes, queueModeAvailable, and steer defaults in session.settings.choices", async () => {
    const f = createFixture();
    const id = await f.createBoundSession();

    const result = await f.runtime.settingsChoices(id, true);
    expect(result.queueModes).toEqual([
      { id: "steer", name: "Steer", allowed: true },
      { id: "queue", name: "Queue", allowed: true },
    ]);
    expect(result.queueModeAvailable).toBe(true);
    expect(result.current.queueMode).toBe("steer");
    expect(result.effective.queueMode).toBe("steer");
    expect(result.defaults.queueMode).toBe("steer");
  });

  it("reads native followUpQueueMode from config/read as the default queue mode", async () => {
    const f = createFixture({ config: { followUpQueueMode: "queue" } });
    const id = await f.createBoundSession();

    const result = await f.runtime.settingsChoices(id, true);
    expect(result.defaults.queueMode).toBe("queue");
    expect(result.current.queueMode).toBe("queue");
    expect(result.effective.queueMode).toBe("queue");
    expect(f.store.queueMode(id)).toBe("queue");
  });

  it("persists queueMode updates across restarts, updates settingsRevision, and avoids unsupported native RPCs", async () => {
    const f = createFixture();
    const id = await f.createBoundSession();
    const beforeSnapshot = f.runtime.snapshot(id);
    f.native.call.mockClear();

    await expect(f.runtime.settingsUpdate(id, { queueMode: "queue" }, () => {}, true)).resolves.toEqual({ updated: true });

    expect(f.native.call).not.toHaveBeenCalledWith("thread/settings/update", expect.anything());
    expect(f.native.call).not.toHaveBeenCalledWith("model/list", expect.anything());

    const afterSnapshot = f.runtime.snapshot(id);
    expect(afterSnapshot.settings.queueMode).toBe("queue");
    expect(afterSnapshot.settingsRevision).not.toBe(beforeSnapshot.settingsRevision);

    const choicesAfter = await f.runtime.settingsChoices(id, true);
    expect(choicesAfter.current.queueMode).toBe("queue");
    expect(choicesAfter.effective.queueMode).toBe("queue");
    expect(choicesAfter.defaults.queueMode).toBe("steer");

    // Persistence across store restart
    const restarted = new CodexOfficeStore(f.root, f.native);
    expect(restarted.get(id).settings.queueMode).toBe("queue");
    expect(restarted.current(id).queueMode).toBe("queue");

    // Switching back to steer
    await f.runtime.settingsUpdate(id, { queueMode: "steer" }, () => {}, true);
    expect((await f.runtime.settingsChoices(id, true)).current.queueMode).toBe("steer");
  });

  it("updates model and queueMode together while syncing only native model settings", async () => {
    const f = createFixture();
    const id = await f.createBoundSession();
    f.native.call.mockClear();

    await f.runtime.settingsUpdate(id, { model: "gpt-5.4-mini", queueMode: "queue" }, () => {}, true);

    expect(f.store.get(id).settings).toMatchObject({ model: "gpt-5.4-mini", queueMode: "queue" });
    const updateCalls = f.native.call.mock.calls.filter(([method]) => method === "thread/settings/update");
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0][1]).toMatchObject({ threadId: "native-thread-1", model: "gpt-5.4-mini" });
    expect(updateCalls[0][1]).not.toHaveProperty("queueMode");
  });

  it("validates queueMode values in settingsPatch and supports standalone CodexSessionControls", async () => {
    const current = sessionSettings({ model: "m", reasoningEffort: "high", approvalPolicy: "on-request", activePermissionProfile: { id: ":workspace" } });
    const choices = {
      models: [{ id: "m", efforts: ["high"], defaultEffort: "high" }],
      accessModes: [{ id: ":workspace", allowed: true }],
      queueModes: [
        { id: "steer", name: "Steer", allowed: true },
        { id: "queue", name: "Queue", allowed: true },
      ],
    };
    expect(settingsPatch({ queueMode: "queue" }, current, choices)).toEqual({ queueMode: "queue" });
    expect(settingsPatch({ queueMode: "steer" }, current, choices)).toEqual({ queueMode: "steer" });
    expect(() => settingsPatch({ queueMode: "bogus" }, current, choices)).toThrow("排队模式");
    expect(() => settingsPatch({ queueMode: "queue" }, current, { ...choices, queueModes: [{ id: "steer", allowed: true }, { id: "queue", allowed: false }] })).toThrow("排队模式");

    // Standalone controls (without CodexOfficeStore)
    const client = {
      ready: true,
      call: vi.fn(async (method: string) => {
        if (method === "thread/resume") return { model: "m", reasoningEffort: "high", cwd: "/tmp", approvalPolicy: "on-request", activePermissionProfile: { id: ":workspace" } };
        if (method === "thread/turns/list") return { data: [{ id: "t1", status: "inProgress" }] };
        if (method === "model/list") return { data: [{ model: "m", displayName: "M", supportedReasoningEfforts: [{ reasoningEffort: "high" }], defaultReasoningEffort: "high" }] };
        if (method === "permissionProfile/list") return { data: [{ id: ":workspace", allowed: true }] };
        if (method === "thread/queue/add") return { queuedSubmission: { id: "q-standalone", clientUserMessageId: "req-q" } };
        return {};
      }),
    };
    const standalone = new CodexSessionControls(client);
    closers.push(() => standalone.close());
    await standalone.updateSettings("orig", { queueMode: "queue" });
    expect(client.call).not.toHaveBeenCalledWith("thread/settings/update", expect.anything());
    expect(standalone.snapshot("orig").settings.queueMode).toBe("queue");
    const sent = await standalone.send("orig", "queued text", "req-q");
    expect(sent).toMatchObject({ status: "queued", journalId: "req-q", queueId: "q-standalone" });
    expect(client.call).toHaveBeenCalledWith("thread/queue/add", expect.objectContaining({ threadId: "orig", clientUserMessageId: "req-q" }));
  });
});

describe("Codex human session.send Steer vs Queue dispatch", () => {
  it("uses turn/steer when active and queueMode is steer (default)", async () => {
    const f = createFixture({ activeTurnId: "turn-active" });
    const id = await f.createBoundSession();
    f.native.call.mockClear();

    const result = await f.userSessionSend({ threadId: id, requestId: "req-steer-1", message: "Adjust course" }, "Adjust course");

    expect(result).toEqual({ status: "steered", turnId: "turn-active" });
    expect(f.native.call).toHaveBeenCalledWith("turn/steer", expect.objectContaining({
      threadId: "native-thread-1",
      expectedTurnId: "turn-active",
      clientUserMessageId: "req-steer-1",
    }));
    expect(f.native.call.mock.calls.some(([method]) => method === "thread/queue/add")).toBe(false);
    expect(f.journal.get(id, "req-steer-1")).toMatchObject({ state: "accepted", turnId: "turn-active" });
  });

  it("dispatches active human sends via native thread/queue/add when queueMode is queue and reconciles end-to-end", async () => {
    const f = createFixture({ activeTurnId: "turn-active" });
    const id = await f.createBoundSession();
    await f.runtime.settingsUpdate(id, { queueMode: "queue" }, () => {}, true);
    f.native.call.mockClear();

    const result = await f.userSessionSend(
      { threadId: id, requestId: "req-queue-1", message: "Follow up next turn" },
      "Follow up next turn",
    );

    expect(result).toEqual({
      status: "queued",
      journalId: "req-queue-1",
      queueId: "queue-1",
      nativeThreadId: "native-thread-1",
    });

    // Uses native thread/queue/add, never turn/steer or turn/start or thread/inject_items
    const queueCalls = f.native.call.mock.calls.filter(([method]) => method === "thread/queue/add");
    expect(queueCalls).toHaveLength(1);
    expect(queueCalls[0][1]).toMatchObject({
      threadId: "native-thread-1",
      clientUserMessageId: "req-queue-1",
    });
    expect(f.native.call.mock.calls.some(([method]) => ["turn/steer", "turn/start", "thread/inject_items"].includes(method))).toBe(false);

    // Active turn state is undisturbed
    expect(f.controls.state(id).activeTurnId).toBe("turn-active");
    expect(f.store.nativeQueueOutstanding(id)).toBe(true);

    // Journal records healthy accepted queued receipt (not discardable, no review warning)
    const row = f.journal.get(id, "req-queue-1");
    expect(row).toMatchObject({ state: "accepted", nativeThreadId: "native-thread-1" });
    expect(row.turnId).toBeUndefined();
    expect(f.journal.summary(id)).toMatchObject({ count: 1, reviewCount: 0 });
    expect(f.journal.canDiscard(row)).toBe(false);

    // Duplicate send with same requestId returns the exact queued receipt without re-enqueueing
    const duplicate = await f.userSessionSend(
      { threadId: id, requestId: "req-queue-1", message: "Follow up next turn" },
      "Follow up next turn",
    );
    expect(duplicate).toEqual(result);
    expect(f.native.call.mock.calls.filter(([method]) => method === "thread/queue/add")).toHaveLength(1);

    // Consecutive second human queued send succeeds without friction
    const second = await f.userSessionSend(
      { threadId: id, requestId: "req-queue-2", message: "Second follow up" },
      "Second follow up",
    );
    expect(second).toMatchObject({ status: "queued", journalId: "req-queue-2", queueId: "queue-2" });
    expect(f.journal.summary(id)).toMatchObject({ count: 2, reviewCount: 0 });

    // Completing the active turn does NOT mark queued human sends as unknown
    f.runtime.handle({ method: "turn/completed", params: { threadId: "native-thread-1", turn: { id: "turn-active", status: "completed" } } });
    expect(f.journal.get(id, "req-queue-1").state).toBe("accepted");
    expect(f.journal.get(id, "req-queue-2").state).toBe("accepted");
    expect(f.store.nativeQueueOutstanding(id)).toBe(true);

    // Codex autonomously dequeues req-queue-1 into turn-next-1
    f.runtime.handle({ method: "turn/started", params: { threadId: "native-thread-1", turn: { id: "turn-next-1", status: "inProgress" } } });
    f.runtime.handle({
      method: "item/started",
      params: {
        threadId: "native-thread-1",
        turnId: "turn-next-1",
        item: { type: "userMessage", id: "item-q1", clientId: "req-queue-1", content: [{ type: "text", text: "Follow up next turn" }] },
      },
    });

    // Journal confirms req-queue-1 and deletes saved payload; usage binds human chat_work (not agentMessage)
    expect(f.journal.get(id, "req-queue-1")).toMatchObject({ state: "confirmed", turnId: "turn-next-1" });
    expect(f.journal.get(id, "req-queue-1").payload).toBeUndefined();
    expect(f.usage.bindTurn).toHaveBeenCalledWith(expect.objectContaining({
      agentId: id,
      turnId: "turn-next-1",
      mode: "queue",
      usage: expect.objectContaining({ trigger: "userMessage", purpose: "chat_work" }),
    }));
    expect(f.publish).toHaveBeenCalledWith(expect.objectContaining({
      type: "deliveryObserved",
      startsTurn: true,
      threadId: id,
      requestId: "req-queue-1",
      receipt: expect.objectContaining({ status: "accepted", turnId: "turn-next-1" }),
    }));

    // Finishing turn-next-1 settles req-queue-1 while req-queue-2 remains outstanding
    f.runtime.handle({ method: "turn/completed", params: { threadId: "native-thread-1", turn: { id: "turn-next-1", status: "completed" } } });
    expect(f.store.get(id).queuedInputs["req-queue-1"]).toBeUndefined();
    expect(f.store.nativeQueueOutstanding(id)).toBe(true);
  });

  it("uses turn/start when idle even if queueMode is queue", async () => {
    const f = createFixture({ activeTurnId: null });
    const id = await f.createBoundSession();
    await f.runtime.settingsUpdate(id, { queueMode: "queue" }, () => {}, true);
    f.native.call.mockClear();

    const result = await f.userSessionSend({ threadId: id, requestId: "req-idle-1", message: "Start fresh" }, "Start fresh");

    expect(result).toMatchObject({ status: "started", turnId: "turn-started-1" });
    expect(f.native.call.mock.calls.some(([method]) => method === "turn/start")).toBe(true);
    expect(f.native.call.mock.calls.some(([method]) => method === "thread/queue/add")).toBe(false);
  });

  it("reconciles lost thread/queue/add ACK via queueReceipt for both still-queued and already-accepted inputs", async () => {
    const f = createFixture({ activeTurnId: "turn-active" });
    const id = await f.createBoundSession();
    await f.runtime.settingsUpdate(id, { queueMode: "queue" }, () => {}, true);

    const original = f.native.call.getMockImplementation()!;
    f.native.call.mockImplementation(async (method, params) => {
      if (method === "thread/queue/add") {
        // Simulate server enqueuing the item, then connection dropping before ACK reaches Office
        f.nativeQueue.push({
          id: "queue-lost-ack",
          clientUserMessageId: String(params?.clientUserMessageId),
          input: (params?.input as unknown[]) || [],
        });
        throw new Error("Lost ACK during queue add");
      }
      return original(method, params);
    });

    const saved = await f.userSessionSend({ threadId: id, requestId: "req-lost-1", message: "Did this queue?" }, "Did this queue?");
    expect(saved).toMatchObject({ status: "saved", journalId: "req-lost-1" });
    expect(f.journal.get(id, "req-lost-1").state).toBe("unknown");
    expect(f.store.nativeQueueOutstanding(id)).toBe(true);

    // Step 1: Still sitting in Codex native queue -> queueReceipt reports queued
    const stillQueued = await f.controls.queueReceipt(id, "req-lost-1");
    expect(stillQueued).toEqual({ status: "queued", queueId: "queue-lost-ack", nativeThreadId: "native-thread-1" });

    // Step 2: Later Codex dequeues and completes it in history -> queueReceipt confirms journal & settles store
    f.nativeQueue.length = 0;
    f.nativeTurns.unshift({
      id: "turn-reconciled",
      status: "completed",
      items: [{ type: "userMessage", id: "u-lost-1", clientId: "req-lost-1", content: [{ type: "text", text: "Did this queue?" }] }],
    });
    const accepted = await f.controls.queueReceipt(id, "req-lost-1");
    expect(accepted).toEqual({ status: "accepted", turnId: "turn-reconciled", nativeThreadId: "native-thread-1" });
    expect(f.journal.get(id, "req-lost-1")).toMatchObject({ state: "confirmed", turnId: "turn-reconciled" });
    expect(f.journal.get(id, "req-lost-1").payload).toBeUndefined();
    expect(f.store.nativeQueueOutstanding(id)).toBe(false);
  });

  it("uses native followUpQueueMode=queue from config/read when no per-session override is set", async () => {
    const f = createFixture({ config: { followUpQueueMode: "queue" }, activeTurnId: "turn-active" });
    const id = await f.createBoundSession();
    await f.runtime.settingsChoices(id, true);
    f.native.call.mockClear();

    const result = await f.userSessionSend({ threadId: id, requestId: "req-cfg-queue", message: "Config default queue" }, "Config default queue");
    expect(result).toMatchObject({ status: "queued", journalId: "req-cfg-queue", queueId: "queue-1" });
    expect(f.native.call.mock.calls.some(([method]) => method === "thread/queue/add")).toBe(true);
    expect(f.native.call.mock.calls.some(([method]) => method === "turn/steer")).toBe(false);
  });

  it("serializes a second send behind an in-flight turn/start and queues it natively instead of steering", async () => {
    const f = createFixture({ activeTurnId: null });
    const id = await f.createBoundSession();
    await f.runtime.settingsUpdate(id, { queueMode: "queue" }, () => {}, true);

    let releaseStart!: (value: unknown) => void;
    const original = f.native.call.getMockImplementation()!;
    f.native.call.mockImplementation(async (method, params) => {
      if (method === "turn/start") {
        return new Promise(resolve => {
          releaseStart = value => resolve(value as never);
        });
      }
      return original(method, params);
    });

    const first = f.userSessionSend({ threadId: id, requestId: "req-race-1", message: "First" }, "First");
    await vi.waitFor(() => expect(releaseStart).toBeTypeOf("function"));
    const second = f.userSessionSend({ threadId: id, requestId: "req-race-2", message: "Second" }, "Second");

    releaseStart({ turn: { id: "turn-race-1", status: "inProgress" } });
    await expect(first).resolves.toMatchObject({ status: "started", turnId: "turn-race-1" });
    await expect(second).resolves.toMatchObject({ status: "queued", journalId: "req-race-2", queueId: "queue-1" });
    expect(f.native.call.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(1);
    expect(f.native.call.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(0);
    expect(f.native.call.mock.calls.filter(([method]) => method === "thread/queue/add")).toHaveLength(1);
  });

  it("prevents thread/queue/add when Stop intervenes before native queue dispatch", async () => {
    const f = createFixture({ activeTurnId: "turn-active" });
    const id = await f.createBoundSession();
    await f.runtime.settingsUpdate(id, { queueMode: "queue" }, () => {}, true);

    const original = f.native.call.getMockImplementation()!;
    f.native.call.mockImplementation(async (method, params) => {
      if (method === "thread/settings/update") {
        // Trigger Stop while syncing queued settings before thread/queue/add
        f.controls.state(id).inputStopVersion = (f.controls.state(id).inputStopVersion || 0) + 1;
        f.controls.saveRecovery(id, { stopped: true });
      }
      return original(method, params);
    });
    // Force syncQueuedSettings to run by changing model without syncing first
    f.store.get(id).settings.model = "gpt-5.4-mini";

    const result = await f.userSessionSend({ threadId: id, requestId: "req-stopped-q", message: "Hold this" }, "Hold this");
    expect(result).toMatchObject({ status: "saved", journalId: "req-stopped-q" });
    expect(f.native.call.mock.calls.some(([method]) => method === "thread/queue/add")).toBe(false);
    expect(f.store.nativeQueueOutstanding(id)).toBe(false);
  });
});

it("migrates the Codex pair once and preserves access, queue, history and Antigravity state", async () => {
  const f = createFixture({ activeTurnId: null });
  const id = await f.createBoundSession();
  const legacy = f.store.get(id);
  legacy.settings = { model: "gpt-5.4", effort: "high", accessMode: ":workspace", queueMode: "queue" };
  legacy.antigravityModel = "independent-model";
  legacy.antigravityEffort = "independent-effort";
  legacy.codexThreadId = "same-conversation";
  f.store.save();
  let leadership = false;
  const apply = () => leadership;
  const started = new CodexOfficeStore(f.root, f.native);
  started.configureModelDefaults(apply);
  expect(started.get(id)).toMatchObject({
    settings: { model: null, effort: null, accessMode: ":workspace", queueMode: "queue" },
    antigravityModel: "independent-model", antigravityEffort: "independent-effort", codexThreadId: "same-conversation",
  });
  expect(started.current(id)).toMatchObject({ model: "gpt-6.3-astra", effort: "medium" });
  await started.update(id, { effort: "high" }, { sync: false });
  await started.modelDefaults("codex", (await started.choices(id)).models, {
    leadership: { model: "gpt-5.4", effort: "medium" },
    others: { model: "gpt-6.3-astra", effort: "medium" },
  });
  // Simulate a saved T758 installation before Antigravity groups existed.
  delete started.data.antigravityDefaults;
  started.save();
  const restarted = new CodexOfficeStore(f.root, f.native);
  restarted.configureModelDefaults(apply);
  expect(restarted.get(id)).toMatchObject({ antigravityModel: "independent-model", antigravityEffort: "independent-effort", codexThreadId: "same-conversation" });
  leadership = true;
  expect(restarted.modelSettings(restarted.get(id))).toEqual({
    current: { model: "gpt-6.3-astra", effort: "high", fastMode: false },
    defaults: { model: "gpt-5.4", effort: "medium", fastMode: false },
    modelOverride: true,
  });
  await restarted.update(id, { resetModelDefaults: true }, { sync: false });
  const afterReset = new CodexOfficeStore(f.root, f.native);
  afterReset.configureModelDefaults(apply);
  expect(afterReset.current(id)).toEqual({ model: "gpt-5.4", effort: "medium", fastMode: false, accessMode: ":workspace", queueMode: "queue" });
  expect(afterReset.modelSettings(afterReset.get(id)).modelOverride).toBe(false);
  const { threadId } = await afterReset.createSession({ name: "New hire", workspace: f.workspace, requestId: "new-hire" });
  expect(afterReset.modelSettings(afterReset.get(threadId)).modelOverride).toBe(false);
});

it("resolves Codex defaults again after stale native settings and app-server replacement", async () => {
  const f = createFixture({ activeTurnId: null });
  const id = await f.createBoundSession();
  const row = f.store.get(id);
  row.hasTurns = true;
  let leadership = false;
  f.store.configureModelDefaults(() => leadership);
  const input = [{ type: "text", text: "queued work" }];
  await f.store.enqueue(id, input, "first", {}, () => {});
  expect(f.native.call.mock.calls.map(([method]) => method).slice(-3)).toEqual(["thread/resume", "thread/settings/update", "thread/queue/add"]);
  expect(f.native.call.mock.calls.at(-2)?.[1]).toMatchObject({ model: "gpt-6.3-astra", effort: "medium" });

  f.setGeneration("replacement");
  leadership = true;
  await f.store.enqueue(id, input, "second", {}, () => {});
  expect(f.native.call.mock.calls.map(([method]) => method).slice(-3)).toEqual(["thread/resume", "thread/settings/update", "thread/queue/add"]);
  expect(f.native.call.mock.calls.at(-2)?.[1]).toMatchObject({ model: "gpt-6.3-astra", effort: "high" });
});

it("uses a promotion made during preparation on the imminent native turn/start", async () => {
  const f = createFixture({ activeTurnId: null });
  const id = await f.createBoundSession();
  let leadership = false;
  f.store.configureModelDefaults(() => leadership);
  const upstream = f.native.call.getMockImplementation()!;
  f.native.call.mockImplementation(async (method, params) => {
    if (method === "thread/inject_items") leadership = true;
    return upstream(method, params);
  });
  await f.store.call("turn/start", { threadId: id, input: [{ type: "text", text: "start" }] });
  expect(f.native.call.mock.calls.find(([method]) => method === "turn/start")?.[1])
    .toMatchObject({ model: "gpt-6.3-astra", effort: "high", serviceTier: null, approvalPolicy: "on-request" });
});

it("pins speed with model and effort, persists it, then clears it on unsupported selection or reset", async () => {
  const f = createFixture({ activeTurnId: null });
  f.store.configureModelDefaults(() => false);
  const id = await f.createBoundSession();
  const row = f.store.get(id);
  row.antigravityModel = "gemini-4-neon";
  row.antigravityEffort = "high";
  const update = (settings: object) => f.store.update(id, settings, { sync: false });
  const standard = { model: "gpt-6.3-astra", effort: "medium", fastMode: false };
  expect(f.store.current(id)).toMatchObject(standard);
  await expect(update({ fastMode: "yes" })).rejects.toThrow("boolean");
  await expect(update({ fastMode: true, resetModelDefaults: true })).rejects.toThrow("Reset");
  await update({ fastMode: true });
  await update({ effort: "high" });
  const restored = new CodexOfficeStore(f.root, f.native);
  restored.configureModelDefaults(() => false);
  expect(restored.modelSettings(restored.get(id))).toMatchObject({
    current: { ...standard, effort: "high", fastMode: true }, defaults: standard, modelOverride: true,
  });
  await update({ model: "gpt-5.4" });
  expect(f.store.current(id).fastMode).toBe(false);
  await expect(update({ fastMode: true })).rejects.toThrow("unavailable");
  await update({ model: standard.model });
  expect(f.store.current(id).fastMode).toBe(false);
  await update({ fastMode: true });
  await update({ resetModelDefaults: true });
  expect(f.store.modelSettings(row)).toEqual({ current: standard, defaults: standard, modelOverride: false });
  expect(row.settings.fastMode).toBeUndefined();
  expect(row).toMatchObject({ antigravityModel: "gemini-4-neon", antigravityEffort: "high" });
  expect(f.store.providerModelSettings("antigravity", row).current).not.toHaveProperty("fastMode");
});

it("sets Fast on a fresh thread and direct turn, then clears it on the next turn and on capability loss", async () => {
  const f = createFixture({ activeTurnId: null });
  f.store.configureModelDefaults(() => false);
  const { threadId } = await f.store.createSession({ name: "Worker", workspace: f.workspace, requestId: "fast" });
  const start = async () => {
    await f.store.call("turn/start", { threadId, input: [{ type: "text", text: "start" }] });
    return f.native.call.mock.calls.filter(([method]) => method === "turn/start").at(-1)?.[1];
  };
  await f.store.update(threadId, { fastMode: true }, { sync: false });
  expect(await start()).toMatchObject({ serviceTier: "priority" });
  expect(f.native.call.mock.calls.find(([method]) => method === "thread/start")?.[1]).toMatchObject({ serviceTier: "priority" });
  await f.store.update(threadId, { fastMode: false }, { sync: false });
  expect(await start()).toMatchObject({ serviceTier: null });
  await f.store.update(threadId, { fastMode: true }, { sync: false });
  f.setGeneration("other");
  const upstream = f.native.call.getMockImplementation()!;
  f.native.call.mockImplementation(async (method, params) => method === "model/list" ? { data: [] } : upstream(method, params));
  expect(await start()).toMatchObject({ serviceTier: null });
});

it("clears resumed priority before admitting a standard queued input even if all other settings match", async () => {
  const f = createFixture({ activeTurnId: null });
  const id = await f.createBoundSession();
  f.store.configureModelDefaults(() => false);
  f.store.get(id).hasTurns = true;
  const upstream = f.native.call.getMockImplementation()!;
  const policy = f.store.overrides(id);
  f.native.call.mockImplementation(async (method, params) => {
    if (method === "thread/resume") return { ...policy, serviceTier: "priority", reasoningEffort: policy.effort, sandbox: policy.sandboxPolicy };
    if (method === "thread/settings/update") {
      f.store.handle({ method: "thread/settings/updated", params: { threadId: params?.threadId, threadSettings: { ...params, serviceTier: "default" } } });
      return {};
    }
    return upstream(method, params);
  });
  await f.store.enqueue(id, [{ type: "text", text: "standard" }], "standard", {}, () => {});
  expect(f.native.call.mock.calls.map(([method]) => method).slice(-3)).toEqual(["thread/resume", "thread/settings/update", "thread/queue/add"]);
  expect(f.native.call.mock.calls.at(-2)?.[1]).toMatchObject({ serviceTier: null });
  expect(f.native.call.mock.calls.at(-1)?.[1]).not.toHaveProperty("serviceTier");
});
