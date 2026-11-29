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
  const work = html.match(/<details[^>]*aria-label="Work process"[^>]*>/)?.[0];
  expect(work).toBeDefined(); expect(work).not.toContain(" open");
  expect(html).toContain("Subagents · 2"); expect(html).toContain("0 running · 1 completed · 1 failed"); expect(html).toContain("Parent summary");
});
it("does not infer a child from an unrelated send/wait call", () => {
  expect(renderToStaticMarkup(React.createElement(SubagentCard, { items: [message("peer", "running", "sendMessage")] }))).toBe("");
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
