import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionTranscript } from "../../src/features/office/components/SessionTranscript";
import { createRequire } from "node:module";
import { SessionTaskContext } from "../../src/features/office/components/SessionTaskContext";
afterEach(cleanup);

it("keeps the system-generated sender visible before a collapsed long handoff", () => {
  const { taskNotification } = createRequire(import.meta.url)("../../server/office-delegation");
  const taskId = "00000000-0000-4000-8000-000000000100", openTask = vi.fn();
  const content = taskNotification({ id: taskId, code: "T100", title: "Goal", revision: 1, phases: [] }, { state: "review", report: "Result. ".repeat(120), delivery: { sender: { source: "agent", id: "worker-id", name: "Worker name" } } });
  const view = render(React.createElement(SessionTaskContext.Provider, { value: openTask }, React.createElement(SessionTranscript, { messages: [{ id: "handoff", role: "user", content }] })));
  expect(screen.getByText("From agent: Worker name").tagName).toBe("STRONG");
  expect(screen.getByRole("button", { name: "Expand message" })).toHaveAttribute("aria-expanded", "false");
  expect(view.container.textContent).not.toContain("Sender not recorded");
  expect(view.container.textContent).not.toContain(taskId);
  expect(view.container.textContent).not.toContain("Task update");
  fireEvent.click(screen.getByRole("button", { name: "T100 · Goal" }));
  expect(openTask).toHaveBeenCalledWith(taskId);
});

const source = { threadId: "ceo", turnId: "original", itemId: "prompt", excerpt: "Full question text" };
const questions = [
  { id: "qa", summary: "Memory", sources: [source], parents: [{ id: "root", summary: "Parent question" }] },
  { id: "qb", summary: "Capacity", sources: [source] },
];

it("shows one task link per continuous work run and another on the final reply", () => {
  const a = { taskId: "task-a", taskTitle: "Release", phaseId: "p1", questions };
  const b = { taskId: "task-b", taskTitle: "Review" };
  const progress = (id: string, replyContext?: typeof b) => ({ id, turnId: "t", role: "assistant", phase: "commentary", content: id, replyContext });
  const nextPhase = { ...a, phaseId: "p2", questions: [questions[1]] };
  const messages = [progress("a1", a), { id: "call", turnId: "t", role: "tool", content: "command" },
    progress("a2", nextPhase), progress("b1", b), progress("a3", a), progress("plain"), progress("a4", a),
    { id: "final", turnId: "t", role: "assistant", phase: "final_answer", content: "Done", replyContext: a }];
  const original = JSON.stringify(messages), openTask = vi.fn();
  render(React.createElement(SessionTaskContext.Provider, { value: openTask }, React.createElement(SessionTranscript, { messages })));
  const work = screen.getByLabelText("Work process");
  (work as HTMLDetailsElement).open = true; fireEvent(work, new Event("toggle"));
  expect(within(work).getAllByTitle("Open task details").map(node => node.textContent)).toEqual(["Release", "Review", "Release", "Release"]);
  expect(within(work).queryByRole("separator")).toBeNull();
  fireEvent.click(within(work).getByRole("button", { name: "Review" }));
  fireEvent.click(within(screen.getByRole("article")).getByRole("button", { name: "Release" }));
  expect(openTask.mock.calls).toEqual([["task-b"], ["task-a"]]);
  expect(JSON.stringify(messages)).toBe(original);
});

it("renders no heading, placeholder, sources or empty spacing without a linked task", () => {
  const contexts = [undefined, { questions }, { taskTitle: "Old task", sources: [source] },
    { deliveries: [{ deliveryId: "one", taskId: "1" }, { deliveryId: "two", taskId: "2" }] }];
  const messages = contexts.map((replyContext, i) => ({ id: String(i), role: "assistant", content: "Answer " + i, replyContext }));
  render(React.createElement(SessionTaskContext.Provider, { value: vi.fn() }, React.createElement(SessionTranscript, { messages })));
  const articles = screen.getAllByRole("article");
  expect(articles.map(node => node.textContent)).toEqual(messages.map(message => "Assistant" + message.content));
  expect(screen.queryByRole("button")).toBeNull();
});

it("shows only the bound task and uses its ID even when titles match or a notice refers elsewhere", () => {
  const openTask = vi.fn();
  const deliveries = [{ deliveryId: "notice", taskId: "other", taskCode: "T802", taskTitle: "Ship" }];
  const messages = [
    { id: "reply", role: "assistant", content: "Done", replyContext: { taskId: "task", taskCode: "T801", taskTitle: "Ship", phaseTitle: "Verify", questions, deliveries } },
    { id: "notice-reply", role: "assistant", content: "Report", replyContext: { deliveries } },
    { id: "untitled", role: "assistant", content: "Started", replyContext: { taskId: "third", taskCode: "T803" } },
    { id: "legacy", role: "assistant", content: "Old", replyContext: { taskId: "fourth" } },
  ];
  render(React.createElement(SessionTaskContext.Provider, { value: openTask }, React.createElement(SessionTranscript, { messages })));
  const links = screen.getAllByRole("button");
  expect(links.map(link => link.textContent)).toEqual(["T801 · Ship", "T802 · Ship", "T803", "Open task details"]);
  for (const link of links) fireEvent.click(link);
  expect(openTask.mock.calls).toEqual([["task"], ["other"], ["third"], ["fourth"]]);
  expect(screen.getAllByRole("article")[0].textContent).toBe("AssistantT801 · ShipDone");
});

