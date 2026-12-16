// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelDefaultsSettings, type ModelDefaults } from "@/features/office/components/panels/ModelDefaultsSettings";
import { SettingsPanel } from "@/features/office/components/panels/SettingsPanel";
import { SessionSettings } from "@/features/office/components/SessionSettings";

afterEach(cleanup);

const astra = "gpt-6.3-astra";
const models = [
  { id: astra, fastSupported: true, name: "GPT-6.3 Astra", efforts: ["medium", "high"], defaultEffort: "medium" },
  { id: "other", name: "Other model", efforts: ["low", "xhigh"], defaultEffort: "low" },
];
const defaults: ModelDefaults = {
  leadership: { model: astra, effort: "high" },
  others: { model: astra, effort: "medium" },
};
const accessMode = ":workspace";

describe("Studio model defaults", () => {
  it("edits both groups from the live catalog and refreshes a mounted agent's next-turn pair", async () => {
    let groups = defaults;
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "office.modelDefaults.update") groups = params as ModelDefaults;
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
          modelDefaultsSettings: React.createElement(ModelDefaultsSettings, { client, connected: true, provider }),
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
    const fast = { name: /Fast.*Uses more quota/ };
    expect(leadership.getByRole("checkbox", fast)).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.click(leadership.getByRole("checkbox", fast));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(others.getByRole("checkbox", fast)).not.toBeChecked();
    fireEvent.click(others.getByRole("checkbox", fast));
    fireEvent.change(leadership.getByLabelText("Reasoning effort"), { target: { value: "medium" } });
    fireEvent.change(others.getByLabelText("Model"), { target: { value: "other" } });
    expect(others.queryByRole("checkbox", fast)).toBeNull();
    fireEvent.change(others.getByLabelText("Model"), { target: { value: astra } });
    expect(others.getByRole("checkbox", fast)).not.toBeChecked();
    fireEvent.change(others.getByLabelText("Model"), { target: { value: "other" } });
    expect(others.getByLabelText("Reasoning effort")).toHaveValue("low");
    fireEvent.change(others.getByLabelText("Reasoning effort"), { target: { value: "xhigh" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(call).toHaveBeenCalledWith("office.modelDefaults.update", {
      provider: "codex", leadership: { model: astra, effort: "medium", fastMode: true }, others: { model: "other", effort: "xhigh", fastMode: false },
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

  it("switches catalogs, discards unsaved edits and saves only the selected provider", async () => {
    const neon = "gemini-4-neon";
    const agy = {
      leadership: { model: neon, effort: "high" },
      others: { model: neon, effort: "medium" },
      models: [
        { id: neon, fastSupported: true, name: "Neon", efforts: ["medium", "high"] },
        { id: "carbon", name: "Carbon", efforts: ["low"], defaultEffort: "low" },
      ],
    };
    const call = vi.fn(async (method: string, params: unknown) => {
      const request = params as { provider: string };
      if (request.provider === "codex") return { ...defaults, models };
      return method === "office.modelDefaults.get" ? agy : { ...agy, ...request };
    });
    const client = { call };
    const panel = (provider: "codex" | "antigravity") => React.createElement(SettingsPanel, {
      runtimeProvider: provider, officeTitle: "Office", officeTitleLoaded: true, onOfficeTitleChange: () => {},
      modelDefaultsSettings: React.createElement(ModelDefaultsSettings, { client, connected: true, provider }),
    });
    const view = render(panel("codex"));
    fireEvent.click(screen.getByRole("tab", { name: "Codex" }));
    const others = async () => within(await screen.findByRole("group", { name: "Everyone else" }));
    fireEvent.change((await others()).getByLabelText("Model"), { target: { value: "other" } });
    view.rerender(panel("antigravity"));
    expect(screen.getByRole("tab", { name: "Antigravity" })).toHaveAttribute("aria-selected", "true");
    const group = await others();
    expect(call).toHaveBeenCalledWith("office.modelDefaults.get", { provider: "antigravity" });
    expect(group.queryByRole("checkbox")).toBeNull();
    expect(group.queryByRole("option", { name: "Other model" })).toBeNull();
    expect(group.getByLabelText("Thinking Level")).toHaveValue("medium");
    fireEvent.change(group.getByLabelText("Model"), { target: { value: "carbon" } });
    expect(group.getByLabelText("Thinking Level")).toHaveValue("low");
    expect(group.queryByRole("option", { name: "medium" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(call).toHaveBeenCalledWith("office.modelDefaults.update", {
      provider: "antigravity", leadership: agy.leadership, others: { model: "carbon", effort: "low" },
    });
    await screen.findByText("Saved for next turn");
    view.rerender(panel("codex"));
    expect((await others()).getByLabelText("Model")).toHaveValue(astra);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("uses the saved Antigravity model's own effort until reset to the group", async () => {
    const target = { provider: "antigravity", ready: true, revision: 6 };
    const group = { model: "neon", effort: "high" };
    let modelOverride = true;
    const call = vi.fn(async (method: string) => {
      if (method === "session.settings.update") { modelOverride = false; return {}; }
      return {
        ...target, modelOverride, modelAvailable: true, accessModes: [],
        current: modelOverride ? { model: "carbon", effort: null } : group,
        effective: { model: "carbon", effort: "high" }, defaults: group,
        models: [
          { id: "carbon", name: "Carbon", efforts: ["high", "low"], defaultEffort: "low" },
          { id: "neon", name: "Neon", efforts: ["medium", "high"], defaultEffort: "medium" },
        ],
      };
    });
    render(React.createElement(SessionSettings, {
      client: { call }, threadId: "agent", target, active: true, disabled: false, initialPanel: "model",
    }));
    await screen.findByText("Personal override");
    expect(screen.getByLabelText("Thinking Level")).toHaveValue("low");
    fireEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(call).toHaveBeenCalledWith("session.settings.update", {
      provider: "antigravity", threadId: "agent", targetRevision: 6, settings: { resetModelDefaults: true },
    });
    await screen.findByText("Using group default");
    expect(screen.getByLabelText("Select model")).toHaveValue("neon");
    expect(screen.getByLabelText("Thinking Level")).toHaveValue("high");
  });

  it("pins Fast on and off, then resets to inherited speed for the next turn", async () => {
    const target = { provider: "codex", ready: true, revision: 7 };
    let override: boolean | undefined;
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "session.settings.update") {
        override = (params as { settings: { fastMode?: boolean } }).settings.fastMode;
        return {};
      }
      return {
        ...target, models, modelAvailable: true, accessModes: [], modelOverride: override !== undefined,
        current: { ...defaults.others, fastMode: override }, effective: defaults.others, defaults: defaults.others,
      };
    });
    render(React.createElement(SessionSettings, {
      client: { call }, threadId: "agent", target, active: true, disabled: false, initialPanel: "model",
    }));
    const toggle = await screen.findByRole("checkbox", { name: /Fast.*Uses more quota/ });
    expect(toggle).not.toBeChecked();
    const request = { provider: "codex", threadId: "agent", targetRevision: 7 };
    for (const fastMode of [true, false, true]) {
      fireEvent.click(toggle);
      expect(call).toHaveBeenCalledWith("session.settings.update", { ...request, settings: { fastMode } });
      await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(fastMode));
      expect(screen.getByText("Personal override")).toBeVisible();
    }
    fireEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(call).toHaveBeenCalledWith("session.settings.update", { ...request, settings: { resetModelDefaults: true } });
    await screen.findByText("Using group default");
    expect(toggle).not.toBeChecked();
    expect(screen.getByRole("status")).toHaveTextContent("The current turn keeps its settings.");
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
    expect(screen.queryByRole("checkbox", { name: /Fast/ })).toBeNull();
    expect(screen.getByLabelText("Reasoning effort")).toHaveValue("low");
    expect(screen.getByText("Personal override")).toBeVisible();
    expect(call).toHaveBeenCalledWith("session.settings.update", {
      threadId: "agent", provider: "codex", targetRevision: 5, settings: { model: "other" },
    });
    view.rerender(React.createElement(SessionSettings, { ...props, target: { ...target, provider: "antigravity" } }));
    await screen.findByLabelText("Thinking Level");
    expect(screen.queryByRole("checkbox", { name: /Fast/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Reset to default" })).toBeVisible();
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

  it("exposes Antigravity Auto-compact threshold presets, custom validation, and save feedback without affecting Codex or DeepSeek", async () => {
    const neon = "gemini-4-neon";
    let savedOverride: string | null = null;
    const agyModels = [{ id: neon, name: "Neon", efforts: ["medium", "high"], defaultEffort: "medium" }];
    const deepseekModels = [{ id: "deepseek-v4-flash[1m]", name: "DeepSeek Flash", efforts: ["high", "max"], defaultEffort: "max" }];
    const call = vi.fn(async (method: string, params: unknown) => {
      const req = params as { provider: string; autoCompactOverride?: string | null };
      if (req.provider === "codex") return { ...defaults, models };
      if (req.provider === "deepseek") {
        return {
          leadership: { model: "deepseek-v4-flash[1m]", effort: "max" },
          others: { model: "deepseek-v4-flash[1m]", effort: "max" },
          models: deepseekModels,
        };
      }
      if (method === "office.modelDefaults.update") {
        savedOverride = req.autoCompactOverride ?? null;
      }
      return {
        leadership: { model: neon, effort: "high" },
        others: { model: neon, effort: "medium" },
        autoCompactOverride: savedOverride,
        models: agyModels,
      };
    });
    const client = { call };

    // Codex does not render Auto-compact threshold.
    const view = render(React.createElement(ModelDefaultsSettings, { client, connected: true, provider: "codex" }));
    await screen.findByRole("group", { name: "CEO and department Heads" });
    expect(screen.queryByRole("group", { name: "Auto-compact threshold" })).toBeNull();

    // DeepSeek does not render Auto-compact threshold.
    view.rerender(React.createElement(ModelDefaultsSettings, { client, connected: true, provider: "deepseek" }));
    await screen.findByText("Claude Code · DeepSeek defaults");
    expect(screen.queryByRole("group", { name: "Auto-compact threshold" })).toBeNull();

    // Antigravity renders Auto-compact threshold presets + custom input + validation.
    view.rerender(React.createElement(ModelDefaultsSettings, { client, connected: true, provider: "antigravity" }));
    const compactGroup = within(await screen.findByRole("group", { name: "Auto-compact threshold" }));
    const presetSelect = compactGroup.getByLabelText("Auto-compact preset");
    expect(presetSelect).toHaveValue("");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    // Select 200K preset and save.
    fireEvent.change(presetSelect, { target: { value: "200K" } });
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(call).toHaveBeenCalledWith("office.modelDefaults.update", {
      provider: "antigravity",
      leadership: { model: neon, effort: "high" },
      others: { model: neon, effort: "medium" },
      autoCompactOverride: "200K",
    });
    await screen.findByText("Saved for next turn");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    // Switch to Custom… and test invalid vs valid input.
    fireEvent.change(presetSelect, { target: { value: "__custom__" } });
    const customInput = compactGroup.getByLabelText("Custom threshold");
    fireEvent.change(customInput, { target: { value: "101%" } });
    expect(compactGroup.getByRole("alert")).toHaveTextContent(/Auto-compact threshold/);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    fireEvent.change(customInput, { target: { value: "0.3m" } });
    expect(compactGroup.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(call).toHaveBeenCalledWith("office.modelDefaults.update", {
      provider: "antigravity",
      leadership: { model: neon, effort: "high" },
      others: { model: neon, effort: "medium" },
      autoCompactOverride: "0.3M",
    });
    await screen.findByText("Saved for next turn");

    // Reset back to Default (~512K) -> sends null.
    fireEvent.change(presetSelect, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(call).toHaveBeenCalledWith("office.modelDefaults.update", {
      provider: "antigravity",
      leadership: { model: neon, effort: "high" },
      others: { model: neon, effort: "medium" },
      autoCompactOverride: null,
    });
    await screen.findByText("Saved for next turn");
  });
});
