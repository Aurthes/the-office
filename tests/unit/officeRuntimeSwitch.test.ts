import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { OfficeSessionRuntime } = require("../../server/office-session-runtime.js");

function setup(failAfterWrite = false) {
  const rows = [{ id: "hot", runtimeProvider: "codex" }, { id: "cold", runtimeProvider: "codex" }, { id: "untouched", runtimeProvider: "codex" }];
  const controls: string[] = [], starts: string[] = [], exits: string[] = [], writes: unknown[][] = [], reads: string[] = [];
  let running = true, queue = false;
  const store = { data: { sessions: rows }, get: (id: string) => rows.find(row => row.id === id), save() {} };
  const runtime = new OfficeSessionRuntime(store, "codex", (id: string) => ({
    id, start: () => starts.push(id), ready: () => true, close: () => exits.push(id),
    state: (thread: string) => ({ busy: id === "codex" && thread === "hot" && running }),
    queueOutstanding: (thread?: string) => id === "codex" && queue && (thread === undefined || thread === "hot"),
    capabilities: () => ({ send: true }),
    stop: (_thread: string, turn: string) => { controls.push(id + ":stop:" + turn); running = false; return {}; },
    replyApproval: (_thread: string, request: string) => controls.push(id + ":approval:" + request),
    async send(thread: string, message: string, _request: string, _files: unknown, options: {
      onDispatch(): void; onAccepted(result: { turnId: string }): void; handoffContext: string;
    }) {
      options.onDispatch();
      writes.push([id, thread, message, options.handoffContext]);
      if (failAfterWrite) throw new Error("Native ACK was lost");
      const result = { status: "started", turnId: id + "-turn" };
      options.onAccepted(result);
      return result;
    },
  }), { readCold: (id: string, _binding: object, thread: string) => {
    reads.push(id + ":" + thread);
    return [{ role: "assistant", content: "Prior marker" }];
  } });
  return { runtime, controls, starts, exits, writes, reads, rows, queue: (value: boolean) => { queue = value; } };
}

it("admits only to the target and retains exact controls and cold history ownership", async () => {
  const { runtime, controls, starts, exits, writes, reads, rows } = setup();
  await runtime.start();
  runtime.select("antigravity");
  await setImmediate();
  expect(starts).toEqual(["codex", "antigravity"]);
  expect(exits).toEqual([]);
  await expect(runtime.send("hot", "Not a steer", "r-hot", [])).rejects.toThrow(/finishing/);
  runtime.replyApproval("hot", "old-request", "decline");
  runtime.stop("hot", "old-turn");
  runtime.checkDrains();
  await setImmediate();
  expect(exits).toEqual(["codex"]);
  expect(controls).toEqual(["codex:approval:old-request", "codex:stop:old-turn"]);
  expect(reads).toEqual([]);
  const first = await Promise.all([runtime.send("cold", "Once", "r-cold", []), runtime.send("cold", "Once", "r-cold", [])]);
  expect(first.map(result => result.turnId)).toEqual(["antigravity-turn", "antigravity-turn"]);
  expect(writes).toEqual([["antigravity", "cold", "Once", expect.stringContaining("Prior marker")]]);
  expect(rows[1]).toMatchObject({ id: "cold", runtimeProvider: "antigravity", runtimeHistory: [{ runtimeProvider: "codex" }] });
  expect(rows[2]).toEqual({ id: "untouched", runtimeProvider: "codex" });
  runtime.select("codex");
  await setImmediate();
  expect(exits).toEqual(["codex", "antigravity"]);
  expect(starts).toEqual(["codex", "antigravity", "codex"]);
  await runtime.close();
});

it("admits unrelated work while holding only the old queue owner and its conversation", async () => {
  const { runtime, exits, writes, queue } = setup();
  await runtime.start();
  runtime.stop("hot", "old-turn");
  queue(true); // unresolved ownership even while the old session reports idle
  runtime.select("antigravity");
  await setImmediate();
  expect(runtime.status()).toEqual({ target: { id: "antigravity", ready: true }, draining: [{ id: "codex" }] });
  await expect(runtime.send("hot", "Keep draft", "r-wait", [])).rejects.toThrow(/Nothing was sent/);
  await runtime.send("cold", "Ready now", "r-unrelated", []);
  expect(writes).toEqual([["antigravity", "cold", "Ready now", expect.stringContaining("Prior marker")]]);
  expect(exits).toEqual([]);
  queue(false);
  runtime.checkDrains();
  await setImmediate();
  expect(exits).toEqual(["codex"]);
  await runtime.close();
});

it("holds an unconfirmed cold send instead of replaying it at either backend", async () => {
  const { runtime, writes, rows } = setup(true);
  await runtime.start();
  runtime.select("antigravity");
  await setImmediate();
  await expect(runtime.send("cold", "Unconfirmed", "original", [])).rejects.toThrow(/ACK was lost/);
  expect(rows[1]).toMatchObject({ id: "cold", runtimeHandoff: { state: "unknown", requestId: "original", target: "antigravity", source: { runtimeProvider: "codex" } } });
  await expect(runtime.send("cold", "Unconfirmed", "original", [])).rejects.toThrow(/unconfirmed/);
  await expect(runtime.send("cold", "New ID is not a recovery decision", "different", [])).rejects.toThrow(/unconfirmed/);
  expect(writes).toHaveLength(1);
  await runtime.close();
});