it("continues below each steer in a new work box while updates stay with their original calls", async () => {
  const initial = [
    { id: "question", turnId: "t", role: "user", content: "Check the code" },
    { id: "before", turnId: "t", role: "assistant", phase: "commentary", content: "Inspecting the code" },
    { id: "call", turnId: "t", role: "tool", content: "First command", status: "inProgress" },
  ];
  const view = render(React.createElement(SessionTranscript, { messages: initial, activeTurnId: "t" }));
  expect((screen.getByLabelText("Work process") as HTMLDetailsElement).open).toBe(false);
  const steer = { id: "steer", turnId: "t", role: "user", content: "Check the tests too" };
  view.rerender(React.createElement(SessionTranscript, { messages: [...initial, steer], activeTurnId: "t" }));
  expect((screen.getAllByLabelText("Work process")[0] as HTMLDetailsElement).open).toBe(false);
  const continued = [...initial, steer,
    { id: "after", turnId: "t", role: "assistant", phase: "commentary", content: "Inspecting the tests" },
    { id: "next-call", turnId: "t", role: "tool", content: "Second command" },
  ];
  view.rerender(React.createElement(SessionTranscript, { messages: continued, activeTurnId: "t" }));
  let groups = screen.getAllByLabelText("Work process") as HTMLDetailsElement[];
  expect(groups.map(group => group.open)).toEqual([false, false]);
  groups[1].open = true; fireEvent(groups[1], new Event("toggle"));
  expect([...view.container.children].map(node => node.getAttribute("data-message-id") || node.getAttribute("aria-label"))).toEqual(["question", "Work process", "steer", "Work process"]);
  expect(within(groups[1]).getByText("Inspecting the tests")).toBeVisible();
  fireEvent.click(groups[0].querySelector("summary")!);
  fireEvent.click(await within(groups[0]).findByText("Tool calls · 1 items"));
  await within(groups[0]).findByText("First command");
  view.rerender(React.createElement(SessionTranscript, { messages: continued.map(item => item.id === "call" ? { ...item, status: "completed", content: "First command completed" } : item), activeTurnId: "t" }));
  groups = screen.getAllByLabelText("Work process") as HTMLDetailsElement[];
  expect(within(groups[0]).getByText("First command completed")).toBeVisible();
  expect(within(groups[1]).queryByText("First command completed")).toBeNull();
  // A user can fold the latest work without subsequent streaming reopening it.
  fireEvent.click(groups[1].querySelector("summary")!);
  await waitFor(() => expect(groups[1].open).toBe(false));
  view.rerender(React.createElement(SessionTranscript, { messages: [...continued,
    { id: "delta", turnId: "t", role: "assistant", phase: "commentary", content: "Tests checked" },
  ], activeTurnId: "t" }));
  expect(screen.queryByText("Tests checked")).toBeNull();
  view.rerender(React.createElement(SessionTranscript, { messages: [...continued,
    { id: "steer-2", turnId: "t", role: "user", content: "Now check mobile" },
    { id: "mobile", turnId: "t", role: "assistant", phase: "commentary", content: "Checking mobile" },
  ], activeTurnId: "t" }));
  groups = screen.getAllByLabelText("Work process") as HTMLDetailsElement[];
  expect(groups).toHaveLength(3);
  expect(groups[2].open).toBe(false);
  groups[2].open = true; fireEvent(groups[2], new Event("toggle"));
  expect(within(groups[2]).getByText("Checking mobile")).toBeVisible();
  expect(screen.getByText("Now check mobile").closest("article")?.nextElementSibling).toBe(groups[2]);
});

it("keeps historical work in order around steers and visible answers, and opens only the searched work box", () => {
  const messages = [
    { id: "before", turnId: "t", role: "assistant", phase: "commentary", content: "Original work" },
    { id: "steer", turnId: "t", role: "user", content: "Change direction" },
    { id: "after", turnId: "t", role: "assistant", phase: "commentary", content: "Steered work" },
    { id: "partial", turnId: "t", role: "assistant", phase: "partial_answer", content: "Partial response" },
    { id: "last", turnId: "t", role: "assistant", phase: "commentary", content: "Last check" },
    { id: "final", turnId: "t", role: "assistant", phase: "final_answer", content: "Final response" },
  ];
  const view = render(React.createElement(SessionTranscript, { messages, activeTurnId: "t" }));
  expect([...view.container.children].map(node => node.getAttribute("data-message-id") || node.getAttribute("aria-label"))).toEqual(["Work process", "steer", "Work process", "partial", "Work process", "final"]);
  expect(screen.getAllByLabelText("Work process").every(group => !(group as HTMLDetailsElement).open)).toBe(true);
  view.rerender(React.createElement(SessionTranscript, { messages, highlightedMessageId: "after" }));
  expect(screen.getAllByLabelText("Work process").map(group => (group as HTMLDetailsElement).open)).toEqual([false, true, false]);
  expect(screen.getByText("Steered work").closest("[data-message-id]")).toHaveAttribute("data-search-match", "true");
});

