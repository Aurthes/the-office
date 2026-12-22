import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { OfficeSessionRuntime } = require("../../server/office-session-runtime.js");

// Exercise the explicit human route. Background sends omit inputRoute.
async function human(runtime: InstanceType<typeof OfficeSessionRuntime>, threadId: string, text: string, requestId: string) {
  const provider = runtime.backend;
  runtime.store.get(threadId).inputProvider = provider;
  const inputRoute = runtime.userRoute({ threadId, provider, targetRevision: runtime.settingsTarget().revision,
    routeRevision: runtime.revision(threadId) });
  return runtime.send(threadId, text, requestId, [], { inputRoute });
}
function disable(runtime: InstanceType<typeof OfficeSessionRuntime>, provider: string) {
  runtime.configure({ provider, enabled: false });
}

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

it("drains an explicitly disabled backend and retains exact controls and cold history ownership", async () => {
  const { runtime, controls, starts, exits, writes, reads, rows } = setup();
  await runtime.start();
  runtime.select("antigravity");
  await setImmediate();
  disable(runtime, "codex");
  await setImmediate();
  expect(starts).toEqual(["codex", "antigravity"]);
  expect(exits).toEqual([]);
  await expect(human(runtime, "hot", "Not a steer", "r-hot")).rejects.toThrow(/Finish/);
  runtime.replyApproval("hot", "old-request", "decline");
  runtime.stop("hot", "old-turn");
  runtime.checkDrains();
  await setImmediate();
  expect(exits).toEqual(["codex"]);
  expect(controls).toEqual(["codex:approval:old-request", "codex:stop:old-turn"]);
  expect(reads).toEqual([]);
  const first = await Promise.all([human(runtime, "cold", "Once", "r-cold"), human(runtime, "cold", "Once", "r-cold")]);
  expect(first.map(result => result.turnId)).toEqual(["antigravity-turn", "antigravity-turn"]);
  expect(writes).toEqual([["antigravity", "cold", "Once", expect.stringContaining("Prior marker")]]);
  expect(rows[1]).toMatchObject({ id: "cold", runtimeProvider: "antigravity", runtimeHistory: [{ runtimeProvider: "codex" }] });
  expect(rows[2]).toEqual({ id: "untouched", runtimeProvider: "codex" });
  runtime.select("codex");
  await setImmediate();
  disable(runtime, "antigravity");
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
  disable(runtime, "codex");
  await setImmediate();
  expect(runtime.status()).toMatchObject({ target: { id: "antigravity", ready: true }, draining: [{ id: "codex" }] });
  await expect(human(runtime, "hot", "Keep draft", "r-wait")).rejects.toThrow(/Nothing was sent/);
  await human(runtime, "cold", "Ready now", "r-unrelated");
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
  disable(runtime, "codex");
  await setImmediate();
  await expect(human(runtime, "cold", "Unconfirmed", "original")).rejects.toThrow(/ACK was lost/);
  expect(rows[1]).toMatchObject({ id: "cold", runtimeHandoff: { state: "unknown", requestId: "original", target: "antigravity", source: { runtimeProvider: "codex" } } });
  await expect(human(runtime, "cold", "Unconfirmed", "original")).rejects.toThrow(/unconfirmed/);
  await expect(human(runtime, "cold", "New ID is not a recovery decision", "different")).rejects.toThrow(/unconfirmed/);
  expect(writes).toHaveLength(1);
  await runtime.close();
});

