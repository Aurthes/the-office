import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionSettings } from "../../src/features/office/components/SessionSettings";
const current = { model: "a", effort: "high", accessMode: ":workspace" };
const target = { provider: "codex", ready: true };
const choices = { ...target, current, effective: current, defaults: { model: "a", accessMode: null }, modelAvailable: true, accessAvailable: true, models: [{ id: "a", name: "Native A", efforts: ["medium", "high"], defaultEffort: "medium" }, { id: "b", name: "Native B", efforts: ["high"], defaultEffort: "high" }], accessModes: [{ id: ":workspace", name: "Default permissions", allowed: true }, { id: ":danger-full-access", name: "Full access", allowed: true }, { id: ":read-only", name: "Read only", allowed: false }] };
const summary = (trigger: Element | null) =>
  Array.from(trigger?.querySelectorAll(":scope > span") || [], x => x.textContent);
const modelSummary = () => summary(screen.getByRole("button", { name: "Model settings" }));
const accessSummary = () => summary(screen.getByLabelText("Select access mode").closest("label"));
afterEach(cleanup);
describe("native chat setting selectors", () => {
  it("shows original values and sends model changes once without optimistic rewrites", async () => {
    const call = vi.fn(async () => choices), onBusyChange = vi.fn();
    render(React.createElement(SessionSettings, { client: { call }, threadId: "original", target, disabled: false, active: true, onBusyChange }));
    await act(async () => {});fireEvent.click(screen.getByRole("button", { name: "Model settings" }));
    expect((screen.getByLabelText("Select model") as HTMLSelectElement).value).toBe("a");
    fireEvent.change(screen.getByLabelText("Select model"), { target: { value: "b" } });
    await act(async () => {});
    expect(call).toHaveBeenCalledWith("session.settings.update", { threadId: "original", provider: "codex", targetRevision: undefined, settings: { model: "b" } });
    expect((screen.getByLabelText("Select model") as HTMLSelectElement).value).toBe("a");
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);expect(screen.getByRole("status").textContent).toContain("next turn");
  });
  it("shows the model, effort, and access when applied without repeating status labels", async () => {
    const applied = { ...current, effort: "xhigh", accessMode: ":danger-full-access" };
    const call = vi.fn(async () => ({...choices, current: applied, effective: applied}));
    render(React.createElement(SessionSettings, { client: { call }, threadId: "original", target, disabled: false, active: false }));
    await act(async () => {});
    const modelButton = screen.getByRole("button", { name: "Model settings" });
    expect(modelSummary()).toEqual(["Native A", "xhigh"]);
    expect(modelButton).toHaveAttribute("aria-expanded", "false");
    expect(accessSummary()).toEqual(["Full access"]);
    expect(screen.queryByText("Applied")).not.toBeInTheDocument();
    expect(call).toHaveBeenCalledTimes(1);
  });
  it("keeps saved model, effort, and access separate from pending-turn feedback", async () => {
    const saved = { model: "b", effort: "xhigh", accessMode: ":danger-full-access" };
    const call = vi.fn(async () => ({ ...choices, current: saved, effective: current }));
    render(React.createElement(SessionSettings, { client: { call }, threadId: "original", target, disabled: false, active: true }));
    await act(async () => {});
    expect(modelSummary()).toEqual(["Native B", "xhigh"]);
    expect(accessSummary()).toEqual(["Full access"]);
    expect(screen.getByRole("status")).toHaveTextContent(/^Saved for next turn$/);
    expect(call.mock.calls).toHaveLength(1);
  });
  it("does not invent an effort or append a default-status label to the backend's model", async () => {
    const unset = { model: null, effort: null, accessMode: null };
    const call = vi.fn(async () => ({ ...choices, current: unset, effective: unset }));
    render(React.createElement(SessionSettings, { client: { call }, threadId: "original", target, disabled: false, active: false }));
    await act(async () => {});
    expect(modelSummary()).toEqual(["Native A"]);
    expect(accessSummary()).toEqual(["Permissions"]);
  });
  it("does not enable Full access until confirmed and leaves denied profiles disabled", async () => {
    const call = vi.fn(async () => choices);
    render(React.createElement(SessionSettings, { client: { call }, threadId: "original", target, disabled: false, active: false, onBusyChange: vi.fn() }));
    await act(async () => {});
    expect((screen.getByRole("option", { name: "Read only" }) as HTMLOptionElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Select access mode"), { target: { value: ":danger-full-access" } });
    expect(screen.getByRole("dialog", { name: "Confirm full access" })).toBeTruthy();expect(call).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.change(screen.getByLabelText("Select access mode"), { target: { value: ":danger-full-access" } });
    fireEvent.click(screen.getByRole("button", { name: "Enable full access" }));await act(async () => {});
    expect(call).toHaveBeenCalledWith("session.settings.update", { threadId: "original", provider: "codex", targetRevision: undefined, settings: { accessMode: ":danger-full-access", confirmFullAccess: true } });
  });
  it("hides stale catalogs on target change and disables unsupported access", async () => {
    const agyTarget = { provider: "antigravity", ready: true, revision: 2 };
    const agyChoices = { ...choices, ...agyTarget, modelAvailable: true, accessAvailable: false, accessModes: [],
      current: { model: "gemini-b", effort: null, accessMode: null }, effective: { model: null, effort: null, accessMode: null },
      models: [{ id: "gemini-b", name: "Gemini B", efforts: [], defaultEffort: null }] };
    const call = vi.fn(async (_method: string, params: unknown) => (params as { provider: string }).provider === "codex" ? choices : agyChoices);
    const props = { client: { call }, threadId: "original", disabled: false, active: false, initialPanel: "model" as const };
    const view = render(React.createElement(SessionSettings, { ...props, target }));
    await act(async () => {});
    expect(screen.getByRole("option", { name: "Native A" })).toBeTruthy();
    view.rerender(React.createElement(SessionSettings, { ...props, target: { ...agyTarget, ready: false } }));
    expect(screen.queryByRole("option", { name: "Native A" })).toBeNull();
    expect((screen.getByLabelText("Select model") as HTMLSelectElement).disabled).toBe(true);
    view.rerender(React.createElement(SessionSettings, { ...props, target: agyTarget }));
    await act(async () => {});
    expect(screen.getByRole("option", { name: "Gemini B" })).toBeTruthy();
    expect(screen.getByRole("status")).toHaveTextContent("Select Antigravity permission mode · Saved for next turn");
    expect(modelSummary()).toEqual(["Gemini B"]);
    expect(accessSummary()).toEqual(["Permissions"]);
    expect(screen.queryByLabelText("Reasoning effort")).toBeNull();
    expect((screen.getByLabelText("Select access mode") as HTMLSelectElement).disabled).toBe(true);
    expect(screen.queryByRole("option", { name: "Full access" })).toBeNull();
    view.rerender(React.createElement(SessionSettings, { ...props, target: { ...target, revision: 3 } }));
    await act(async () => {});
    expect(screen.getByRole("option", { name: "Native A" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Gemini B" })).toBeNull();
    expect(modelSummary()).toEqual(["Native A", "high"]);
    expect(accessSummary()).toEqual(["Default permissions"]);
    expect(call.mock.calls).toHaveLength(3);
  });
  it("shows only the target model's native Thinking Level labels", async () => {
    const provider = "antigravity", agyTarget = { provider, ready: true, revision: 7 };
    const requested = { model: "neon", effort: null as string | null, accessMode: null };
    const models = [
      { id: "neon", name: "Gemini Neon", efforts: ["high", "xhigh"], effortNames: { high: "High", xhigh: "Extra" }, defaultEffort: null },
      { id: "carbon", name: "Gemini Carbon", efforts: ["high"], effortNames: { high: "High" }, defaultEffort: null },
      { id: "orch", name: "Orchestrator", efforts: [], effortNames: {}, defaultEffort: null },
    ];
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "session.settings.update") {
        const { model, effort } = (params as { settings: typeof requested }).settings;
        requested.model = model; requested.effort = effort ?? null;
        return { updated: true };
      }
      return { ...choices, ...agyTarget, models, accessAvailable: false, accessModes: [], current: { ...requested },
        effective: { model: "neon", effort: "high", accessMode: null }, nativeMode: "Default" };
    });
    render(React.createElement(SessionSettings, { client: { call }, threadId: "original", target: agyTarget,
      disabled: false, active: false, initialPanel: "model" }));
    await act(async () => {});
    const thinking = screen.getByLabelText("Thinking Level");
    expect(screen.getByRole("option", { name: "Extra" })).toBeEnabled();
    expect(screen.getByRole("status")).toHaveTextContent("Select Antigravity permission mode");
    expect(screen.getByLabelText("Select access mode")).toBeDisabled();
    fireEvent.change(thinking, { target: { value: "xhigh" } });
    await act(async () => {});
    expect(call).toHaveBeenCalledWith("session.settings.update", { threadId: "original", provider, targetRevision: 7,
      settings: { model: "neon", effort: "xhigh" } });
    expect(modelSummary()).toEqual(["Gemini Neon", "Extra"]);
    expect(screen.getByRole("status")).toHaveTextContent("Saved for next turn");
    fireEvent.change(screen.getByLabelText("Select model"), { target: { value: "carbon" } });
    await act(async () => {});
    expect(screen.queryByRole("option", { name: "Extra" })).toBeNull();
    expect(modelSummary()).toEqual(["Gemini Carbon"]);
    expect(screen.getByRole("option", { name: "High" })).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Select model"), { target: { value: "orch" } });
    await act(async () => {});
    expect(screen.queryByLabelText("Thinking Level")).toBeNull();
    expect(modelSummary()).toEqual(["Orchestrator"]);
  });
  it("preserves current values and provides an error when native saving fails", async () => {
    const call = vi.fn((method: string) => method === "session.settings.choices" ? Promise.resolve(choices) : Promise.reject(new Error("native denied")));
    render(React.createElement(SessionSettings, { client: { call }, threadId: "original", target, disabled: false, active: false, onBusyChange: vi.fn() }));
    await act(async () => {});fireEvent.click(screen.getByRole("button", { name: "Model settings" }));
    fireEvent.change(screen.getByLabelText("Reasoning effort"), { target: { value: "medium" } });await act(async () => {});
    expect(screen.getByRole("alert").textContent).toContain("native denied");expect((screen.getByLabelText("Reasoning effort") as HTMLSelectElement).value).toBe("high");
  });
  it("lets an Antigravity user select a native permission mode for the next turn", async () => {
    let accessMode = "default";
    const agyTarget = { provider: "antigravity", ready: true };
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "session.settings.update") {
        accessMode = (params as { settings: { accessMode: string } }).settings.accessMode;
        return { updated: true };
      }
      return { ...choices, ...agyTarget, accessModes: [
        { id: "default", name: "Default", allowed: true }, { id: "auto", name: "Auto", allowed: true },
      ], current: { ...current, accessMode }, effective: { ...current, accessMode: "default" } };
    });
    render(React.createElement(SessionSettings, { client: { call }, threadId: "original", target: agyTarget, disabled: false, active: true }));
    await act(async () => {});
    expect(screen.getByLabelText("Select access mode")).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Select access mode"), { target: { value: "auto" } });
    await act(async () => {});
    expect(call).toHaveBeenCalledWith("session.settings.update", { threadId: "original", provider: "antigravity", targetRevision: undefined, settings: { accessMode: "auto" } });
    expect(accessSummary()).toEqual(["Auto"]);
    expect(screen.getByRole("status")).toHaveTextContent("next turn");
  });
  it("exposes Queue/Steer selector when queueModeAvailable is true, persists updates, and notifies parent", async () => {
    let queueMode: "queue" | "steer" = "steer";
    const onQueueModeChange = vi.fn();
    const queueModes = [
      { id: "steer" as const, name: "Steer", description: "Guide the active turn", allowed: true },
      { id: "queue" as const, name: "Queue", description: "Run after the active turn", allowed: true },
    ];
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "session.settings.update") {
        queueMode = (params as { settings: { queueMode: "queue" | "steer" } }).settings.queueMode;
        return { updated: true };
      }
      return {
        ...choices,
        queueModeAvailable: true,
        queueModes,
        current: { ...current, queueMode },
        effective: { ...current, queueMode },
        defaults: { ...choices.defaults, queueMode: "steer" as const },
      };
    });
    render(React.createElement(SessionSettings, { client: { call }, threadId: "original", target, disabled: false, active: true, onQueueModeChange }));
    await act(async () => {});
    const select = screen.getByLabelText("Select send mode") as HTMLSelectElement;
    expect(select).toBeEnabled();
    expect(select.value).toBe("steer");
    expect(summary(select.closest("label"))).toEqual(["Steer"]);
    expect(onQueueModeChange).toHaveBeenLastCalledWith("steer");
    fireEvent.change(select, { target: { value: "queue" } });
    await act(async () => {});
    expect(call).toHaveBeenCalledWith("session.settings.update", {
      threadId: "original", provider: "codex", targetRevision: undefined, settings: { queueMode: "queue" },
    });
    expect(select.value).toBe("queue");
    expect(summary(select.closest("label"))).toEqual(["Queue"]);
    expect(onQueueModeChange).toHaveBeenLastCalledWith("queue");
    expect(screen.getByRole("status")).toHaveTextContent("Settings saved.");
  });
  it("hides Queue/Steer selector when unavailable, respects disabled options, and resets across target switches", async () => {
    const onQueueModeChange = vi.fn();
    const agyTarget = { provider: "antigravity", ready: true, revision: 2 };
    const agyChoices = {
      ...choices,
      ...agyTarget,
      modelAvailable: false,
      accessAvailable: false,
      queueModeAvailable: true,
      queueModes: [
        { id: "queue" as const, name: "Queue", allowed: true },
        { id: "steer" as const, name: "Steer", allowed: false },
      ],
      current: { model: null, effort: null, accessMode: null, queueMode: null },
      effective: { model: null, effort: null, accessMode: null, queueMode: null },
      defaults: { model: null, accessMode: null, queueMode: "queue" as const },
    };
    const call = vi.fn(async (_method: string, params: unknown) =>
      (params as { provider: string }).provider === "codex" ? { ...choices, queueModeAvailable: false } : agyChoices
    );
    const props = { client: { call }, threadId: "original", disabled: false, active: false, onQueueModeChange };
    const view = render(React.createElement(SessionSettings, { ...props, target }));
    await act(async () => {});
    expect(screen.queryByLabelText("Select send mode")).toBeNull();
    expect(onQueueModeChange).toHaveBeenLastCalledWith(null);
    view.rerender(React.createElement(SessionSettings, { ...props, target: { ...agyTarget, ready: false } }));
    expect(onQueueModeChange).toHaveBeenLastCalledWith(null);
    view.rerender(React.createElement(SessionSettings, { ...props, target: agyTarget }));
    await act(async () => {});
    const select = screen.getByLabelText("Select send mode") as HTMLSelectElement;
    expect(select.value).toBe("queue");
    expect(summary(select.closest("label"))).toEqual(["Queue"]);
    expect((screen.getByRole("option", { name: "Steer" }) as HTMLOptionElement).disabled).toBe(true);
    expect(onQueueModeChange).toHaveBeenLastCalledWith("queue");
    fireEvent.change(select, { target: { value: "steer" } });
    await act(async () => {});
    expect(call.mock.calls.some(([method]) => method === "session.settings.update")).toBe(false);
    fireEvent.change(select, { target: { value: "queue" } });
    await act(async () => {});
    expect(call).toHaveBeenCalledWith("session.settings.update", {
      threadId: "original", provider: "antigravity", targetRevision: 2, settings: { queueMode: "queue" },
    });
  });
  it("clears prior choices load errors once a subsequent choices reload succeeds", async () => {
    let calls = 0;
    const call = vi.fn(async () => {
      calls++;
      if (calls === 1) throw new Error("Gateway is not connected.");
      if (calls === 2) return { ...choices, ready: false };
      return choices;
    });
    render(React.createElement(SessionSettings, { client: { call }, threadId: "original", target, disabled: false, active: false }));
    await act(async () => {});
    expect(screen.getByRole("alert")).toHaveTextContent("Gateway is not connected.");
    fireEvent.click(screen.getByRole("button", { name: "Retry options" }));
    await act(async () => {});
    expect(screen.getByRole("alert")).toHaveTextContent("Backend not ready");
    fireEvent.click(screen.getByRole("button", { name: "Retry options" }));
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
    expect(modelSummary()).toEqual(["Native A", "high"]);
    expect(accessSummary()).toEqual(["Default permissions"]);
  });
  it("preserves update() save notice and save error across its finally choices reload", async () => {
    let failSave = false;
    const call = vi.fn(async (method: string) => {
      if (method === "session.settings.choices") return choices;
      if (failSave) throw new Error("Save rejected");
      return { updated: true };
    });
    const client = { call };
    const view = render(React.createElement(SessionSettings, { client, threadId: "original", target, disabled: false, active: false }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Model settings" }));
    fireEvent.change(screen.getByLabelText("Select model"), { target: { value: "b" } });
    await act(async () => {});
    expect(call.mock.calls.filter(([method]) => method === "session.settings.choices")).toHaveLength(2);
    expect(screen.getByRole("status")).toHaveTextContent("Settings saved.");
    expect(screen.queryByRole("alert")).toBeNull();

    view.rerender(React.createElement(SessionSettings, { client, threadId: "original", target, disabled: false, active: true }));
    fireEvent.change(screen.getByLabelText("Select model"), { target: { value: "b" } });
    await act(async () => {});
    expect(call.mock.calls.filter(([method]) => method === "session.settings.choices")).toHaveLength(3);
    expect(screen.getByRole("status")).toHaveTextContent("Saved for the next turn. The current turn keeps its settings.");
    expect(screen.queryByRole("alert")).toBeNull();

    failSave = true;
    fireEvent.change(screen.getByLabelText("Reasoning effort"), { target: { value: "medium" } });
    await act(async () => {});
    expect(call.mock.calls.filter(([method]) => method === "session.settings.choices")).toHaveLength(4);
    expect(screen.getByRole("alert")).toHaveTextContent("Save rejected");
    expect(screen.queryByRole("button", { name: "Retry options" })).toBeNull();
  });
  it("skips choices loading while disconnected and automatically reloads and clears stale load errors on reconnect", async () => {
    let shouldFail = true;
    const call = vi.fn(async () => {
      if (shouldFail) throw new Error("Gateway is not connected.");
      return choices;
    });
    const props = { client: { call }, threadId: "original", target, disabled: false, active: false };
    const view = render(React.createElement(SessionSettings, { ...props, connected: false }));
    await act(async () => {});
    expect(call).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();

    view.rerender(React.createElement(SessionSettings, { ...props, connected: true }));
    await act(async () => {});
    expect(call).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toHaveTextContent("Gateway is not connected.");

    view.rerender(React.createElement(SessionSettings, { ...props, connected: false }));
    await act(async () => {});
    expect(call).toHaveBeenCalledTimes(1);

    shouldFail = false;
    view.rerender(React.createElement(SessionSettings, { ...props, connected: true }));
    await act(async () => {});
    expect(call).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(modelSummary()).toEqual(["Native A", "high"]);
    expect(accessSummary()).toEqual(["Default permissions"]);
  });
  it("displays explicit role/model default effort (Medium for Workers, High for Heads) instead of Backend default when unset", async () => {
    const agyTarget = { provider: "antigravity", ready: true };
    const neonModel = {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      efforts: ["low", "medium", "high"],
      effortNames: { low: "Low", medium: "Medium", high: "High" },
      defaultEffort: "high",
    };
    const workerCall = vi.fn(async () => ({
      ...choices,
      ...agyTarget,
      models: [neonModel],
      current: { model: null, effort: null, accessMode: null },
      effective: { model: null, effort: null, accessMode: null },
      defaults: { model: "gemini-4-neon", effort: "medium", accessMode: "default" },
    }));
    const view = render(React.createElement(SessionSettings, { client: { call: workerCall }, threadId: "worker-1", target: agyTarget, disabled: false, active: false }));
    await act(async () => {});
    expect(modelSummary()).toEqual(["Gemini 4 Neon", "Medium"]);
    fireEvent.click(screen.getByRole("button", { name: "Model settings" }));
    expect((screen.getByLabelText("Thinking Level") as HTMLSelectElement).value).toBe("medium");
    expect(screen.queryByText("Backend default")).toBeNull();
    view.unmount();

    const headCall = vi.fn(async () => ({
      ...choices,
      ...agyTarget,
      models: [neonModel],
      current: { model: null, effort: null, accessMode: null },
      effective: { model: null, effort: null, accessMode: null },
      defaults: { model: "gemini-4-neon", effort: null, accessMode: "default" },
    }));
    render(React.createElement(SessionSettings, { client: { call: headCall }, threadId: "head-1", target: agyTarget, disabled: false, active: false }));
    await act(async () => {});
    expect(modelSummary()).toEqual(["Gemini 4 Neon", "High"]);
    fireEvent.click(screen.getByRole("button", { name: "Model settings" }));
    expect((screen.getByLabelText("Thinking Level") as HTMLSelectElement).value).toBe("high");
    expect(screen.queryByText("Backend default")).toBeNull();
  });
});

