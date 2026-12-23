import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { OfficeSessionRuntime } = require("../../server/office-session-runtime");
const { bulkBackend } = require("../../server/office-bulk-backend");

async function setup() {
  const rows = ["lead", "worker"].map(id => ({ id, name: id, settings: { queueMode: "steer" }, routeRevision: "0" }));
  const store = {
    data: { sessions: rows, runtimeSelection: { enabled: ["codex", "deepseek"] } },
    list: () => rows, get: (id: string) => rows.find(r => r.id === id), save: vi.fn(),
    nativeQueueOutstanding: vi.fn(() => false), pendingQuestions: () => [],
  };
  const voice = { active: { threadId: "" } }, states = new Map();
  const state = { approvalCount: 0, activeTurnId: "" };
  const settingsUpdate = vi.fn((_id: string, _settings: object, guard: () => void) => guard());
  const runtime = new OfficeSessionRuntime(store, "codex", (id: string) => ({
    id, ready: () => true, start() {}, state: () => state, settingsUpdate,
  }));
  await runtime.start();
  const provider = "deepseek";
  const target = { provider, targetRevision: runtime.settingsTarget(provider).revision };
  const choices = vi.fn(async ({ threadId }: { threadId: string }) => ({
    ready: true, modelAvailable: true, current: { model: "override" },
    models: [{ id: "pro", efforts: ["high"] }, { id: "flash", efforts: [] }],
    defaults: threadId === "lead" ? { model: "pro", effort: "high" } : { model: "flash" },
  }));
  const bulk = bulkBackend({
    runtime, store, controls: { states }, voice, delivery: { pending: () => [], hasNativeInput: () => false }, choices,
    update: (params: object, guard: () => void) => runtime.updateSettings(params, runtime.settingsTarget(provider), guard),
  });
  const apply = (item: object) => bulk.apply({ ...target, ...item });
  return { runtime, store, rows, voice, states, state, settingsUpdate, choices, apply, plan: bulk.preview(target) };
}

it("reads role defaults per chat, sends only model settings and ignores repeats", async () => {
  const { apply, plan, choices, settingsUpdate, rows } = await setup();
  for (const item of plan) expect(await apply(item)).toEqual({ status: "switched" });
  for (const item of plan) expect(await apply(item)).toEqual({ status: "already" });
  expect(choices).toHaveBeenCalledTimes(2);
  expect(settingsUpdate.mock.calls.map(([id, settings]) => [id, settings])).toEqual([
    ["lead", { model: "pro", effort: "high" }], ["worker", { model: "flash" }],
  ]);
  expect(rows.every(row => row.settings.queueMode === "steer")).toBe(true);
});

it("leaves native queue entries on the original backend", async () => {
  const { apply, store, plan, choices, settingsUpdate } = await setup();
  store.nativeQueueOutstanding.mockReturnValue(true);
  expect(await apply(plan[0])).toEqual({ status: "skipped", reason: "Queued input" });
  expect(choices).not.toHaveBeenCalled();
  expect(settingsUpdate).not.toHaveBeenCalled();
});

it("keeps approvals, turns, voice, edits and inflight handoffs intact", async () => {
  const { apply, plan, choices, runtime, states, voice, state, settingsUpdate } = await setup();
  const check = async () => expect(await apply(plan[0])).toMatchObject({ status: "skipped", reason: expect.any(String) });
  state.approvalCount = 1;
  expect(await apply(plan[0])).toEqual({ status: "skipped", reason: "Approval or reply pending" });
  state.approvalCount = 0;
  state.activeTurnId = "turn";
  await check();
  state.activeTurnId = "";
  voice.active.threadId = "lead";
  await check();
  voice.active.threadId = "";
  states.set("lead", { editUncertain: true });
  await check();
  states.clear();
  runtime.editing.add("lead");
  await check();
  runtime.editing.clear();
  runtime.inflight.set("lead", { requestId: "pending" });
  await check();
  expect(runtime.inflight.get("lead")).toEqual({ requestId: "pending" });
  expect(choices).not.toHaveBeenCalled();
  expect(settingsUpdate).not.toHaveBeenCalled();
});

it("rechecks routes and safety after reading choices", async () => {
  const { apply, plan, choices, rows, voice, settingsUpdate } = await setup();
  const read = choices.getMockImplementation()!;
  choices.mockImplementationOnce(params => { rows[0].routeRevision = "changed"; return read(params); });
  await expect(apply(plan[0])).rejects.toThrow("Route changed");
  choices.mockImplementationOnce(params => { voice.active.threadId = "worker"; return read(params); });
  expect(await apply(plan[1])).toEqual({ status: "skipped", reason: "Voice call active" });
  expect(settingsUpdate).not.toHaveBeenCalled();
});