it("forks at the last answer of a completed turn, excluding work logs, user messages and the active turn",()=>{
  const onForkFrom=vi.fn(),messages=[
    {id:"u",turnId:"past",role:"user",content:"Earlier question"},
    {id:"c",turnId:"past",role:"assistant",phase:"commentary",content:"Checking"},
    {id:"p",turnId:"past",role:"assistant",phase:"partial_answer",content:"Partial"},
    {id:"a",turnId:"past",role:"assistant",phase:"final_answer",content:"Earlier answer"},
    {id:"b",turnId:"current",role:"assistant",phase:"final_answer",content:"Still streaming"},
    {id:"v",source:"voice" as const,role:"assistant",content:"Voice without a turn boundary"},
  ];
  const view=render(React.createElement(SessionTranscript,{messages,activeTurnId:"current",onForkFrom}));
  const buttons=screen.getAllByRole("button",{name:"Fork from here"});expect(buttons).toHaveLength(1);
  expect(buttons[0].closest("article")).toHaveTextContent("Earlier answer");fireEvent.click(buttons[0]);expect(onForkFrom).toHaveBeenCalledWith("past");
  view.rerender(React.createElement(SessionTranscript,{messages,onForkFrom,forkDisabled:true}));
  expect(screen.getAllByRole("button",{name:"Fork from here"})).toHaveLength(2);
  for(const button of screen.getAllByRole("button",{name:"Fork from here"}))expect(button).toBeDisabled();
});

it("defers native commentary and tools until expansion while leaving user, partial and final answers visible", async () => {
  render(React.createElement(SessionTranscript, { messages: [
    { id: "u", turnId: "t", role: "user", content: "Question" },
    { id: "c", turnId: "t", role: "assistant", phase: "commentary", content: "Investigating" },
    { id: "tool", turnId: "t", role: "tool", content: "echo fixture" },
    { id: "p", turnId: "t", role: "assistant", phase: "partial_answer", content: "Stable answer" },
    { id: "f", turnId: "t", role: "assistant", phase: "final_answer", content: "**Final answer**" },
    { id: "legacy", turnId: "old", role: "assistant", content: "Legacy answer" },
  ] }));
  const details = screen.getByLabelText("Work process") as HTMLDetailsElement;
  expect(details.open).toBe(false);
  expect(screen.queryByText("Investigating")).toBeNull();
  expect(screen.queryByText("echo fixture")).toBeNull();
  for (const text of ["Question", "Stable answer", "Final answer", "Legacy answer"]) expect(screen.getByText(text).closest("details")).toBeNull();
  fireEvent.click(screen.getByText("Work process · 2 items"));
  await screen.findByText("Investigating");
  expect(screen.queryByText("echo fixture")).toBeNull();
  fireEvent.click(screen.getByText("Tool calls · 1 items"));
  await screen.findByText("echo fixture");
  expect(screen.getByText("echo fixture")).toBeTruthy();
  expect(screen.getAllByLabelText("Work process")).toHaveLength(1);
});

it("keeps large folded logs out of the DOM and renders the latest items when reopened", async () => {
  const messages = Array.from({ length: 500 }, (_, i) => ({ id: `tool-${i}`, turnId: "long-turn", role: "tool", content: `Command ${i}` }));
  const image = { id: "image", turnId: "long-turn", role: "assistant", phase: "commentary", content: "![work image](https://example.com/work.png)" };
  const view = render(React.createElement(SessionTranscript, { messages: [...messages, image] }));
  expect(view.container.querySelectorAll("*").length).toBeLessThanOrEqual(4);
  expect(view.container.querySelector("img")).toBeNull();
  fireEvent.click(screen.getByText("Work process · 501 items"));
  await screen.findByText("Tool calls · 500 items");
  expect(screen.queryByText("Command 499")).toBeNull();
  fireEvent.click(screen.getByText("Tool calls · 500 items"));
  await screen.findByText("Command 499");
  expect(view.container.querySelector("pre")).toBeNull();
  expect(view.container.querySelector("img")).not.toBeNull();
  fireEvent.click(screen.getByText("Work process · 501 items"));
  await waitFor(() => expect(view.container.querySelector("pre")).toBeNull());
  expect(view.container.querySelector("img")).toBeNull();
  view.rerender(React.createElement(SessionTranscript, { messages: [...messages.slice(0, -1), { ...messages[499], content: "Updated result" }, image] }));
  expect(screen.queryByText("Updated result")).toBeNull();
  fireEvent.click(screen.getByText("Work process · 501 items"));
  await screen.findByText("Tool calls · 500 items");
  fireEvent.click(screen.getByText("Tool calls · 500 items"));
  await screen.findByText("Updated result");
  expect(screen.queryByText("Command 499")).toBeNull();
  expect(view.container.querySelector("pre")).toBeNull();
});

