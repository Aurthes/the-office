// @vitest-environment node
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime");
const { AntigravityAcpClient } = require("../../server/antigravity-acp-client");
const { OfficeReplyContext } = require("../../server/office-reply-context");

const closers: Array<() => Promise<unknown> | unknown> = [];
const dirs: string[] = [];

afterEach(async () => {
  while (closers.length) await closers.pop()?.();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  vi.useRealTimers();
});

const defaultConfigOptions = [
  { id: "model", type: "select", currentValue: "neon", options: [{ value: "neon", name: "Neon" }] },
  { id: "thought_level", type: "select", currentValue: "high", options: [{ value: "high", name: "High" }] },
  { id: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
];

type MockWire = {
  id: number;
  pid: number;
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  pending: Map<number, unknown>;
  closed: boolean;
  failure: Error | null;
  holdClose?: () => void;
  closeStarted: boolean;
  pendingPrompts: Map<string, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>;
  call: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  notify: ReturnType<typeof vi.fn>;
  answer: ReturnType<typeof vi.fn>;
  reject: ReturnType<typeof vi.fn>;
  close: () => Promise<void>;
};

function createHarness(options: {
  workspaceCount?: number;
  holdPrompts?: boolean;
  wireIdleTtlMs?: number;
  wireMaxRssMb?: number;
  wireRecycleCooldownMs?: number;
  maxIdleWires?: number;
  idleWireGraceMs?: number;
  wireSweepIntervalMs?: number;
  measurePidMemoryMb?: (pid: number) => Promise<number | null> | number | null;
  maintenanceHeld?: (id: string) => boolean;
  hasQueued?: (id: string) => boolean;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-memgov-"));
  dirs.push(root);
  const command = path.join(root, "fake-agy");
  fs.writeFileSync(command, "#!/usr/bin/env node\nprocess.stdin.resume();\n", { mode: 0o700 });

  const count = options.workspaceCount ?? 2;
  const workspaces: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < count; i++) {
    const ws = path.join(root, `ws-${i}`);
    fs.mkdirSync(ws, { recursive: true });
    workspaces.push(ws);
    rows.push({ id: `agent-${i}`, workspace: ws, runtimeProvider: "antigravity" });
  }

  let nowMs = 1_000_000;
  let nextWireId = 0;
  let nextSessionId = 0;
  let holdCloseTarget: MockWire | null = null;
  const wires: MockWire[] = [];

  const store = {
    data: { sessions: rows },
    list: () => rows,
    get: (id: string) => {
      const found = rows.find(row => row.id === id);
      if (!found) throw new Error(`Unknown session ${id}`);
      return found;
    },
    contextPacket: () => ({ contextText: "", questionText: "" }),
    antigravityAutoCompactOverride: () => null,
    save: vi.fn(),
  };

  const replyContext = {
    prepare: vi.fn(),
    record: vi.fn(),
    decorate: (_id: string, items: unknown[]) => items,
    promptContext: () => null,
    pendingContext: () => null,
  };

  const runtime = new AntigravitySessionRuntime({
    command,
    directory: path.join(root, "runtime"),
    store,
    publish: vi.fn(),
    disconnected: vi.fn(),
    mcpForSession: (id: string) => ({ server: { name: `office-${id}`, url: "http://127.0.0.1:1/mcp" }, close: vi.fn() }),
    replyContext,
    taskScope: () => null,
    instructions: () => null,
    workContext: () => null,
    maintenanceHeld: options.maintenanceHeld || (() => false),
    hasQueued: options.hasQueued || null,
    wireIdleTtlMs: options.wireIdleTtlMs ?? 0,
    wireMaxRssMb: options.wireMaxRssMb ?? 0,
    wireRecycleCooldownMs: options.wireRecycleCooldownMs ?? 5 * 60 * 1000,
    maxIdleWires: options.maxIdleWires ?? 0,
    idleWireGraceMs: options.idleWireGraceMs ?? 0,
    wireSweepIntervalMs: options.wireSweepIntervalMs ?? 60_000,
    measurePidMemoryMb: options.measurePidMemoryMb || (() => null),
    now: () => nowMs,
    createClient: (_cmd: string, _onMessage: unknown, onClose: (source: MockWire) => void) => {
      const wireId = ++nextWireId;
      let releaseClose: (() => void) | null = null;
      const wire: MockWire = {
        id: wireId,
        pid: 40_000 + wireId,
        calls: [],
        pending: new Map(),
        closed: false,
        closeStarted: false,
        failure: null,
        pendingPrompts: new Map(),
        notify: vi.fn(),
        answer: vi.fn(),
        reject: vi.fn(),
        call: (method, params) => {
          wire.calls.push({ method, params });
          if (method === "initialize") {
            return Promise.resolve({
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { resume: true, close: true } },
            });
          }
          if (method === "session/new") {
            return Promise.resolve({ sessionId: `native-${++nextSessionId}`, configOptions: defaultConfigOptions });
          }
          if (method === "session/resume") {
            return Promise.resolve({ sessionId: params.sessionId, configOptions: defaultConfigOptions });
          }
          if (method === "session/set_config_option") {
            return Promise.resolve({ configOptions: defaultConfigOptions });
          }
          if (method === "session/close") {
            return Promise.resolve({});
          }
          if (method === "session/prompt") {
            if (!options.holdPrompts) return Promise.resolve({ stopReason: "end_turn" });
            return new Promise((resolve, reject) => {
              wire.pendingPrompts.set(String(params.sessionId), { resolve, reject });
            });
          }
          return Promise.resolve({});
        },
        close: async () => {
          if (wire.closeStarted) return;
          wire.closeStarted = true;
          wire.failure = new Error("closed");
          onClose(wire);
          if (holdCloseTarget === wire) {
            await new Promise<void>(resolve => {
              releaseClose = resolve;
              wire.holdClose = resolve;
            });
          }
          wire.closed = true;
        },
      };
      void releaseClose;
      wires.push(wire);
      return wire;
    },
  });
  closers.push(async () => {
    holdCloseTarget?.holdClose?.();
    await runtime.close();
  });
  const ready = runtime.start().then(() => {
    // Discard the ephemeral start() model-probe wire from the workspace wires list.
    wires.length = 0;
  });
  return {
    root,
    ready,
    runtime,
    wires,
    workspaces,
    rows,
    holdCloseFor: (wire: MockWire) => { holdCloseTarget = wire; },
    advanceNow: (ms: number) => { nowMs += ms; },
  };
}

