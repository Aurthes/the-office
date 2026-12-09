// @vitest-environment node
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { AntigravitySessionRuntime, normalizeWorkspaceKey } = require("../../server/antigravity-session-runtime");

const closers: Array<() => Promise<unknown> | unknown> = [];
const dirs: string[] = [];

afterEach(async () => {
  while (closers.length) await closers.pop()?.();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  vi.useRealTimers();
});

const defaultConfigOptions = [
  { id: "model", type: "select", currentValue: "neon", options: [{ value: "neon", name: "Neon" }, { value: "carbon", name: "Carbon" }] },
  { id: "thought_level", type: "select", currentValue: "high", options: [{ value: "high", name: "High" }] },
  { id: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] },
];

type MockWire = {
  id: number;
  spawnOptions: Record<string, unknown>;
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  closed: boolean;
  failure: Error | null;
  pendingPrompts: Map<string, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; params: Record<string, unknown> }>;
  onMessage: (frame: unknown, source: MockWire) => void;
  onClose: (source: MockWire) => void;
  call: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  notify: ReturnType<typeof vi.fn>;
  answer: ReturnType<typeof vi.fn>;
  reject: ReturnType<typeof vi.fn>;
  close: () => Promise<void>;
  crash: (message?: string) => void;
};

function makeFakeExecutable(dir: string, scriptBody?: string) {
  const file = path.join(dir, "fake-agy");
  fs.writeFileSync(file, scriptBody || "#!/usr/bin/env node\nprocess.stdin.resume();\n", { mode: 0o700 });
  return file;
}

