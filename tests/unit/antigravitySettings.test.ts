// @vitest-environment node
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { AntigravitySessionRuntime } = createRequire(import.meta.url)("../../server/antigravity-session-runtime");
const { CodexOfficeStore } = createRequire(import.meta.url)("../../server/codex-office-store");
const dirs: string[] = [];
afterEach(() => {
  dirs.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true }));
});
const choices = { neon: ["high", "xhigh"], carbon: ["high"], orchestrator: [] };
type Model = keyof typeof choices;
const select = (id: string, currentValue: string, entries: string[]) => ({
  id, type: "select", currentValue, options: entries.map(value => ({ value, name: value === "xhigh" ? "Extra" : value === "default" ? "Default" : value })),
});
function config(model: Model, effort = "high", mode = "default") {
  return { configOptions: [select("model", model, Object.keys(choices)),
    ...(choices[model].length ? [select("thought_level", effort, choices[model])] : []),
    select("mode", mode, ["default", "accept-edits", "auto", "plan"])] };
}
function fixture({ wrong, stale, missing, hold, wrongMode }: { wrong?: boolean; stale?: boolean; missing?: boolean; hold?: boolean; wrongMode?: boolean } = {}) {
  const workspace = mkdtempSync(path.join(tmpdir(), "t382-contract-")); dirs.push(workspace);
  const row = { id: "office", workspace, settings: { model: "codex", effort: "medium", accessMode: ":workspace" },
    antigravityModel: undefined as string | undefined, antigravityEffort: undefined as string | undefined, antigravityAccessMode: undefined as string | undefined };
  const save = vi.fn(), publish = vi.fn();
  let current = true;
  let started!: () => void, resume!: () => void;
  const promptStarted = new Promise<void>(resolve => { started = resolve; });
  const rest = new Promise<void>(resolve => { resume = resolve; });
  const paramsByCall: { method: string; sessionId?: string; configId?: string; value?: string }[] = [];
  let userModel: Model = "neon", userEffort = "high", userMode = "default";
  const call = vi.fn(async (method: string, params: { sessionId?: string; configId?: string; value?: string; mcpServers?: unknown[] }) => {
    paramsByCall.push({ method, sessionId: params.sessionId, configId: params.configId, value: params.value });
    if (method === "session/new") return { sessionId: params.mcpServers?.length ? "user" : "probe", ...config("neon") };
    if (method === "session/close") return {};
    if (method === "session/set_config_option" && params.configId === "model") {
      if (stale && params.sessionId === "user") current = false;
      if (params.sessionId === "user") { userModel = params.value as Model; userEffort = "high"; }
      const result = config(params.value as Model, userEffort, userMode);
      if (missing && params.sessionId === "user") result.configOptions = result.configOptions.filter(x => x.id !== "thought_level");
      return result;
    }
    if (method === "session/set_config_option" && params.configId === "thought_level") {
      if (!wrong && params.sessionId === "user" && params.value) userEffort = params.value;
      return config(userModel, wrong ? "high" : params.value, userMode);
    }
    if (method === "session/set_config_option" && params.configId === "mode") {
      if (!wrongMode && params.sessionId === "user" && params.value) userMode = params.value;
      return config(userModel, userEffort, wrongMode ? "default" : params.value);
    }
    if (method === "session/prompt") {
      started();
      if (hold) await rest;
      return { stopReason: "end_turn" };
    }
    throw new Error("unexpected " + method);
  });
  const wire = { call };
  const capabilities = { sessionCapabilities: { close: true } };
  const runtime = new AntigravitySessionRuntime({ directory: workspace, store: {
    get: () => row, save, contextPacket: () => ({}),
  }, replyContext: { record: () => {} }, taskScope: () => ({}), publish,
  mcpForSession: () => ({ server: { name: "fixture" } }) });
  Object.assign(runtime, { wire, agentCapabilities: capabilities, ready: () => true, client: async () => ({ client: wire, capabilities }) });
  const guard = () => { if (!current) throw new Error("target changed"); };
  const run = () => runtime.enqueue(row.id, "fixture", "dispatch", null, [], guard);
  return { runtime, row, wire, save, guard, run, paramsByCall, promptStarted, resume };
}

