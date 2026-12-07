import React from "react";
import { render, screen, cleanup } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { SessionTranscript } from "../../src/features/office/components/SessionTranscript";
afterEach(cleanup);
it("keeps live work collapsed and replaces its safe activity while preserving expandable raw details", () => {
  const messages = [{ id: "t:tool", turnId: "t", role: "tool", content: "RAW_SECRET_COMMAND", status: "inProgress" }];
  const view = render(React.createElement(SessionTranscript, { messages: messages, activeTurnId: "t", workActivity: { turnId: "t", key: "Updating task", target: "T260" }, }));
  expect(screen.getByLabelText("Work process")).not.toHaveAttribute("open");
  expect(screen.getByRole("status")).toHaveTextContent("Updating task · T260"); expect(view.container.textContent).not.toContain("RAW_SECRET_COMMAND");
  view.rerender(React.createElement(SessionTranscript, { messages: messages, activeTurnId: "t", recoveryStatus: "Native connection · Reconnecting", workActivity: { turnId: "t", key: "Updating task" }, }));
  expect(screen.getByRole("status")).toHaveTextContent("Reconnecting"); expect(screen.getByRole("status")).not.toHaveTextContent("Updating task");
  view.rerender(React.createElement(SessionTranscript, { messages: messages, activeTurnId: "t", workActivity: { turnId: "old", key: "Updating task" }, }));
  expect(screen.queryByRole("status")).toBeNull();

});
it("does not call an old completed group current and supports the interval before the first item", () => {
  const view = render(React.createElement(SessionTranscript, { messages: [], activeTurnId: "new", workActivity: { turnId: "new", key: "Waiting for your answer" }, }));
  expect(screen.getByRole("status")).toHaveTextContent("Waiting for your answer");
  view.rerender(React.createElement(SessionTranscript, { messages: [{ id: "old", turnId: "old", role: "tool", content: "old action" }], }));
  expect(screen.queryByRole("status")).toBeNull(); expect(view.container.textContent).not.toContain("old action");
});
it("shows only the single latest past-tense action when collapsed after completion without chaining older actions", () => {
  const messages = [
    { id: "a", turnId: "past", role: "tool", content: "SECRET", status: "completed", workSummary: { key: "Reading files", target: "a.ts" } },
    { id: "b", turnId: "past", role: "tool", content: "SECRET", status: "completed", workSummary: { key: "Editing files", target: "b.ts" } },
    { id: "c", turnId: "past", role: "tool", content: "SECRET", status: "completed", workSummary: { key: "Running checks", target: "b.test.ts" } },
  ];
  const view = render(React.createElement(SessionTranscript, { messages }));
  expect(screen.getByRole("status")).toHaveTextContent(/^Ran checks · b\.test\.ts$/);
  expect(screen.getByRole("status")).not.toHaveTextContent("Edited files");
  expect(screen.getByRole("status")).not.toHaveTextContent("Read files");
  expect(screen.getByLabelText("Work process")).not.toHaveAttribute("open");
  expect(view.container.textContent).not.toContain("SECRET");
  view.rerender(React.createElement(SessionTranscript, { messages, activeTurnId: "past", workActivity: { turnId: "past", key: "Working on the response" } }));
  expect(screen.getByRole("status")).toHaveTextContent("Working on the response"); expect(screen.getByRole("status")).not.toHaveTextContent("Ran checks");
});
it("keeps the current action below a same-turn steer without relabeling the older work run", () => {
  const view = render(React.createElement(SessionTranscript, { activeTurnId: "t", workActivity: { turnId: "t", key: "Running checks" }, messages: [{ id: "tool", turnId: "t", role: "tool", content: "RAW", status: "inProgress" }, { id: "steer", turnId: "t", role: "user", content: "Check mobile too" }] }));
  const status = screen.getByRole("status"); expect(status).toHaveTextContent("Running checks");
  expect(view.container.querySelector('[data-message-id="steer"]')?.nextElementSibling?.contains(status)).toBe(true);
  expect(screen.getAllByLabelText("Work process")).toHaveLength(2); expect(view.container.textContent).not.toContain("RAW");
});

