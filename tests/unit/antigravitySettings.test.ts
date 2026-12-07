// @vitest-environment node
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const { AntigravitySessionRuntime } = createRequire(import.meta.url)("../../server/antigravity-session-runtime");
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true })));
const choices = { neon: ["high", "xhigh"], carbon: ["high"], orchestrator: [] };
type Model = keyof typeof choices;
const select = (id: string, currentValue: string, entries: string[]) => ({
  id, type: "select", currentValue, options: entries.map(value => ({ value, name: value === "xhigh" ? "Extra" : value })),
});
function config(model: Model, effort = "high") {
  return { configOptions: [select("model", model, Object.keys(choices)),
    ...(choices[model].length ? [select("thought_level", effort, choices[model])] : []),
    select("mode", "Default", ["Default"])] };
}
function fixture({ wrong, stale, missing, hold }: { wrong?: boolean; stale?: boolean; missing?: boolean; hold?: boolean } = {}) {
  const workspace = mkdtempSync(path.join(tmpdir(), "t382-contract-")); dirs.push(workspace);
  const row = { id: "office", workspace, settings: { model: "codex", effort: "medium", accessMode: ":workspace" },
    antigravityModel: undefined as string | undefined, antigravityEffort: undefined as string | undefined };
  const save = vi.fn(), publish = vi.fn();
  let current = true;
  let started!: () => void, resume!: () => void;
  const promptStarted = new Promise<void>(resolve => { started = resolve; });
  const rest = new Promise<void>(resolve => { resume = resolve; });
  const paramsByCall: { method: string; sessionId?: string; configId?: string; value?: string }[] = [];
  const call = vi.fn(async (method: string, params: { sessionId?: string; configId?: string; value?: string; mcpServers?: unknown[] }) => {
    paramsByCall.push({ method, sessionId: params.sessionId, configId: params.configId, value: params.value });
    if (method === "session/new") return { sessionId: params.mcpServers?.length ? "user" : "probe", ...config("neon") };
    if (method === "session/close") return {};
    if (method === "session/set_config_option" && params.configId === "model") {
      if (stale && params.sessionId === "user") current = false;
      const result = config(params.value as Model);
      if (missing && params.sessionId === "user") result.configOptions = result.configOptions.filter(x => x.id !== "thought_level");
      return result;
    }
    if (method === "session/set_config_option" && params.configId === "thought_level") return config("neon", wrong ? "high" : params.value);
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
    current: { model: "neon", effort: "xhigh" }, effective: { model: null, effort: null }, nativeMode: null, accessAvailable: false,
  });
  expect(f.runtime.sessions.size).toBe(0);
  expect(f.paramsByCall).toHaveLength(discovery);
  await f.run();
  expect(f.paramsByCall.slice(discovery).map(x => [x.method, x.configId, x.value])).toEqual([
    ["session/new", undefined, undefined], ["session/set_config_option", "model", "neon"],
    ["session/set_config_option", "thought_level", "xhigh"], ["session/prompt", undefined, undefined],
  ]);
  expect(await f.runtime.settingsChoices(f.row.id, true)).toMatchObject({ effective: { model: "neon", effort: "xhigh" }, nativeMode: "Default" });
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
  expect(f.paramsByCall).toHaveLength(before);
  const settings = () => f.runtime.settingsChoices(f.row.id, true);
  expect(await settings()).toMatchObject({ current: { effort: "high" }, effective: { effort: "xhigh" } });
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