it("discovers only in a disposable session, saves the model/level pair and keeps effective and Codex state separate", async () => {
  const f = fixture();
  const original = { ...f.row.settings };
  const initial = await f.runtime.settingsChoices(f.row.id, false);
  expect(initial.models.map(({ id, efforts, effortNames }: { id: string; efforts: string[]; effortNames: object }) => [id, efforts, effortNames]))
    .toEqual([["neon", ["high", "xhigh"], { high: "high", xhigh: "Extra" }], ["carbon", ["high"], { high: "high" }], ["orchestrator", [], {}]]);
  expect(initial).toMatchObject({
    queueModeAvailable: true,
    queueModes: [{ id: "queue", name: "Queue", allowed: true }, { id: "steer", name: "Steer", allowed: true }],
    current: { queueMode: "steer" },
    effective: { queueMode: "steer" },
    defaults: { queueMode: "steer" },
  });
  const discovery = f.paramsByCall.length;
  expect(f.paramsByCall.map(x => [x.method, x.sessionId])).toEqual([
    ["session/new", undefined], ["session/set_config_option", "probe"], ["session/set_config_option", "probe"], ["session/close", "probe"],
  ]);
  const update = (input: object) => f.runtime.settingsUpdate(f.row.id, input, f.guard, false);
  await expect(update({ model: "carbon", effort: "xhigh" })).rejects.toThrow("Thinking Level");
  await expect(update({ accessMode: ":danger-full-access" })).rejects.toThrow("Antigravity");
  await expect(update({ mode: "plan" })).rejects.toThrow("Antigravity");
  await expect(f.runtime.settingsUpdate(f.row.id, { model: "carbon" }, () => { throw new Error("target changed"); }, false)).rejects.toThrow("target changed");
  expect(f.save).not.toHaveBeenCalled();
  await update({ model: "neon", effort: "xhigh" });
  expect(await f.runtime.settingsChoices(f.row.id, true)).toMatchObject({
    current: { model: "neon", effort: "xhigh" }, effective: { model: null, effort: null }, nativeMode: null, accessAvailable: true,
  });
  expect(f.runtime.sessions.size).toBe(0);
  expect(f.paramsByCall).toHaveLength(discovery);
  await f.run();
  expect(f.paramsByCall.slice(discovery).map(x => [x.method, x.configId, x.value])).toEqual([
    ["session/new", undefined, undefined], ["session/set_config_option", "model", "neon"],
    ["session/set_config_option", "thought_level", "xhigh"], ["session/set_config_option", "mode", "auto"], ["session/prompt", undefined, undefined],
  ]);
  expect(await f.runtime.settingsChoices(f.row.id, true)).toMatchObject({ effective: { model: "neon", effort: "xhigh", accessMode: "auto" }, nativeMode: "auto" });
  const afterPrompt = f.paramsByCall.length;
  await update({ model: "carbon" });
  expect(await f.runtime.settingsChoices(f.row.id, true)).toMatchObject({ current: { model: "carbon", effort: "high" }, effective: { model: "neon", effort: "xhigh" } });
  expect(f.paramsByCall).toHaveLength(afterPrompt);
  await f.run();
  expect(f.paramsByCall.slice(afterPrompt).map(x => [x.method, x.configId, x.value])).toEqual([
    ["session/set_config_option", "model", "carbon"], ["session/prompt", undefined, undefined],
  ]);
  expect(f.row.settings).toEqual(original);
});