it("renders a specific safe target and public progress while connection recovery remains primary", () => {
  const view = render(React.createElement(SessionTranscript, { messages: [], activeTurnId: "t", workActivity: { turnId: "t", key: "Updating phase notes", target: "T260 · Verify mobile status", parallel: 2 } }));
  expect(screen.getByRole("status")).toHaveTextContent("Updating phase notes · T260 · Verify mobile status · 2 actions in progress");
  view.rerender(React.createElement(SessionTranscript, { messages: [], activeTurnId: "t", workActivity: { turnId: "t", key: "Reported tool progress", text: "Reading the deployment checklist" } }));
  expect(screen.getByRole("status")).toHaveTextContent("Reading the deployment checklist");
  view.rerender(React.createElement(SessionTranscript, { messages: [], activeTurnId: "t", recoveryStatus: "Office retry · 15 seconds", workActivity: { turnId: "t", key: "Reported tool progress", text: "Reading the deployment checklist" } }));
  expect(screen.getByRole("status")).toHaveTextContent("Office retry"); expect(screen.getByRole("status")).not.toHaveTextContent("Reading");
});

it("labels public intent separately from observed action in one collapsed status", () => {
  const view=render(React.createElement(SessionTranscript,{messages:[],activeTurnId:"t",workActivity:{turnId:"t",key:"Reading files",target:"codex-session-controls.js",report:{source:"commentary",text:"I will verify the progress integration."}}}));
  expect(screen.getByRole("status")).toHaveTextContent("Last update: I will verify the progress integration. · Reading files · codex-session-controls.js");
  expect(screen.getAllByRole("status")).toHaveLength(1);expect(screen.getByLabelText("Work process")).not.toHaveAttribute("open");
  view.rerender(React.createElement(SessionTranscript,{messages:[],activeTurnId:"t",recoveryStatus:"Native reconnecting",workActivity:{turnId:"t",key:"Reading files",report:{source:"summary",text:"Checking lifecycle identity"}}}));
  expect(screen.getByRole("status")).toHaveTextContent("Native reconnecting");expect(screen.getByRole("status")).not.toHaveTextContent("Checking");
});
it("shows a public plan without pretending it is a command and preserves finished targets and public context", () => {
  const view=render(React.createElement(SessionTranscript,{messages:[],activeTurnId:"t",workActivity:{turnId:"t",key:"Working on the response",parallel:0,report:{source:"plan",text:"Validate reconnect identity"}}}));
  expect(screen.getByRole("status")).toHaveTextContent("Plan update: Validate reconnect identity");expect(screen.getByRole("status")).not.toHaveTextContent("Working on the response");
  view.rerender(React.createElement(SessionTranscript,{messages:[{id:"note",turnId:"past",role:"assistant",phase:"commentary",content:"Previously stated",status:"completed",publicProgress:{source:"commentary",text:"Validate reconnect identity"}},{id:"read",turnId:"past",role:"tool",content:"RAW_COMMAND",status:"completed",workSummary:{key:"Reading task",target:"T260 · Public progress"}}]}));
  expect(screen.getByRole("status")).toHaveTextContent("Last update: Validate reconnect identity · Read task · T260 · Public progress");expect(view.container.textContent).not.toContain("RAW_COMMAND");
});
it("keeps a completed action past tense during the remaining turn", () => {
  render(React.createElement(SessionTranscript,{messages:[],activeTurnId:"t",workActivity:{turnId:"t",key:"Working on the response",lastAction:{key:"Reading files",target:"recovery.ts"},report:{source:"summary",text:"Checking recovery consistency"}}}));
  expect(screen.getByRole("status")).toHaveTextContent("Public summary: Checking recovery consistency · Read files · recovery.ts");expect(screen.getByRole("status")).not.toHaveTextContent("Reading files");
});
