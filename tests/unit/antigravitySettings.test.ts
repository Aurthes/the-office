// @vitest-environment node
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { AntigravitySessionRuntime } = createRequire(import.meta.url)("../../server/antigravity-session-runtime");
const { ceo: CEO_ID } = createRequire(import.meta.url)("../../src/lib/office/identities.json");
const dirs: string[] = [];
const originalWorkerEffortEnv = process.env.OFFICE_AGY_WORKER_DEFAULT_EFFORT;
afterEach(() => {
  dirs.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true }));
  if (originalWorkerEffortEnv === undefined) delete process.env.OFFICE_AGY_WORKER_DEFAULT_EFFORT;
  else process.env.OFFICE_AGY_WORKER_DEFAULT_EFFORT = originalWorkerEffortEnv;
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
  expect(await f.runtime.settingsChoices(f.row.id, true)).toMatchObject({ current: { model: "carbon", effort: null }, effective: { model: "neon", effort: "xhigh" } });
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

describe("role-based default thinking effort tiering", () => {
  function tieredFixture({
    id = "worker-1",
    company = { title: "Worker", canRecruit: false, directReports: [] } as Record<string, unknown> | null,
    thoughtChoices = [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra High" },
    ] as { value: string; name: string }[],
    initialModel = "neon",
    initialEffort = "high",
    models = {
      neon: thoughtChoices,
      carbon: [{ value: "high", name: "High" }],
      orchestrator: [] as { value: string; name: string }[],
    } as Record<string, { value: string; name: string }[]>,
    rejectDefaultEffort = false,
  } = {}) {
    const workspace = mkdtempSync(path.join(tmpdir(), "r2a-effort-"));
    dirs.push(workspace);
    const row = {
      id,
      workspace,
      settings: { model: "codex", effort: "high", accessMode: ":workspace" },
      antigravityModel: undefined as string | undefined,
      antigravityEffort: undefined as string | undefined,
      antigravityAccessMode: undefined as string | undefined,
    };
    const save = vi.fn();
    const publish = vi.fn();
    const paramsByCall: { method: string; sessionId?: string; configId?: string; value?: string }[] = [];
    let activeModel = initialModel;
    let activeEffort = initialEffort;
    let activeMode = "default";
    const buildConfig = (modelName: string, effortVal: string, modeVal: string) => {
      const opts = (models as Record<string, { value: string; name: string }[]>)[modelName] || [];
      return {
        configOptions: [
          { id: "model", type: "select", currentValue: modelName, options: Object.keys(models).map(v => ({ value: v, name: v })) },
          ...(opts.length ? [{ id: "thought_level", type: "select", currentValue: effortVal, options: opts }] : []),
          { id: "mode", type: "select", currentValue: modeVal, options: ["default", "auto"].map(v => ({ value: v, name: v })) },
        ],
      };
    };
    const call = vi.fn(async (method: string, params: { sessionId?: string; configId?: string; value?: string; mcpServers?: unknown[] }) => {
      paramsByCall.push({ method, sessionId: params.sessionId, configId: params.configId, value: params.value });
      if (method === "session/new") return { sessionId: params.mcpServers?.length ? "user" : "probe", ...buildConfig(activeModel, activeEffort, activeMode) };
      if (method === "session/close") return {};
      if (method === "session/set_config_option" && params.configId === "model") {
        const nextModel = params.value || activeModel;
        const nextOpts = (models as Record<string, { value: string; name: string }[]>)[nextModel] || [];
        const nextEff = nextOpts.some(o => o.value === "high") ? "high" : (nextOpts[0]?.value || "");
        if (params.sessionId === "user") { activeModel = nextModel; activeEffort = nextEff; }
        return buildConfig(nextModel, nextEff, activeMode);
      }
      if (method === "session/set_config_option" && params.configId === "thought_level") {
        if (rejectDefaultEffort && params.sessionId === "user") throw new Error("thought_level unsupported");
        if (params.sessionId === "user" && params.value) activeEffort = params.value;
        return buildConfig(activeModel, activeEffort, activeMode);
      }
      if (method === "session/set_config_option" && params.configId === "mode") {
        if (params.sessionId === "user" && params.value) activeMode = params.value;
        return buildConfig(activeModel, activeEffort, activeMode);
      }
      if (method === "session/prompt") return { stopReason: "end_turn" };
      throw new Error("unexpected " + method);
    });
    const wire = { call };
    const capabilities = { sessionCapabilities: { close: true } };
    const runtime = new AntigravitySessionRuntime({
      directory: workspace,
      store: {
        get: () => row,
        save,
        contextPacket: () => ({}),
        companyContext: company === null ? undefined : () => company,
      },
      replyContext: { record: () => {} },
      taskScope: () => ({}),
      publish,
      mcpForSession: () => ({ server: { name: "fixture" } }),
    });
    Object.assign(runtime, { wire, agentCapabilities: capabilities, ready: () => true, client: async () => ({ client: wire, capabilities }) });
    const run = (requestId = "dispatch-1") => runtime.enqueue(row.id, "hello", requestId, null, [], () => {});
    return { runtime, row, save, paramsByCall, run };
  }

  it("defaults unset non-leadership Workers to medium effort when antigravityModel is null without mutating row on disk", async () => {
    delete process.env.OFFICE_AGY_WORKER_DEFAULT_EFFORT;
    const f = tieredFixture({ company: { title: "Worker", canRecruit: false, directReports: [] } });
    expect(f.row.antigravityModel).toBeUndefined();
    expect(f.row.antigravityEffort).toBeUndefined();

    await f.run("turn-1");
    const userCalls = f.paramsByCall.filter(c => c.sessionId === "user" || c.method === "session/new");
    expect(userCalls.map(c => [c.method, c.configId, c.value])).toEqual([
      ["session/new", undefined, undefined],
      ["session/set_config_option", "thought_level", "medium"],
      ["session/set_config_option", "mode", "auto"],
      ["session/prompt", undefined, undefined],
    ]);
    // Disk row is NEVER mutated; store.save is not called.
    expect(f.row.antigravityEffort).toBeUndefined();
    expect(f.row.antigravityModel).toBeUndefined();
    expect(f.save).not.toHaveBeenCalled();

    // settingsChoices().effective reflects applied medium effort cleanly.
    const choices = await f.runtime.settingsChoices(f.row.id, true);
    expect(choices.current.effort).toBeNull();
    expect(choices.effective.effort).toBe("medium");
    expect(choices.defaults.effort).toBe("medium");

    // Second turn reuses already-applied medium effort without another thought_level RPC.
    const beforeTurn2 = f.paramsByCall.length;
    await f.run("turn-2");
    expect(f.paramsByCall.slice(beforeTurn2).some(c => c.configId === "thought_level")).toBe(false);
  });

  it("matches thought_level choices case-insensitively by id or display name for specialty Workers", async () => {
    delete process.env.OFFICE_AGY_WORKER_DEFAULT_EFFORT;
    const f = tieredFixture({
      company: { title: "Dev", canRecruit: false, directReports: [] },
      thoughtChoices: [
        { value: "THOUGHT_MED", name: "Medium" },
        { value: "THOUGHT_HIGH", name: "High" },
      ],
      initialEffort: "THOUGHT_HIGH",
    });
    await f.run();
    expect(f.paramsByCall).toContainEqual({ method: "session/set_config_option", sessionId: "user", configId: "thought_level", value: "THOUGHT_MED" });
    expect((await f.runtime.settingsChoices(f.row.id, true)).effective.effort).toBe("THOUGHT_MED");
  });

  it.each([
    ["Head title", "head-1", { title: "Head", canRecruit: true, directReports: [] }],
    ["CEO title", "ceo-row", { title: "CEO", canRecruit: false, directReports: [] }],
    ["CEO identity", CEO_ID, { title: "Worker", canRecruit: false, directReports: [] }],
    ["Lead with directReports", "lead-1", { title: "Lead", canRecruit: false, directReports: [{ id: "w1" }] }],
    ["Unavailable org", "worker-2", { unavailable: true }],
  ])("preserves native high default for leadership (%s)", async (_label, id, company) => {
    delete process.env.OFFICE_AGY_WORKER_DEFAULT_EFFORT;
    const f = tieredFixture({ id, company });
    await f.run();
    expect(f.paramsByCall.some(c => c.configId === "thought_level")).toBe(false);
    const choices = await f.runtime.settingsChoices(f.row.id, true);
    expect(choices.effective.effort).toBe("high");
    expect(choices.defaults.effort).toBeNull();
  });

  it("never overrides or mutates an explicit user-configured antigravityEffort on a Worker", async () => {
    delete process.env.OFFICE_AGY_WORKER_DEFAULT_EFFORT;
    const f = tieredFixture({ company: { title: "Worker", canRecruit: false, directReports: [] } });
    await f.runtime.settingsUpdate(f.row.id, { model: "neon", effort: "xhigh" }, () => {}, false);
    expect(f.row.antigravityEffort).toBe("xhigh");
    await f.run();
    expect(f.paramsByCall).toContainEqual({ method: "session/set_config_option", sessionId: "user", configId: "thought_level", value: "xhigh" });
    expect(f.row.antigravityEffort).toBe("xhigh");
    expect((await f.runtime.settingsChoices(f.row.id, true)).effective.effort).toBe("xhigh");
  });

  it("honors OFFICE_AGY_WORKER_DEFAULT_EFFORT custom values and disable keywords (none/off/default)", async () => {
    process.env.OFFICE_AGY_WORKER_DEFAULT_EFFORT = "LOW";
    const fLow = tieredFixture({ company: { title: "Worker", canRecruit: false, directReports: [] } });
    await fLow.run();
    expect(fLow.paramsByCall).toContainEqual({ method: "session/set_config_option", sessionId: "user", configId: "thought_level", value: "low" });
    expect((await fLow.runtime.settingsChoices(fLow.row.id, true)).effective.effort).toBe("low");

    for (const disabled of ["none", "off", "default", "OFF"]) {
      process.env.OFFICE_AGY_WORKER_DEFAULT_EFFORT = disabled;
      const fDisabled = tieredFixture({ company: { title: "Worker", canRecruit: false, directReports: [] } });
      await fDisabled.run();
      expect(fDisabled.paramsByCall.some(c => c.configId === "thought_level")).toBe(false);
      expect((await fDisabled.runtime.settingsChoices(fDisabled.row.id, true)).effective.effort).toBe("high");
    }
  });

  it("falls back cleanly without failing prepareTurn when the active model lacks a matching medium choice or rejects default effort", async () => {
    delete process.env.OFFICE_AGY_WORKER_DEFAULT_EFFORT;
    // Model with only ["high"]
    const fCarbon = tieredFixture({ initialModel: "carbon", initialEffort: "high" });
    await expect(fCarbon.run()).resolves.toBeDefined();
    expect(fCarbon.paramsByCall.some(c => c.configId === "thought_level")).toBe(false);
    expect((await fCarbon.runtime.settingsChoices(fCarbon.row.id, true)).effective.effort).toBe("high");

    // Model with no thought_level choices at all
    const fOrch = tieredFixture({ initialModel: "orchestrator", initialEffort: "" });
    await expect(fOrch.run()).resolves.toBeDefined();
    expect(fOrch.paramsByCall.some(c => c.configId === "thought_level")).toBe(false);

    // Switching from neon (has medium) to carbon (no medium) evaluates carbon's choices after model switch
    const fSwitch = tieredFixture({ initialModel: "neon", initialEffort: "high" });
    await fSwitch.runtime.settingsUpdate(fSwitch.row.id, { model: "carbon" }, () => {}, false);
    await expect(fSwitch.run()).resolves.toBeDefined();
    expect(fSwitch.paramsByCall.filter(c => c.sessionId === "user" && c.configId === "thought_level")).toEqual([]);

    // Non-disconnect rejection when applying automatic default falls back without blocking the prompt
    const fReject = tieredFixture({ rejectDefaultEffort: true });
    await expect(fReject.run()).resolves.toBeDefined();
    expect(fReject.paramsByCall.some(c => c.method === "session/prompt")).toBe(true);
    expect((await fReject.runtime.settingsChoices(fReject.row.id, true)).effective.effort).toBe("high");
  });
});
