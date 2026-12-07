import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { OfficeRuntimeSwitch } from "../../src/features/office/components/OfficeRuntimeSwitch";
import type { SessionClient } from "../../src/features/office/components/SessionControls";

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
  expect(screen.getByRole("status").textContent).toMatch(/Ready.*Codex finishing existing work/);
  expect((screen.getByRole("button", { name: /Switch backend.*Codex/ }) as HTMLButtonElement).disabled).toBe(true);
});
