// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { OfficeRuntimeSwitch, type RuntimeEntry } from "@/features/office/components/OfficeRuntimeSwitch";
import { SettingsPanel } from "@/features/office/components/panels/SettingsPanel";
import type { SessionClient } from "@/features/office/components/SessionControls";

afterEach(cleanup);
const entries: RuntimeEntry[] = [
  { id: "codex", ready: true, enabled: true, revision: "c1" },
  { id: "antigravity", ready: true, enabled: true, revision: "a1" },
  { id: "deepseek", ready: true, enabled: true, revision: "d1" },
];
const state = (providers = entries) => ({ target: { id: "deepseek", ready: true }, providers, draining: [] });
const region = (name: string) => within(screen.getByRole("region", { name }));
const choices = (model = "one") => ({
  models: ["one", "two"].map(id => ({ id, name: id, efforts: ["high"] })),
  leadership: { model, effort: "high" }, others: { model: "one", effort: "high" },
});

it("keeps three writable catalogs isolated across errors, retries and reconnects", async () => {
  let reconnect!: Parameters<NonNullable<SessionClient["onStatus"]>>[0];
  let failed = true;
  let revision = "a1";
  let finish!: (result: unknown) => void;
  const slow = new Promise(resolve => { finish = resolve; });
  const call = vi.fn(async (method: string, input: unknown) => {
    const p = input as { provider: string; leadership?: { model: string }; targetRevision?: string };
    if (method === "office.account") return { loggedIn: true };
    if (method === "office.runtime.status") return state(entries.map(e => e.id === "antigravity" ? { ...e, revision } : e));
    if (p.provider === "antigravity" && failed) throw new Error("Quota offline");
    if (p.targetRevision === "a2") return slow;
    return choices(p.leadership?.model);
  });
  const client: SessionClient = { call, onStatus(fn) { reconnect ??= fn; fn("connected"); return () => {}; } };
  const usage = vi.fn();
  render(createElement(SettingsPanel, {
    officeTitle: "Office", officeTitleLoaded: true, onOfficeTitleChange: () => {}, multiBackendCodexReady: true,
    runtimeProvider: "deepseek", voiceSettings: createElement("span", null, "Voice"),
    runtimeClient: client, gatewayStatus: "connected", onOpenUsage: usage,
  }));
  expect(screen.getByRole("button", { name: "Codex backend updates" })).toBeVisible();
  fireEvent.click(screen.getByRole("tab", { name: "Backends" }));
  expect(await screen.findByText(/Quota offline/)).toBeVisible();
  expect(call).toHaveBeenCalledWith("office.account", { provider: "codex", targetRevision: "c1" });
  for (const [label, provider, targetRevision] of [["Codex", "codex", "c1"], ["Claude Code · DeepSeek", "deepseek", "d1"], ["Antigravity", "antigravity", "a1"]]) {
    const card = region(label);
    fireEvent.click(card.getByText("Open AI Center"));
    expect(usage).toHaveBeenLastCalledWith(provider);
    if (provider === "antigravity") {
      failed = false;
      fireEvent.click(card.getByRole("button", { name: "Retry" }));
    }
    const models = await card.findAllByLabelText("Model");
    expect(models[0]).toHaveValue("one");
    fireEvent.change(models[0], { target: { value: "two" } });
    fireEvent.click(card.getByRole("button", { name: "Save" }));
    expect(await card.findByText("Saved for next turn")).toBeVisible();
    expect(call).toHaveBeenCalledWith("office.modelDefaults.get", { provider, targetRevision });
    expect(call).toHaveBeenCalledWith("office.modelDefaults.update", expect.objectContaining({
      provider, targetRevision, leadership: expect.objectContaining({ model: "two" }), others: expect.objectContaining({ model: "one" }),
    }));
  }
  revision = "a2";
  await act(async () => reconnect("connected"));
  expect(call).toHaveBeenCalledWith("office.modelDefaults.get", { provider: "antigravity", targetRevision: "a2" });
  revision = "a3";
  await act(async () => reconnect("connected"));
  await act(async () => finish(choices("two")));
  expect(region("Antigravity").getAllByLabelText("Model")[0]).toHaveValue("one");
  expect(screen.getAllByRole("button", { name: "Save" })).toHaveLength(3);
});

it("configures enable, retry, default and drain without disabling the last ready provider", async () => {
  let providers = entries.map(e => ({ ...e, enabled: e.id !== "antigravity", ready: e.id === "deepseek" }));
  const call = vi.fn(async (method: string, input: unknown) => {
    const p = input as { provider: string; enabled?: boolean; retry?: boolean; makeDefault?: boolean };
    if (method === "office.runtime.configure") providers = providers.map(e => e.id !== p.provider ? e : {
      ...e, enabled: p.enabled ?? e.enabled, ready: p.retry || p.enabled || (p.enabled === undefined && e.ready),
    });
    return { ...state(providers.map(e => e.enabled && !e.ready ? { ...e, error: "Offline" } : e)),
      target: { id: p.makeDefault ? p.provider : "deepseek", ready: true }, draining: p.enabled === false ? [{ id: p.provider }] : [] };
  });
  render(createElement(OfficeRuntimeSwitch, { client: { call }, disabled: false }));
  await screen.findByText("Offline");
  expect(region("Claude Code · DeepSeek").getByText("Disable")).toBeDisabled();
  for (const [label, action, params] of [
    ["Antigravity", "Enable", { provider: "antigravity", enabled: true }],
    ["Codex", "Retry", { provider: "codex", retry: true }],
    ["Codex", "Make default", { provider: "codex", makeDefault: true }],
    ["Antigravity", "Disable", { provider: "antigravity", enabled: false }],
  ] as const) {
    await act(async () => { fireEvent.click(region(label).getByText(action)); });
    expect(call).toHaveBeenLastCalledWith("office.runtime.configure", params);
    if (action === "Make default") expect(region(label).getByText(/Default for new sessions/)).toBeVisible();
  }
  expect(region("Antigravity").getByText("Pending Close")).toBeVisible();
});

it("ignores pre-reconnect reads and late configure replies after a newer runtime event", async () => {
  let receive!: Parameters<NonNullable<SessionClient["onEvent"]>>[0];
  let reconnect!: Parameters<NonNullable<SessionClient["onStatus"]>>[0];
  let start!: (value: unknown) => void, configure!: (value: unknown) => void;
  const client: SessionClient = {
    call: vi.fn().mockImplementationOnce(() => new Promise(resolve => { start = resolve; }))
      .mockResolvedValueOnce(state()).mockImplementationOnce(() => new Promise(resolve => { configure = resolve; })),
    onEvent(fn) { receive = fn; return () => {}; },
    onStatus(fn) { reconnect = fn; fn("connected"); return () => {}; },
  };
  render(createElement(OfficeRuntimeSwitch, { client, disabled: false }));
  await act(async () => reconnect("connected"));
  await act(async () => start(state(entries.slice(0, 1))));
  fireEvent.click(region("Codex").getByText("Make default"));
  await act(async () => receive({ event: "office.runtime.changed", payload: { ...state(), target: { id: "antigravity", ready: true } } }));
  await act(async () => configure(state()));
  expect(region("Antigravity").getByText(/Default for new sessions/)).toBeVisible();
  expect(region("Claude Code · DeepSeek").getByText("Ready")).toBeVisible();
});
