import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionControls } from "@/features/office/components/SessionControls";
import { translateUi } from "@/lib/i18n/messages";
import { setUiLanguage } from "@/lib/i18n/ui-language";

afterEach(() => {
  cleanup();
  setUiLanguage("en");
  localStorage.clear();
});

const baseSnapshot = {
  connected: true,
  version: 1,
  activeTurnId: "turn-1" as string | null,
  turnStatus: "inProgress",
  items: [],
  approvals: [],
  features: { dictation: false, voice: false, prediction: false },
};

describe("SessionControls Queue vs Steer button and selector integration", () => {
  it("labels the busy submit button Queue or Steer based on active queueMode and updates live on switch", async () => {
    let queueMode: "queue" | "steer" = "queue";
    const target = { provider: "codex", ready: true };
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "session.attach") return { ...baseSnapshot, settingsTarget: target };
      if (method === "session.settings.choices") {
        return {
          ...target,
          modelAvailable: true,
          accessAvailable: true,
          queueModeAvailable: true,
          models: [{ id: "m1", name: "Model 1", efforts: ["high"], defaultEffort: "high" }],
          accessModes: [{ id: ":workspace", name: "Default permissions", allowed: true }],
          queueModes: [
            { id: "steer", name: "Steer", allowed: true },
            { id: "queue", name: "Queue", allowed: true },
          ],
          current: { model: "m1", effort: "high", accessMode: ":workspace", queueMode },
          effective: { model: "m1", effort: "high", accessMode: ":workspace", queueMode },
          defaults: { model: "m1", accessMode: ":workspace", queueMode: "steer" },
        };
      }
      if (method === "session.settings.update") {
        queueMode = (params as { settings: { queueMode: "queue" | "steer" } }).settings.queueMode;
        return { updated: true };
      }
      if (method === "session.send") {
        const req = params as { requestId: string };
        return queueMode === "queue"
          ? { status: "queued", journalId: req.requestId }
          : { status: "steered", turnId: "turn-1" };
      }
      return {};
    });

    render(React.createElement(SessionControls, { client: { call }, threadId: "queue-mode-live", onItems: vi.fn() }));
    const input = screen.getByRole("textbox", { name: "Send to session" });
    await waitFor(() => expect(input).toBeEnabled());
    const selector = await screen.findByLabelText("Select send mode");

    // Empty draft while busy still shows Stop regardless of queueMode.
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();

    // Typed draft while busy in queue mode shows Queue.
    fireEvent.change(input, { target: { value: "Next message" } });
    expect(await screen.findByRole("button", { name: "Queue" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Steer" })).toBeNull();

    // Switching selector to steer updates busy submit button to Steer.
    fireEvent.change(selector, { target: { value: "steer" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Steer" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Queue" })).toBeNull();

    // Switching back to queue and submitting handles { status: "queued", journalId } cleanly.
    fireEvent.change(selector, { target: { value: "queue" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Queue" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    await waitFor(() => expect(input).toHaveValue(""));
    expect(screen.getByText("Queued")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    // After clearing draft while still busy, button returns to Stop.
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
  });

  it("keeps idle Send and interrupted Continue unchanged even when queueMode is queue", async () => {
    const target = { provider: "antigravity", ready: true };
    const call = vi.fn(async (method: string) => {
      if (method === "session.attach") {
        return { ...baseSnapshot, activeTurnId: null, turnStatus: "interrupted", settingsTarget: target };
      }
      if (method === "session.settings.choices") {
        return {
          ...target,
          modelAvailable: true,
          accessAvailable: false,
          queueModeAvailable: true,
          models: [{ id: "neon", name: "Gemini Neon", efforts: [], defaultEffort: null }],
          accessModes: [],
          queueModes: [
            { id: "queue", name: "Queue", allowed: true },
            { id: "steer", name: "Steer", allowed: true },
          ],
          current: { model: "neon", effort: null, accessMode: null, queueMode: null },
          effective: { model: "neon", effort: null, accessMode: null, queueMode: null },
          defaults: { model: "neon", accessMode: null, queueMode: "queue" },
        };
      }
      return {};
    });

    render(React.createElement(SessionControls, { client: { call }, threadId: "queue-mode-idle", onItems: vi.fn() }));
    await screen.findByLabelText("Select send mode");
    expect(screen.getByRole("button", { name: "Continue interrupted task" })).toBeEnabled();

    const input = screen.getByRole("textbox", { name: "Send to session" });
    fireEvent.change(input, { target: { value: "Fresh idle prompt" } });
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Queue" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Steer" })).toBeNull();
  });

  it("localizes Queue, Steer, and Send mode controls into zh-CN", async () => {
    expect(translateUi("Queue", "zh-CN")).toBe("排队");
    expect(translateUi("Steer", "zh-CN")).toBe("引导");
    expect(translateUi("Send mode", "zh-CN")).toBe("发送模式");
    expect(translateUi("Select send mode", "zh-CN")).toBe("选择发送模式");
    expect(translateUi("Choose how messages sent while working are handled", "zh-CN")).toBe("选择工作期间发送消息的处理方式");

    setUiLanguage("zh-CN");
    const target = { provider: "antigravity", ready: true };
    const call = vi.fn(async (method: string) => {
      if (method === "session.attach") return { ...baseSnapshot, settingsTarget: target };
      if (method === "session.settings.choices") {
        return {
          ...target,
          modelAvailable: true,
          accessAvailable: false,
          queueModeAvailable: true,
          models: [{ id: "neon", name: "Gemini Neon", efforts: [], defaultEffort: null }],
          accessModes: [],
          queueModes: [
            { id: "queue", name: "Queue", allowed: true },
            { id: "steer", name: "Steer", allowed: true },
          ],
          current: { model: "neon", effort: null, accessMode: null, queueMode: "queue" },
          effective: { model: "neon", effort: null, accessMode: null, queueMode: "queue" },
          defaults: { model: "neon", accessMode: null, queueMode: "queue" },
        };
      }
      return {};
    });

    render(React.createElement(SessionControls, { client: { call }, threadId: "queue-mode-zh", onItems: vi.fn() }));
    await screen.findByLabelText("选择发送模式");
    const input = screen.getByRole("textbox", { name: "发送到原会话" });
    fireEvent.change(input, { target: { value: "排队测试" } });
    expect(await screen.findByRole("button", { name: "排队" })).toBeEnabled();
    await act(async () => {});
  });
});