it("does not touch a live turn on save and accepts readback only from its joined wire", async () => {
  const f = fixture({ hold: true });
  const update = (input: object) => f.runtime.settingsUpdate(f.row.id, input, f.guard, true);
  await update({ model: "neon", effort: "xhigh" });
  const running = f.run();
  await f.promptStarted;
  const before = f.paramsByCall.length;
  await update({ model: "neon", effort: "high" });
  await update({ accessMode: "default" });
  expect(f.paramsByCall).toHaveLength(before);
  const settings = () => f.runtime.settingsChoices(f.row.id, true);
  expect(await settings()).toMatchObject({ current: { effort: "high", accessMode: "default" }, effective: { effort: "xhigh", accessMode: "auto" } });
  f.resume();
  await running;
  const notify = (wire: object) => f.runtime.frame({ method: "session/update", params: { sessionId: "user",
    update: { sessionUpdate: "config_option_update", ...config("neon", "high") } } }, wire);
  notify({});
  expect((await settings()).effective.effort).toBe("xhigh");
  notify(f.wire);
  expect((await settings()).effective.effort).toBe("high");
  expect((await f.runtime.settingsChoices(f.row.id, false)).nativeMode).toBeNull();
});

it.each([
  [{ wrong: true }, "did not confirm", true],
  [{ stale: true }, "target changed", false],
  [{ missing: true }, "no longer available", false],
] as const)("refuses dispatch when the effective selection cannot be confirmed (%o)", async (options, message, attemptedEffort) => {
  const f = fixture(options);
  await f.runtime.settingsUpdate(f.row.id, { model: "neon", effort: "xhigh" }, f.guard, false);
  await expect(f.run()).rejects.toThrow(message);
  expect(f.paramsByCall.some(x => x.configId === "thought_level")).toBe(attemptedEffort);
  expect(f.paramsByCall.some(x => x.method === "session/prompt")).toBe(false);
});

it("saves native permission modes separately and confirms them before the next prompt", async () => {
  const f = fixture();
  const original = { ...f.row.settings };
  const choices = await f.runtime.settingsChoices(f.row.id, false);
  expect(choices.accessModes.map((mode: { id: string }) => mode.id)).toEqual(["default", "accept-edits", "auto", "plan"]);
  expect(choices.defaults.accessMode).toBe("auto");
  await f.runtime.settingsUpdate(f.row.id, { accessMode: "default" }, f.guard, false);
  expect(f.runtime.sessions.size).toBe(0);
  expect(f.row.settings).toEqual(original);
  expect((await f.runtime.settingsChoices(f.row.id, true)).current.accessMode).toBe("default");
  await f.run();
  const business = f.paramsByCall.filter(call => call.sessionId === "user");
  expect(business.some(call => call.method === "session/set_config_option" && call.configId === "mode" && call.value === "auto")).toBe(false);
  expect(business.at(-1)?.method).toBe("session/prompt");
  expect((await f.runtime.settingsChoices(f.row.id, true)).effective.accessMode).toBe("default");
  await f.runtime.settingsUpdate(f.row.id, { accessMode: "auto" }, f.guard, false);
  await f.run();
  const autoBusiness = f.paramsByCall.filter(call => call.sessionId === "user");
  expect(autoBusiness.map(call => [call.method, call.configId, call.value])).toContainEqual(["session/set_config_option", "mode", "auto"]);
  expect((await f.runtime.settingsChoices(f.row.id, true)).effective.accessMode).toBe("auto");
});

it("keeps read-only rows out of automatic Auto promotion unless explicitly chosen", async () => {
  const f = fixture();
  f.row.settings.accessMode = ":read-only";
  const choices = await f.runtime.settingsChoices(f.row.id, false);
  expect(choices.defaults.accessMode).toBe("default");
  await f.run();
  expect((await f.runtime.settingsChoices(f.row.id, true)).effective.accessMode).toBe("default");
});

it("prevents a prompt if Antigravity does not confirm the saved permission mode", async () => {
  const f = fixture({ wrongMode: true });
  await f.runtime.settingsUpdate(f.row.id, { accessMode: "auto" }, f.guard, false);
  await expect(f.run()).rejects.toThrow("did not confirm the selected permission mode");
  expect(f.paramsByCall.some(call => call.method === "session/prompt")).toBe(false);
});

