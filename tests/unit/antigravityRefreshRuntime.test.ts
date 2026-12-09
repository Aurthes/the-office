// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const {
  version,
  currentConversationId,
  conversations,
  conversation,
  forTurn,
} = require("../../server/codex-conversations");
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime");

const dirs: string[] = [];
const runtimes: Array<{ close: () => Promise<unknown> }> = [];

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()?.close();
  dirs.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true }));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function createRuntimeFixture(initialRow: Record<string, unknown> = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "t446-agy-refresh-"));
  dirs.push(directory);
  fs.mkdirSync(path.join(directory, "antigravity"), { recursive: true });
  const row: Record<string, unknown> = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Worker AGY",
    workspace: directory,
    runtimeProvider: "antigravity",
    agyBinding: "binding-v2",
    conversationVersion: 2,
    historyEpoch: "epoch-2",
    previousConversations: [
      {
        version: 1,
        nativeThreadId: "binding-v1",
        historyEpoch: "epoch-1",
        retiredAt: 1700000000000,
        turnIds: ["turn-1", "turn-2"],
      },
    ],
    ...initialRow,
  };
  const events: Array<{ type: string; [key: string]: unknown }> = [];
  const notifications: Array<{ method: string; params: unknown }> = [];
  const answers: Array<{ id: unknown; result: unknown }> = [];
  const wire = {
    failure: null as Error | null,
    call: vi.fn(async (method: string) => {
      if (method === "session/new") return { sessionId: "native-new", configOptions: [] };
      if (method === "session/resume") return { sessionId: "native-resumed", configOptions: [] };
      return {};
    }),
    notify: vi.fn((method: string, params: unknown) => { notifications.push({ method, params }); }),
    answer: vi.fn((id: unknown, result: unknown) => { answers.push({ id, result }); }),
    reject: vi.fn(),
    close: vi.fn(async () => {}),
  };
  const bridge = { server: { name: "office" }, close: vi.fn() };
  const runtime = new AntigravitySessionRuntime({
    directory,
    store: {
      get: (id: string) => {
        if (id !== row.id) throw new Error("Missing session");
        return row;
      },
      list: () => [row],
      save: vi.fn(),
      contextPacket: () => ({ contextText: "", questionText: "" }),
      data: { sessions: [row] },
    },
    publish: (event: { type: string; [key: string]: unknown }) => { events.push(event); },
    mcpForSession: () => bridge,
    replyContext: {
      decorate: (_id: string, items: Array<Record<string, unknown>>) =>
        items.map(item => ({ ...item, decorated: true })),
      prepare: vi.fn(),
      record: vi.fn(),
    },
    taskScope: () => ({}),
    instructions: "",
  });
  Object.assign(runtime, {
    wire,
    agentCapabilities: { sessionCapabilities: { resume: true, close: true }, promptCapabilities: {} },
    ready: () => !wire.failure,
    client: async () => ({ client: wire, capabilities: runtime.agentCapabilities }),
  });
  runtimes.push(runtime);

  const writeBinding = (bindingKey: string, payload: Record<string, unknown>) => {
    fs.writeFileSync(path.join(directory, "antigravity", `${bindingKey}.json`), JSON.stringify(payload));
  };
  const readBinding = (bindingKey: string) =>
    JSON.parse(fs.readFileSync(path.join(directory, "antigravity", `${bindingKey}.json`), "utf8"));

  return { directory, row, runtime, wire, bridge, events, notifications, answers, writeBinding, readBinding };
}

