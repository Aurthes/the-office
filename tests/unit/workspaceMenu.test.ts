import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceMenu } from "@/features/office/components/WorkspaceMenu";
afterEach(cleanup);
it("dismisses without selecting and supports keyboard focus and the real catalog conditions", () => {
  const select = vi.fn();
  render(React.createElement(WorkspaceMenu, { onSelect: select, hasTaskProgress: false }));
  const trigger = screen.getByRole("button", { name: "Workspace" });
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  expect(screen.getByRole("menuitem", { name: "Files" })).toHaveFocus();
  expect(screen.queryByRole("menuitem", { name: "Task progress" })).toBeNull();
  expect(screen.getByRole("menuitem", { name: "Terminal" })).toBeTruthy();
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  expect(screen.getByRole("menuitem", { name: "Central Monitor" })).toHaveFocus();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(trigger).toHaveFocus(); expect(trigger).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(trigger); fireEvent.pointerDown(document.body);
  expect(screen.queryByRole("menu")).toBeNull(); expect(select).not.toHaveBeenCalled();
  fireEvent.click(trigger); fireEvent.click(screen.getByRole("menuitem", { name: "Preview" }));
  expect(select).toHaveBeenCalledWith("preview"); expect(trigger).toHaveFocus();
  fireEvent.click(trigger); fireEvent.click(screen.getByRole("menuitem", { name: "Central Monitor" }));
  expect(select).toHaveBeenCalledWith("monitor"); expect(trigger).toHaveFocus();
});

it("always exposes Central Monitor even when terminal, native views, and task progress are unavailable", () => {
  const select = vi.fn();
  render(React.createElement(WorkspaceMenu, { onSelect: select, terminalAvailable: false, nativeViews: false, hasTaskProgress: false }));
  fireEvent.click(screen.getByRole("button", { name: "Workspace" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Central Monitor" }));
  expect(select).toHaveBeenCalledWith("monitor");
});
