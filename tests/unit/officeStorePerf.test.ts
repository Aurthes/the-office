// @vitest-environment node
import { createRequire } from "node:module";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { OfficeReplyContext } = createRequire(import.meta.url)("../../server/office-reply-context");
const { CodexOfficeStore } = createRequire(import.meta.url)("../../server/codex-office-store");

const directories: string[] = [];
const stores: Array<InstanceType<typeof CodexOfficeStore>> = [];

function tempDir(prefix: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("OfficeReplyContext hot/cold sharding", () => {
  it("bounds hot reply-context files, keeps hot decoration archive-free, and losslessly reads archived answers and sources", async () => {
    const root = tempDir("t396-reply-context-");
    const context = new OfficeReplyContext(root);
    const agentId = "infra-head";

    // Register one initial Q and record 320 turns (overflowing hot limits of 200 answers / 128 sources / 128 inputs).
    context.record(agentId, { id: "turn-0:u0", turnId: "turn-0", role: "user", content: "Original prompt 0" });
    const firstQ = await context.context(agentId, {
      questions: [{ key: "q0", summary: "Initial question" }],
      answering: ["q0"],
      requestId: "req-q0",
    });
    context.record(agentId, { id: "turn-0:a0", turnId: "turn-0", role: "assistant", content: "Answer 0" });

    for (let i = 1; i < 320; i++) {
      const turnId = `turn-${i}`;
      context.record(agentId, { id: `${turnId}:u${i}`, turnId, role: "user", content: `User prompt ${i}` });
      if (i === 319) {
        await context.context(agentId, {
          questions: [{ key: "qLast", summary: "Latest question" }],
          answering: ["qLast"],
          requestId: "req-qLast",
        });
      }
      context.record(agentId, { id: `${turnId}:a${i}`, turnId, role: "assistant", content: `Answer ${i}` });
    }

    const hotPath = path.join(root, "reply-context", `${agentId}.json`);
    const archivePath = path.join(root, "reply-context", "archive", `${agentId}.ndjson`);
    expect(existsSync(hotPath)).toBe(true);
    expect(existsSync(archivePath)).toBe(true);

    const hot = JSON.parse(readFileSync(hotPath, "utf8"));
    expect(Object.keys(hot.answers).length).toBeLessThanOrEqual(264);
    expect(Object.keys(hot.sources).length).toBeLessThanOrEqual(192);
    expect(Object.keys(hot.inputs).length).toBeLessThanOrEqual(129);
    expect(hot.turnId).toBe("turn-319");
    expect(hot.inputs["turn-319"]).toEqual(["turn-319:u319"]);
    expect(hot.sources["turn-319:u319"]).toBeDefined();
    expect(hot.answers["turn-0:a0"]).toBeUndefined();

    // Simulate a truncated trailing partial line in the archive from an interrupted append.
    appendFileSync(archivePath, '{"a":{"corrupt":');

    const restored = new OfficeReplyContext(root);
    // Decorating recent hot messages must NOT open or load the cold archive.
    const latest = restored.decorate(agentId, [{ id: "turn-319:a319", turnId: "turn-319", role: "assistant", content: "Answer 319" }])[0];
    expect(latest.replyContext.questions[0].summary).toBe("Latest question");
    expect(restored.archiveCache.has(agentId)).toBe(false);

    // Decorating an archived historical message lazily loads the archive and returns exact replyContext.
    const oldest = restored.decorate(agentId, [{ id: "turn-0:a0", turnId: "turn-0", role: "assistant", content: "Answer 0" }])[0];
    expect(restored.archiveCache.has(agentId)).toBe(true);
    expect(oldest.replyContext.questions[0].id).toBe(firstQ.opened.q0);
    expect(oldest.replyContext.questions[0].sources[0].itemId).toBe("u0");

    // Re-recording an archived assistant message preserves its frozen context rather than overwriting it.
    restored.record(agentId, { id: "turn-0:a0", turnId: "turn-0", role: "assistant", content: "Answer 0" });
    expect(restored.read(agentId).answers["turn-0:a0"]).toBeUndefined();

    // Explicit source lookup can still resolve an archived source.
    const child = await restored.context(agentId, {
      questions: [{ key: "child", summary: "Follow-up on old prompt", source: { threadId: agentId, turnId: "turn-0", itemId: "u0" } }],
      answering: ["child"],
      requestId: "req-archived-source",
    });
    expect(child.context.questions[0].sources[0]).toMatchObject({ threadId: agentId, turnId: "turn-0", itemId: "u0", excerpt: "Original prompt 0" });
  });
});

describe("CodexOfficeStore compact JSON, request offloading, pruning, and write coalescing", () => {
  it("compacts office.json, migrates legacy inline requests to office-requests.json, and prunes settled refreshOperations without losing history", async () => {
    const dir = tempDir("t396-office-store-");
    const legacyInput = { requestId: "legacy-req-1", name: "Project A" };
    const legacyResult = { ok: true, payload: "x".repeat(4000) };
    const refreshOperations: Record<string, Record<string, unknown>> = {};
    for (let i = 0; i < 24; i++) {
      refreshOperations[`done-${i}`] = {
        id: `done-${i}`,
        status: "completed",
        startedAt: 1000 + i,
        originContext: { big: "z".repeat(1500) },
      };
    }
    refreshOperations["active-prep"] = {
      id: "active-prep",
      status: "preparing",
      startedAt: 2000,
      originContext: { keep: true },
    };
    refreshOperations["active-uncertain"] = {
      id: "active-uncertain",
      status: "uncertain",
      startedAt: 2001,
      originContext: { keepUncertain: true },
    };
    const legacyState = {
      projects: [{ id: "p1", name: "Office", rootPaths: [dir] }],
      sessions: [{
        id: "s1",
        name: "Worker",
        workspace: dir,
        projectId: "p1",
        status: "idle",
        settings: { model: null, effort: null, accessMode: ":workspace" },
        historyEpoch: "epoch-keep",
        conversationVersion: 2,
        codexThreadId: "native-2",
        previousConversations: [{ version: 1, nativeThreadId: "native-1", historyEpoch: "epoch-0", retiredAt: 100, turnIds: ["t1", "t2"] }],
        refreshOperations,
      }],
      requests: {
        "legacy-req-1": { hash: JSON.stringify(legacyInput), result: legacyResult },
      },
    };
    const officePath = path.join(dir, "office.json");
    writeFileSync(officePath, JSON.stringify(legacyState, null, 2) + "\n");
    const beforeSize = readFileSync(officePath).length;

    const store = new CodexOfficeStore(dir, { ready: true });
    stores.push(store);
    store.save();

    const afterRaw = readFileSync(officePath, "utf8");
    expect(afterRaw.length).toBeLessThan(beforeSize / 3);
    expect(afterRaw.includes("\n  ")).toBe(false);

    const onDisk = JSON.parse(afterRaw);
    expect(onDisk.requests).toEqual({});
    expect(onDisk.sessions[0].historyEpoch).toBe("epoch-keep");
    expect(onDisk.sessions[0].previousConversations).toEqual(legacyState.sessions[0].previousConversations);

    // Settled refreshOperations are capped at 16 and stripped of originContext; active ones keep originContext.
    const savedOps = onDisk.sessions[0].refreshOperations;
    const settledKeys = Object.keys(savedOps).filter(k => k.startsWith("done-"));
    expect(settledKeys).toHaveLength(16);
    expect(settledKeys[0]).toBe("done-8");
    expect(settledKeys.at(-1)).toBe("done-23");
    for (const k of settledKeys) expect(savedOps[k]).not.toHaveProperty("originContext");
    expect(savedOps["active-prep"]).toMatchObject({ status: "preparing", originContext: { keep: true } });
    expect(savedOps["active-uncertain"]).toMatchObject({ status: "uncertain", originContext: { keepUncertain: true } });

    // Sidecar preserves legacy request idempotency across restart, and new once() writes sha256 hash.
    const reloaded = new CodexOfficeStore(dir, { ready: true });
    stores.push(reloaded);
    expect(await reloaded.once(legacyInput, () => { throw new Error("should not rerun"); })).toEqual(legacyResult);
    expect(() => reloaded.once({ ...legacyInput, name: "Changed" }, () => ({}))).toThrow("Operation ID conflict");

    const freshRes = await reloaded.once({ requestId: "new-req-2", payload: "a".repeat(2000) }, () => ({ saved: 42 }));
    expect(freshRes).toEqual({ saved: 42 });
    const sidecar = JSON.parse(readFileSync(path.join(dir, "office-requests.json"), "utf8"));
    expect(sidecar["new-req-2"].hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(JSON.parse(readFileSync(officePath, "utf8")).requests).toEqual({});
  });

  it("coalesces rapid deferred non-durable saves and flushes synchronously on durable save or close()", async () => {
    const dir = tempDir("t396-coalesce-");
    const changed = vi.fn();
    const store = new CodexOfficeStore(dir, { ready: true }, changed, () => false, { coalesceMs: 30 });
    stores.push(store);
    store.data.sessions.push({
      id: "s1",
      name: "Worker",
      workspace: dir,
      projectId: null,
      codexThreadId: "native-1",
      status: "idle",
      settings: { model: null, effort: null, accessMode: ":workspace" },
    });
    store.save();

    const writeSpy = vi.spyOn(store, "writeNow");
    changed.mockClear();

    // Burst of 10 non-durable deferred saves coalesces into 1 write while notifying UI immediately.
    for (let i = 0; i < 10; i++) {
      store.handle({ method: "turn/started", params: { threadId: "native-1", turn: { id: `turn-${i}` } } });
    }
    expect(changed).toHaveBeenCalledTimes(10);
    expect(writeSpy).toHaveBeenCalledTimes(0);

    await vi.waitFor(() => expect(writeSpy).toHaveBeenCalledTimes(1), { timeout: 500 });
    expect(JSON.parse(readFileSync(store.file, "utf8")).sessions[0].lastTurnId).toBe("turn-9");

    // A durable save immediately flushes pending deferred mutations synchronously.
    writeSpy.mockClear();
    store.handle({ method: "turn/completed", params: { threadId: "native-1", turn: { id: "turn-9", status: "completed" } } });
    expect(writeSpy).toHaveBeenCalledTimes(0);
    store.save({ durable: true });
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(store.file, "utf8")).sessions[0].completionKey).toBe("turn-9");

    // close() synchronously flushes any pending deferred write.
    writeSpy.mockClear();
    store.handle({ method: "turn/started", params: { threadId: "native-1", turn: { id: "turn-10" } } });
    expect(writeSpy).toHaveBeenCalledTimes(0);
    store.close();
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(store.file, "utf8")).sessions[0].lastTurnId).toBe("turn-10");
  });
});
