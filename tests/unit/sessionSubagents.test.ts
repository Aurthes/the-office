import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionSubagents, SubagentCard } from "@/features/office/components/SessionSubagents";
import { SessionTranscript } from "@/features/office/components/SessionTranscript";
import type { LiveSessionItem, SessionClient } from "@/features/office/components/SessionControls";
vi.mock("@/features/office/components/SessionMarkdown", () => ({ SessionMarkdown: ({ content }: { content: string }) => React.createElement("div", null, content) }));
afterEach(cleanup);
const message = (child = "child", status = "running", tool = "spawnAgent"): LiveSessionItem => ({ id: `t:${child}:${tool}`, turnId: "t", role: "tool", content: "", status: "completed", collaboration: { parentThreadId: "parent", itemId: `${child}:${tool}`, tool, callStatus: "completed", prompt: "Review " + child, agents: [{ threadId: child, status }] } });
const expand = () => { const node = screen.getByLabelText("Subagent collaboration") as HTMLDetailsElement; node.open = true; fireEvent(node, new Event("toggle")); };
it("shows children independently of collapsed tool logs and retains the parent's final answer", () => {
  const html = renderToStaticMarkup(React.createElement(SessionTranscript, { messages: [message(), message("other", "errored"), message("child", "completed", "wait"), { id: "final", turnId: "t", role: "assistant", phase: "final_answer", content: "Parent summary" }] }));
  expect(html.match(/aria-label="Subagent collaboration"/g)).toHaveLength(3);
  expect(html).toContain(" open"); expect(html).toContain("Parent summary");
  expect(html).toContain("Call received"); expect(html).toContain("Completed");
});
it("shows activity without an earlier spawn and does not invent a child for empty calls", () => {
  const activity = message("peer", "unknown", "activity");
  const html = renderToStaticMarkup(React.createElement(SessionTranscript, { messages: [activity] }));
  expect(html).toContain("Review peer"); expect(html).toContain("Unknown"); expect(html).not.toContain("Work process");
  activity.collaboration!.agents = [];
  expect(renderToStaticMarkup(React.createElement(SubagentCard, { items: [activity] }))).toContain("No child identity available yet");
});
it("separates failed receipts and completion notifications from child execution", () => {
  const activity = message("peer", "unknown", "activity");
  activity.collaboration!.source = "activity";
  activity.collaboration!.activityKind = "completed";
  const html = renderToStaticMarkup(React.createElement(SubagentCard, { items: [activity] }));
  expect(html).toContain("Subagent status update"); expect(html).not.toContain("Call received"); expect(html).toContain("Unknown");
  activity.collaboration!.source = undefined; activity.collaboration!.activityKind = undefined; activity.collaboration!.callStatus = "failed";
  expect(renderToStaticMarkup(React.createElement(SubagentCard, { items: [activity] }))).toContain("Call failed");
  expect(html).not.toContain("Subagent call"); expect(html).not.toContain(">Completed<");
});