it("switches back to the draining process without restarting or interrupting it", async () => {
  const { runtime, starts, exits, controls } = setup();
  await runtime.start();
  runtime.select("antigravity");
  await setImmediate();
  disable(runtime, "codex");
  await setImmediate();
  expect(runtime.status().draining).toEqual([{ id: "codex" }]);
  runtime.select("codex");
  await setImmediate();
  disable(runtime, "antigravity");
  await setImmediate();
  expect(runtime.status()).toMatchObject({ target: { id: "codex", ready: true }, draining: [] });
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
  disable(runtime, "codex");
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
  const input = () => human(runtime, "cold", "DeepSeek input", "ds-1");
  await Promise.all([input(), input()]);
  expect(writes).toEqual([["deepseek", "cold", "DeepSeek input", expect.stringContaining("Prior marker")]]);
  expect(rows[1]).toMatchObject({ runtimeProvider: "deepseek", agyBinding: expect.any(String) });
  const binding = Reflect.get(rows[1], "agyBinding");
  runtime.select("antigravity");
  await setImmediate();
  disable(runtime, "codex");
  await setImmediate();
  await human(runtime, "cold", "Next input", "next-1");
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
  disable(runtime, "codex");
  await setImmediate();

  // Succeeds with verified current + mid history despite purged oldest runtimeHistory entry.
  const res = await human(runtime, "si-head", "Freefall vs Skydive", "req-si-1");
  expect(res.turnId).toBe("antigravity-turn");
  expect(writes).toEqual([["antigravity", "si-head", "Freefall vs Skydive", expect.stringContaining("Latest Codex marker")]]);
  expect(String(writes[0][3])).toContain("Mid AGY marker");

  // Current active binding failing must still reject.
  await expect(human(runtime, "broken-current", "Hello", "req-broken-1")).rejects.toThrow("cannot be verified");
  await runtime.close();
});

it("opens a healthy sibling without waiting for a slow startup and rejects a late settings write after disable", async () => {
  let releaseStartup!: () => void, releaseWrite!: () => void;
  const starting = new Promise<void>(resolve => { releaseStartup = resolve; });
  const writing = new Promise<void>(resolve => { releaseWrite = resolve; });
  const row = { id: "legacy" };
  const store = { data: { sessions: [row], runtimeSelection: { provider: "antigravity", enabled: ["codex", "antigravity"] } },
    get: () => row, save() {} };
  const applied: string[] = [];
  const runtime = new OfficeSessionRuntime(store, "codex", (id: string) => ({
    id, ready: () => true, start: () => id === "antigravity" ? starting : undefined, close() {},
    state: () => ({}),
    async settingsUpdate(_id: string, _settings: object, guard: () => void) {
      await writing;
      guard();
      applied.push(id);
    },
  }));
  await runtime.start();
  expect(runtime.providers().map((p: { id: string }) => p.id)).toEqual(["codex"]);
  releaseStartup();
  await runtime.records.get("antigravity").opening;
  const target = runtime.settingsTarget("antigravity");
  const params = { threadId: row.id, provider: target.provider, targetRevision: target.revision,
    routeRevision: "0", settings: { model: "chosen" } };
  const update = runtime.updateSettings(params, target, () => {});
  await expect(runtime.updateSettings(params, target, () => {})).rejects.toThrow(/Concurrent/);
  disable(runtime, "antigravity");
  releaseWrite();
  await expect(update).rejects.toThrow(/unavailable|changed/);
  expect(applied).toEqual([]);
  expect(runtime.inputProvider(row.id)).toBe("codex");
  expect(runtime.revision(row.id)).toBe("0");
  await runtime.close();
});

it("caps handoff text by UTF-8 bytes and count without including tool output", () => {
  const { packet } = require("../../server/office-runtime-handoff");
  const messages = Array.from({ length: 30 }, (_, i) => ({ role: "assistant", content: String(i) }));
  const excerpt = (items: object[]) => JSON.parse(packet([items]).split("\n")[1]) as { text: string }[];
  expect(excerpt(messages).map(item => item.text)).toEqual(messages.slice(-24).map(item => item.content));
  const long = excerpt([...messages.map(() => ({ role: "user", content: "测试".repeat(1500) })), { role: "tool", content: "secret" }]);
  expect(Buffer.byteLength(long.map(item => item.text).join(""))).toBeLessThanOrEqual(12000);
  expect(long.every(item => /^[测试]+$/.test(item.text))).toBe(true);
});