it("keeps tool parameters and output folded per individual tool item until that item is expanded", async () => {
  const view = render(React.createElement(SessionTranscript, { messages: [
    { id: "tool", turnId: "t", role: "tool", content: '\nfunctions.exec_command\n{"cmd":"FULL_ARGUMENTS_MARKER"}\nFULL_OUTPUT_MARKER', status: "inProgress", truncated: true },
    { id: "shell", turnId: "t", role: "tool", content: 'rg  -n "pattern" src\r\nSECOND_COMMAND_MARKER', status: "failed" },
  ] }));
  fireEvent.click(screen.getByText("Work process · 2 items"));
  await screen.findByText("Tool calls · 2 items");
  expect(view.container.textContent).not.toMatch(/FULL_ARGUMENTS_MARKER|FULL_OUTPUT_MARKER|SECOND_COMMAND_MARKER|This message is long/);
  expect(view.container.querySelector("pre, code")).toBeNull();
  fireEvent.click(screen.getByText("Tool calls · 2 items"));
  await screen.findByText("functions.exec_command");
  expect(screen.getByText('rg -n "pattern" src')).toBeInTheDocument();
  expect(screen.getByText("· In progress")).toBeInTheDocument();
  expect(screen.getByText("· Failed")).toBeInTheDocument();
  // Opening the Tool calls group keeps individual raw details collapsed.
  expect(view.container.querySelectorAll("pre")).toHaveLength(0);
  expect(view.container.textContent).not.toMatch(/FULL_ARGUMENTS_MARKER|FULL_OUTPUT_MARKER|SECOND_COMMAND_MARKER/);
  // Expanding the first tool reveals only its own raw payload, leaving the sibling collapsed.
  fireEvent.click(screen.getByText("functions.exec_command"));
  await waitFor(() => expect(view.container.querySelectorAll("pre")).toHaveLength(1));
  expect(view.container.textContent).toContain("FULL_ARGUMENTS_MARKER");
  expect(view.container.textContent).toContain("FULL_OUTPUT_MARKER");
  expect(view.container.textContent).not.toContain("SECOND_COMMAND_MARKER");
  // Expanding the second tool reveals its own raw payload.
  fireEvent.click(screen.getByText('rg -n "pattern" src'));
  await waitFor(() => expect(view.container.querySelectorAll("pre")).toHaveLength(2));
  expect(view.container.textContent).toContain("SECOND_COMMAND_MARKER");
});

it("renders one informative workSummary line per tool call and collapses raw details behind a per-item toggle", async () => {
  const view = render(React.createElement(SessionTranscript, { messages: [
    { id: "t1", turnId: "t", role: "tool", content: "cat /Users/ys/workspace/claw3d/src/SessionTranscript.tsx\nline 1\nline 2", status: "completed", workSummary: { key: "Reading files", target: "SessionTranscript.tsx" } },
    { id: "t2", turnId: "t", role: "tool", content: "vitest run tests/unit/sessionTranscript.test.ts\nPASS", status: "inProgress", workSummary: { key: "Running checks", target: "sessionTranscript.test.ts" } },
    { id: "t3", turnId: "t", role: "tool", content: "const rawCodeWall = 1;\nconsole.log(rawCodeWall);", status: "completed", workSummary: { key: "Using a tool" } },
  ] }));
  fireEvent.click(screen.getByText("Work process · 3 items"));
  fireEvent.click(await screen.findByText("Tool calls · 3 items"));
  const tools = within(screen.getByLabelText("Tool calls"));
  expect(await tools.findByText("Read files · SessionTranscript.tsx")).toBeVisible();
  expect(tools.getByText("Running checks · sessionTranscript.test.ts")).toBeVisible();
  expect(tools.getByText("Used tools")).toBeVisible();
  expect(view.container.textContent).not.toContain("rawCodeWall");
  expect(view.container.querySelectorAll("pre")).toHaveLength(0);
  fireEvent.click(tools.getByText("Read files · SessionTranscript.tsx"));
  await waitFor(() => expect(view.container.querySelectorAll("pre")).toHaveLength(1));
  expect(view.container.textContent).toContain("line 1");
  expect(view.container.textContent).not.toContain("PASS");
  expect(view.container.textContent).not.toContain("rawCodeWall");
});

it("defers long call payloads and keeps their headings short when expanded", async () => {
  const full = `functions.exec ${"argument ".repeat(1000)}HIDDEN_TAIL_MARKER`;
  const view = render(React.createElement(SessionTranscript, { messages: [{ id: "long", role: "tool", content: full }] }));
  fireEvent.click(screen.getByText("Work process · 1 items"));
  await screen.findByText("Tool calls · 1 items");
  expect(view.container.innerHTML).not.toContain("HIDDEN_TAIL_MARKER");
  expect(view.container.innerHTML).not.toContain(full);
  fireEvent.click(screen.getByText("Tool calls · 1 items"));
  const summary = await screen.findByText(/^functions\.exec.*…$/);
  expect(summary.textContent?.length).toBeLessThanOrEqual(120);
  expect(summary.textContent).toMatch(/…$/);
  expect(view.container.querySelector("pre")).toBeNull();
  fireEvent.click(summary);
  await waitFor(() => expect(view.container.querySelector("pre")?.textContent).toBe(full));
});

