// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexDefaultsSettings, type CodexDefaults } from "@/features/office/components/panels/CodexDefaultsSettings";
import { SettingsPanel } from "@/features/office/components/panels/SettingsPanel";
import { SessionSettings } from "@/features/office/components/SessionSettings";

afterEach(cleanup);

const astra = "gpt-6.3-astra";
const models = [
  { id: astra, name: "GPT-6.3 Astra", efforts: ["medium", "high"], defaultEffort: "medium" },
  { id: "other", name: "Other model", efforts: ["low", "xhigh"], defaultEffort: "low" },
];
const defaults: CodexDefaults = {
  leadership: { model: astra, effort: "high" },
  others: { model: astra, effort: "medium" },
};
const accessMode = ":workspace";

describe("Studio Codex defaults", () => {
  it("edits both groups from the live catalog and refreshes a mounted agent's next-turn pair", async () => {
    let groups = defaults;
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "office.codexDefaults.update") groups = params as CodexDefaults;
      if (method === "session.settings.choices") return {
        provider: "codex", ready: true, models, modelAvailable: true, accessAvailable: true,
        accessModes: [{ id: accessMode, name: "Default permissions", allowed: true }],
        current: { ...groups.others, accessMode }, effective: { ...defaults.others, accessMode },
        defaults: { ...groups.others, accessMode }, modelOverride: false,
      };
      return { ...groups, models };
    });
    const client = { call };
    function Studio({ provider, revision }: { provider: "codex" | "antigravity"; revision: string }) {
      return React.createElement(React.Fragment, null,
        React.createElement(SettingsPanel, {
          runtimeProvider: provider, officeTitle: "Office", officeTitleLoaded: true, onOfficeTitleChange: () => {},
          codexSettings: React.createElement(CodexDefaultsSettings, { client, connected: true }),
        }),
        React.createElement(SessionSettings, {
          client, threadId: "agent", target: { provider: "codex", ready: true },
          revision, active: true, disabled: false, initialPanel: "model",
        }),
      );
    }

    const view = render(React.createElement(Studio, { provider: "codex", revision: "before" }));
    fireEvent.click(screen.getByRole("tab", { name: "Codex" }));
    const leadership = within(await screen.findByRole("group", { name: "CEO and department Heads" }));
    const others = within(screen.getByRole("group", { name: "Everyone else" }));
    expect(leadership.getByLabelText("Reasoning effort")).toHaveValue("high");
    expect(others.getByLabelText("Reasoning effort")).toHaveValue("medium");
    fireEvent.change(leadership.getByLabelText("Reasoning effort"), { target: { value: "medium" } });
    fireEvent.change(others.getByLabelText("Model"), { target: { value: "other" } });
    expect(others.getByLabelText("Reasoning effort")).toHaveValue("low");
    fireEvent.change(others.getByLabelText("Reasoning effort"), { target: { value: "xhigh" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(call).toHaveBeenCalledWith("office.codexDefaults.update", {
      leadership: { model: astra, effort: "medium" }, others: { model: "other", effort: "xhigh" },
    });
    await screen.findByText("Saved for next turn", { selector: "section p" });
    // The session stream advances settingsRevision when the Gateway resolves new defaults.
    view.rerender(React.createElement(Studio, { provider: "codex", revision: "after" }));
    await screen.findByText("Other model", { selector: "button span" });
    expect(screen.getByLabelText("Select model")).toHaveValue("other");
    expect(screen.getByRole("button", { name: "Model settings" })).toHaveTextContent(/Other model.*xhigh/);
    expect(screen.getAllByText("Saved for next turn")).toHaveLength(2);
    view.rerender(React.createElement(Studio, { provider: "antigravity", revision: "after" }));
    expect(screen.queryByRole("tab", { name: "Codex" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Codex defaults" })).toBeNull();
  });

  it("shows a personal override and resets only the Codex model and effort pair", async () => {
    let modelOverride = false;
    let current = { ...defaults.others, accessMode, queueMode: "queue" };
    const effective = { ...current };
    const call = vi.fn(async (method: string, params: unknown) => {
      const { settings, provider } = params as { provider: string; settings?: { model?: string; resetModelDefaults?: boolean } };
      if (method === "session.settings.update") {
        modelOverride = !settings?.resetModelDefaults;
        current = { ...current, ...(modelOverride ? { model: settings?.model ?? astra, effort: "low" } : defaults.others) };
        return {};
      }
      return {
        provider, ready: true, models, current: { ...current }, effective,
        defaults: { ...defaults.others, accessMode }, modelOverride,
        modelAvailable: true, accessAvailable: true, queueModeAvailable: true,
        accessModes: [{ id: accessMode, name: "Default permissions", allowed: true }],
      };
    });
    const props = { client: { call }, threadId: "agent", active: true, disabled: false, initialPanel: "model" as const };
    const target = { provider: "codex", revision: 5, ready: true };
    const view = render(React.createElement(SessionSettings, { ...props, target }));
    await screen.findByText("Using group default");
    expect(screen.queryByRole("button", { name: "Reset to default" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Select model"), { target: { value: "other" } });
    const reset = await screen.findByRole("button", { name: "Reset to default" });
    expect(screen.getByLabelText("Reasoning effort")).toHaveValue("low");
    expect(screen.getByText("Personal override")).toBeVisible();
    expect(call).toHaveBeenCalledWith("session.settings.update", {
      threadId: "agent", provider: "codex", targetRevision: 5, settings: { model: "other" },
    });
    view.rerender(React.createElement(SessionSettings, { ...props, target: { ...target, provider: "antigravity" } }));
    await screen.findByLabelText("Thinking Level");
    await screen.findByRole("option", { name: "Other model" });
    expect(screen.queryByRole("button", { name: "Reset to default" })).toBeNull();
    view.rerender(React.createElement(SessionSettings, { ...props, target }));
    expect(reset).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Reset to default" }));

    await screen.findByText("Using group default");
    expect(call).toHaveBeenCalledWith("session.settings.update", {
      threadId: "agent", provider: "codex", targetRevision: 5, settings: { resetModelDefaults: true },
    });
    expect(screen.getByLabelText("Select model")).toHaveValue(astra);
    expect(screen.getByLabelText("Reasoning effort")).toHaveValue("medium");
    expect(screen.getByLabelText("Select access mode")).toHaveValue(accessMode);
    expect(screen.getByLabelText("Select send mode")).toHaveValue("queue");
    expect(screen.getByRole("status")).toHaveTextContent("The current turn keeps its settings.");
  });
});
