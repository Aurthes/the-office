import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionSubagents } from "@/features/office/components/SessionSubagents";
import { SessionTranscript } from "@/features/office/components/SessionTranscript";
import type { LiveSessionItem, SessionClient } from "@/features/office/components/SessionControls";
vi.mock("@/features/office/components/SessionMarkdown", () => ({ SessionMarkdown: ({ content }: { content: string }) => React.createElement("div", null, content) }));
afterEach(cleanup);
const message = (child = "child", status = "running", tool = "spawnAgent"): LiveSessionItem => ({ id: `t:${child}:${tool}`, turnId: "t", role: "tool", content: "", status: "completed", collaboration: { parentThreadId: "parent", itemId: `${child}:${tool}`, tool, callStatus: "completed", prompt: "Review " + child, agents: [{ threadId: child, status }] } });
const expand = () => { const node = screen.getByLabelText("Subagent collaboration") as HTMLDetailsElement; node.open = true; fireEvent(node, new Event("toggle")); };
it("shows children independently of collapsed tool logs and retains the parent's final answer", () => {
  render(React.createElement(SessionTranscript, { messages: [message(), message("other", "errored"), message("child", "completed", "wait"), { id: "final", turnId: "t", role: "assistant", phase: "final_answer", content: "Parent summary" }] }));
  expect(screen.getByLabelText("Work process")).not.toHaveAttribute("open");
  expect(screen.getByLabelText("Subagent collaboration")).toHaveTextContent("Subagents · 2");
  expect(screen.getByLabelText("Subagent collaboration")).toHaveTextContent("0 running · 1 completed · 1 failed");
  expect(screen.getByText("Parent summary")).toBeInTheDocument();
});
it("does not infer a child from an unrelated send/wait call", () => {
  render(React.createElement(SessionTranscript, { messages: [message("peer", "running", "sendMessage")] }));
  expect(screen.queryByLabelText("Subagent collaboration")).toBeNull();
});
it("loads details only after selection, shows read-only results and ignores another parent's events", async () => {
  let event: ((e: { event: string; payload?: unknown }) => void) | undefined;
  const call = vi.fn(async () => ({ threadId: "employee", parentThreadId: "parent", childThreadId: "child", readOnly: true, status: "completed", observedAt: 1, messages: [{ id: "result", role: "assistant", phase: "final_answer", content: "Child result" }], nextCursor: null }));
  const client: SessionClient = { call, onEvent: fn => { event = fn; return () => {}; } };
  render(React.createElement(SessionSubagents, { client, threadId: "employee", children: React.createElement(SessionTranscript, { messages: [message()] }) }));
  expect(call).not.toHaveBeenCalled(); expand();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Review child/ })); });
  expect(call).toHaveBeenCalledExactlyOnceWith("session.subagent.history", expect.objectContaining({ threadId: "employee", parentThreadId: "parent", childThreadId: "child", turnId: "t", itemId: "child:spawnAgent" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("Read only"); expect(screen.getByText("Child result")).toBeInTheDocument();
  act(() => { event?.({ event: "session.subagent.status", payload: { threadId: "another", parentThreadId: "parent", childThreadId: "child", status: "running", observedAt: 2 } }); });
  expect(screen.getByLabelText("Subagent collaboration")).toHaveTextContent("0 running · 1 completed");
  fireEvent.click(screen.getByRole("button", { name: "Close subagent details" })); expect(screen.queryByRole("dialog")).toBeNull();
});
it("keeps late detail responses with their selected child instead of replacing a newer selection", async () => {
  const pending: ((v: unknown) => void)[] = [];
  const client: SessionClient = { call: () => new Promise(resolve => { pending.push(resolve); }) };
  render(React.createElement(SessionSubagents, { client, threadId: "employee", children: React.createElement(SessionTranscript, { messages: [message("one"), message("two")] }) }));
  expand();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Review one/ })); });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Close subagent details" })); fireEvent.click(screen.getByRole("button", { name: /Review two/ })); });
  const page = (child: string) => ({ threadId: "employee", parentThreadId: "parent", childThreadId: child, readOnly: true, status: "completed", observedAt: 1, messages: [{ id: child, role: "assistant", content: "Result " + child }], nextCursor: null });
  await act(async () => { pending[1](page("two")); pending[0](page("one")); });
  expect(screen.getByRole("dialog")).toHaveTextContent("Result two"); expect(screen.queryByText("Result one")).toBeNull();
});