it("opens current work on request, separates tool batches, and folds when the official answer starts", async () => {
  const messages = [
    { id: "c1", turnId: "running", role: "assistant", phase: "commentary", content: "Checking the files" },
    { id: "t1", turnId: "running", role: "tool", content: "First command\nFIRST_RESULT" },
    { id: "t2", turnId: "running", role: "tool", content: "Second command" },
    { id: "c2", turnId: "running", role: "assistant", phase: "commentary", content: "Now verifying the result" },
    { id: "t3", turnId: "running", role: "tool", content: "Third command" },
  ];
  const view = render(React.createElement(SessionTranscript, { messages, activeTurnId: "running" }));
  const work = screen.getByLabelText("Work process") as HTMLDetailsElement; expect(work.open).toBe(false); work.open = true; fireEvent(work, new Event("toggle"));
  expect(screen.getByText("Checking the files")).toBeVisible();
  expect(screen.getByText("Now verifying the result")).toBeVisible();
  expect(screen.getAllByLabelText("Tool calls").map(node => (node as HTMLDetailsElement).open)).toEqual([false, false]);
  expect(screen.queryByText("First command")).toBeNull();
  fireEvent.click(screen.getByText("Tool calls · 2 items"));
  await screen.findByText("First command");
  expect(view.container.textContent).not.toContain("FIRST_RESULT");
  fireEvent.click(screen.getByText("First command"));
  await waitFor(() => expect(view.container.textContent).toContain("FIRST_RESULT"));
  expect(screen.queryByText("Third command")).toBeNull();
  const final = { id: "final", turnId: "running", role: "assistant", phase: "final_answer", content: "" };
  view.rerender(React.createElement(SessionTranscript, { messages: [...messages, final], activeTurnId: "running" }));
  expect((screen.getByLabelText("Work process") as HTMLDetailsElement).open).toBe(false);
  expect(screen.queryByText("Checking the files")).toBeNull();
  view.rerender(React.createElement(SessionTranscript, { messages: [...messages, { ...final, content: "Official response" }], activeTurnId: "running" }));
  expect(screen.getByText("Official response")).toBeVisible();
  fireEvent.click(screen.getByText("Work process · 5 items"));
  await screen.findByText("Checking the files");
  view.rerender(React.createElement(SessionTranscript, { messages: [...messages, { ...final, content: "Official response continues" }], activeTurnId: null }));
  expect((screen.getByLabelText("Work process") as HTMLDetailsElement).open).toBe(true);
});

it("respects a manual fold during streaming and closes unfinished work when the task stops", async () => {
  const messages = [{ id: "c", turnId: "t", role: "assistant", phase: "commentary", content: "In progress" }];
  const view = render(React.createElement(SessionTranscript, { messages, activeTurnId: "t" }));
  expect((screen.getByLabelText("Work process") as HTMLDetailsElement).open).toBe(false);
  view.rerender(React.createElement(SessionTranscript, { messages: [{ ...messages[0], content: "Still in progress" }], activeTurnId: "t" }));
  expect(screen.queryByText("Still in progress")).toBeNull();
  fireEvent.click(screen.getByText("Work process · 1 items"));
  await screen.findByText("Still in progress");
  view.rerender(React.createElement(SessionTranscript, { messages, activeTurnId: null }));
  expect((screen.getByLabelText("Work process") as HTMLDetailsElement).open).toBe(false);
});

it("leaves historical turns folded when a different turn is running", () => {
  render(React.createElement(SessionTranscript, { activeTurnId: "new", messages: [
    { id: "old", turnId: "old", role: "assistant", phase: "commentary", content: "Old work" },
    { id: "new", turnId: "new", role: "assistant", phase: "commentary", content: "Current work" },
  ] }));
  expect(screen.getAllByLabelText("Work process").map(node => (node as HTMLDetailsElement).open)).toEqual([false, false]);
  const current = screen.getAllByLabelText("Work process")[1] as HTMLDetailsElement; current.open = true; fireEvent(current, new Event("toggle"));
  expect(screen.queryByText("Old work")).toBeNull();
  expect(screen.getByText("Current work")).toBeVisible();
});

it("shows voice questions without protocol wrappers or a duplicate call-end bubble", () => {
  const input = "Confirm how this works in the office.";
  render(React.createElement(SessionTranscript, { messages: [
    { id: "voice", role: "user", content: `<realtime_delegation><input>${input}</input><transcript_delta>assistant: Still checking.</transcript_delta></realtime_delegation>` },
    { id: "flush", role: "user", content: '<realtime_delegation><source>transcript_tail_flush</source><input>The user just ended their realtime session.</input><transcript_delta>user: Confirm how this works in the office.</transcript_delta></realtime_delegation>' },
    { id: "image", role: "user", content: "", assets: [{ source: "attachment:1", name: "image.png", url: "/api/session-assets?ref=image", kind: "image", attached: true }] },
  ] }));
  expect(screen.getByText(input)).toBeTruthy();
  expect(screen.getAllByRole("article", { name: "You" })).toHaveLength(2);
  expect(screen.getByRole("img", { name: "image.png" })).toBeTruthy();
  expect(screen.queryByText(/realtime_delegation|Handoff|just ended|Still checking/)).toBeNull();
});

