import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionSettings } from "../../src/features/office/components/SessionSettings";
const current = { model: "a", effort: "high", accessMode: ":workspace" };
const target = { provider: "codex", ready: true };
const choices = { ...target, current, effective: current, defaults: { model: "a", accessMode: null }, modelAvailable: true, accessAvailable: true, models: [{ id: "a", name: "Native A", efforts: ["medium", "high"], defaultEffort: "medium" }, { id: "b", name: "Native B", efforts: ["high"], defaultEffort: "high" }], accessModes: [{ id: ":workspace", name: "Default permissions", allowed: true }, { id: ":danger-full-access", name: "Full access", allowed: true }, { id: ":read-only", name: "Read only", allowed: false }] };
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
    expect(modelButton).toHaveTextContent(/Native A.*xhigh/);
    expect(modelButton).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByLabelText("Select access mode").closest("label")).toHaveTextContent("Full access");
    expect(screen.queryByText("Applied")).not.toBeInTheDocument();
    expect(call).toHaveBeenCalledTimes(1);
  });
  it("still marks a saved effort that is not in effect", async () => {
    const call = vi.fn(async () => ({...choices, effective: {...current, effort: "medium"}}));
    render(React.createElement(SessionSettings, { client: { call }, threadId: "original", target, disabled: false, active: true }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Model settings" })).toHaveTextContent(/high.*Saved for next turn/);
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
    expect(screen.getByText("Saved for next turn")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Model settings" })).not.toHaveTextContent(/high|Default|Applied/);
    expect((screen.getByLabelText("Select access mode") as HTMLSelectElement).disabled).toBe(true);
    expect(screen.queryByRole("option", { name: "Full access" })).toBeNull();
    view.rerender(React.createElement(SessionSettings, { ...props, target: { ...target, revision: 3 } }));
    await act(async () => {});
    expect(screen.getByRole("option", { name: "Native A" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Gemini B" })).toBeNull();
  });
  it("preserves current values and provides an error when native saving fails", async () => {
    const call = vi.fn((method: string) => method === "session.settings.choices" ? Promise.resolve(choices) : Promise.reject(new Error("native denied")));
    render(React.createElement(SessionSettings, { client: { call }, threadId: "original", target, disabled: false, active: false, onBusyChange: vi.fn() }));
    await act(async () => {});fireEvent.click(screen.getByRole("button", { name: "Model settings" }));
    fireEvent.change(screen.getByLabelText("Reasoning effort"), { target: { value: "medium" } });await act(async () => {});
    expect(screen.getByRole("alert").textContent).toContain("native denied");expect((screen.getByLabelText("Reasoning effort") as HTMLSelectElement).value).toBe("high");
  });
});
