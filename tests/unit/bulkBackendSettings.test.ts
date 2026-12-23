// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { OfficeRuntimeSwitch } from "@/features/office/components/OfficeRuntimeSwitch";

afterEach(cleanup);

it("previews before writing, reports partial failures, and reviews fresh routes on retry", async () => {
  const agents = ["cold", "old", "busy", "changed"].map(threadId => ({ threadId, name: threadId, routeRevision: "0" }));
  const providers = [
    { id: "codex", ready: true, enabled: true, revision: "c" },
    { id: "deepseek", ready: true, enabled: true, revision: "d" },
    { id: "antigravity", ready: false, enabled: true },
  ];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === "office.runtime.status") return { providers, target: providers[0], draining: [] };
    if (method === "office.runtime.previewSwitch") return agents;
    if (method !== "office.runtime.switchAgent") throw Error(method);
    switch ((params as { threadId: string }).threadId) {
      case "cold": return { status: "switched" };
      case "old": await hold; return { status: "already" };
      case "busy": return { status: "skipped", reason: "Active turn" };
      default: throw Error("Route changed. Review again.");
    }
  });
  const client = { call };
  const panel = (disabled: boolean) => React.createElement(OfficeRuntimeSwitch, { client, disabled, renderSettings: () => null });
  const { rerender } = render(panel(true));
  const select = await screen.findByRole("combobox");
  expect(select.hasAttribute("disabled")).toBe(true);
  rerender(panel(false));
  expect(screen.getByRole("option", { name: "Antigravity" }).hasAttribute("disabled")).toBe(true);
  fireEvent.change(select, { target: { value: "deepseek" } });
  fireEvent.click(screen.getByText("Review switch"));
  await screen.findByText(/4 chats will be checked/);
  expect(call).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByText("Confirm switch"));
  await screen.findByText("Checked 1 of 4");
  release();
  await screen.findByText("Review again");
  for (const label of ["Switched", "Already on target", "Skipped", "Failed"]) screen.getByText(label + " (1)");
  screen.getByText("busy · Active turn");
  screen.getByText("changed · Route changed. Review again.");
  expect(call.mock.calls.slice(2)).toEqual(agents.map(({ threadId, routeRevision }) =>
    ["office.runtime.switchAgent", { threadId, routeRevision, provider: "deepseek", targetRevision: "d" }]));
  fireEvent.click(screen.getByText("Review again"));
  await screen.findByText("Confirm switch");
  fireEvent.click(screen.getByText("Cancel"));
  expect(call).toHaveBeenCalledTimes(7);
});