it("shows each message's own time below its content, with the full date on hover", () => {
  const sent = Date.UTC(2026, 10, 2, 8, 12, 3), replied = sent + 95000;
  const view = render(React.createElement(SessionTranscript, { messages: [
    { id: "timed-user", role: "user", content: "A timed question", timestamp: sent },
    { id: "timed-assistant", role: "assistant", content: "A timed answer", timestamp: replied },
    { id: "legacy-no-time", role: "assistant", content: "An older answer" },
    { id: "invalid-time", role: "assistant", content: "Unknown time", timestamp: Number.NaN },
  ] }));
  const times = [...view.container.querySelectorAll("time")];
  expect(times.map(time => time.dateTime)).toEqual(["2026-11-02T08:12:03.000Z", "2026-11-02T08:13:38.000Z"]);
  for (const time of times) { expect(time.textContent).toMatch(/\d{1,2}:\d{2}:\d{2}/); expect(time.title).toContain("2026"); }
  expect(screen.getByText("A timed question").closest("article")).toContainElement(times[0]);
  expect(screen.getByText("A timed answer").closest("article")).toContainElement(times[1]);
  expect(screen.getByText("An older answer").closest("article")?.querySelector("time")).toBeNull();
});

it("filters only explicit voice before grouping/fork/final calculations for live and history without mutating raw records",async()=>{
 const messages=[{id:'v-user',source:'voice' as const,voiceCallId:'call',role:'user',content:'Identical'}, {id:'plain',role:'user',content:'Identical'}, {id:'v-assistant',source:'voice' as const,role:'assistant',phase:'final_answer',turnId:'work',content:'Spoken only'}, {id:'comment',role:'assistant',phase:'commentary',turnId:'work',content:'Ordinary progress'}, {id:'tool',role:'tool',turnId:'work',content:'Normal tool'}, {id:'answer',role:'assistant',phase:'final_answer',turnId:'work',content:'Actual final'}, {id:'legacy',role:'assistant',content:'Legacy plain answer'}];
 const raw=JSON.stringify(messages),view=render(React.createElement(SessionTranscript,{messages,onForkFrom:vi.fn()}));
 expect(screen.getAllByText('Identical')).toHaveLength(1);expect(screen.queryByText('Spoken only')).toBeNull();expect(screen.getByText('Actual final')).toBeVisible();expect(screen.getByText('Legacy plain answer')).toBeVisible();
 fireEvent.click(screen.getByText('Work process · 2 items'));expect(await screen.findByText('Ordinary progress')).toBeVisible();expect(screen.getByText(/Tool calls · 1 item/)).toBeVisible();
 view.rerender(React.createElement(SessionTranscript,{messages:[...messages],onForkFrom:vi.fn()}));expect(screen.queryByText('Spoken only')).toBeNull();expect(JSON.stringify(messages)).toBe(raw);
});
it("does not treat a completed voice segment as a final task answer",()=>{
 render(React.createElement(SessionTranscript,{activeTurnId:'active',messages:[{id:'log',role:'assistant',phase:'commentary',turnId:'active',content:'Still doing normal work'},{id:'voice-done',source:'voice',role:'assistant',phase:'final_answer',turnId:'active',content:'Not a task final'}]}));
 const work=screen.getByLabelText('Work process') as HTMLDetailsElement;expect(work.open).toBe(false);work.open=true;fireEvent(work, new Event("toggle"));
 expect(screen.getByText('Still doing normal work')).toBeVisible();expect(screen.queryByText('Not a task final')).toBeNull();
});

it('filters explicit delegated voice in the common live/history display while retaining ordinary final and tool results',()=>{
 render(React.createElement(SessionTranscript,{messages:[{id:'delegated',source:'voice-delegation',role:'user',content:'Hidden voice input'},{id:'spoken',source:'voice',role:'assistant',content:'Hidden speech'},{id:'typed',role:'user',content:'Explain <realtime_delegation> as a label'},{id:'final',role:'assistant',phase:'final_answer',content:'Final deliverable'},{id:'tool',role:'tool',content:'Tool result'}]}));expect(screen.queryByText('Hidden voice input')).toBeNull();expect(screen.queryByText('Hidden speech')).toBeNull();expect(screen.getByText('Final deliverable')).toBeTruthy();expect(screen.getByText(/Explain/)).toBeTruthy();expect(screen.getByLabelText('Work process')).toBeTruthy();
});