describe("Antigravity wire memory governance", () => {
  it("recycles idle wires past TTL while protecting busy, queued, and maintenanceHeld wires, then resumes seamlessly", async () => {
    let heldId: string | null = null;
    let queuedId: string | null = null;
    const h = createHarness({
      workspaceCount: 3,
      wireIdleTtlMs: 20 * 60 * 1000,
      maintenanceHeld: id => id === heldId,
      hasQueued: id => id === queuedId,
    });
    await h.ready;

    await h.runtime.enqueue("agent-0", "hello 0", "req-0");
    await h.runtime.enqueue("agent-1", "hello 1", "req-1");
    await h.runtime.enqueue("agent-2", "hello 2", "req-2");
    await vi.waitFor(() => expect(h.runtime.state("agent-0").busy).toBe(false));
    await vi.waitFor(() => expect(h.runtime.state("agent-1").busy).toBe(false));
    await vi.waitFor(() => expect(h.runtime.state("agent-2").busy).toBe(false));
    expect(h.runtime.wires.size).toBe(3);

    heldId = "agent-1";
    queuedId = "agent-2";
    h.advanceNow(20 * 60 * 1000 + 1);
    const swept = await h.runtime.sweepWires();

    // Only agent-0's wire should be evicted; agent-1 is maintenanceHeld and agent-2 hasQueued.
    expect(swept.recycled).toHaveLength(1);
    expect(swept.recycled[0].reason).toBe("idle-ttl");
    expect(h.wires[0].closed).toBe(true);
    expect(h.wires[1].closed).toBe(false);
    expect(h.wires[2].closed).toBe(false);
    expect(h.runtime.wires.size).toBe(2);

    // Sending to agent-0 seamlessly respawns a wire and calls session/resume with the preserved nativeId.
    const expectedNativeId = h.runtime.sessions.get("agent-0")?.nativeId;
    expect(typeof expectedNativeId).toBe("string");
    await h.runtime.enqueue("agent-0", "wake up", "req-0b");
    await vi.waitFor(() => expect(h.wires).toHaveLength(4));
    const replacement = h.wires[3];
    await vi.waitFor(() => expect(replacement.calls.some(call => call.method === "session/resume" && call.params.sessionId === expectedNativeId)).toBe(true));
  });

  it("defers RSS-triggered recycle while a wire is busy, recycles immediately after finish(), and honors cooldown", async () => {
    const h = createHarness({
      workspaceCount: 1,
      holdPrompts: true,
      wireMaxRssMb: 1024,
      wireRecycleCooldownMs: 5 * 60 * 1000,
      measurePidMemoryMb: () => 1280,
    });
    await h.ready;

    const turn1 = h.runtime.enqueue("agent-0", "long turn", "req-rss-1");
    await vi.waitFor(() => expect(h.wires[0]?.pendingPrompts.size).toBe(1));

    // Sweep while busy: must NOT kill mid-turn, must defer via recyclePending.
    const duringBusy = await h.runtime.sweepWires();
    expect(duringBusy.recycled).toHaveLength(0);
    expect(duringBusy.deferred).toHaveLength(1);
    expect(h.wires[0].closed).toBe(false);

    // Finish turn: maybeRecycleWire recycles immediately now that the turn is complete.
    const firstNativeId = [...h.wires[0].pendingPrompts.keys()][0];
    h.wires[0].pendingPrompts.get(firstNativeId)!.resolve({ stopReason: "end_turn" });
    await turn1;
    await vi.waitFor(() => expect(h.wires[0].closed).toBe(true));
    expect(h.runtime.wires.size).toBe(0);

    // Spawn a replacement wire that also measures high RSS: cooldown prevents immediate thrashing.
    const turn2 = h.runtime.enqueue("agent-0", "turn 2", "req-rss-2");
    await vi.waitFor(() => expect(h.wires[1]?.pendingPrompts.size).toBe(1));
    h.wires[1].pendingPrompts.get(firstNativeId)!.resolve({ stopReason: "end_turn" });
    await turn2;
    await vi.waitFor(() => expect(h.runtime.state("agent-0").busy).toBe(false));

    const withinCooldown = await h.runtime.sweepWires();
    expect(withinCooldown.recycled).toHaveLength(0);
    expect(h.wires[1].closed).toBe(false);

    // Once cooldown expires, RSS watchdog recycles the idle wire immediately.
    h.advanceNow(5 * 60 * 1000 + 1);
    const afterCooldown = await h.runtime.sweepWires();
    expect(afterCooldown.recycled).toHaveLength(1);
    expect(afterCooldown.recycled[0].reason).toBe("rss");
    expect(h.wires[1].closed).toBe(true);
  });

  it("evicts oldest idle wires beyond maxIdleWires LRU cap", async () => {
    const h = createHarness({
      workspaceCount: 4,
      maxIdleWires: 2,
      idleWireGraceMs: 60_000,
    });
    await h.ready;

    for (let i = 0; i < 4; i++) {
      await h.runtime.enqueue(`agent-${i}`, `msg ${i}`, `req-lru-${i}`);
      await vi.waitFor(() => expect(h.runtime.state(`agent-${i}`).busy).toBe(false));
      h.advanceNow(10_000);
    }
    h.advanceNow(60_000);
    const swept = await h.runtime.sweepWires();
    expect(swept.recycled.map((r: { reason: string }) => r.reason)).toEqual(["idle-lru", "idle-lru"]);
    expect(h.wires[0].closed).toBe(true);
    expect(h.wires[1].closed).toBe(true);
    expect(h.wires[2].closed).toBe(false);
    expect(h.wires[3].closed).toBe(false);
  });

  it("serializes recycleWire teardown so a replacement wire waits for the previous child to exit", async () => {
    const h = createHarness({
      workspaceCount: 1,
      wireIdleTtlMs: 1_000,
    });
    await h.ready;

    await h.runtime.enqueue("agent-0", "first", "req-ser-1");
    await vi.waitFor(() => expect(h.runtime.state("agent-0").busy).toBe(false));
    h.holdCloseFor(h.wires[0]);
    h.advanceNow(2_000);
    const sweepPromise = h.runtime.sweepWires();
    await vi.waitFor(() => expect(h.wires[0].closeStarted).toBe(true));
    expect(h.wires[0].closed).toBe(false);

    // Concurrent client() call must wait for wire 0's close() before spawning wire 1.
    const secondTurn = h.runtime.enqueue("agent-0", "second", "req-ser-2");
    await Promise.resolve();
    await Promise.resolve();
    expect(h.wires).toHaveLength(1);

    h.wires[0].holdClose!();
    await Promise.all([sweepPromise, secondTurn]);
    await vi.waitFor(() => expect(h.wires).toHaveLength(2));
    expect(h.wires[0].closed).toBe(true);
    await vi.waitFor(() => expect(h.runtime.state("agent-0").busy).toBe(false));
  });

  it("closes retired native conversations on refreshed() instead of leaking open conversations", async () => {
    const h = createHarness({ workspaceCount: 1 });
    await h.ready;
    await h.runtime.enqueue("agent-0", "before refresh", "req-ref-1");
    await vi.waitFor(() => expect(h.runtime.state("agent-0").busy).toBe(false));
    const retiredNativeId = h.runtime.sessions.get("agent-0")?.nativeId;
    expect(typeof retiredNativeId).toBe("string");
    expect(h.wires[0].calls.some(c => c.method === "session/close")).toBe(false);

    h.runtime.refreshed("agent-0", "epoch-2");
    await vi.waitFor(() => {
      expect(h.wires[0].calls.some(c => c.method === "session/close" && c.params.sessionId === retiredNativeId)).toBe(true);
    });
  });

  it("escalates SIGTERM to SIGKILL in AntigravityAcpClient when a child ignores SIGTERM", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-kill-"));
    dirs.push(root);
    const stubborn = path.join(root, "stubborn-agy");
    fs.writeFileSync(
      stubborn,
      "#!/usr/bin/env node\nprocess.on('SIGTERM', () => {});\nprocess.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'ready', params: {} }) + '\\n');\nsetInterval(() => {}, 1000);\n",
      { mode: 0o700 },
    );
    let readyResolve!: () => void;
    const ready = new Promise<void>(resolve => { readyResolve = resolve; });
    const client = new AntigravityAcpClient(
      stubborn,
      (frame: { method?: string }) => { if (frame.method === "ready") readyResolve(); },
      () => {},
      { killGraceMs: 120 },
    );
    await ready;
    expect(Number.isInteger(client.pid)).toBe(true);
    const started = Date.now();
    await client.close();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(client.child.signalCode).toBe("SIGKILL");
  });
});

