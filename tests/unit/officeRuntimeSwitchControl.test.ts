import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OfficeRuntimeSwitch } from "../../src/features/office/components/OfficeRuntimeSwitch";
import type { SessionClient } from "../../src/features/office/components/SessionControls";

afterEach(cleanup);

it("uses the existing Office client to select and reports the target separately from the finishing backend", async () => {
  let notify: Parameters<NonNullable<SessionClient["onEvent"]>>[0];
  const client: SessionClient = {
    onEvent(handler) { notify = handler; return () => {}; },
    call: vi.fn(async (method: string) => {
      if (method === "office.runtime.status") return { target: { id: "codex", ready: true }, draining: [] };
      notify({ event: "office.runtime.changed", payload: { target: { id: "antigravity", ready: true }, draining: [{ id: "codex" }] } });
      return {};
    }),
  };
  render(React.createElement(OfficeRuntimeSwitch, { client, disabled: false }));
  fireEvent.click(await screen.findByRole("button", { name: /Switch backend.*Antigravity/ }));
  await waitFor(() => expect(client.call).toHaveBeenCalledWith("office.runtime.select", { provider: "antigravity" }));
  expect(screen.getByRole("status").textContent).toMatch(/Ready.*Codex Pending Close/);
  expect((screen.getByRole("button", { name: /Switch backend.*Codex/ }) as HTMLButtonElement).disabled).toBe(false);
});

describe("manual runtime recovery", () => {
  const unavailable = { target: { id: "codex", ready: false }, draining: [], error: "Backend failed to start" };
  const runtimeView = (gatewayConnected: boolean, draining: { id: string }[] = []) => {
    const call = vi.fn(async (method: string, _params: unknown) => method === "office.runtime.status" ? { ...unavailable, draining } : {});
    render(React.createElement(OfficeRuntimeSwitch, { client: { call }, disabled: !gatewayConnected }));
    return call;
  };

  it.each([["Retry", "codex"], ["Switch backend · Antigravity", "antigravity"]])(
    "allows %s while connected", async (button, provider) => {
      const call = runtimeView(true);
      const recovery = await screen.findByRole("button", { name: button });
      expect(recovery).toBeEnabled();
      fireEvent.click(recovery);
      expect(call.mock.calls.filter(([method]) => method === "office.runtime.select")).toEqual([["office.runtime.select", { provider }]]);
      await act(async () => {});
    },
  );

  it("keeps both recovery actions disabled when disconnected", async () => {
    const call = runtimeView(false);
    expect(await screen.findByRole("button", { name: "Retry" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Switch backend · Antigravity" })).toBeDisabled();
    expect(call.mock.calls.some(([method]) => method === "office.runtime.select")).toBe(false);
  });

  it("allows switching back to a backend still finishing work", async () => {
    runtimeView(true, [{ id: "antigravity" }]);
    expect(await screen.findByRole("button", { name: "Retry" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Switch backend · Antigravity" })).toBeEnabled();
  });
});

it("offers the DeepSeek SDK backend and can switch back to either original runtime", async () => {
  const call = vi.fn(async (method: string, params: unknown) => ({
    target: { id: method === "office.runtime.select" ? (params as { provider: string }).provider : "codex", ready: true }, draining: [],
  }));
  render(React.createElement(OfficeRuntimeSwitch, { client: { call }, disabled: false }));
  fireEvent.click(await screen.findByRole("button", { name: /Switch backend.*DeepSeek/ }));
  expect(call).toHaveBeenCalledWith("office.runtime.select", { provider: "deepseek" });
  await screen.findByRole("button", { name: /Switch backend.*Codex/ });
  expect(screen.getByRole("button", { name: /Switch backend.*Antigravity/ })).toBeTruthy();
});