it("surfaces still-inProgress tools in the bottom live WorkProcess below interim progress text and settles cleanly on completion", async () => {
  const user = { id: "u1", turnId: "t1", role: "user", content: "Run the remote build" };
  const doneTool = { id: "tool-1", turnId: "t1", role: "tool", content: "cat config.json", status: "completed", workSummary: { key: "Reading files", target: "config.json" } };
  const runningTool = { id: "tool-2", turnId: "t1", role: "tool", content: "python3 build.py --target all\nCompiling...", status: "inProgress", workSummary: { key: "Running a script", target: "build.py" } };
  const interim = { id: "msg-1", turnId: "t1", role: "assistant", content: "Remote build started; waiting for completion." };

  const view = render(React.createElement(SessionTranscript, {
    messages: [user, doneTool, runningTool, interim],
    activeTurnId: "t1",
    workActivity: { turnId: "t1", key: "Running a script", target: "build.py" },
  }));

  expect([...view.container.children].map(node => node.getAttribute("data-message-id") || node.getAttribute("aria-label")))
    .toEqual(["u1", "Work process", "msg-1", "Work process"]);
  expect(view.container.textContent).not.toContain("Work process · 0 items");

  const groups = screen.getAllByLabelText("Work process") as HTMLDetailsElement[];
  expect(within(groups[0]).getByText("Work process · 1 items")).toBeVisible();
  expect(within(groups[0]).getByRole("status")).toHaveTextContent("Read files · config.json");
  expect(within(groups[1]).getByText("Work process · 1 items")).toBeVisible();
  expect(within(groups[1]).getByRole("status")).toHaveTextContent("Running a script · build.py");

  // Expanding the live bottom WorkProcess reveals the active tool and its details.
  fireEvent.click(within(groups[1]).getByText("Work process · 1 items"));
  fireEvent.click(await within(groups[1]).findByText("Tool calls · 1 items"));
  const liveTools = within(within(groups[1]).getByLabelText("Tool calls"));
  expect(await liveTools.findByText("Running a script · build.py")).toBeVisible();
  expect(liveTools.getByText("· In progress")).toBeVisible();
  fireEvent.click(liveTools.getByText("Running a script · build.py"));
  await waitFor(() => expect(liveTools.getByText(/python3 build\.py --target all/)).toBeVisible());

  // Expanding the upper WorkProcess confirms completed tool is kept there without duplicating the active tool.
  fireEvent.click(within(groups[0]).getByText("Work process · 1 items"));
  fireEvent.click(await within(groups[0]).findByText("Tool calls · 1 items"));
  expect(await within(groups[0]).findByText("Read files · config.json")).toBeVisible();
  expect(within(groups[0]).queryByText(/build\.py/)).toBeNull();

  // Once build.py completes and the turn ends, both tools settle chronologically above the interim message with no duplicate or empty box.
  const finishedTool = { ...runningTool, status: "completed" };
  const finalReply = { id: "msg-2", turnId: "t1", role: "assistant", content: "Build passed." };
  view.rerender(React.createElement(SessionTranscript, {
    messages: [user, doneTool, finishedTool, interim, finalReply],
    activeTurnId: null,
  }));

  expect([...view.container.children].map(node => node.getAttribute("data-message-id") || node.getAttribute("aria-label")))
    .toEqual(["u1", "Work process", "msg-1", "msg-2"]);
  const settled = screen.getAllByLabelText("Work process") as HTMLDetailsElement[];
  expect(settled).toHaveLength(1);
  expect(within(settled[0]).getByText("Work process · 2 items")).toBeVisible();
  expect(within(settled[0]).getByRole("status")).toHaveTextContent("Ran scripts · build.py");
});

it("omits an empty upper WorkProcess when the only pre-message tool is still running, merges later active tools, and avoids '0 items' before the first tool", async () => {
  const user = { id: "u1", turnId: "t2", role: "user", content: "Start build" };
  const view = render(React.createElement(SessionTranscript, {
    messages: [user],
    activeTurnId: "t2",
    workActivity: { turnId: "t2", key: "Working on the response" },
  }));
  // Before any tool arrives, keep a clean working indicator rather than "Work process · 0 items".
  const initialWork = screen.getByLabelText("Work process") as HTMLDetailsElement;
  expect(initialWork.textContent).toContain("Work process");
  expect(initialWork.textContent).not.toContain("0 items");
  expect(within(initialWork).getByRole("status")).toHaveTextContent("Working on the response");

  // Only one inProgress tool before interim assistant message -> no empty upper WorkProcess box.
  const runningTool = { id: "tool-a", turnId: "t2", role: "tool", content: "build.py", status: "inProgress", workSummary: { key: "Running a script", target: "build.py" } };
  const interim = { id: "msg-a", turnId: "t2", role: "assistant", content: "Build is underway." };
  view.rerender(React.createElement(SessionTranscript, {
    messages: [user, runningTool, interim],
    activeTurnId: "t2",
    workActivity: { turnId: "t2", key: "Running a script", target: "build.py" },
  }));
  expect([...view.container.children].map(node => node.getAttribute("data-message-id") || node.getAttribute("aria-label")))
    .toEqual(["u1", "msg-a", "Work process"]);
  expect(screen.getByText("Work process · 1 items")).toBeVisible();

  // A second tool emitted after the interim message joins the same bottom live WorkProcess in chronological order.
  const secondTool = { id: "tool-b", turnId: "t2", role: "tool", content: "tail -f build.log", status: "inProgress", workSummary: { key: "Running a command", target: "build.log" } };
  view.rerender(React.createElement(SessionTranscript, {
    messages: [user, runningTool, interim, secondTool],
    activeTurnId: "t2",
    workActivity: { turnId: "t2", key: "Running a command", target: "build.log", parallel: 2 },
  }));
  expect([...view.container.children].map(node => node.getAttribute("data-message-id") || node.getAttribute("aria-label")))
    .toEqual(["u1", "msg-a", "Work process"]);
  fireEvent.click(screen.getByText("Work process · 2 items"));
  fireEvent.click(await screen.findByText("Tool calls · 2 items"));
  const mergedTools = within(screen.getByLabelText("Tool calls"));
  expect(await mergedTools.findByText("Running a script · build.py")).toBeVisible();
  const renderedSummaries = mergedTools.getAllByText(/Running a /).map(node => node.textContent);
  expect(renderedSummaries).toEqual(["Running a script · build.py", "Running a command · build.log"]);
});

