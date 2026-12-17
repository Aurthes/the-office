// @vitest-environment node
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime");
const { DeepSeekSessionRuntime } = require("../../server/deepseek-session-runtime");
const { OfficeSessionRuntime } = require("../../server/office-session-runtime");
const { coldCodexHistory } = require("../../server/codex-cold-history");
const { coldAntigravityHistory } = require("../../server/antigravity-cold-history");

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function mkDir(prefix: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

function writeAgyJournal(dir: string, providerDir: "antigravity" | "deepseek", key: string, payload: Record<string, unknown>) {
  const folder = path.join(dir, providerDir);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${key}.json`), JSON.stringify(payload));
}

function writeCodexRollout(home: string, threadId: string, turns: string[]) {
  const sessionsDir = path.join(home, "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const rows: Record<string, unknown>[] = [{ type: "session_meta", payload: { id: threadId, cli_version: "0.177.3" } }];
  for (const turn of turns) {
    rows.push({ type: "event_msg", payload: { type: "task_started", turn_id: turn } });
    rows.push({
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: turn,
        item: { type: "UserMessage", id: `${turn}-u`, client_id: `req-${turn}`, content: [{ type: "text", text: `codex:${turn}` }] },
      },
    });
    rows.push({ type: "event_msg", payload: { type: "task_complete", turn_id: turn } });
  }
  fs.writeFileSync(
    path.join(sessionsDir, `rollout-2026-12-10T00-00-00-${threadId}.jsonl`),
    rows.map(row => JSON.stringify(row)).join("\n") + "\n",
  );
}

function createAgyRuntime(rowOverrides: Record<string, unknown> = {}, RuntimeClass = AntigravitySessionRuntime) {
  const directory = mkDir("agy-continuous-history-");
  const provider = RuntimeClass === DeepSeekSessionRuntime ? "deepseek" : "antigravity";
  const row: Record<string, unknown> = {
    id: randomUUID(),
    name: "infra-dev3",
    workspace: directory,
    runtimeProvider: provider,
    agyBinding: randomUUID(),
    conversationVersion: 3,
    historyEpoch: "epoch-3",
    previousConversations: [
      { version: 1, nativeThreadId: randomUUID(), historyEpoch: "epoch-1", turnIds: ["t1"] },
      { version: 2, nativeThreadId: randomUUID(), historyEpoch: "epoch-2", turnIds: ["t2"] },
    ],
    ...rowOverrides,
  };
  const store = {
    data: { sessions: [row] },
    get: (id: string) => {
      if (id !== row.id) throw new Error("Unknown employee");
      return row;
    },
    save: vi.fn(),
    modelSettings: () => ({ current: {}, defaults: {} }),
    queueMode: () => "steer",
  };
  const replyContext = { decorate: (_id: string, items: unknown[]) => items };
  const runtime = new RuntimeClass({
    directory,
    store,
    replyContext,
    ...(RuntimeClass === DeepSeekSessionRuntime ? { apiKey: "test-deepseek-key" } : {}),
  });
  return { directory, provider: provider as "antigravity" | "deepseek", row, runtime };
}

describe("Antigravity & DeepSeek continuous history", () => {
  it("steps current -> previousConversations (v3 -> v2 -> v1) with paging, metadata, and cursor guards", () => {
    const { directory, row, runtime } = createAgyRuntime();
    const id = row.id as string;
    const prev = row.previousConversations as Array<{ version: number; nativeThreadId: string }>;

    writeAgyJournal(directory, "antigravity", prev[0].nativeThreadId, {
      epoch: "epoch-1",
      items: [{ id: "t1:a", turnId: "t1", role: "assistant", content: "v1 reply", status: "completed", version: 1 }],
    });
    writeAgyJournal(directory, "antigravity", prev[1].nativeThreadId, {
      epoch: "epoch-2",
      items: Array.from({ length: 45 }, (_, i) => ({
        id: `t2:item-${i}`, turnId: "t2", role: "assistant", content: `v2 msg ${i}`, status: "completed", version: i + 1,
      })),
    });
    writeAgyJournal(directory, "antigravity", row.agyBinding as string, {
      epoch: "epoch-3",
      items: [
        { id: "t3:a", turnId: "t3", role: "assistant", content: "v3 tail", status: "completed", version: 1 },
        { id: "t3:pending", turnId: "t3", role: "user", content: "hidden pending", inboxPending: true, version: 2 },
      ],
    });

    // Current tail (v3)
    const p1 = runtime.history(id, { continuous: true });
    expect(p1).toMatchObject({
      threadId: id,
      conversationVersion: 3,
      pageVersion: 3,
      nextPageVersion: 2,
      readOnly: false,
      historyEpoch: "epoch-3",
      historyEnd: undefined,
    });
    expect(p1.messages).toHaveLength(1);
    expect(p1.messages[0]).toMatchObject({ id: "t3:a", conversationVersion: 3, readOnly: false });

    // v2 page 1 (latest 40 items: 5..44) -> stays on v2 before stepping to v1
    const p2 = runtime.history(id, { continuous: true, cursor: p1.nextCursor, historyEpoch: "epoch-3" });
    expect(p2).toMatchObject({
      conversationVersion: 3,
      pageVersion: 2,
      nextPageVersion: 2,
      readOnly: true,
      historyEpoch: "epoch-3",
    });
    expect(p2.messages).toHaveLength(40);
    expect(p2.messages[0]).toMatchObject({ id: "t2:item-5", conversationVersion: 2, readOnly: true });

    // v2 page 2 (remaining 5 items: 0..4) -> advances to v1
    const p3 = runtime.history(id, { continuous: true, cursor: p2.nextCursor, historyEpoch: "epoch-3" });
    expect(p3).toMatchObject({
      conversationVersion: 3,
      pageVersion: 2,
      nextPageVersion: 1,
      readOnly: true,
    });
    expect(p3.messages).toHaveLength(5);
    expect(p3.messages[0]).toMatchObject({ id: "t2:item-0", conversationVersion: 2, readOnly: true });

    // v1 -> terminal start
    const p4 = runtime.history(id, { continuous: true, cursor: p3.nextCursor, historyEpoch: "epoch-3" });
    expect(p4).toMatchObject({
      conversationVersion: 3,
      pageVersion: 1,
      nextPageVersion: null,
      nextCursor: null,
      readOnly: true,
      historyEnd: "start",
    });
    expect(p4.messages).toMatchObject([{ id: "t1:a", conversationVersion: 1, readOnly: true }]);

    // Rejects tampered cursor bindings with SESSION_VERSION_CHANGED
    for (const field of ["employee", "root", "rootVersion", "rootEpoch", "version"] as const) {
      const decoded = JSON.parse(Buffer.from(p1.nextCursor, "base64url").toString());
      decoded[field] = field.endsWith("Version") || field === "version" ? 99 : "foreign";
      const badCursor = Buffer.from(JSON.stringify(decoded)).toString("base64url");
      expect(() => runtime.history(id, { continuous: true, cursor: badCursor })).toThrowError(
        expect.objectContaining({ code: "SESSION_VERSION_CHANGED" }),
      );
    }
    expect(() => runtime.history(id, { continuous: true, cursor: p1.nextCursor, historyEpoch: "stale-epoch" })).toThrowError(
      expect.objectContaining({ code: "SESSION_VERSION_CHANGED" }),
    );
  });

  it("reports missing archived turns as unavailable and steps past empty refreshes cleanly", () => {
    const { directory, row, runtime } = createAgyRuntime();
    const id = row.id as string;
    const prev = row.previousConversations as Array<{ version: number; nativeThreadId: string; turnIds: string[] }>;
    prev[1].turnIds = []; // empty v2 refresh with no file on disk
    // v1 has turnIds: ["t1"] but its file is missing (pruned)
    writeAgyJournal(directory, "antigravity", row.agyBinding as string, {
      epoch: "epoch-3",
      items: [{ id: "t3:a", turnId: "t3", role: "assistant", content: "v3 tail", status: "completed", version: 1 }],
    });

    const p1 = runtime.history(id, { continuous: true });
    const p2 = runtime.history(id, { continuous: true, cursor: p1.nextCursor });
    expect(p2).toMatchObject({ pageVersion: 2, messages: [], nextPageVersion: 1, readOnly: true });
    const p3 = runtime.history(id, { continuous: true, cursor: p2.nextCursor });
    expect(p3).toMatchObject({ pageVersion: 1, messages: [], nextCursor: null, nextPageVersion: null, readOnly: true, historyEnd: "unavailable" });
  });

  it("works identically when inherited by DeepSeekSessionRuntime", () => {
    const { directory, row, runtime } = createAgyRuntime({}, DeepSeekSessionRuntime);
    const id = row.id as string;
    const prev = row.previousConversations as Array<{ version: number; nativeThreadId: string }>;
    writeAgyJournal(directory, "deepseek", prev[0].nativeThreadId, {
      epoch: "epoch-1",
      items: [{ id: "t1:a", turnId: "t1", role: "assistant", content: "ds v1", status: "completed", version: 1 }],
    });
    writeAgyJournal(directory, "deepseek", prev[1].nativeThreadId, {
      epoch: "epoch-2",
      items: [{ id: "t2:a", turnId: "t2", role: "assistant", content: "ds v2", status: "completed", version: 1 }],
    });
    writeAgyJournal(directory, "deepseek", row.agyBinding as string, {
      epoch: "epoch-3",
      items: [{ id: "t3:a", turnId: "t3", role: "assistant", content: "ds v3", status: "completed", version: 1 }],
    });

    const p1 = runtime.history(id, { continuous: true });
    const p2 = runtime.history(id, { continuous: true, cursor: p1.nextCursor });
    const p3 = runtime.history(id, { continuous: true, cursor: p2.nextCursor });
    expect([p1.pageVersion, p2.pageVersion, p3.pageVersion]).toEqual([3, 2, 1]);
    expect([p1.messages[0].content, p2.messages[0].content, p3.messages[0].content]).toEqual(["ds v3", "ds v2", "ds v1"]);
    expect(p3.historyEnd).toBe("start");
  });
});

describe("OfficeSessionRuntime cold runtimeHistory boundaries", () => {
  it("pages active Antigravity versions then retired Codex versions without flattening, and stops honestly on pruned archives", async () => {
    const nativeHome = mkDir("office-codex-home-");
    const agyDir = mkDir("office-agy-dir-");
    const id = randomUUID();

    // Retired Codex runtimeHistory entry: v1 (pruned), v2 (kept), v3 (kept)
    const codexV1 = randomUUID(), codexV2 = randomUUID(), codexV3 = randomUUID();
    writeCodexRollout(nativeHome, codexV2, ["c2"]);
    writeCodexRollout(nativeHome, codexV3, ["c3"]);
    const retiredCodex = {
      runtimeProvider: "codex",
      codexThreadId: codexV3,
      conversationVersion: 3,
      hasTurns: true,
      lastTurnId: "c3",
      previousConversations: [
        { version: 1, nativeThreadId: codexV1, historyEpoch: "ce1", turnIds: ["c1"] },
        { version: 2, nativeThreadId: codexV2, historyEpoch: "ce2", turnIds: ["c2"] },
      ],
    };

    // Active Antigravity runtime: v1 (archived) -> v2 (current)
    const agyV1 = randomUUID(), agyV2 = randomUUID();
    writeAgyJournal(agyDir, "antigravity", agyV1, {
      epoch: "ae1",
      items: [{ id: "a1:m", turnId: "a1", role: "assistant", content: "agy v1", status: "completed", version: 1 }],
    });
    writeAgyJournal(agyDir, "antigravity", agyV2, {
      epoch: "ae2",
      items: [{ id: "a2:m", turnId: "a2", role: "assistant", content: "agy v2", status: "completed", version: 1 }],
    });

    const row: Record<string, unknown> = {
      id,
      name: "infra-dev3",
      workspace: agyDir,
      runtimeProvider: "antigravity",
      agyBinding: agyV2,
      conversationVersion: 2,
      historyEpoch: "ae2",
      previousConversations: [{ version: 1, nativeThreadId: agyV1, historyEpoch: "ae1", turnIds: ["a1"] }],
      runtimeHistory: [retiredCodex],
    };
    const store = {
      data: { sessions: [row], runtimeSelection: { provider: "antigravity", handoffAllowed: true } },
      get: (targetId: string) => { if (targetId !== id) throw new Error("Unknown"); return row; },
      save: vi.fn(),
      modelSettings: () => ({ current: {}, defaults: {} }),
      queueMode: () => "steer",
    };
    const agyAdapter = new AntigravitySessionRuntime({
      directory: agyDir,
      store,
      replyContext: { decorate: (_id: string, items: unknown[]) => items },
    });
    agyAdapter.ready = () => true;
    agyAdapter.start = async () => {};
    agyAdapter.close = async () => {};

    const runtime = new OfficeSessionRuntime(store, "antigravity", () => agyAdapter, {
      readCold: (provider: string, binding: unknown, threadId: string, limit?: unknown) =>
        provider === "codex"
          ? coldCodexHistory(nativeHome, binding, limit)
          : coldAntigravityHistory(agyDir, threadId, binding, limit),
    });
    await runtime.start();

    const p1 = await runtime.history(id, { continuous: true });
    expect(p1).toMatchObject({
      runtimeIndex: 1, runtimeProvider: "antigravity", runtimeLabel: "Antigravity",
      conversationVersion: 2, pageVersion: 2, readOnly: false,
      messages: [{ content: "agy v2", conversationVersion: 2, readOnly: false }],
    });

    const p2 = await runtime.history(id, { continuous: true, cursor: p1.nextCursor });
    expect(p2).toMatchObject({
      runtimeIndex: 1, runtimeProvider: "antigravity", runtimeLabel: "Antigravity",
      conversationVersion: 2, pageVersion: 1, readOnly: true,
      messages: [{ content: "agy v1", conversationVersion: 1, readOnly: true }],
    });
    expect(p2.nextCursor).toBeTruthy();

    // Crosses into retired Codex runtimeIndex 0, starting at Codex v3 (not flattened with v2!)
    const p3 = await runtime.history(id, { continuous: true, cursor: p2.nextCursor });
    expect(p3).toMatchObject({
      runtimeIndex: 0, runtimeProvider: "codex", runtimeLabel: "Codex",
      conversationVersion: 2, pageVersion: 3, nextPageVersion: 2, readOnly: true,
      messages: [{ content: "codex:c3", conversationVersion: 3, readOnly: true }],
    });

    // Codex v2
    const p4 = await runtime.history(id, { continuous: true, cursor: p3.nextCursor });
    expect(p4).toMatchObject({
      runtimeIndex: 0, runtimeProvider: "codex", runtimeLabel: "Codex",
      conversationVersion: 2, pageVersion: 2, nextPageVersion: 1, readOnly: true,
      messages: [{ content: "codex:c2", conversationVersion: 2, readOnly: true }],
    });

    // Codex v1 was pruned -> honest unavailable terminal
    const p5 = await runtime.history(id, { continuous: true, cursor: p4.nextCursor });
    expect(p5).toMatchObject({
      runtimeIndex: 0, runtimeProvider: "codex", runtimeLabel: "Codex",
      conversationVersion: 2, pageVersion: 1, nextCursor: null, readOnly: true, historyEnd: "unavailable",
      messages: [],
    });

    // Handoff readCold(..., 24) excerpt behavior remains intact for both Codex and Antigravity
    const codexExcerpt = await coldCodexHistory(nativeHome, retiredCodex, 24);
    expect(codexExcerpt.map((m: { content: string }) => m.content)).toEqual(["codex:c2", "codex:c3"]);
    const agyExcerpt = await coldAntigravityHistory(agyDir, id, row, 24);
    expect(agyExcerpt.map((m: { content: string }) => m.content)).toEqual(["agy v1", "agy v2"]);

    // Stale office-runtime cursor after epoch change throws SESSION_VERSION_CHANGED
    row.historyEpoch = "ae3";
    agyAdapter.sessions.get(id).epoch = "ae3";
    await expect(runtime.history(id, { continuous: true, cursor: p2.nextCursor })).rejects.toMatchObject({
      code: "SESSION_VERSION_CHANGED",
    });

    await runtime.close();
  });

  it("pages retired multi-version Antigravity runtimeHistory per version and handles pruned archives without breaking handoff excerpts", async () => {
    const agyDir = mkDir("office-retired-agy-dir-");
    const id = randomUUID();
    const agyV1 = randomUUID(), agyV2 = randomUUID(), agyV3 = randomUUID();
    // v1 is pruned (missing file on disk), v2 and v3 exist
    writeAgyJournal(agyDir, "antigravity", agyV2, {
      epoch: "ae2",
      items: [{ id: "a2:m", turnId: "a2", role: "assistant", content: "retired agy v2", status: "completed", version: 1 }],
    });
    writeAgyJournal(agyDir, "antigravity", agyV3, {
      epoch: "ae3",
      items: [{ id: "a3:m", turnId: "a3", role: "assistant", content: "retired agy v3", status: "completed", version: 1 }],
    });

    const retiredAgy = {
      runtimeProvider: "antigravity",
      agyBinding: agyV3,
      conversationVersion: 3,
      historyEpoch: "ae3",
      previousConversations: [
        { version: 1, nativeThreadId: agyV1, historyEpoch: "ae1", turnIds: ["a1"] },
        { version: 2, nativeThreadId: agyV2, historyEpoch: "ae2", turnIds: ["a2"] },
      ],
    };
    const row: Record<string, unknown> = {
      id,
      runtimeProvider: "codex",
      codexThreadId: randomUUID(),
      conversationVersion: 1,
      historyEpoch: "ce1",
      runtimeHistory: [retiredAgy],
    };
    const store = {
      data: { sessions: [row], runtimeSelection: { provider: "codex", handoffAllowed: true } },
      get: () => row,
      save: vi.fn(),
    };
    const runtime = new OfficeSessionRuntime(store, "codex", () => ({
      id: "codex",
      start: async () => {},
      close: async () => {},
      ready: () => true,
      state: () => ({ historyEpoch: "ce1", status: "idle" }),
      history: async () => ({
        threadId: id,
        messages: [{ id: "c1:m", role: "assistant", content: "active codex v1", conversationVersion: 1, readOnly: false }],
        nextCursor: null,
        nextPageVersion: null,
        historyEpoch: "ce1",
        conversationVersion: 1,
        pageVersion: 1,
        readOnly: false,
        historyEnd: "start",
      }),
    }), {
      readCold: (_provider: string, binding: unknown, threadId: string, limit?: unknown) =>
        coldAntigravityHistory(agyDir, threadId, binding, limit),
    });
    await runtime.start();

    const p1 = await runtime.history(id, { continuous: true });
    expect(p1).toMatchObject({ runtimeIndex: 1, runtimeProvider: "codex", pageVersion: 1, readOnly: false });
    const p2 = await runtime.history(id, { continuous: true, cursor: p1.nextCursor });
    expect(p2).toMatchObject({
      runtimeIndex: 0, runtimeProvider: "antigravity", runtimeLabel: "Antigravity",
      conversationVersion: 1, pageVersion: 3, nextPageVersion: 2, readOnly: true,
      messages: [{ content: "retired agy v3", conversationVersion: 3, readOnly: true }],
    });
    const p3 = await runtime.history(id, { continuous: true, cursor: p2.nextCursor });
    expect(p3).toMatchObject({
      runtimeIndex: 0, runtimeProvider: "antigravity", pageVersion: 2, nextPageVersion: 1, readOnly: true,
      messages: [{ content: "retired agy v2", conversationVersion: 2, readOnly: true }],
    });
    const p4 = await runtime.history(id, { continuous: true, cursor: p3.nextCursor });
    expect(p4).toMatchObject({
      runtimeIndex: 0, runtimeProvider: "antigravity", pageVersion: 1, nextCursor: null, readOnly: true, historyEnd: "unavailable",
      messages: [],
    });

    // Handoff excerpt stops cleanly at pruned v1 and returns v2 + v3
    const excerpt = await coldAntigravityHistory(agyDir, id, retiredAgy, 24);
    expect(excerpt.map((m: { content: string }) => m.content)).toEqual(["retired agy v2", "retired agy v3"]);

    await runtime.close();
  });
});