describe("codex-conversations Antigravity & Codex compatibility", () => {
  it("resolves currentConversationId for Antigravity and Codex rows", () => {
    expect(currentConversationId({ runtimeProvider: "antigravity", agyBinding: "agy-b1", codexThreadId: "codex-1" })).toBe("agy-b1");
    expect(currentConversationId({ runtimeProvider: "antigravity" })).toBeNull();
    expect(currentConversationId({ runtimeProvider: "codex", codexThreadId: "codex-1", agyBinding: "agy-b1" })).toBe("codex-1");
    expect(currentConversationId({ codexThreadId: "codex-2" })).toBe("codex-2");
    expect(currentConversationId({})).toBeNull();
    expect(currentConversationId(null)).toBeNull();
  });

  it("lists conversations, resolves versions and turns, and rejects duplicate IDs for both Antigravity and Codex rows", () => {
    const agyRow = {
      runtimeProvider: "antigravity",
      agyBinding: "agy-v2",
      conversationVersion: 2,
      historyEpoch: "ep-2",
      previousConversations: [
        { version: 1, nativeThreadId: "agy-v1", historyEpoch: "ep-1", turnIds: ["t1"] },
      ],
    };
    expect(version(agyRow)).toBe(2);
    expect(conversations(agyRow)).toEqual([
      { version: 1, nativeThreadId: "agy-v1", historyEpoch: "ep-1", turnIds: ["t1"], current: false },
      { version: 2, nativeThreadId: "agy-v2", historyEpoch: "ep-2", current: true, provider: "antigravity" },
    ]);
    expect(conversation(agyRow, 1)).toMatchObject({ version: 1, nativeThreadId: "agy-v1", current: false });
    expect(conversation(agyRow, 2)).toMatchObject({ version: 2, nativeThreadId: "agy-v2", current: true, provider: "antigravity" });
    expect(forTurn(agyRow, "t1")).toMatchObject({ version: 1, nativeThreadId: "agy-v1" });
    expect(forTurn(agyRow, "t-current")).toMatchObject({ version: 2, nativeThreadId: "agy-v2", current: true, provider: "antigravity" });

    // Reject duplicate Antigravity binding ID colliding with previousConversations.
    expect(() => conversations({ ...agyRow, agyBinding: "agy-v1" })).toThrow(/retained conversation directory is invalid/);

    // Codex row keeps exact existing shape (no provider property on current entry).
    const codexRow = {
      codexThreadId: "thr-2",
      conversationVersion: 2,
      historyEpoch: "cep-2",
      previousConversations: [
        { version: 1, nativeThreadId: "thr-1", historyEpoch: "cep-1", turnIds: ["ct1"] },
      ],
    };
    const codexList = conversations(codexRow);
    expect(codexList).toEqual([
      { version: 1, nativeThreadId: "thr-1", historyEpoch: "cep-1", turnIds: ["ct1"], current: false },
      { version: 2, nativeThreadId: "thr-2", historyEpoch: "cep-2", current: true },
    ]);
    expect("provider" in codexList[1]).toBe(false);
    expect(() => conversations({ ...codexRow, codexThreadId: "thr-1" })).toThrow(/retained conversation directory is invalid/);
  });
});

