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
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(React.createElement(SessionTranscript, { messages: [message(), message("other", "errored"), message("child", "completed", "wait"), { id: "final", turnId: "t", role: "assistant", phase: "final_answer", content: "Parent summary" }] }));
  expect(host.querySelector('[aria-label="Work process"]')).not.toHaveAttribute("open");
  expect(host.querySelector('[aria-label="Subagent collaboration"]')).toHaveTextContent("Subagents · 2");
  expect(host.querySelector('[aria-label="Subagent collaboration"]')).toHaveTextContent("0 running · 1 completed · 1 failed");
  expect(host.textContent).toContain("Parent summary");
});
it("does not infer a child from an unrelated send/wait call", () => {
  render(React.createElement(SessionTranscript, { messages: [message("peer", "running", "sendMessage")] }));
  expect(screen.queryByLabelText("Subagent collaboration")).toBeNull();
});
it("loads details only after selection, shows read-only results and ignores another parent's events", async () => {
  let event: ((e: { event: string; payload?: unknown }) => void) | undefined;
  const call = vi.fn(async () => ({ threadId: "employee", parentThreadId: "parent", childThreadId: "child", readOnly: true, status: "completed", observedAt: 1, messages: [{ id: "result", role: "assistant", phase: "final_answer", content: "Child result" }], nextCursor: null }));
  const client: SessionClient = { call, onEvent: fn => { event = fn; return () => {}; } };
  render(React.createElement(SessionSubagents, { client, threadId: "employee" }, React.createElement(SubagentCard, { items: [message()] })));
  expect(call).not.toHaveBeenCalled(); expand();
  await act(async () => { fireEvent.click(screen.getByText("Review child")); });
  expect(call).toHaveBeenCalledExactlyOnceWith("session.subagent.history", expect.objectContaining({ threadId: "employee", parentThreadId: "parent", childThreadId: "child", turnId: "t", itemId: "child:spawnAgent" }));
  expect(document.querySelector('[role="dialog"]')).toHaveTextContent("Read only"); expect(screen.getByText("Child result")).toBeInTheDocument();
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