function createPooledHarness(options: {
  holdPrompts?: boolean;
  failModelProbeOnce?: boolean;
  retryDelayMs?: number;
  rows?: Array<Record<string, unknown>>;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pool-test-"));
  dirs.push(root);
  const wsA = path.join(root, "ws-claw3d");
  const wsB = path.join(root, "ws-cpp-bkt");
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  const command = makeFakeExecutable(root);

  const rows = options.rows || [
    { id: "agent-a1", workspace: wsA, runtimeProvider: "antigravity" },
    { id: "agent-a2", workspace: wsA + path.sep, runtimeProvider: "antigravity" },
    { id: "agent-b1", workspace: wsB, runtimeProvider: "antigravity" },
  ];
  const byId = new Map(rows.map(row => [String(row.id), row]));
  const publish = vi.fn();
  const disconnected = vi.fn();
  const bridges = new Map<string, { server: { name: string }; close: ReturnType<typeof vi.fn> }>();
  const spawned: MockWire[] = [];
  let wireSeq = 0;
  let modelProbeFailed = false;

  const createClient = (_cmd: string, onMessage: (frame: unknown, source: MockWire) => void, onClose: (source: MockWire) => void, spawnOptions: Record<string, unknown> = {}) => {
    const id = ++wireSeq;
    let sessionSeq = 0;
    const wire: MockWire = {
      id,
      spawnOptions,
      calls: [],
      closed: false,
      failure: null,
      pendingPrompts: new Map(),
      onMessage,
      onClose,
      notify: vi.fn((method: string, params: Record<string, unknown>) => {
        if (method === "session/cancel") {
          const pending = wire.pendingPrompts.get(String(params?.sessionId || ""));
          if (pending) {
            wire.pendingPrompts.delete(String(params.sessionId));
            pending.resolve({ stopReason: "cancelled" });
          }
        }
      }),
      answer: vi.fn(),
      reject: vi.fn(),
      async call(method: string, params: Record<string, unknown> = {}) {
        if (wire.failure) throw wire.failure;
        wire.calls.push({ method, params });
        if (method === "initialize") {
          return {
            protocolVersion: 1,
            agentCapabilities: {
              sessionCapabilities: { close: true, resume: true },
              promptCapabilities: { image: true, embeddedContext: true },
            },
          };
        }
        if (method === "session/new") {
          if (options.failModelProbeOnce && !modelProbeFailed && String(params.cwd || "").includes("office-agy-models-")) {
            modelProbeFailed = true;
            throw new Error("transient probe error");
          }
          // Deliberately reuse identical per-wire serial IDs ("agy-1") across wires
          // to verify per-wire session routing does not collide across workspaces.
          return { sessionId: `agy-${++sessionSeq}`, configOptions: defaultConfigOptions };
        }
        if (method === "session/resume") {
          return { sessionId: params.sessionId, configOptions: defaultConfigOptions };
        }
        if (method === "session/set_config_option") {
          const next = defaultConfigOptions.map(opt =>
            opt.id === params.configId ? { ...opt, currentValue: params.value } : opt,
          );
          return { configOptions: next };
        }
        if (method === "session/close") return {};
        if (method === "session/prompt") {
          if (options.holdPrompts) {
            return new Promise((resolve, reject) => {
              wire.pendingPrompts.set(String(params.sessionId), { resolve, reject, params });
            });
          }
          return { stopReason: "end_turn" };
        }
        throw new Error(`Unexpected ACP method: ${method}`);
      },
      async close() {
        if (wire.closed) return;
        wire.closed = true;
        const err = new Error("Office disconnected before the previous request was confirmed. It was not resent.");
        wire.failure = err;
        for (const pending of wire.pendingPrompts.values()) pending.reject(err);
        wire.pendingPrompts.clear();
        wire.onClose(wire);
      },
      crash(message = "Antigravity runtime disconnected") {
        if (wire.closed) return;
        wire.closed = true;
        const err = new Error(message);
        wire.failure = err;
        for (const pending of wire.pendingPrompts.values()) pending.reject(err);
        wire.pendingPrompts.clear();
        wire.onClose(wire);
      },
    };
    spawned.push(wire);
    return wire;
  };

  const runtime = new AntigravitySessionRuntime({
    command,
    directory: path.join(root, "runtime"),
    retryDelayMs: options.retryDelayMs ?? 30,
    store: {
      get: (id: string) => {
        const row = byId.get(id);
        if (!row) throw new Error(`Unknown row ${id}`);
        return row;
      },
      list: () => [...byId.values()],
      save: vi.fn(),
      contextPacket: () => ({ contextText: "", questionText: "" }),
      data: { sessions: [...byId.values()] },
    },
    publish,
    disconnected,
    mcpForSession: (id: string) => {
      const bridge = { server: { name: `office-${id}` }, close: vi.fn() };
      bridges.set(id, bridge);
      return bridge;
    },
    replyContext: { decorate: (_id: string, items: unknown[]) => items, prepare: vi.fn(), record: vi.fn() },
    taskScope: () => ({}),
    createClient,
  });
  closers.push(() => runtime.close());

  return { root, wsA, wsB, rows, runtime, spawned, bridges, publish, disconnected };
}

describe("AntigravitySessionRuntime per-workspace wire pooling", () => {
  it("normalizes trailing slashes, relative segments, symlinks, and missing workspaces", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-norm-"));
    dirs.push(root);
    const real = path.join(root, "repo");
    const link = path.join(root, "repo-link");
    fs.mkdirSync(real);
    fs.symlinkSync(real, link);

    expect(normalizeWorkspaceKey(real)).toBe(normalizeWorkspaceKey(real + path.sep));
    expect(normalizeWorkspaceKey(path.join(real, ".", "sub", ".."))).toBe(normalizeWorkspaceKey(real));
    expect(normalizeWorkspaceKey(link)).toBe(normalizeWorkspaceKey(real));
    expect(normalizeWorkspaceKey(undefined)).toBe(normalizeWorkspaceKey(os.homedir()));
    expect(normalizeWorkspaceKey("")).toBe(normalizeWorkspaceKey(os.homedir()));
  });

  it("lazily pools one wire per normalized workspace, shares across agents in the same workspace, and isolates different workspaces", async () => {
    const f = createPooledHarness();

    expect(f.runtime.ready()).toBe(false);
    await f.runtime.start();
    expect(f.runtime.ready()).toBe(true);
    // start() used an ephemeral initialize probe that closed immediately; zero workspace wires yet.
    expect(f.spawned).toHaveLength(1);
    expect(f.spawned[0].closed).toBe(true);
    expect(f.runtime.wires.size).toBe(0);

    // Concurrent prompts from two agents in wsA (with trailing-slash variant) share ONE wire.
    const [r1, r2, r3] = await Promise.all([
      f.runtime.enqueue("agent-a1", "hello a1", "req-a1"),
      f.runtime.enqueue("agent-a2", "hello a2", "req-a2"),
      f.runtime.enqueue("agent-b1", "hello b1", "req-b1"),
    ]);
    expect(r1.status).toBe("accepted");
    expect(r2.status).toBe("accepted");
    expect(r3.status).toBe("accepted");

    expect(f.runtime.wires.size).toBe(2);
    expect(f.spawned).toHaveLength(3); // 1 ephemeral start probe + 2 workspace wires

    const wireA = f.runtime.wires.get(normalizeWorkspaceKey(f.wsA)).client as MockWire;
    const wireB = f.runtime.wires.get(normalizeWorkspaceKey(f.wsB)).client as MockWire;
    expect(wireA).not.toBe(wireB);
    expect(wireA.closed).toBe(false);
    expect(wireB.closed).toBe(false);

    // Verify strict workspace isolation on session/new calls.
    const newCwdsA = wireA.calls.filter(c => c.method === "session/new").map(c => normalizeWorkspaceKey(c.params.cwd));
    const newCwdsB = wireB.calls.filter(c => c.method === "session/new").map(c => normalizeWorkspaceKey(c.params.cwd));
    expect(newCwdsA).toEqual([normalizeWorkspaceKey(f.wsA), normalizeWorkspaceKey(f.wsA)]);
    expect(newCwdsB).toEqual([normalizeWorkspaceKey(f.wsB)]);
  });

  it("routes frames strictly per workspace wire even when separate wires emit identical sessionIds", async () => {
    const f = createPooledHarness({ holdPrompts: true });
    await f.runtime.start();

    const pA = f.runtime.enqueue("agent-a1", "prompt A", "req-a");
    const pB = f.runtime.enqueue("agent-b1", "prompt B", "req-b");
    await vi.waitFor(() => expect(f.runtime.wires.size).toBe(2));

    const wireA = f.runtime.wires.get(normalizeWorkspaceKey(f.wsA)).client as MockWire;
    const wireB = f.runtime.wires.get(normalizeWorkspaceKey(f.wsB)).client as MockWire;
    await vi.waitFor(() => expect(wireA.pendingPrompts.has("agy-1") && wireB.pendingPrompts.has("agy-1")).toBe(true));

    // Both workspaces received sessionId === "agy-1" from their respective wires.
    wireA.onMessage({
      method: "session/update",
      params: { sessionId: "agy-1", update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Reply from A" } } },
    }, wireA);
    wireB.onMessage({
      method: "session/update",
      params: { sessionId: "agy-1", update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Reply from B" } } },
    }, wireB);

    wireA.pendingPrompts.get("agy-1")!.resolve({ stopReason: "end_turn" });
    wireB.pendingPrompts.get("agy-1")!.resolve({ stopReason: "end_turn" });
    await Promise.all([pA, pB]);

    const snapA = f.runtime.snapshot("agent-a1", 0);
    const snapB = f.runtime.snapshot("agent-b1", 0);
    expect(snapA.items.some((item: { content?: string }) => item.content === "Reply from A")).toBe(true);
    expect(snapA.items.some((item: { content?: string }) => item.content === "Reply from B")).toBe(false);
    expect(snapB.items.some((item: { content?: string }) => item.content === "Reply from B")).toBe(true);
    expect(snapB.items.some((item: { content?: string }) => item.content === "Reply from A")).toBe(false);
  });

  it("isolates modelCatalog probing in an ephemeral client that exits immediately without polluting workspace wires", async () => {
    const f = createPooledHarness({ failModelProbeOnce: true });
    await f.runtime.start();

    // First probe fails -> clears cached probe so retry succeeds.
    await expect(f.runtime.settingsChoices("agent-a1", false)).rejects.toThrow("transient probe error");
    const failedProbe = f.spawned.at(-1)!;
    expect(failedProbe.closed).toBe(true);
    expect(fs.existsSync(String(failedProbe.spawnOptions.cwd))).toBe(false);

    // Second probe succeeds via ephemeral client and exits + removes temp dir immediately.
    const [choices1, choices2] = await Promise.all([
      f.runtime.settingsChoices("agent-a1", false),
      f.runtime.settingsChoices("agent-b1", false),
    ]);
    expect(choices1.models.map((m: { id: string }) => m.id)).toEqual(["neon", "carbon"]);
    expect(choices2.models.map((m: { id: string }) => m.id)).toEqual(["neon", "carbon"]);

    const okProbe = f.spawned.at(-1)!;
    expect(okProbe.closed).toBe(true);
    expect(String(okProbe.spawnOptions.cwd)).toContain("office-agy-models-");
    expect(fs.existsSync(String(okProbe.spawnOptions.cwd))).toBe(false);
    expect(f.runtime.wires.size).toBe(0);

    // Subsequent settingsChoices uses the cache without spawning another client.
    const countBefore = f.spawned.length;
    await f.runtime.settingsChoices("agent-a2", false);
    expect(f.spawned.length).toBe(countBefore);

    // Open workspace wires and ensure neither ever received a temp-dir session/new.
    await f.runtime.enqueue("agent-a1", "hello", "req-1");
    await f.runtime.enqueue("agent-b1", "hello", "req-2");
    for (const entry of f.runtime.wires.values()) {
      const wire = entry.client as MockWire;
      const tempCalls = wire.calls.filter(c => c.method === "session/new" && String(c.params.cwd || "").includes("office-agy-models-"));
      expect(tempCalls).toEqual([]);
    }
  });

  it("isolates disconnect/recovery to the affected workspace wire while keeping other workspaces healthy", async () => {
    const f = createPooledHarness({ holdPrompts: true, retryDelayMs: 25 });
    await f.runtime.start();

    // Admission generation stays stable across lazy wire creation for first turn.
    const genABefore = f.runtime.admissionState("agent-a1").generation;
    const genBBefore = f.runtime.admissionState("agent-b1").generation;

    const pA = f.runtime.enqueue("agent-a1", "work A", "req-a1");
    const pB = f.runtime.enqueue("agent-b1", "work B", "req-b1");
    await vi.waitFor(() => expect(f.runtime.wires.size).toBe(2));

    expect(f.runtime.admissionState("agent-a1").generation).toBe(genABefore);
    expect(f.runtime.admissionState("agent-b1").generation).toBe(genBBefore);

    const wireA = f.runtime.wires.get(normalizeWorkspaceKey(f.wsA)).client as MockWire;
    const wireB = f.runtime.wires.get(normalizeWorkspaceKey(f.wsB)).client as MockWire;
    await vi.waitFor(() => expect(wireA.pendingPrompts.has("agy-1") && wireB.pendingPrompts.has("agy-1")).toBe(true));

    // Crash ONLY wsA's wire!
    wireA.crash("wsA process crashed");
    await expect(pA).rejects.toThrow("wsA process crashed");

    // wsA state is interrupted, its bridge closed, its generation bumped, and its wire removed.
    expect(f.runtime.snapshot("agent-a1", 0)).toMatchObject({ turnStatus: "interrupted" });
    expect(f.bridges.get("agent-a1")!.close).toHaveBeenCalledTimes(1);
    expect(f.runtime.admissionState("agent-a1").generation).not.toBe(genABefore);
    expect(f.runtime.wires.has(normalizeWorkspaceKey(f.wsA))).toBe(false);

    // wsB is completely untouched and completes normally!
    expect(f.runtime.ready()).toBe(true);
    expect(f.disconnected).not.toHaveBeenCalled();
    expect(f.runtime.wires.get(normalizeWorkspaceKey(f.wsB))?.client).toBe(wireB);
    expect(f.bridges.get("agent-b1")!.close).not.toHaveBeenCalled();
    expect(f.runtime.admissionState("agent-b1").generation).toBe(genBBefore);

    wireB.pendingPrompts.get("agy-1")!.resolve({ stopReason: "end_turn" });
    await expect(pB).resolves.toMatchObject({ status: "accepted" });
    expect(f.runtime.snapshot("agent-b1", 0)).toMatchObject({ turnStatus: "completed", error: null });

    // Auto-retry spawns a fresh wire for wsA and resumes the conversation seamlessly.
    await vi.waitFor(() => {
      const recovered = f.runtime.wires.get(normalizeWorkspaceKey(f.wsA))?.client as MockWire | undefined;
      expect(recovered && recovered !== wireA && recovered.pendingPrompts.size === 1).toBe(true);
    }, { timeout: 1000 });
    const wireA2 = f.runtime.wires.get(normalizeWorkspaceKey(f.wsA)).client as MockWire;
    expect(wireA2.calls.some(c => c.method === "session/resume")).toBe(true);
    wireA2.pendingPrompts.values().next().value!.resolve({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(f.runtime.snapshot("agent-a1", 0)).toMatchObject({ turnStatus: "completed", error: null }));
  });

  it("keeps sibling sessions alive on stop and closeSession, and closes all pooled wires on runtime.close()", async () => {
    const f = createPooledHarness({ holdPrompts: true });
    await f.runtime.start();

    const pA1 = f.runtime.enqueue("agent-a1", "task 1", "req-1");
    const pA2 = f.runtime.enqueue("agent-a2", "task 2", "req-2");
    const pB1 = f.runtime.enqueue("agent-b1", "task 3", "req-3");
    await vi.waitFor(() => expect(f.runtime.wires.size).toBe(2));

    const wireA = f.runtime.wires.get(normalizeWorkspaceKey(f.wsA)).client as MockWire;
    const wireB = f.runtime.wires.get(normalizeWorkspaceKey(f.wsB)).client as MockWire;
    await vi.waitFor(() => expect(wireA.pendingPrompts.size).toBe(2));
    await vi.waitFor(() => expect(wireB.pendingPrompts.size).toBe(1));

    // Stop agent-a1: cancels only agent-a1, leaving agent-a2 running on the same shared wsA wire.
    f.runtime.stop("agent-a1");
    await expect(pA1).resolves.toMatchObject({ status: "accepted" });
    expect(f.runtime.snapshot("agent-a1", 0)).toMatchObject({ turnStatus: "interrupted", stopped: true });
    expect(wireA.pendingPrompts.size).toBe(1);

    // Finish agent-a2 and agent-b1.
    wireA.pendingPrompts.values().next().value!.resolve({ stopReason: "end_turn" });
    wireB.pendingPrompts.values().next().value!.resolve({ stopReason: "end_turn" });
    await Promise.all([pA2, pB1]);

    // closeSession on agent-a1 closes only agent-a1's ACP session and leaves wsA wire alive for agent-a2.
    await f.runtime.closeSession(f.rows[0]);
    expect(wireA.calls.some(c => c.method === "session/close")).toBe(true);
    expect(wireA.closed).toBe(false);
    expect(f.runtime.joinedSettings("agent-a2")).not.toBeNull();

    // runtime.close() closes every pooled wire and marks runtime unready.
    const genBBeforeClose = f.runtime.admissionState("agent-b1").generation;
    await f.runtime.close();
    expect(f.runtime.ready()).toBe(false);
    expect(f.runtime.wires.size).toBe(0);
    expect(wireA.closed).toBe(true);
    expect(wireB.closed).toBe(true);
    expect(f.bridges.get("agent-a2")!.close).toHaveBeenCalled();
    expect(f.bridges.get("agent-b1")!.close).toHaveBeenCalled();
    expect(f.runtime.admissionState("agent-b1").generation).not.toBe(genBBeforeClose);
  });

  it("spawns real isolated fake-agy subprocesses per workspace and reaps all of them on close()", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pool-subproc-"));
    dirs.push(root);
    const wsA = path.join(root, "ws-a");
    const wsB = path.join(root, "ws-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    const logFile = path.join(root, "events.jsonl");

    const script = `#!/usr/bin/env node
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
const logFile = ${JSON.stringify(logFile)};
let serial = 0;
const configOptions = ${JSON.stringify(defaultConfigOptions)};
fs.appendFileSync(logFile, JSON.stringify({ event: "spawn", pid: process.pid, cwd: process.cwd() }) + "\\n");
rl.on("line", line => {
  const frame = JSON.parse(line);
  fs.appendFileSync(logFile, JSON.stringify({ event: "rpc", pid: process.pid, method: frame.method, cwd: frame.params?.cwd }) + "\\n");
  if (frame.id === undefined) return;
  if (frame.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { close: true, resume: true }, promptCapabilities: {} },
    } }));
    return;
  }
  if (frame.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s-" + process.pid + "-" + (++serial), configOptions } }));
    return;
  }
  if (frame.method === "session/set_config_option") {
    const option = configOptions.find(entry => entry.id === frame.params?.configId);
    if (option && typeof frame.params?.value === "string") option.currentValue = frame.params.value;
    console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { configOptions } }));
    return;
  }
  if (frame.method === "session/close") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { configOptions } }));
    return;
  }
  if (frame.method === "session/prompt") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } }));
    return;
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }));
});
`;
    const command = makeFakeExecutable(root, script);
    const rows = [
      { id: "a1", workspace: wsA, runtimeProvider: "antigravity" },
      { id: "a2", workspace: wsA, runtimeProvider: "antigravity" },
      { id: "b1", workspace: wsB, runtimeProvider: "antigravity" },
    ];
    const byId = new Map(rows.map(r => [r.id, r]));
    const runtime = new AntigravitySessionRuntime({
      command,
      directory: path.join(root, "runtime"),
      store: { get: (id: string) => byId.get(id), list: () => rows, save: vi.fn(), contextPacket: () => ({}) },
      publish: vi.fn(),
      mcpForSession: (id: string) => ({ server: { name: `mcp-${id}` }, close: vi.fn() }),
      replyContext: { decorate: (_id: string, items: unknown[]) => items, prepare: vi.fn(), record: vi.fn() },
      taskScope: () => ({}),
    });
    closers.push(() => runtime.close());

    await runtime.start();
    const choices = await runtime.settingsChoices("a1", false);
    expect(choices.models.map((m: { id: string }) => m.id)).toEqual(["neon", "carbon"]);

    await runtime.enqueue("a1", "hi a1", "r1");
    await runtime.enqueue("a2", "hi a2", "r2");
    await runtime.enqueue("b1", "hi b1", "r3");

    const wireA = runtime.wires.get(normalizeWorkspaceKey(wsA)).client;
    const wireB = runtime.wires.get(normalizeWorkspaceKey(wsB)).client;
    const pidA = wireA.child.pid;
    const pidB = wireB.child.pid;
    expect(pidA).not.toBe(pidB);

    const events = fs.readFileSync(logFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const sessionsByPid = new Map<number, string[]>();
    for (const ev of events) {
      if (ev.event === "rpc" && ev.method === "session/new") {
        sessionsByPid.set(ev.pid, [...(sessionsByPid.get(ev.pid) || []), ev.cwd]);
      }
    }
    expect(sessionsByPid.get(pidA)).toEqual([wsA, wsA]);
    expect(sessionsByPid.get(pidB)).toEqual([wsB]);

    // Model probe ran in its own separate ephemeral process and already exited.
    const probePids = [...sessionsByPid.entries()].filter(([, cwds]) => cwds.some(c => c.includes("office-agy-models-"))).map(([pid]) => pid);
    expect(probePids).toHaveLength(1);
    expect(probePids[0]).not.toBe(pidA);
    expect(probePids[0]).not.toBe(pidB);

    await runtime.close();
    expect(wireA.child.exitCode !== null || wireA.child.signalCode !== null).toBe(true);
    expect(wireB.child.exitCode !== null || wireB.child.signalCode !== null).toBe(true);
  }, 10000);
});