it("persists queueMode separately without opening a session or mutating Codex settings", async () => {
  const f = fixture();
  const original = { ...f.row.settings };
  const choices = await f.runtime.settingsChoices(f.row.id, false);
  expect(choices).toMatchObject({
    queueModeAvailable: true,
    queueModes: [{ id: "queue", name: "Queue", allowed: true }, { id: "steer", name: "Steer", allowed: true }],
    current: { queueMode: "steer" },
    effective: { queueMode: "steer" },
    defaults: { queueMode: "steer" },
  });
  const discovery = f.paramsByCall.length;
  await expect(f.runtime.settingsUpdate(f.row.id, { queueMode: "invalid" }, f.guard, false)).rejects.toThrow("queue mode");
  await expect(f.runtime.settingsUpdate(f.row.id, { queueMode: "queue" }, () => { throw new Error("target changed"); }, false)).rejects.toThrow("target changed");
  expect(f.save).not.toHaveBeenCalled();

  await f.runtime.settingsUpdate(f.row.id, { queueMode: "queue" }, f.guard, false);
  expect(f.save).toHaveBeenCalledWith({ durable: true });
  expect((f.row as { antigravityQueueMode?: string }).antigravityQueueMode).toBe("queue");
  expect(f.row.antigravityModel).toBeUndefined();
  expect(f.row.settings).toEqual(original);
  expect(f.runtime.sessions.size).toBe(0);
  expect(f.paramsByCall).toHaveLength(discovery);
  expect(await f.runtime.settingsChoices(f.row.id, false)).toMatchObject({
    current: { queueMode: "queue" },
    effective: { queueMode: "queue" },
    defaults: { queueMode: "steer" },
  });

  f.save.mockImplementationOnce(() => { throw new Error("disk full"); });
  await expect(f.runtime.settingsUpdate(f.row.id, { queueMode: "steer" }, f.guard, false)).rejects.toThrow("disk full");
  expect((f.row as { antigravityQueueMode?: string }).antigravityQueueMode).toBe("queue");
});