it("uses the Claude profile's selected send mode and exposes effort and plan mode", async () => {
  const provider = "deepseek";
  const call = vi.fn(async () => ({ ...choices, provider, queueModeAvailable: true,
    current: { ...current, accessMode: "default", queueMode: "steer" },
    accessModes: [{ id: "default", name: "Default", allowed: true }, { id: "plan", name: "Plan", allowed: true }] }));
  const onQueueModeChange = vi.fn();
  render(React.createElement(SessionSettings, { client: { call }, threadId: "worker", target: { provider, ready: true },
    disabled: false, active: false, onQueueModeChange }));
  expect(await screen.findByLabelText("Select send mode")).toHaveValue("steer");
  expect(onQueueModeChange).toHaveBeenLastCalledWith("steer");
  expect(screen.getByLabelText("Select access mode")).toHaveValue("default");
  fireEvent.click(screen.getByRole("button", { name: "Model settings" }));
  expect(screen.getByLabelText("Thinking Level")).toHaveValue("high");
  await act(async () => { fireEvent.change(screen.getByLabelText("Select send mode"), { target: { value: "queue" } }); });
  expect(call).toHaveBeenCalledWith("session.settings.update", expect.objectContaining({ provider, settings: { queueMode: "queue" } }));
});

it("requires explicit confirmation before auto-accepting Claude file edits", async () => {
  const provider = "deepseek";
  const call = vi.fn(async () => ({ ...choices, provider, current: { ...current, accessMode: "default" },
    accessModes: [{ id: "default", name: "Default", allowed: true }, { id: "acceptEdits", name: "Auto-accept file edits", allowed: true }] }));
  render(React.createElement(SessionSettings, { client: { call }, threadId: "worker", target: { provider, ready: true }, disabled: false, active: false }));
  const select = await screen.findByLabelText("Select access mode");
  fireEvent.change(select, { target: { value: "acceptEdits" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(call).toHaveBeenCalledTimes(1);
  fireEvent.change(select, { target: { value: "acceptEdits" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Allow automatic edits" })); });
  expect(call).toHaveBeenCalledWith("session.settings.update", expect.objectContaining({ settings: { accessMode: "acceptEdits", confirmAcceptEdits: true } }));
});

it("keeps Claude full access separate from automatic edits and requires confirmation", async () => {
  const provider = "deepseek";
  const call = vi.fn(async () => ({ ...choices, provider, current: { ...current, accessMode: "default" },
    accessModes: [{ id: "default", name: "Default", allowed: true }, { id: "acceptEdits", name: "Auto-accept file edits", allowed: true },
      { id: "bypassPermissions", name: "Full access", allowed: true }] }));
  render(React.createElement(SessionSettings, { client: { call }, threadId: "worker", target: { provider, ready: true }, disabled: false, active: false }));
  const select = await screen.findByLabelText("Select access mode");
  fireEvent.change(select, { target: { value: "bypassPermissions" } });
  expect(screen.getByRole("dialog").textContent).toContain("Office MCP");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(call).toHaveBeenCalledTimes(1);
  fireEvent.change(select, { target: { value: "acceptEdits" } });
  fireEvent.change(select, { target: { value: "bypassPermissions" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Enable full access" })); });
  expect(call).toHaveBeenCalledWith("session.settings.update", expect.objectContaining({ settings: { accessMode: "bypassPermissions", confirmFullAccess: true } }));
});