describe("OfficeReplyContext memory governance", () => {
  it("skips commentary thought chunks in decorate() without loading ndjson archive and bounds LRU caches", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "reply-ctx-mem-"));
    dirs.push(root);
    const ctx = new OfficeReplyContext(root, { maxArchiveCache: 2, maxHotCache: 2, maxQuestionCache: 2 });

    // Create archives for 3 threads.
    for (const id of ["t1", "t2", "t3"]) {
      ctx.appendArchive(id, { a: { [`${id}:archived-ans`]: { questions: [], summary: id } } });
    }
    const spy = vi.spyOn(ctx, "readArchive");

    // Commentary (thought) chunk on t1 must NOT trigger readArchive().
    const decoratedThought = ctx.decorate("t1", [
      { id: "turn-1:thought-0", role: "assistant", phase: "commentary", content: "thinking..." },
    ]);
    expect(decoratedThought).toHaveLength(1);
    expect(spy).not.toHaveBeenCalled();

    // Real assistant message missing from hot cache DOES trigger archive lookup, and archiveCache stays bounded at 2.
    expect(ctx.decorate("t1", [{ id: "t1:archived-ans", role: "assistant", content: "ok" }])[0].replyContext?.summary).toBe("t1");
    expect(ctx.decorate("t2", [{ id: "t2:archived-ans", role: "assistant", content: "ok" }])[0].replyContext?.summary).toBe("t2");
    expect(ctx.decorate("t3", [{ id: "t3:archived-ans", role: "assistant", content: "ok" }])[0].replyContext?.summary).toBe("t3");

    expect(ctx.archiveCache.size).toBe(2);
    expect(ctx.archiveCache.has("t1")).toBe(false);
    expect(ctx.archiveCache.has("t2")).toBe(true);
    expect(ctx.archiveCache.has("t3")).toBe(true);
    expect(ctx.cache.size).toBe(2);
  });
});
