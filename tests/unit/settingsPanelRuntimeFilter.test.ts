// @vitest-environment jsdom
import React, { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SettingsPanel } from "@/features/office/components/panels/SettingsPanel";
import {
  OfficeRuntimeSwitch,
  useOfficeRuntimeStatus,
  type OfficeRuntimeProvider,
} from "@/features/office/components/OfficeRuntimeSwitch";
import type { SessionClient } from "@/features/office/components/SessionControls";
import type { ExperienceController } from "@/features/ring-ship/useExperiencePreferences";

afterEach(cleanup);

const experience: ExperienceController = {
  ready: true,
  value: { orbitSpeed: 0.5 },
  error: "",
  patch: vi.fn(),
  retry: vi.fn(),
};

const baseProps = {
  experience,
  gatewayStatus: "connected",
  gatewayUrl: "ws://localhost:18789",
  officeTitle: "Luke Headquarters",
  officeTitleLoaded: true,
  onOfficeTitleChange: vi.fn(),
  voiceSettings: React.createElement("p", null, "Voice settings panel"),
  notificationSettings: React.createElement("p", null, "Notifications settings panel"),
};

describe("SettingsPanel backend filtering", () => {
  it("shows Codex tabs and Codex-only options by default and when runtimeProvider is codex", () => {
    const view = render(React.createElement(SettingsPanel, baseProps));
    expect(screen.getAllByRole("tab").map(node => node.textContent)).toEqual(["General", "Voice", "Notifications"]);
    expect(screen.getByRole("button", { name: "Codex backend updates" })).toBeVisible();
    expect(screen.getByLabelText("Dictation shortcut")).toBeVisible();
    expect(screen.getByLabelText("Language")).toBeVisible();
    expect(screen.getByLabelText("Office rotation speed")).toBeVisible();
    expect(screen.getByText("Studio title")).toBeVisible();
    expect(screen.getByText("Gateway")).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Voice" }));
    expect(screen.getByText("Voice settings panel")).toBeVisible();
    fireEvent.keyDown(screen.getByRole("tab", { name: "Voice" }), { key: "ArrowRight" });
    expect(screen.getByText("Notifications settings panel")).toBeVisible();
    fireEvent.keyDown(screen.getByRole("tab", { name: "Notifications" }), { key: "ArrowLeft" });
    expect(screen.getByText("Voice settings panel")).toBeVisible();

    view.rerender(React.createElement(SettingsPanel, { ...baseProps, runtimeProvider: "codex" }));
    expect(screen.getAllByRole("tab").map(node => node.textContent)).toEqual(["General", "Voice", "Notifications"]);
  });

  it("hides Voice tab and Codex-only General options under antigravity while keeping shared settings and 2-tab keyboard nav", () => {
    render(React.createElement(SettingsPanel, { ...baseProps, runtimeProvider: "antigravity" }));
    expect(screen.getAllByRole("tab").map(node => node.textContent)).toEqual(["General", "Notifications"]);
    expect(screen.queryByRole("tab", { name: "Voice" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Codex backend updates" })).toBeNull();
    expect(screen.queryByLabelText("Dictation shortcut")).toBeNull();
    expect(screen.queryByRole("region", { name: "Keyboard shortcuts" })).toBeNull();
    expect(screen.queryByText("Voice settings panel")).toBeNull();

    // Shared General settings remain visible.
    expect(screen.getByLabelText("Language")).toBeVisible();
    expect(screen.getByLabelText("Office rotation speed")).toBeVisible();
    expect(screen.getByText("Studio title")).toBeVisible();
    expect(screen.getByText("Gateway")).toBeVisible();

    // Keyboard navigation dynamically wraps across the 2 visible tabs.
    const generalTab = screen.getByRole("tab", { name: "General" });
    const notificationsTab = screen.getByRole("tab", { name: "Notifications" });
    generalTab.focus();
    fireEvent.keyDown(generalTab, { key: "ArrowRight" });
    expect(notificationsTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Notifications settings panel")).toBeVisible();
    fireEvent.keyDown(notificationsTab, { key: "ArrowRight" });
    expect(generalTab).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Language")).toBeVisible();
    fireEvent.keyDown(generalTab, { key: "ArrowLeft" });
    expect(notificationsTab).toHaveAttribute("aria-selected", "true");
  });

  it("falls back from Voice tab to General immediately when switching live from codex to antigravity", async () => {
    let notify: Parameters<NonNullable<SessionClient["onEvent"]>>[0] = () => {};
    const client: SessionClient = {
      onEvent(handler) {
        notify = handler;
        return () => {};
      },
      call: vi.fn(async (method: string, params: unknown) => {
        if (method === "office.runtime.status") {
          return { target: { id: "codex", ready: true }, draining: [] };
        }
        if (method === "office.runtime.select") {
          const provider = (params as { provider: OfficeRuntimeProvider }).provider;
          const next = { target: { id: provider, ready: true }, draining: [] };
          notify({ event: "office.runtime.changed", payload: next });
          return next;
        }
        return {};
      }),
    };

    function LiveSettingsHarness() {
      const [provider, setProvider] = useState<OfficeRuntimeProvider>("codex");
      return React.createElement(
        "div",
        null,
        React.createElement(OfficeRuntimeSwitch, { client, disabled: false, onProviderChange: setProvider }),
        React.createElement(SettingsPanel, { ...baseProps, runtimeProvider: provider }),
      );
    }

    render(React.createElement(LiveSettingsHarness));
    const switchToAgy = await screen.findByRole("button", { name: /Switch backend.*Antigravity/ });

    // Start on Voice tab while Codex is active.
    fireEvent.click(screen.getByRole("tab", { name: "Voice" }));
    expect(screen.getByRole("tab", { name: "Voice" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Voice settings panel")).toBeVisible();

    // Switch live to Antigravity: Voice disappears and General becomes active.
    fireEvent.click(switchToAgy);
    await waitFor(() => expect(screen.queryByRole("tab", { name: "Voice" })).toBeNull());
    expect(screen.getAllByRole("tab").map(node => node.textContent)).toEqual(["General", "Notifications"]);
    expect(screen.getByRole("tab", { name: "General" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Language")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Codex backend updates" })).toBeNull();
    expect(screen.queryByLabelText("Dictation shortcut")).toBeNull();

    // Notifications tab stays functional under Antigravity.
    fireEvent.click(screen.getByRole("tab", { name: "Notifications" }));
    expect(screen.getByText("Notifications settings panel")).toBeVisible();

    // Switch back to Codex: Voice tab and Codex options return.
    fireEvent.click(await screen.findByRole("button", { name: /Switch backend.*Codex/ }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Voice" })).toBeVisible());
    fireEvent.click(screen.getByRole("tab", { name: "General" }));
    expect(screen.getByRole("button", { name: "Codex backend updates" })).toBeVisible();
    expect(screen.getByLabelText("Dictation shortcut")).toBeVisible();
  });

  it("tracks office.runtime.status and office.runtime.changed via useOfficeRuntimeStatus only when enabled", async () => {
    let notify: Parameters<NonNullable<SessionClient["onEvent"]>>[0] = () => {};
    let onStatus: Parameters<NonNullable<SessionClient["onStatus"]>>[0] = () => {};
    let currentProvider: OfficeRuntimeProvider = "antigravity";
    const call = vi.fn(async (method: string) => {
      if (method === "office.runtime.status") {
        return { target: { id: currentProvider, ready: true }, draining: [] };
      }
      return {};
    });
    const client: SessionClient = {
      call,
      onEvent(handler) { notify = handler; return () => {}; },
      onStatus(handler) { onStatus = handler; return () => {}; },
    };

    function Probe({ enabled }: { enabled: boolean }) {
      const status = useOfficeRuntimeStatus(client, enabled);
      return React.createElement("output", { "data-testid": "provider" }, status?.target.id ?? "none");
    }

    const view = render(React.createElement(Probe, { enabled: false }));
    expect(screen.getByTestId("provider")).toHaveTextContent("none");
    expect(call).not.toHaveBeenCalled();

    view.rerender(React.createElement(Probe, { enabled: true }));
    await waitFor(() => expect(screen.getByTestId("provider")).toHaveTextContent("antigravity"));

    notify({ event: "office.runtime.changed", payload: { target: { id: "codex", ready: true }, draining: [] } });
    await waitFor(() => expect(screen.getByTestId("provider")).toHaveTextContent("codex"));

    currentProvider = "antigravity";
    onStatus("connected");
    await waitFor(() => expect(screen.getByTestId("provider")).toHaveTextContent("antigravity"));
  });
});
