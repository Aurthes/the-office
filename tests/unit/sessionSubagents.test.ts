import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionSubagents, SubagentMenu } from "@/features/office/components/SessionSubagents";
import { SessionTranscript } from "@/features/office/components/SessionTranscript";
import type { LiveSessionItem, SessionClient } from "@/features/office/components/SessionControls";
vi.mock("@/features/office/components/SessionMarkdown", () => ({ SessionMarkdown: ({ content }: { content: string }) => React.createElement("div", null, content) }));
afterEach(cleanup);
const member = (status = "running", childThreadId = "child") => ({ parentThreadId: "parent", childThreadId, title: "Ada", status, observedAt: 1 });
function fixture(agents = [member()]) {
  let event: ((e: { event: string; payload?: unknown }) => void) | undefined;
  let status: ((s: "connected" | "connecting" | "disconnected") => void) | undefined;
  let gap: ((g: { expected: number; received: number }) => void) | undefined;
  const call = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
    const p = params as Record<string, unknown>;
    return method === "session.subagent.list" ? { threadId: p.threadId, agents } : { threadId: p.threadId, parentThreadId: "parent", childThreadId: p.childThreadId, readOnly: true, status: "completed", observedAt: 2, messages: [{ id: "result", role: "assistant", content: "Child result" }], nextCursor: null };
  });
  const client: SessionClient = { call, onEvent: fn => { event = fn; return () => {}; }, onStatus: fn => { status = fn; return () => {}; }, onGap: fn => { gap = fn; return () => {}; } };
  const view = () => React.createElement(SessionSubagents, { client, threadId: "employee" }, React.createElement(SubagentMenu));
  return { call, client, view, event: (payload: unknown, name = "session.subagent.status") => event?.({ event: name, payload }), status: (s: "connected" | "connecting" | "disconnected") => status?.(s), gap: () => gap?.({ expected: 1, received: 3 }) };
}
it("removes all collaboration from chat rather than putting it into Work process", () => {
  const messages: LiveSessionItem[] = ["spawnAgent", "activity", "wait"].map(tool => ({ id: tool, role: "tool", content: "PRIVATE CALL ROW", collaboration: { parentThreadId: "parent", itemId: tool, tool, prompt: "subagent task", agents: [{ threadId: "child", status: "running" }] } }));
  messages.push({ id: "final", role: "assistant", phase: "final_answer", content: "Parent summary" });
  const html = renderToStaticMarkup(React.createElement(SessionTranscript, { messages }));
  expect(html).toContain("Parent summary"); expect(html).not.toContain("PRIVATE CALL ROW"); expect(html).not.toContain("Work process"); expect(html).not.toContain("Subagent collaboration");
});
it.each([{ agents: [] }, { agents: [member("unknown")] }, { agents: [member("idle")] }, { agents: [member("notLoaded")] }])("hides the button without confirmed active members %j", async ({ agents }) => {
  const f = fixture(agents); await act(async () => { render(f.view()); });
  expect(screen.queryByRole("button", { name: "Active subagents" })).toBeNull();
});
it("first-loads active children without spawn history and reads details only on selection using native proof", async () => {
  const f = fixture(); await act(async () => { render(f.view()); });
  expect(f.call).toHaveBeenCalledExactlyOnceWith("session.subagent.list", { threadId: "employee" });
  fireEvent.click(screen.getByRole("button", { name: "Active subagents" }));
  await act(async () => { fireEvent.click(screen.getByRole("menuitem")); });
  expect(f.call).toHaveBeenLastCalledWith("session.subagent.history", { threadId: "employee", parentThreadId: "parent", childThreadId: "child", proof: "native-parent", title: "Ada" });
  expect(screen.getByRole("dialog")).toHaveTextContent("Read only"); expect(screen.getByRole("dialog")).toHaveTextContent("Child result");
});
it("removes terminal children and re-adds confirmed reuse while ignoring history and foreign events", async () => {
  const f = fixture(); await act(async () => { render(f.view()); });
  act(() => f.event({ threadId: "foreign", ...member("completed") }));
  expect(screen.getByRole("button", { name: "Active subagents" })).toBeTruthy();
  act(() => f.event({ threadId: "employee", ...member("completed") }));
  expect(screen.queryByRole("button", { name: "Active subagents" })).toBeNull();
  act(() => f.event({ threadId: "employee", ...member(), historicalCall: true }));
  expect(screen.queryByRole("button", { name: "Active subagents" })).toBeNull();
  act(() => f.event({ threadId: "employee", ...member() }));
  expect(screen.getByRole("button", { name: "Active subagents" })).toBeTruthy();
  act(() => f.event({ threadId: "employee", ...member("interrupted") }));
  expect(screen.queryByRole("button", { name: "Active subagents" })).toBeNull();
});
it("invalidates active certainty on disconnect, restores on reconnect, and newer completion beats pending snapshot", async () => {
  const f = fixture(); await act(async () => { render(f.view()); });
  act(() => f.status("disconnected")); expect(screen.queryByRole("button", { name: "Active subagents" })).toBeNull();
  let resolve!: (v: unknown) => void; f.call.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  act(() => f.status("connected"));
  act(() => f.event({ threadId: "employee", ...member("completed") }));
  await act(async () => { resolve({ threadId: "employee", agents: [member()] }); });
  expect(screen.queryByRole("button", { name: "Active subagents" })).toBeNull();
  await act(async () => { f.gap(); });
  expect(screen.getByRole("button", { name: "Active subagents" })).toBeTruthy();
});
it("preserves a new reuse during delayed idle snapshot and drops an old employee response", async () => {
  const f = fixture([]); let resolve!: (v: unknown) => void;
  f.call.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  let view!: ReturnType<typeof render>; act(() => { view = render(f.view()); });
  act(() => f.event({ threadId: "employee", ...member() }));
  await act(async () => { resolve({ threadId: "employee", agents: [member("idle")] }); });
  expect(screen.getByRole("button", { name: "Active subagents" })).toBeTruthy();
  f.call.mockImplementationOnce(() => new Promise(r => { resolve = r; })); act(() => f.gap());
  await act(async () => { view.rerender(React.createElement(SessionSubagents, { key: "other", client: f.client, threadId: "other" }, React.createElement(SubagentMenu))); });
  await act(async () => { resolve({ threadId: "employee", agents: [member()] }); });
  expect(screen.queryByRole("button", { name: "Active subagents" })).toBeNull();
});
it("supports Escape, keyboard focus, outside close, and keeps details failures read only", async () => {
  const f = fixture(); await act(async () => { render(f.view()); });
  const button = screen.getByRole("button", { name: "Active subagents" }); fireEvent.keyDown(button, { key: "ArrowDown" });
  expect(screen.getByRole("menuitem")).toHaveFocus(); fireEvent.keyDown(screen.getByRole("menuitem"), { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull(); expect(button).toHaveFocus();
  fireEvent.click(button); fireEvent.pointerDown(document.body); expect(screen.queryByRole("menu")).toBeNull();
  f.call.mockRejectedValueOnce(Error("Native parent changed")); fireEvent.click(button);
  await act(async () => { fireEvent.click(screen.getByRole("menuitem")); });
  expect(screen.getByRole("dialog")).toHaveTextContent("Read only"); expect(screen.getByRole("alert")).toHaveTextContent("Native parent changed");
});

it("reloads on conversation reset and rejects a late snapshot from before the reset", async () => {
  const f = fixture([]); let resolve!: (v: unknown) => void;
  f.call.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  act(() => { render(f.view()); });
  await act(async () => { f.event({ threadId: "employee", historyEpoch: "new" }, "session.historyReset"); });
  await act(async () => { resolve({ threadId: "employee", agents: [member()] }); });
  expect(screen.queryByRole("button", { name: "Active subagents" })).toBeNull();
});
it("does not retain stale active certainty after a failed reconnect snapshot", async () => {
  const f = fixture(); await act(async () => { render(f.view()); });
  f.call.mockRejectedValueOnce(Error("snapshot unavailable"));
  await act(async () => { f.gap(); });
  expect(screen.queryByRole("button", { name: "Active subagents" })).toBeNull();
});

it("keeps a single parent activity on update and refuses detail without counting it as an active child", async () => {
  const f = fixture([]);
  let respond!: (value: unknown) => void;
  f.call.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
  act(() => { render(f.view()); });
  const event = (phase: string, threadId = "employee") => f.event({
    threadId, activity: { id: "parent-call", title: "Research", phase },
  }, "session.subagent.activity");
  act(() => event("requested", "other"));
  expect(screen.queryByRole("button", { name: "Subagent activity" })).toBeNull();
  act(() => event("requested"));
  const trigger = screen.getByRole("button", { name: "Subagent activity" });
  expect(trigger).toHaveTextContent(/^Subagent activity$/);
  fireEvent.click(trigger);
  expect(screen.getByRole("menuitem")).toHaveTextContent("Delegation observed");
  act(() => event("callFinished"));
  await act(async () => respond({ threadId: "employee", agents: [] }));
  const card = screen.getByRole("menuitem");
  expect(card).toHaveTextContent("Delegation call finished");
  expect(card).toHaveTextContent("Details unavailable");
  expect(card).toBeDisabled();
  fireEvent.click(card);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(f.call.mock.calls.map(([method]) => method)).toEqual(["session.subagent.list"]);
});

it("opens a Claude transcript even without a running status", async () => {
  const child = { ...member("unknown"), historyAvailable: true };
  const f = fixture([child]);
  await act(async () => { render(f.view()); });
  fireEvent.click(screen.getByRole("button", { name: "Subagent history" }));
  await act(async () => { fireEvent.click(screen.getByRole("menuitem")); });
  expect(screen.getByRole("dialog")).toHaveTextContent("Child result");
});
