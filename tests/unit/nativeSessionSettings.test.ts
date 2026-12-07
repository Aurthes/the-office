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
    expect(screen.getByRole("status")).toHaveTextContent("Agent Access unavailable · Saved for next turn");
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
  it("preserves current values and provides an error when native saving fails", async () => {
    const call = vi.fn((method: string) => method === "session.settings.choices" ? Promise.resolve(choices) : Promise.reject(new Error("native denied")));
    render(React.createElement(SessionSettings, { client: { call }, threadId: "original", target, disabled: false, active: false, onBusyChange: vi.fn() }));
    await act(async () => {});fireEvent.click(screen.getByRole("button", { name: "Model settings" }));
    fireEvent.change(screen.getByLabelText("Reasoning effort"), { target: { value: "medium" } });await act(async () => {});
    expect(screen.getByRole("alert").textContent).toContain("native denied");expect((screen.getByLabelText("Reasoning effort") as HTMLSelectElement).value).toBe("high");
  });
});