it("surfaces post-steer inProgress tools below post-steer interim text without moving pre-steer tools across the steer boundary", async () => {
  const messages = [
    { id: "u1", turnId: "t3", role: "user", content: "Initial request" },
    { id: "pre-tool", turnId: "t3", role: "tool", content: "pre-steer cmd", status: "inProgress" },
    { id: "steer", turnId: "t3", role: "user", content: "Also run build" },
    { id: "post-tool", turnId: "t3", role: "tool", content: "post-steer build.py", status: "inProgress", workSummary: { key: "Running a script", target: "build.py" } },
    { id: "post-interim", turnId: "t3", role: "assistant", content: "Started post-steer build." },
  ];
  const view = render(React.createElement(SessionTranscript, { messages, activeTurnId: "t3" }));
  expect([...view.container.children].map(node => node.getAttribute("data-message-id") || node.getAttribute("aria-label")))
    .toEqual(["u1", "Work process", "steer", "post-interim", "Work process"]);
  const groups = screen.getAllByLabelText("Work process") as HTMLDetailsElement[];

  fireEvent.click(within(groups[0]).getByText("Work process · 1 items"));
  fireEvent.click(await within(groups[0]).findByText("Tool calls · 1 items"));
  expect(await within(groups[0]).findByText("pre-steer cmd")).toBeVisible();

  fireEvent.click(within(groups[1]).getByText("Work process · 1 items"));
  fireEvent.click(await within(groups[1]).findByText("Tool calls · 1 items"));
  expect(await within(groups[1]).findByText("Running a script · build.py")).toBeVisible();
  expect(within(groups[1]).queryByText("pre-steer cmd")).toBeNull();
});

it("highlights persisted escalation messages in transcript with bilingual badges and ignores non-escalation messages", async () => {
  const { setUiLanguage } = await import("@/lib/i18n/ui-language");
  setUiLanguage("en");
  const messages = [
    { id: "esc-plain", role: "user" as const, content: "**[Escalation · blocker] From agent: Leo**\n\nSummary: CI blocked\n\nNeed credentials" },
    { id: "esc-dept", role: "user" as const, content: "**[Escalation · decision] From agent: Tessa (Office)**\n\nSummary: Pick schema" },
    { id: "normal-user", role: "user" as const, content: "Regular message without escalation header" },
    { id: "assistant-quote", role: "assistant" as const, content: "**[Escalation · risk] From agent: Leo**\n\nQuoting header" },
  ];
  const view = render(React.createElement(SessionTranscript, { messages }));
  const plainCard = view.container.querySelector('[data-message-id="esc-plain"]');
  const deptCard = view.container.querySelector('[data-message-id="esc-dept"]');
  const normalCard = view.container.querySelector('[data-message-id="normal-user"]');
  const assistantCard = view.container.querySelector('[data-message-id="assistant-quote"]');

  expect(plainCard).toHaveAttribute("data-escalation", "blocker");
  expect(plainCard?.className).toContain("border-amber-400/50");
  expect(within(plainCard as HTMLElement).getByText("Escalation · Blocker")).toBeVisible();

  expect(deptCard).toHaveAttribute("data-escalation", "decision");
  expect(within(deptCard as HTMLElement).getByText("Escalation · Decision")).toBeVisible();

  expect(normalCard?.querySelector("[data-escalation-badge]")).toBeNull();
  expect(assistantCard?.querySelector("[data-escalation-badge]")).toBeNull();

  setUiLanguage("zh-CN");
  view.rerender(React.createElement(SessionTranscript, { messages }));
  expect(within(plainCard as HTMLElement).getByText("升级 · 阻塞")).toBeVisible();
  expect(within(deptCard as HTMLElement).getByText("升级 · 决策")).toBeVisible();
  setUiLanguage("en");
});
