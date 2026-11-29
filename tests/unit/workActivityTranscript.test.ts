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