it("switches back to the draining process without restarting or interrupting it", async () => {
  const { runtime, starts, exits, controls } = setup();
  await runtime.start();
  runtime.select("antigravity");
  await setImmediate();
  expect(runtime.status().draining).toEqual([{ id: "codex" }]);
  runtime.select("codex");
  await setImmediate();
  expect(runtime.status()).toEqual({ target: { id: "codex", ready: true }, draining: [] });
  expect(starts).toEqual(["codex", "antigravity"]);
  expect(exits).toEqual(["antigravity"]);
  expect(controls).toEqual([]);
  await runtime.close();
});

it("reconciles old queue ownership before deciding that a backend must remain open", async () => {
  const { runtime, exits, queue } = setup();
  await runtime.start();
  runtime.stop("hot", "old-turn");
  queue(true);
  let reconciled = 0;
  runtime.target().reconcileDrain = async () => { reconciled++; queue(false); };
  runtime.select("antigravity");
  await setImmediate();
  await setImmediate();
  expect(reconciled).toBe(1);
  expect(exits).toEqual(["codex"]);
  await runtime.close();
});

it("routes an idle chat through DeepSeek and Antigravity with distinct journal identities", async () => {
  const { runtime, rows, writes } = setup();
  await runtime.start();
  runtime.select("deepseek");
  await setImmediate();
  const input = () => runtime.send("cold", "DeepSeek input", "ds-1", []);
  await Promise.all([input(), input()]);
  expect(writes).toEqual([["deepseek", "cold", "DeepSeek input", expect.stringContaining("Prior marker")]]);
  expect(rows[1]).toMatchObject({ runtimeProvider: "deepseek", agyBinding: expect.any(String) });
  const binding = Reflect.get(rows[1], "agyBinding");
  runtime.select("antigravity");
  await setImmediate();
  await runtime.send("cold", "Next input", "next-1", []);
  expect(rows[1]).toMatchObject({ runtimeProvider: "antigravity", runtimeHistory: [
    { runtimeProvider: "codex" }, { runtimeProvider: "deepseek", agyBinding: binding },
  ] });
  expect(Reflect.get(rows[1], "agyBinding")).not.toBe(binding);
  await runtime.close();
});

it("keeps verified current context when an older retired runtimeHistory entry is unavailable, while still rejecting when the current binding fails", async () => {
  const rows: Record<string, unknown>[] = [
    {
      id: "si-head",
      runtimeProvider: "codex",
      codexThreadId: "current-codex",
      runtimeHistory: [
        { runtimeProvider: "codex", codexThreadId: "purged-old-codex" },
        { runtimeProvider: "antigravity", agyBinding: "mid-agy" },
      ],
    },
    {
      id: "broken-current",
      runtimeProvider: "codex",
      codexThreadId: "broken-codex",
    },
  ];
  const writes: unknown[][] = [];
  const store = { data: { sessions: rows }, get: (id: string) => rows.find(row => row.id === id), save() {} };
  const runtime = new OfficeSessionRuntime(store, "codex", (id: string) => ({
    id, start: () => {}, ready: () => true, close: () => {},
    state: () => ({ busy: false }),
    queueOutstanding: () => false,
    capabilities: () => ({ send: true }),
    async send(thread: string, message: string, _request: string, _files: unknown, options: {
      onDispatch(): void; onAccepted(result: { turnId: string }): void; handoffContext: string;
    }) {
      options.onDispatch();
      writes.push([id, thread, message, options.handoffContext]);
      const result = { status: "started", turnId: id + "-turn" };
      options.onAccepted(result);
      return result;
    },
  }), {
    readCold: (_provider: string, binding: { codexThreadId?: string; agyBinding?: string }) => {
      if (binding.codexThreadId === "purged-old-codex") throw new Error("Prior Office context is unavailable or cannot be verified.");
      if (binding.codexThreadId === "broken-codex") throw new Error("Prior Office context is unavailable or cannot be verified.");
      if (binding.agyBinding === "mid-agy") return [{ role: "assistant", content: "Mid AGY marker" }];
      return [{ role: "assistant", content: "Latest Codex marker" }];
    },
  });

  await runtime.start();
  runtime.select("antigravity");
  await setImmediate();

  // Succeeds with verified current + mid history despite purged oldest runtimeHistory entry.
  const res = await runtime.send("si-head", "Freefall vs Skydive", "req-si-1", []);
  expect(res.turnId).toBe("antigravity-turn");
  expect(writes).toEqual([["antigravity", "si-head", "Freefall vs Skydive", expect.stringContaining("Latest Codex marker")]]);
  expect(String(writes[0][3])).toContain("Mid AGY marker");

  // Current active binding failing must still reject.
  await expect(runtime.send("broken-current", "Hello", "req-broken-1", [])).rejects.toThrow("cannot be verified");
  await runtime.close();
});