describe("shared Office model defaults", () => {
  function configured(options = {}) {
    const f = fixture(options);
    let head = false;
    const store = new CodexOfficeStore(f.row.workspace, {});
    store.configureModelDefaults(() => head);
    store.data.sessions.push(f.row);
    Object.assign(f.runtime.store, {
      providerModelSettings: store.providerModelSettings.bind(store),
      save: store.save.bind(store),
    });
    const leadership = { model: "carbon", effort: "high" };
    const others = { model: "neon", effort: "xhigh" };
    const choices = () => f.runtime.settingsChoices(f.row.id, true);
    const update = (input: object) => f.runtime.settingsUpdate(f.row.id, input, f.guard, true);
    const setup = async () => store.modelDefaults("antigravity", (await choices()).models, { leadership, others });
    return { ...f, store, leadership, others, choices, update, setup, promote: () => { head = true; } };
  }

  it("applies promotion at the next prompt without writing inherited pairs to the user", async () => {
    const f = configured();
    const groups = await f.setup();
    expect(groups.models.map((model: { id: string }) => model.id)).toEqual(["neon", "carbon"]);
    await f.update({ accessMode: "default", queueMode: "queue" });
    expect(await f.choices()).toMatchObject({ modelOverride: false, current: f.others, defaults: f.others });
    await f.run();
    expect((await f.choices()).effective).toMatchObject(f.others);
    f.promote();
    expect(await f.choices()).toMatchObject({ modelOverride: false, current: f.leadership, effective: f.others });
    await f.run();
    expect((await f.choices()).effective).toMatchObject(f.leadership);
    expect(f.row.antigravityModel).toBeUndefined();
    expect(f.row.antigravityEffort).toBeUndefined();
  });

  it("uses the saved model's native default, preserves pins on restart and resets only the AGY pair", async () => {
    const f = configured();
    await f.setup();
    const codex = { ...f.row.settings };
    await f.run();
    await f.update({ model: "neon", accessMode: "auto", queueMode: "queue" });
    expect(f.row.antigravityEffort).toBeUndefined();
    await f.run();
    expect(await f.choices()).toMatchObject({ modelOverride: true, current: { effort: "high" }, effective: { effort: "high" } });
    await f.update({ effort: "xhigh" });
    f.promote();
    await f.run();
    expect(await f.choices()).toMatchObject({ modelOverride: true, effective: f.others, defaults: f.leadership });
    const reload = () => {
      const store = new CodexOfficeStore(f.row.workspace, {});
      store.configureModelDefaults(() => true);
      return store;
    };
    const saved = reload();
    expect(saved.providerModelSettings("antigravity", saved.get(f.row.id))).toMatchObject({ current: f.others, defaults: f.leadership, modelOverride: true });
    await expect(f.update({ resetModelDefaults: true, effort: "high" })).rejects.toThrow("Reset");
    await f.update({ resetModelDefaults: true });
    const row = reload().get(f.row.id);
    expect(row).toMatchObject({ settings: codex, antigravityAccessMode: "auto", antigravityQueueMode: "queue" });
    expect(row.antigravityModel).toBeUndefined();
    expect(row.antigravityEffort).toBeUndefined();
    expect(await f.choices()).toMatchObject({ modelOverride: false, current: f.leadership, effective: f.others });
    await f.run();
    expect((await f.choices()).effective).toMatchObject(f.leadership);
  });

  it("pins an effort edit to the inherited model and keeps a model without effort options", async () => {
    const f = configured();
    await f.setup();
    await f.update({ effort: "high" });
    f.promote();
    expect(await f.choices()).toMatchObject({ modelOverride: true, current: { model: "neon", effort: "high" } });
    await f.update({ model: "orchestrator" });
    await f.run();
    expect(await f.choices()).toMatchObject({ current: { model: "orchestrator", effort: null }, effective: { model: "orchestrator", effort: null } });
  });

  it("blocks prompts when the selected group effort is not confirmed", async () => {
    const f = configured({ wrong: true });
    await f.setup();
    await expect(f.run()).rejects.toThrow("did not confirm");
    expect(f.paramsByCall.some(call => call.method === "session/prompt")).toBe(false);
  });

  it("persists antigravity autoCompactOverride in store, rejects malformed values without mutation, and leaves codex/deepseek untouched", async () => {
    const f = configured();
    const models = (await f.choices()).models;
    const initial = await f.store.modelDefaults("antigravity", models);
    expect(initial.autoCompactOverride).toBeNull();
    expect(f.store.antigravityAutoCompactOverride()).toBeNull();

    const updated = await f.store.modelDefaults("antigravity", models, {
      leadership: f.leadership,
      others: f.others,
      autoCompactOverride: "200k",
    });
    expect(updated.autoCompactOverride).toBe("200K");
    expect(f.store.antigravityAutoCompactOverride()).toBe("200K");

    // Reload from office.json on disk to verify persistence.
    const reloaded = new CodexOfficeStore(f.row.workspace, {});
    reloaded.configureModelDefaults(() => false);
    expect(reloaded.antigravityAutoCompactOverride()).toBe("200K");
    expect((await reloaded.modelDefaults("antigravity", models)).autoCompactOverride).toBe("200K");

    // Malformed value rejects without mutating saved defaults.
    await expect(f.store.modelDefaults("antigravity", models, {
      leadership: f.leadership,
      others: f.others,
      autoCompactOverride: "101%",
    })).rejects.toThrow(/Auto-compact threshold/);
    expect(f.store.antigravityAutoCompactOverride()).toBe("200K");

    // Omitting autoCompactOverride preserves saved override; empty/null clears it.
    const preserved = await f.store.modelDefaults("antigravity", models, {
      leadership: f.leadership,
      others: f.others,
    });
    expect(preserved.autoCompactOverride).toBe("200K");

    const cleared = await f.store.modelDefaults("antigravity", models, {
      leadership: f.leadership,
      others: f.others,
      autoCompactOverride: "",
    });
    expect(cleared.autoCompactOverride).toBeNull();
    expect(f.store.antigravityAutoCompactOverride()).toBeNull();

    // Codex and DeepSeek defaults do not expose autoCompactOverride.
    const deepseekDefaults = await f.store.modelDefaults("deepseek", [
      { id: "deepseek-v4-flash[1m]", name: "DeepSeek", efforts: ["high", "max"] },
    ]);
    expect(deepseekDefaults).not.toHaveProperty("autoCompactOverride");
  });

  it("passes autoCompactOverride to workspace wires, recycles idle wires immediately, and defers busy wires until all sessions are idle", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agy-autocompact-rt-"));
    dirs.push(dir);
    const store = new CodexOfficeStore(dir, {});
    store.configureModelDefaults(() => false);
    const rowA = { id: "agent-a", name: "Agent A", workspace: dir, settings: { accessMode: ":workspace" }, runtimeProvider: "antigravity" };
    const rowB = { id: "agent-b", name: "Agent B", workspace: dir, settings: { accessMode: ":workspace" }, runtimeProvider: "antigravity" };
    store.data.sessions.push(rowA, rowB);

    const createdClients: Array<{
      id: number;
      options: { autoCompactOverride?: string | null } | undefined;
      closed: boolean;
      failure: Error | null;
      pending: Map<number, unknown>;
      hasPrompt: (sessionId: string) => boolean;
      releasePrompt: (sessionId: string) => void;
    }> = [];
    let nextWireId = 0;
    let nextNativeId = 0;
    const wireConfig = () => ({
      configOptions: [
        select("model", "gemini-4-neon", ["gemini-4-neon"]),
        select("thought_level", "medium", ["medium", "high"]),
        select("mode", "auto", ["default", "auto"]),
      ],
    });

    const createClient = (_cmd: string, _onMessage: unknown, onClose: (client: unknown) => void, options?: { autoCompactOverride?: string | null }) => {
      const wireId = ++nextWireId;
      const pendingPrompts = new Map<string, () => void>();
      const client = {
        id: wireId,
        options,
        closed: false,
        failure: null as Error | null,
        pending: new Map<number, unknown>(),
        hasPrompt(sessionId: string) { return pendingPrompts.has(sessionId); },
        releasePrompt(sessionId: string) {
          const resolve = pendingPrompts.get(sessionId);
          if (!resolve) throw new Error(`No pending prompt for ${sessionId}`);
          pendingPrompts.delete(sessionId);
          resolve();
        },
        call(method: string, params: { sessionId?: string }) {
          if (method === "initialize") {
            return Promise.resolve({
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
            });
          }
          if (method === "session/new") {
            return Promise.resolve({ sessionId: `native-${++nextNativeId}`, ...wireConfig() });
          }
          if (method === "session/resume") {
            return Promise.resolve({ sessionId: params.sessionId, ...wireConfig() });
          }
          if (method === "session/set_config_option") {
            return Promise.resolve(wireConfig());
          }
          if (method === "session/prompt") {
            const callId = Math.random();
            client.pending.set(callId, true);
            return new Promise(resolve => {
              pendingPrompts.set(params.sessionId!, () => {
                client.pending.delete(callId);
                resolve({ stopReason: "end_turn" });
              });
            });
          }
          return Promise.resolve({});
        },
        notify() {},
        answer() {},
        async close() {
          if (client.closed) return;
          client.closed = true;
          client.failure = new Error("closed");
          onClose(client);
        },
      };
      createdClients.push(client);
      return client;
    };

    const runtime = new AntigravitySessionRuntime({
      command: process.execPath,
      directory: dir,
      store,
      publish: () => {},
      mcpForSession: () => ({ server: { name: "office_tasks", command: "node", args: [], env: [] }, close: () => {} }),
      replyContext: { prepare: () => {}, record: () => {} },
      taskScope: () => ({}),
      createClient,
    });
    runtime.available = () => true;
    runtime.started = true;
    runtime.agentCapabilities = { sessionCapabilities: { resume: {}, close: {} } };

    // 1. First turn on Agent A creates wire 1 with default override (null).
    const t1 = runtime.prompt(rowA.id, "Turn 1", "req-1", {});
    expect(t1.status).toBe("submitted");
    await vi.waitFor(() => expect(createdClients).toHaveLength(1));
    expect(createdClients[0].options).toEqual({ autoCompactOverride: null });
    await vi.waitFor(() => expect(createdClients[0].hasPrompt("native-1")).toBe(true));
    createdClients[0].releasePrompt("native-1");
    await vi.waitFor(() => expect(runtime.data(rowA).turn).toBeNull());

    // 2. Wire 1 is now idle -> updating autoCompactOverride recycles it immediately.
    store.data.antigravityDefaults.autoCompactOverride = "200K";
    const idleResult = await runtime.applyAutoCompactOverride("200K");
    expect(idleResult.recycled).toHaveLength(1);
    expect(idleResult.deferred).toHaveLength(0);
    expect(createdClients[0].closed).toBe(true);

    // 3. Next turns on Agent A and Agent B share wire 2 created with "200K".
    runtime.prompt(rowA.id, "Turn 2A", "req-2a", {});
    runtime.prompt(rowB.id, "Turn 2B", "req-2b", {});
    await vi.waitFor(() => expect(createdClients).toHaveLength(2));
    expect(createdClients[1].options).toEqual({ autoCompactOverride: "200K" });
    await vi.waitFor(() => expect(createdClients[1].hasPrompt("native-1") && createdClients[1].hasPrompt("native-2")).toBe(true));

    // 4. Updating autoCompactOverride while wire 2 is busy defers recycling (neither turn interrupted).
    store.data.antigravityDefaults.autoCompactOverride = "30%";
    const busyResult = await runtime.applyAutoCompactOverride("30%");
    expect(busyResult.recycled).toHaveLength(0);
    expect(busyResult.deferred).toHaveLength(1);
    expect(createdClients[1].closed).toBe(false);

    // 5. Finishing Agent A while Agent B is still active keeps wire 2 alive.
    createdClients[1].releasePrompt("native-1");
    await vi.waitFor(() => expect(runtime.data(rowA).turn).toBeNull());
    expect(createdClients[1].closed).toBe(false);
    expect(runtime.data(rowB).turn).not.toBeNull();

    // 6. Finishing Agent B makes the wire idle -> wire 2 recycles automatically.
    createdClients[1].releasePrompt("native-2");
    await vi.waitFor(() => expect(runtime.data(rowB).turn).toBeNull());
    await vi.waitFor(() => expect(createdClients[1].closed).toBe(true));

    // 7. Next turn on Agent A spawns wire 3 with "30%" and resumes native-1.
    runtime.prompt(rowA.id, "Turn 3A", "req-3a", {});
    await vi.waitFor(() => expect(createdClients).toHaveLength(3));
    expect(createdClients[2].options).toEqual({ autoCompactOverride: "30%" });
    await vi.waitFor(() => expect(createdClients[2].hasPrompt("native-1")).toBe(true));
    createdClients[2].releasePrompt("native-1");
    await vi.waitFor(() => expect(runtime.data(rowA).turn).toBeNull());

    // 8. Pending approval or question on an otherwise idle session still defers recycle.
    runtime.data(rowA).approvals.set("req-approval", { id: 1, options: [], ui: {} });
    store.data.antigravityDefaults.autoCompactOverride = "250000";
    const approvalResult = await runtime.applyAutoCompactOverride("250000");
    expect(approvalResult.recycled).toHaveLength(0);
    expect(approvalResult.deferred).toHaveLength(1);
    expect(createdClients[2].closed).toBe(false);
    runtime.data(rowA).approvals.clear();

    runtime.data(rowA).questions.set("req-q", { id: 2, fields: [], ui: {} });
    const questionResult = await runtime.applyAutoCompactOverride("250000");
    expect(questionResult.recycled).toHaveLength(0);
    expect(questionResult.deferred).toHaveLength(1);
    expect(createdClients[2].closed).toBe(false);
    runtime.data(rowA).questions.clear();

    const nowIdle = await runtime.applyAutoCompactOverride("250000");
    expect(nowIdle.recycled).toHaveLength(1);
    expect(createdClients[2].closed).toBe(true);

    await runtime.close();
  });
});