describe("AntigravitySessionRuntime refresh primitives", () => {
  it("exposes capabilities.refresh=true with nativeConversationTools=false and enriched state(id) fields", () => {
    vi.useFakeTimers();
    const f = createRuntimeFixture();
    f.writeBinding("binding-v2", {
      nativeId: "native-v2",
      epoch: "epoch-2",
      lastTurnId: "turn-9",
      turnStatus: "interrupted",
      items: [
        { id: "turn-9:u1", turnId: "turn-9", role: "user", content: "Hi", status: "completed", version: 4 },
      ],
    });

    const caps = f.runtime.capabilities();
    expect(caps.refresh).toBe(true);
    expect(caps.nativeConversationTools).toBe(false);

    const stateObj = f.runtime.data(f.row);
    stateObj.stopVersion = 3;
    f.runtime.scheduler.scheduleRetry(String(f.row.id), { id: "turn-9", status: "interrupted" });
    stateObj.approvals.set("appr-1", { id: 101, options: [], ui: { requestId: "appr-1", decisions: ["accept"] } });

    const snap = f.runtime.state(String(f.row.id));
    expect(snap).toMatchObject({
      status: "running",
      historyEpoch: "epoch-2",
      activeTurnId: null,
      turnKnown: true,
      lastTurnId: "turn-9",
      turnVersion: stateObj.version,
      inputStopVersion: 3,
      approvalCount: 1,
      retrying: true,
      waitingForInput: true,
    });
    expect(snap.retry).toMatchObject({ turnId: "turn-9", attempt: 1, at: expect.any(Number) });
  });

  it("returns ordered unique turnIds, inProgress status, bindingKey, and hasItems from turnIds(id)", () => {
    const f = createRuntimeFixture({ agyBinding: "binding-empty" });
    expect(f.runtime.turnIds(String(f.row.id))).toEqual({
      turnIds: [],
      inProgress: false,
      bindingKey: "binding-empty",
      hasItems: false,
    });

    f.row.agyBinding = "binding-v2";
    f.writeBinding("binding-v2", {
      nativeId: "native-v2",
      epoch: "epoch-2",
      items: [
        { id: "t1:u", turnId: "t1", role: "user", content: "First", status: "completed", version: 1 },
        { id: "t1:a", turnId: "t1", role: "assistant", content: "Reply", status: "completed", version: 2 },
        { id: "no-turn", role: "assistant", content: "Orphan", status: "completed", version: 3 },
        { id: "t2:u", turnId: "t2", role: "user", content: "Second", status: "completed", version: 4 },
        { id: "t1:late", turnId: "t1", role: "tool", content: "Late", status: "completed", version: 5 },
      ],
    });
    expect(f.runtime.turnIds(String(f.row.id))).toEqual({
      turnIds: ["t1", "t2"],
      inProgress: false,
      bindingKey: "binding-v2",
      hasItems: true,
    });

    const stateObj = f.runtime.data(f.row);
    stateObj.turn = { id: "t3" };
    expect(f.runtime.turnIds(String(f.row.id)).inProgress).toBe(true);
    stateObj.turn = null;
    stateObj.items.push({ id: "t3:u", turnId: "t3", role: "user", content: "Running", status: "inProgress", version: 6 });
    expect(f.runtime.turnIds(String(f.row.id))).toEqual({
      turnIds: ["t1", "t2", "t3"],
      inProgress: true,
      bindingKey: "binding-v2",
      hasItems: true,
    });
  });

  it("clears session caches, cancels retries, preserves unrelated byNative entries, and publishes sessionChanged in refreshed(id, epoch)", () => {
    vi.useFakeTimers();
    const f = createRuntimeFixture();
    f.writeBinding("binding-v2", {
      nativeId: "native-v2",
      epoch: "epoch-2",
      turnStatus: "interrupted",
      lastTurnId: "turn-9",
      items: [{ id: "turn-9:u", turnId: "turn-9", role: "user", content: "Hi", status: "completed", version: 1 }],
    });
    const id = String(f.row.id);
    const stateObj = f.runtime.data(f.row);
    stateObj.bridge = f.bridge;
    f.runtime.joined.set("binding-v2", f.wire);
    f.runtime.byNative.set("native-v2", f.row);
    f.runtime.scheduler.scheduleRetry(id, { id: "turn-9", status: "interrupted" });
    expect(f.runtime.scheduler.getRetry(id)).not.toBeNull();

    f.runtime.refreshed(id, "epoch-3");

    expect(f.runtime.scheduler.getRetry(id)).toBeNull();
    expect(f.runtime.sessions.has(id)).toBe(false);
    expect(f.runtime.joined.has("binding-v2")).toBe(false);
    expect(f.runtime.byNative.has("native-v2")).toBe(false);
    expect(f.bridge.close).toHaveBeenCalledOnce();
    expect(f.events).toContainEqual({ type: "sessionChanged", threadId: id });

    // Does not evict byNative if it belongs to another session.
    const otherRow = { id: "22222222-2222-4222-8222-222222222222" };
    const reloaded = f.runtime.data(f.row);
    f.runtime.joined.set(reloaded.key, f.wire);
    f.runtime.byNative.set("native-v2", otherRow);
    f.runtime.refreshed(id, "epoch-4");
    expect(f.runtime.byNative.get("native-v2")).toBe(otherRow);
  });

  it("supports stop(id, turnId, { persistStopped: false }) without marking recovery.stopped, while default stop still persists stopped=true", () => {
    vi.useFakeTimers();
    const f = createRuntimeFixture();
    const id = String(f.row.id);
    const stateObj = f.runtime.data(f.row);
    stateObj.nativeId = "native-v2";
    stateObj.turn = { id: "turn-active", client: f.wire, stopped: false };
    stateObj.approvals.set("appr-1", { id: 77, options: [], ui: { requestId: "appr-1", decisions: ["accept"] } });
    f.runtime.scheduler.scheduleRetry(id, { id: "turn-prev", status: "interrupted" });

    const res = f.runtime.stop(id, "turn-active", { persistStopped: false });
    expect(res).toEqual({ status: "stopping" });
    expect(stateObj.turn.stopped).toBe(true);
    expect(stateObj.stopVersion).toBe(1);
    expect(stateObj.recovery.stopped).toBe(false);
    expect(stateObj.approvals.size).toBe(0);
    expect(f.runtime.scheduler.getRetry(id)).toBeNull();
    expect(f.notifications).toContainEqual({ method: "session/cancel", params: { sessionId: "native-v2" } });
    expect(f.answers).toContainEqual({ id: 77, result: { outcome: { outcome: "cancelled" } } });
    expect(f.readBinding("binding-v2")).toMatchObject({ stopped: false, recovery: { stopped: false } });

    // Default stop() (persistStopped omitted) still sets recovery.stopped = true and persists it.
    const humanRes = f.runtime.stop(id, "turn-active");
    expect(humanRes).toEqual({ status: "stopping" });
    expect(stateObj.recovery.stopped).toBe(true);
    expect(stateObj.stopVersion).toBe(2);
    expect(f.readBinding("binding-v2")).toMatchObject({ stopped: true, recovery: { stopped: true } });
  });

  it("paginates read-only previous conversation history and resolves messageContext across previousConversations", () => {
    const f = createRuntimeFixture();
    const id = String(f.row.id);
    // Create 45 items + 1 inboxPending item in archived binding-v1 to test filtering and 40-item pagination.
    const archivedItems = [
      ...Array.from({ length: 45 }, (_, idx) => ({
        id: `turn-1:item-${idx}`,
        turnId: idx < 25 ? "turn-1" : "turn-2",
        role: idx % 2 === 0 ? "user" : "assistant",
        content: `Archived message ${idx}`,
        status: "completed",
        version: idx + 1,
      })),
      { id: "turn-2:pending", turnId: "turn-2", role: "user", content: "Hidden pending", inboxPending: true, version: 46 },
    ];
    f.writeBinding("binding-v1", { nativeId: "native-v1", epoch: "epoch-1", items: archivedItems });
    f.writeBinding("binding-v2", {
      nativeId: "native-v2",
      epoch: "epoch-2",
      items: [{ id: "turn-3:u", turnId: "turn-3", role: "user", content: "Current v2 message", status: "completed", version: 1 }],
    });

    // Read-only v1 page 1 (latest 40 items: indices 5..44, excluding inboxPending).
    const page1 = f.runtime.history(id, { conversationVersion: 1 });
    expect(page1).toMatchObject({
      threadId: id,
      conversationVersion: 1,
      historyEpoch: "epoch-1",
      readOnly: true,
      nextCursor: "5",
      historyEnd: undefined,
    });
    expect(page1.messages).toHaveLength(40);
    expect(page1.messages[0]).toMatchObject({ id: "turn-1:item-5", decorated: true });
    expect(page1.messages.at(-1)).toMatchObject({ id: "turn-1:item-44", decorated: true });
    expect(page1.messages.some((m: { content: string }) => m.content === "Hidden pending")).toBe(false);
    // Reading archived history must not populate or alter active session cache.
    expect(f.runtime.sessions.has(id)).toBe(false);

    // Read-only v1 page 2 (remaining 5 items: indices 0..4).
    const page2 = f.runtime.history(id, { conversationVersion: 1, cursor: page1.nextCursor, historyEpoch: "epoch-1" });
    expect(page2).toMatchObject({
      threadId: id,
      conversationVersion: 1,
      historyEpoch: "epoch-1",
      readOnly: true,
      nextCursor: null,
      historyEnd: "start",
    });
    expect(page2.messages).toHaveLength(5);
    expect(page2.messages[0].id).toBe("turn-1:item-0");

    // Epoch mismatch or bad cursor throws.
    expect(() => f.runtime.history(id, { conversationVersion: 1, historyEpoch: "wrong-epoch" })).toThrow(/Invalid Antigravity history cursor/);
    expect(() => f.runtime.history(id, { conversationVersion: 1, cursor: "999" })).toThrow(/Invalid Antigravity history cursor/);
    expect(() => f.runtime.history(id, { conversationVersion: 99 })).toThrow(/conversation version is unavailable/);

    // Passing current conversationVersion reads current binding-v2 (not readOnly).
    const currentPage = f.runtime.history(id, { conversationVersion: 2 });
    expect(currentPage.readOnly).toBeUndefined();
    expect(currentPage.historyEpoch).toBe("epoch-2");
    expect(currentPage.messages).toHaveLength(1);
    expect(currentPage.messages[0].content).toBe("Current v2 message");

    // messageContext resolves items from both current and archived previousConversations.
    const currentCtx = f.runtime.messageContext({ threadId: id, turnId: "turn-3", itemId: "u" });
    expect(currentCtx.messageId).toBe("turn-3:u");
    expect(currentCtx.messages[0]).toMatchObject({ content: "Current v2 message", decorated: true });

    const archivedCtx = f.runtime.messageContext({ threadId: id, turnId: "turn-1", itemId: "item-2" });
    expect(archivedCtx.messageId).toBe("turn-1:item-2");
    expect(archivedCtx.messages[0]).toMatchObject({ content: "Archived message 2", decorated: true });

    expect(() => f.runtime.messageContext({ threadId: id, turnId: "turn-1", itemId: "missing" })).toThrow(/unavailable/);

    // Missing archived JSON file returns empty read-only history cleanly.
    fs.unlinkSync(path.join(f.directory, "antigravity", "binding-v1.json"));
    const missingPage = f.runtime.history(id, { conversationVersion: 1 });
    expect(missingPage).toEqual({
      threadId: id,
      conversationVersion: 1,
      historyEpoch: "epoch-1",
      readOnly: true,
      messages: [],
      nextCursor: null,
      historyEnd: "start",
    });
  });

  it("preserves monotonic stream version across refreshed() bindings", () => {
    const f = createRuntimeFixture({
      agyBinding: "binding-v1",
      conversationVersion: 1,
      historyEpoch: "epoch-1",
      previousConversations: [],
    });
    const id = f.row.id as string;
    const oldState = f.runtime.data(f.row);
    for (let i = 0; i < 10; i++) f.runtime.update(f.row, oldState);
    const beforeVersion = oldState.version;
    expect(beforeVersion).toBeGreaterThan(10);

    f.row.agyBinding = "binding-v2";
    f.row.conversationVersion = 2;
    f.row.historyEpoch = "epoch-2";
    f.runtime.refreshed(id, "epoch-2");

    const snap = f.runtime.snapshot(id, 0);
    expect(snap.historyEpoch).toBe("epoch-2");
    expect(snap.version).toBeGreaterThan(beforeVersion);
  });
});