it("keeps collaboration with its originating turn instead of moving it before a later user request", () => {
  const a = message("one"), b = { ...message("two"), turnId: "next" };
  const html = renderToStaticMarkup(React.createElement(SessionTranscript, { messages: [{ id: "first", role: "user", content: "First request" }, a, { id: "second", role: "user", content: "Second request" }, b] }));
  expect(html.indexOf("First request")).toBeLessThan(html.indexOf("Review one"));
  expect(html.indexOf("Review one")).toBeLessThan(html.indexOf("Second request"));
  expect(html.indexOf("Second request")).toBeLessThan(html.indexOf("Review two"));
});
it("does not let a sibling event suppress the selected child's read status or discard it on reconnect", async () => {
  let event: ((e: { event: string; payload?: unknown }) => void) | undefined, connection: ((s: "connected" | "connecting" | "disconnected") => void) | undefined;
  let resolve!: (v: unknown) => void;
  const client: SessionClient = { call: () => new Promise(r => { resolve = r; }), onEvent: fn => { event = fn; return () => {}; }, onStatus: fn => { connection = fn; return () => {}; } };
  render(React.createElement(SessionSubagents, { client, threadId: "employee" }, React.createElement(SubagentCard, { items: [message("one"), message("two")] })));
  expand(); await act(async () => { fireEvent.click(screen.getByText("Review two")); });
  await act(async () => {
    event?.({ event: "session.subagent.status", payload: { threadId: "employee", parentThreadId: "parent", childThreadId: "one", status: "completed", observedAt: 1 } });
    resolve({ threadId: "employee", parentThreadId: "parent", childThreadId: "two", readOnly: true, status: "completed", observedAt: 2, messages: [], nextCursor: null });
  });
  expect(screen.getByLabelText("Subagent collaboration")).toHaveTextContent("0 running · 2 completed");
  act(() => { connection?.("disconnected"); connection?.("connected"); });
  expect(screen.getByLabelText("Subagent collaboration")).toHaveTextContent("0 running · 2 completed");
});
it("loads details only after selection, shows read-only results and ignores another parent's events", async () => {
  let event: ((e: { event: string; payload?: unknown }) => void) | undefined;
  const call = vi.fn(async () => ({ threadId: "employee", parentThreadId: "parent", childThreadId: "child", readOnly: true, status: "completed", observedAt: 1, messages: [{ id: "result", role: "assistant", phase: "final_answer", content: "Child result" }], nextCursor: null }));
  const client: SessionClient = { call, onEvent: fn => { event = fn; return () => {}; } };
  render(React.createElement(SessionSubagents, { client, threadId: "employee" }, React.createElement(SubagentCard, { items: [message()] })));
  expect(call).not.toHaveBeenCalled(); expand();
  await act(async () => { fireEvent.click(screen.getByText("Review child")); });
  expect(call).toHaveBeenCalledExactlyOnceWith("session.subagent.history", expect.objectContaining({ threadId: "employee", parentThreadId: "parent", childThreadId: "child", turnId: "t", itemId: "child:spawnAgent" }));
  expect(document.querySelector('[role="dialog"]')).toHaveTextContent("Read only"); expect(document.querySelector('[role="dialog"]')).toHaveTextContent("Native thread ID: child"); expect(screen.getByText("Child result")).toBeInTheDocument();
  act(() => { event?.({ event: "session.subagent.status", payload: { threadId: "another", parentThreadId: "parent", childThreadId: "child", status: "running", observedAt: 2 } }); });
  expect(screen.getByLabelText("Subagent collaboration")).toHaveTextContent("0 running · 1 completed");
  fireEvent.click(screen.getByLabelText("Close subagent details")); expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it("keeps late detail responses with their selected child instead of replacing a newer selection", async () => {
  const pending: ((v: unknown) => void)[] = [];
  const client: SessionClient = { call: () => new Promise(resolve => { pending.push(resolve); }) };
  render(React.createElement(SessionSubagents, { client, threadId: "employee" }, React.createElement(SubagentCard, { items: [message("one"), message("two")] })));
  expand();
  await act(async () => { fireEvent.click(screen.getByText("Review one")); });
  await act(async () => { fireEvent.click(screen.getByLabelText("Close subagent details")); fireEvent.click(screen.getByText("Review two")); });
  const page = (child: string) => ({ threadId: "employee", parentThreadId: "parent", childThreadId: child, readOnly: true, status: "completed", observedAt: 1, messages: [{ id: child, role: "assistant", content: "Result " + child }], nextCursor: null });
  await act(async () => { pending[1](page("two")); pending[0](page("one")); });
  expect(document.querySelector('[role="dialog"]')).toHaveTextContent("Result two"); expect(screen.queryByText("Result one")).toBeNull();
});

it("uses icons and readable path labels, with stable disambiguation and no raw path or ID on cards", () => {
  const a = message("native-id-one"), b = message("native-id-two"), c = message("native-id-three");
  a.collaboration!.prompt = "/root/review_worker"; b.collaboration!.prompt = "/root/review_worker"; c.collaboration!.prompt = "";
  const element = React.createElement(SubagentCard, { items: [a,b,c] });
  const html = renderToStaticMarkup(element);
  expect(html).toContain("Review worker · 1"); expect(html).toContain("Review worker · 2"); expect(html).toContain("Subagent 3");
  expect(html).toContain("lucide-bot"); expect(html).not.toContain("/root/"); expect(html).not.toContain("native-id-");
  expect(renderToStaticMarkup(element)).toBe(html);
});

it("shows reuse at its own position and opens details with that event's proof", async () => {
  const reuse = message("child", "unknown", "activity");
  reuse.id = "reuse-item"; reuse.turnId = "reuse-turn"; reuse.collaboration!.itemId = "reuse-proof";
  const call = vi.fn(async () => ({ threadId: "employee", parentThreadId: "parent", childThreadId: "child", readOnly: true, status: "unknown", observedAt: 1, messages: [], nextCursor: null }));
  const { container } = render(React.createElement(SessionSubagents, { client: { call }, threadId: "employee" }, React.createElement(SessionTranscript, { messages: [{ id: "before", role: "user", content: "Before reuse" }, reuse, { id: "after", role: "user", content: "After reuse" }] })));
  const html = container.innerHTML;
  expect(html.indexOf("Before reuse")).toBeLessThan(html.indexOf("reuse-item"));
  expect(html.indexOf("reuse-item")).toBeLessThan(html.indexOf("After reuse"));
  expect(container.querySelector('details[aria-label="Subagent collaboration"]')).toHaveAttribute("open");
  expect(call).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByText("Review child")); });
  expect(call).toHaveBeenCalledExactlyOnceWith("session.subagent.history", expect.objectContaining({ itemId: "reuse-proof", turnId: "reuse-turn", childThreadId: "child" }));
});
