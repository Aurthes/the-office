import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GatewayResponseError } from "@/lib/gateway/errors";
import type { GatewayClient } from "@/lib/gateway/GatewayClient";
import { TaskBoard, type OfficeTodo } from "@/features/ring-ship/TaskBoard";
import { setUiLanguage } from "@/lib/i18n/ui-language";
beforeEach(() => {
  setUiLanguage("en");
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } });
});
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });
function fixture(scope?: string | null, overrides: Partial<OfficeTodo> = {}, taskId?: string) {
  const todo: OfficeTodo = { id: "todo", revision: 4, title: "Release app", documentation: "Verify the release", departmentId: "alpha", departmentName: "Alpha", assigneeId: "alice", assigneeName: "Alice", assigneeAvailable: true, status: "running", archived: false, progress: 0, phases: [{ id: "plan", title: "Plan release", notes: "Record evidence", elapsedMs: 3000, startedAt: null, completedAt: null }, { id: "verify", title: "Validate release", elapsedMs: 0, startedAt: null, completedAt: null }], events: [], ...overrides };
  const departments = [{ id: null, name: "Open Workspace", total: 0, running: 0, unassigned: 0 }, { id: "alpha", name: "Alpha", total: 1, running: 1, unassigned: 0 }];
  const call = vi.fn<(method: string, params: unknown) => Promise<unknown>>(async (method, params) => method === "todo.list" ? { todos: (todo.archived && !["done", "archived"].includes((params as { status?: string }).status || "")) ? [] : [todo], total: (todo.archived && !["done", "archived"].includes((params as { status?: string }).status || "")) ? 0 : 1, departments, agents: [{ id: "alice", name: "Alice", projectId: "alpha" }], serverTime: Date.now() } : { todo, serverTime: Date.now() });
  const client = { call, onEvent: vi.fn(() => () => {}) } as unknown as Pick<GatewayClient, "call" | "onEvent">;
  const props = { open: true, departmentId: scope, taskId, onClose: vi.fn(), onOpenSession: vi.fn(), connected: true, client };
  const view = render(createElement(TaskBoard, props));
  return { todo, call, props, ...view };
}
it("shows the backend task code in both the list and the existing detail view", async () => {
  const f = fixture(undefined, { code: "T37" });
  const card = await screen.findByTestId("todo-card");
  expect(within(card).getByText("T37")).toBeTruthy();
  fireEvent.click(await within(card).findByRole("button"));
  expect(await screen.findByRole("heading", { name: "T37 · Release app" })).toBeTruthy();
  expect(f.call).toHaveBeenCalledWith("todo.get", { id: f.todo.id });
});
it("separates the Owner and Assignee filters and displays both on cards and details", async () => {
  const f = fixture(undefined, { ownerId: "alice", ownerName: "Follow-up Alice", assigneeName: "Executor Alice" });
  await screen.findByRole("combobox", { name: "Task owner" });
  const card = await screen.findByTestId("todo-card");
  expect(card).toHaveTextContent("Owner: Follow-up Alice"); expect(card).toHaveTextContent("Assignee: Executor Alice");
  fireEvent.change(screen.getByRole("combobox", { name: "Task owner" }), { target: { value: "alice" } });
  fireEvent.change(screen.getByRole("combobox", { name: "Task assignee" }), { target: { value: "__unassigned__" } });
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.list", expect.objectContaining({ ownerId: "alice", assigneeId: null })));
  fireEvent.click(within(card).getByRole("button"));
  const detail = await screen.findByRole("heading", { name: "Release app" });
  expect(detail.closest("article")).toHaveTextContent("Owner: Follow-up Alice");
});
it("edits the Owner explicitly while keeping an unrelated edit from clearing legacy ownership", async () => {
  const f = fixture(undefined, {}, "todo");
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByLabelText("Documentation"), { target: { value: "Unrelated edit" } });
  fireEvent.click(screen.getByRole("button", { name: "Save to-do" }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.edit", expect.objectContaining({ documentation: "Unrelated edit" })));
  expect(f.call.mock.calls.find(([method]) => method === "todo.edit")?.[1]).not.toHaveProperty("ownerId");
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByLabelText("Owner"), { target: { value: "alice" } });
  fireEvent.click(screen.getByRole("button", { name: "Save to-do" }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.edit", expect.objectContaining({ ownerId: "alice", assigneeId: "alice" })));
});
it("creates work with a selected follow-up owner and no executor", async () => {
  const f = fixture("alpha");
  fireEvent.click(await screen.findByRole("button", { name: "New to-do" }));
  fireEvent.change(screen.getByLabelText("Task title"), { target: { value: "Owned work" } });
  fireEvent.change(screen.getByLabelText("Owner"), { target: { value: "alice" } });
  expect(screen.getByRole("combobox", { name: "Assignee: Plan" })).toHaveValue("");
  fireEvent.click(screen.getByRole("button", { name: "Save to-do" }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.create", expect.objectContaining({ ownerId: "alice", assigneeId: null })));
});
it("clears an explicit follow-up owner without changing the executor", async () => {
  const f = fixture(undefined, { ownerId: "alice", ownerName: "Alice" }, "todo");
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByLabelText("Owner"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Save to-do" }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.edit", expect.objectContaining({ ownerId: null, assigneeId: "alice" })));
});
it("shows a submitted handoff as awaiting review and keeps final completion unavailable", async () => {
  const f = fixture(undefined, { progress: 1, delegations: [{ id: "handoff", managerId: "alice", workerId: "bob", state: "review", instructions: "Implement without deployment", acceptanceCriteria: "Tests pass", report: "Evidence and artifact location" }] }, "todo");
  f.todo.phases[0].completedAt = Date.now();
  expect(await screen.findByText("Awaiting manager review")).toBeInTheDocument();
  expect(await screen.findByRole("region", { name: "Delegation and acceptance" })).toHaveTextContent("Evidence and artifact location");
  expect(screen.getByRole("checkbox", { name: /Validate release/ })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Archive" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Open conversation" })); expect(f.props.onOpenSession).toHaveBeenCalledWith("alice");
});
it("opens the linked task directly and can return to its conversation", async () => {
  const f = fixture(undefined, { title: "Agent View Compression (AVC)" }, "todo");
  expect(await screen.findByRole("heading", { name: "Agent View Compression (AVC)" })).toBeTruthy();
  expect(f.call).toHaveBeenCalledWith("todo.get", { id: "todo" });
  fireEvent.click(screen.getByRole("button", { name: "Open conversation" }));
  expect(f.props.onClose).toHaveBeenCalled();
  expect(f.props.onOpenSession).toHaveBeenCalledWith("alice");
});
it("reloads a linked task when reopening the same task board", async () => {
  const f = fixture(undefined, { title: "Agent View Compression (AVC)" }, "todo");
  await screen.findByRole("button", { name: "Open conversation" });
  f.rerender(createElement(TaskBoard, { ...f.props, open: false }));
  f.rerender(createElement(TaskBoard, { ...f.props, open: true }));
  await waitFor(() => expect(f.call.mock.calls.filter(([method]) => method === "todo.get").length).toBeGreaterThanOrEqual(2));
  expect(await screen.findByRole("button", { name: "Open conversation" })).toBeTruthy();
});
it("opens the global board and scopes the whiteboard to its department", async () => {
  const f = fixture("alpha"); await screen.findByRole("dialog", { name: "Task board" });
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.list", expect.objectContaining({ departmentId: "alpha" })));
  expect(await screen.findByText("Release app")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /All departments/ }));
  await waitFor(() => expect(f.call.mock.calls.at(-1)?.[1]).not.toHaveProperty("departmentId"));
});
it("shows the task tree and sends a phase check with its revision and phase ID", async () => {
  const f = fixture(); await screen.findByRole("dialog", { name: "Task board" }); fireEvent.click(await screen.findByRole("button", { name: /Release app/ }));
  const check = await screen.findByRole("checkbox", { name: /Plan release/ }); fireEvent.click(check);
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.complete", expect.objectContaining({ id: "todo", revision: 4, phaseId: "plan" })));
  expect(screen.getByText("00:00:03")).toBeTruthy();
});
it("allows human edits without resetting phase identities or copying stale live revisions into the form", async () => {
  const f = fixture(); await screen.findByRole("dialog", { name: "Task board" }); fireEvent.click(await screen.findByRole("button", { name: /Release app/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByLabelText("Documentation"), { target: { value: "Verified evidence" } });
  f.todo.revision = 8;
  fireEvent.click(screen.getByRole("button", { name: "Save to-do" }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.edit", expect.objectContaining({ revision: 4, documentation: "Verified evidence", phases: expect.arrayContaining([expect.objectContaining({ id: "plan" })]) })));
});
it("creates unassigned work in the selected department with ordered phases", async () => {
  const f = fixture("alpha"); await screen.findByRole("dialog", { name: "Task board" }); fireEvent.click(await screen.findByRole("button", { name: "New to-do" }));
  fireEvent.change(screen.getByLabelText("Task title"), { target: { value: "New feature" } });
  fireEvent.click(screen.getByRole("button", { name: "Save to-do" }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.create", expect.objectContaining({ departmentId: "alpha", assigneeId: null, title: "New feature", requestId: expect.any(String), phases: [{ title: "Plan", notes: "" }, { title: "Execute", notes: "" }, { title: "Verify", notes: "" }] })));
});
it("filters unassigned work and supports a list view", async () => {
  const f = fixture(); await screen.findByRole("dialog", { name: "Task board" }); await screen.findByText("Release app");
  fireEvent.change(screen.getByRole("combobox", { name: "Task assignee" }), { target: { value: "__unassigned__" } });
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.list", expect.objectContaining({ assigneeId: null })));
  fireEvent.click(screen.getByRole("button", { name: "Show task list" }));
  expect(within(screen.getByTestId("todo-card")).queryByText("Plan release")).toBeTruthy();
  expect(document.querySelector(".todo-phase-tree")).toBeNull();
});
it("shows rejected concurrent edits and keeps the human draft for copying or revising", async () => {
  const f = fixture(); await screen.findByRole("dialog", { name: "Task board" }); fireEvent.click(await screen.findByRole("button", { name: /Release app/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByLabelText("Task title"), { target: { value: "My change" } });
  f.call.mockImplementation(async method => { if (method === "todo.edit") throw new Error("This to-do changed. Refresh it before saving"); return { todo: f.todo, todos: [f.todo], total: 1, departments: [], agents: [], serverTime: Date.now() }; });
  fireEvent.click(screen.getByRole("button", { name: "Save to-do" }));
  await screen.findByRole("alert"); expect((screen.getByLabelText("Task title") as HTMLInputElement).value).toBe("My change");
});

it("shows exact task and phase completion dates in history while current work stays clear", async () => {
  const first = Date.UTC(2026, 10, 4, 2, 0, 0), last = first + 60000;
  fixture(undefined, { status: "done", archived: true, completedAt: last, progress: 2, phases: [{ id: "plan", title: "Plan release", elapsedMs: 3000, startedAt: null, completedAt: first }, { id: "verify", title: "Validate release", elapsedMs: 2000, startedAt: null, completedAt: last }] });
  await screen.findByRole("dialog", { name: "Task board" });
  expect(screen.queryByText("Release app")).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "Task status" }), { target: { value: "archived" } });
  fireEvent.click(await screen.findByRole("button", { name: /Release app/ }));
  await screen.findByRole("button", { name: "Add follow-up" });
  expect(document.querySelector('[data-completion-kind="task"] time')?.getAttribute("datetime")).toBe(new Date(last).toISOString());
  expect([...document.querySelectorAll('[data-completion-kind="phase"] time')].map(node => node.getAttribute("datetime"))).toEqual([new Date(first).toISOString(), new Date(last).toISOString()]);
  expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
});
it("starts a follow-up draft from archived completed work and preserves every old phase ID", async () => {
  const f = fixture(undefined, { status: "done", archived: true, completedAt: 2000, progress: 2, phases: [{ id: "plan", title: "Plan release", notes: "Record evidence", elapsedMs: 3000, startedAt: null, completedAt: 1000 }, { id: "verify", title: "Validate release", elapsedMs: 0, startedAt: null, completedAt: 2000 }] });
  await screen.findByRole("dialog", { name: "Task board" });
  fireEvent.change(screen.getByRole("combobox", { name: "Task status" }), { target: { value: "archived" } });
  fireEvent.click(await screen.findByRole("button", { name: /Release app/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Add follow-up" }));
  expect(screen.getAllByLabelText("Phase title")).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", { name: "Save to-do" }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.edit", expect.objectContaining({ phases: [{ id: "plan", title: "Plan release", notes: "Record evidence" }, { id: "verify", title: "Validate release", notes: "" }, { title: "Follow-up", notes: "" }] })));
});

it("collapses completed phases in task cards while leaving unfinished phases visible", async () => {
  fixture(undefined, { progress: 1, phases: [{ id: "plan", title: "Plan release", elapsedMs: 3000, startedAt: null, completedAt: 1000 }, { id: "verify", title: "Validate release", elapsedMs: 0, startedAt: Date.now(), completedAt: null }] });
  await screen.findByRole("dialog", { name: "Task board" });
  const card = await screen.findByTestId("todo-card");
  const group = within(card).getByText("Completed phases (1)").closest("details")!;
  expect(group).not.toHaveAttribute("open");
  expect(within(group).getByText(/Plan release/)).not.toBeVisible();
  expect(within(card).getByText(/● Validate release/)).toBeVisible();
  fireEvent.click(within(card).getByText("Completed phases (1)"));
  expect(within(group).getByText(/Plan release/)).toBeVisible();
});

it("keeps phase notes, completion times and undo available after expanding the detail group", async () => {
  const f = fixture(undefined, { progress: 1, phases: [{ id: "plan", title: "Plan release", notes: "Saved evidence", elapsedMs: 3000, startedAt: null, completedAt: 1000 }, { id: "verify", title: "Validate release", elapsedMs: 0, startedAt: null, completedAt: null }] }, "todo");
  await screen.findByRole("dialog", { name: "Task board" });
  const summary = await screen.findByText("Completed phases (1)"), group = summary.closest("details")!;
  expect(group).not.toHaveAttribute("open");
  expect(screen.getByRole("checkbox", { name: "Validate release" })).toBeVisible();
  expect(screen.getByRole("checkbox", { name: /Plan release/ })).not.toBeVisible();
  fireEvent.click(summary);
  expect(screen.getByText("Saved evidence")).toBeVisible();
  expect(group.querySelector('[data-completion-kind="phase"] time')).toHaveAttribute("datetime", new Date(1000).toISOString());
  fireEvent.click(screen.getByRole("checkbox", { name: /Plan release/ }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.reopen", expect.objectContaining({ id: "todo", revision: 4, phaseId: "plan" })));
});

it("preserves an expanded group across refreshes and resets it when the board is reopened", async () => {
  const f = fixture(undefined, { progress: 1, phases: [{ id: "plan", title: "Plan release", elapsedMs: 3000, startedAt: null, completedAt: 1000 }, { id: "verify", title: "Validate release", elapsedMs: 0, startedAt: null, completedAt: null }] }, "todo");
  await screen.findByRole("dialog", { name: "Task board" });
  await screen.findByRole("checkbox", { name: "Validate release" });
  fireEvent.click(await screen.findByText("Completed phases (1)"));
  const group = document.querySelector(".todo-completed-phases")!;
  fireEvent.click(screen.getByRole("button", { name: "Refresh task board" }));
  await waitFor(() => expect(f.call.mock.calls.filter(([method]) => method === "todo.get").length).toBeGreaterThan(1));
  expect(group).toHaveAttribute("open");
  f.rerender(createElement(TaskBoard, { ...f.props, open: false }));
  f.rerender(createElement(TaskBoard, { ...f.props, open: true }));
  await waitFor(() => expect(document.querySelector(".todo-detail .todo-completed-phases")).not.toHaveAttribute("open"));
});

it("shows the execution employee separately from the manager who receives review", async () => {
  const f = fixture(undefined, { assigneeId: "bob", assigneeName: "Bob", assigneeAvailable: false, handlingAgentId: "alice", handlingAgentName: "Alice", handlingAgentAvailable: true, reviewerId: "alice", delegations: [{ id: "handoff", managerId: "alice", workerId: "bob", state: "review", instructions: "Implement", acceptanceCriteria: "Verified" }] }, "todo");
  expect(await screen.findByText("Alpha · Owner: Not recorded · Assignee: Bob · Review by Alice")).toBeInTheDocument();
  const button = await screen.findByRole("button", { name: "Open review with manager" }); expect(button).toBeEnabled();
  fireEvent.click(button);
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.run", expect.objectContaining({ id: "todo" })));
  expect(screen.getByRole("button", { name: "Open conversation" })).toBeDisabled();
});

function phaseFixture() {
  return fixture(undefined, { executionMode: "phases", ownerId: "alice", ownerName: "Alice", assigneeId: null, assigneeName: null, status: "queued", phases: [
    { id: "a", title: "Teaser", assigneeId: "alice", assigneeName: "Alice", assigneeAvailable: true, status: "queued", elapsedMs: 0, startedAt: null, completedAt: null },
    { id: "b", title: "Clone", assigneeId: "alice", assigneeName: "Alice", assigneeAvailable: true, status: "queued", elapsedMs: 0, startedAt: null, completedAt: null },
  ] });
}
it("puts execution controls on each phase, keeps them focusable and avoids nested buttons", async () => {
  const f = phaseFixture(); await screen.findByRole("button", { name: "Start with agent: Teaser" }); const card = await screen.findByTestId("todo-card");
  const a = within(card).getByRole("button", { name: "Start with agent: Teaser" }); a.focus(); expect(document.activeElement).toBe(a);
  expect(card.querySelector("button button")).toBeNull(); expect(within(card).getByText(/Owner: Alice/)).toBeTruthy();
  fireEvent.click(within(card).getByRole("button", { name: /Shared work|Release app/ }));
  await screen.findByRole("heading", { name: "Release app" });
  expect(screen.queryByRole("button", { name: "Start timer" })).toBeNull(); expect(screen.getByRole("combobox", { name: "Assignee: Clone" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Start with agent: Clone" }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.run", expect.objectContaining({ id: "todo", revision: 4, phaseId: "b" })));
});
it("keeps B actionable while A awaits a result and reuses A's request ID after unrelated revision updates", async () => {
  const f = phaseFixture(); await screen.findByRole("button", { name: "Start with agent: Teaser" });
  const original = f.call.getMockImplementation()!; let rejectA: (error: Error) => void = () => {};
  let aCalls = 0;
  f.call.mockImplementation(async (method, params) => {
    const p = params as { phaseId?: string };
    if (method === "todo.run" && p.phaseId === "a" && ++aCalls === 1) return new Promise((_, reject) => { rejectA = reject; });
    if (method === "todo.run" && p.phaseId === "b") f.todo.revision = 5;
    return original(method, params);
  });
  fireEvent.click(screen.getByRole("button", { name: "Start with agent: Teaser" }));
  expect(screen.getByRole("button", { name: "Start with agent: Clone" })).not.toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Start with agent: Clone" }));
  await waitFor(() => expect(f.call.mock.calls.filter(([m]) => m === "todo.run")).toHaveLength(2));
  rejectA(new Error("Request timed out; delivery unknown"));
  await screen.findByRole("alert"); fireEvent.click(screen.getByRole("button", { name: "Start with agent: Teaser" }));
  await waitFor(() => expect(f.call.mock.calls.filter(([m, p]) => m === "todo.run" && (p as { phaseId?: string }).phaseId === "a")).toHaveLength(2));
  const calls = f.call.mock.calls.filter(([m, p]) => m === "todo.run" && (p as { phaseId?: string }).phaseId === "a");
  expect(calls[1][1]).toEqual(calls[0][1]);
});
it("keeps phase dispatch unavailable without an Owner and only offers conversion when legacy work is stopped", async () => {
  const f = fixture(undefined, { executionMode: "phases", ownerId: null, assigneeId: null, status: "queued", phases: [{ id: "a", title: "Waiting", assigneeId: "alice", assigneeAvailable: true, status: "queued", elapsedMs: 0, startedAt: null, completedAt: null }] });
  expect(await screen.findByRole("button", { name: "Start with agent: Waiting" })).toBeDisabled();
  expect(f.call.mock.calls.every(([method]) => method !== "todo.run")).toBe(true);
  cleanup(); fixture(undefined, {}, "todo"); fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  expect(screen.getByRole("button", { name: "Assign phases independently" })).toBeDisabled();
});
it("allows correcting a phase assignee after a definitive non-direct-report refusal", async () => {
  const f = phaseFixture(), original = f.call.getMockImplementation()!;
  f.call.mockImplementation(async (method, params) => {
    const p = params as { phases?: { id: string; assigneeId?: string | null }[] };
    if (method === "todo.run" && f.todo.phases[0].assigneeId === "bob") throw new GatewayResponseError({ code: "UNAVAILABLE", message: "Delegate only to an existing direct report" });
    if (method === "todo.edit") { f.todo.phases = f.todo.phases.map(phase => ({ ...phase, ...(p.phases?.find(item => item.id === phase.id)?.assigneeId !== undefined ? { assigneeId: p.phases!.find(item => item.id === phase.id)!.assigneeId } : {}) })); f.todo.revision++; }
    const result = await original(method, params) as object;
    return method === "todo.list" ? { ...result, agents: [{ id: "alice", name: "Alice" }, { id: "bob", name: "Bob" }] } : result;
  });
  const select = await screen.findByRole("combobox", { name: "Assignee: Teaser" });
  const refresh = screen.getByRole("button", { name: "Refresh task board" });
  await waitFor(() => expect(refresh).not.toBeDisabled()); fireEvent.click(refresh);
  await within(select).findByRole("option", { name: "Bob" });
  fireEvent.change(select, { target: { value: "bob" } });
  await waitFor(() => expect(select).toHaveValue("bob")); await waitFor(() => expect(select).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: "Start with agent: Teaser" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Delegate only to an existing direct report");
  await waitFor(() => expect(select).not.toBeDisabled()); fireEvent.change(select, { target: { value: "alice" } });
  await waitFor(() => expect(f.call.mock.calls.filter(([method]) => method === "todo.edit")).toHaveLength(2));
  await waitFor(() => expect(select).toHaveValue("alice")); await waitFor(() => expect(select).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: "Start with agent: Teaser" }));
  await waitFor(() => expect(f.call.mock.calls.filter(([method]) => method === "todo.run")).toHaveLength(2));
  const sends = f.call.mock.calls.filter(([method]) => method === "todo.run").map(([, p]) => p as { requestId: string });
  expect(sends[1].requestId).not.toBe(sends[0].requestId); expect(screen.queryByText(/Delivery outcome uncertain/)).toBeNull();
});
it.each([
  new Error("Request timed out; delivery unknown"),
  new Error("Gateway connection closed"),
  new GatewayResponseError({ code: "UNAVAILABLE", message: "This agent is busy; dispatch outcome uncertain" }),
  new GatewayResponseError({ code: "INVALID_REQUEST", message: "Unknown dispatch outcome" }),
])("keeps the original intent/ID after uncertainty: %s", async failure => {
  const f = phaseFixture(); await screen.findByRole("button", { name: "Start with agent: Teaser" });
  const original = f.call.getMockImplementation()!; let first = true;
  f.call.mockImplementation(async (method, params) => { if (method === "todo.run" && first) { first = false; throw failure; } return original(method, params); });
  fireEvent.click(screen.getByRole("button", { name: "Start with agent: Teaser" })); await screen.findByRole("alert");
  const select = screen.getByRole("combobox", { name: "Assignee: Teaser" }); await waitFor(() => expect(select).not.toBeDisabled());
  fireEvent.change(select, { target: { value: "" } });
  expect(f.call.mock.calls.filter(([method]) => method === "todo.edit")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Start with agent: Teaser" }));
  await waitFor(() => expect(f.call.mock.calls.filter(([method]) => method === "todo.run")).toHaveLength(2));
  const calls = f.call.mock.calls.filter(([method]) => method === "todo.run"); expect(calls[1][1]).toEqual(calls[0][1]);
  await waitFor(() => expect(screen.queryByText(/Delivery outcome uncertain/)).toBeNull());
});


it("opens the selected completed phase without changing task data", async () => {
  const f = fixture(undefined, { phases: [
    { id: "done-phase", title: "Completed review", elapsedMs: 500, startedAt: null, completedAt: 1000 },
    { id: "next-phase", title: "Continue work", elapsedMs: 0, startedAt: null, completedAt: null },
  ] }, "todo");
  f.rerender(createElement(TaskBoard, { ...f.props, phaseId: "done-phase" }));
  await waitFor(() => expect(document.activeElement).toHaveAttribute("data-phase-id", "done-phase"));
  expect(document.activeElement?.closest("details")).toHaveAttribute("open");
  f.rerender(createElement(TaskBoard, { ...f.props, phaseId: "next-phase" }));
  await waitFor(() => expect(document.activeElement).toHaveAttribute("data-phase-id", "next-phase"));
  expect(f.call.mock.calls.every(([method]) => ["todo.list", "todo.get"].includes(method))).toBe(true);
});

it("collapses watchers behind a compact button, saves only watcher metadata, and retains unavailable watchers", async () => {
  const f = fixture(undefined, { ownerId: "alice", ownerName: "Alice", watcherIds: ["unavailable"] }, "todo");
  const trigger = await screen.findByRole("button", { name: /Watchers\s*2/ });
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
  expect(screen.queryByRole("group", { name: "Watchers" })).toBeNull();

  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  const group = screen.getByRole("group", { name: "Watchers" });
  expect(within(group).getByRole("checkbox", { name: /Alice/ })).toBeDisabled();
  const unavailable = within(group).getByRole("checkbox", { name: /unavailable/ });
  expect(unavailable).toBeChecked();
  fireEvent.click(unavailable);
  fireEvent.click(within(group).getByRole("button", { name: "Save watchers" }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.edit", { id: "todo", revision: 4, watcherIds: [], requestId: expect.any(String) }));
  await waitFor(() => expect(screen.queryByRole("group", { name: "Watchers" })).toBeNull());
  expect(trigger).toHaveAttribute("aria-expanded", "false");
});
it("keeps watcher popover and draft open after a rejected save and closes on Cancel, Escape, and outside click", async () => {
  const f = fixture(undefined, { ownerId: null, watcherIds: [] }, "todo");
  const trigger = await screen.findByRole("button", { name: /Watchers\s*0/ });
  fireEvent.click(trigger);
  const group = screen.getByRole("group", { name: "Watchers" });
  fireEvent.click(within(group).getByRole("checkbox", { name: "Alice" }));
  f.call.mockImplementation(async method => { if (method === "todo.edit") throw new GatewayResponseError({ code: "INVALID_REQUEST", message: "This to-do changed. Refresh it before saving" }); return method === "todo.list" ? { todos: [f.todo], total: 1, agents: [{ id: "alice", name: "Alice" }], departments: [], serverTime: Date.now() } : { todo: { ...f.todo, revision: 5 }, serverTime: Date.now() }; });
  fireEvent.click(within(group).getByRole("button", { name: "Save watchers" }));
  await screen.findByText(/This to-do changed/);
  expect(screen.getByRole("group", { name: "Watchers" })).toBeInTheDocument();
  expect(within(group).getByRole("checkbox", { name: "Alice" })).toBeChecked();
  expect(within(group).getByRole("button", { name: "Save watchers" })).toBeEnabled();
  expect(f.call).toHaveBeenCalledWith("todo.edit", expect.objectContaining({ revision: 4, watcherIds: ["alice"] }));

  // Cancel closes and discards unsaved draft
  fireEvent.click(within(group).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("group", { name: "Watchers" })).toBeNull();

  // Reopen -> Escape closes only the popover, not the task board dialog
  fireEvent.click(trigger);
  expect(screen.getByRole("checkbox", { name: "Alice" })).not.toBeChecked();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("group", { name: "Watchers" })).toBeNull();
  expect(f.props.onClose).not.toHaveBeenCalled();

  // Reopen -> outside click closes the popover
  fireEvent.click(trigger);
  expect(screen.getByRole("group", { name: "Watchers" })).toBeInTheDocument();
  fireEvent.mouseDown(screen.getByRole("heading", { name: "Release app" }));
  expect(screen.queryByRole("group", { name: "Watchers" })).toBeNull();
});

it("renders Markdown with literal \\n support across detail fields while keeping phase notes outside checkbox label", async () => {
  const f = fixture(undefined, {
    documentation: "- Stage: **verify**\\n- Link: [Docs](https://example.com/docs)\\n- Keep `\\n`, $a \\neq b$, \\nu, and C:\\new\\n\\n| Key | Val |\\n| --- | --- |\\n| mode | gfm |",
    phases: [
      {
        id: "plan",
        title: "Plan release",
        notes: "- Item 1\\n- Check [spec](https://example.com/spec)",
        elapsedMs: 3000,
        startedAt: null,
        completedAt: null,
      },
    ],
    delegations: [
      {
        id: "handoff",
        managerId: "alice",
        workerId: "bob",
        state: "review",
        instructions: "- Inst 1\\n- Inst 2",
        acceptanceCriteria: "- Crit **green**",
        report: "- Done: `ok`\\n- Next: ship",
        review: { accepted: true, notes: "- Reviewed: **approved**" },
      },
    ],
  }, "todo");

  await screen.findByRole("heading", { name: "Release app" });

  // Phase checkbox accessible name matches phase.title and notes live outside <label>
  const phaseCheckbox = screen.getByRole("checkbox", { name: "Plan release" });
  const phaseRow = phaseCheckbox.closest("li")!;
  const phaseLink = within(phaseRow).getByRole("link", { name: "spec" });
  expect(phaseLink.closest("label")).toBeNull();
  expect(phaseLink).toHaveAttribute("target", "_blank");
  expect(phaseLink).toHaveAttribute("rel", "noopener noreferrer");
  expect(within(phaseRow).getAllByRole("listitem").map(li => li.textContent)).toEqual(["Item 1", "Check spec"]);
  // Clicking the link inside phase.notes must not trigger phase completion
  fireEvent.click(phaseLink);
  expect(f.call.mock.calls.some(([method]) => method === "todo.complete")).toBe(false);

  // Documentation renders GFM list, strong, table, external link, KaTeX, and preserves code/LaTeX/Windows path
  const docHeading = screen.getByRole("heading", { name: "Documentation" });
  const docContainer = docHeading.nextElementSibling as HTMLElement;
  expect(within(docContainer).getByRole("link", { name: "Docs" })).toHaveAttribute("target", "_blank");
  expect(within(docContainer).getByRole("link", { name: "Docs" })).toHaveAttribute("rel", "noopener noreferrer");
  expect(docContainer.querySelector("strong")?.textContent).toBe("verify");
  expect(docContainer.querySelector("table")).toBeTruthy();
  expect(docContainer.querySelector(".katex")).toBeTruthy();
  expect(docContainer.querySelector("code")?.textContent).toBe("\\n");
  expect(docContainer.textContent).toContain("\\nu");
  expect(docContainer.textContent).toContain("C:\\new");
  expect(within(docContainer).getAllByRole("listitem").length).toBe(3);

  // Delegation fields render Markdown + literal \n lists
  const region = screen.getByRole("region", { name: "Delegation and acceptance" });
  expect(within(region).getByText("Inst 1").closest("li")).toBeTruthy();
  expect(within(region).getByText("Inst 2").closest("li")).toBeTruthy();
  expect(within(region).getByText("green").tagName).toBe("STRONG");
  expect(within(region).getByText("ok").tagName).toBe("CODE");
  expect(within(region).getByText("approved").tagName).toBe("STRONG");
});


it.each(["", " \t ", "An independent observable condition"])("shows the acceptance detail only for nonempty extra conditions (%j)", async criteria => {
  fixture(undefined, { delegations: [{ id: "handoff", managerId: "alice", workerId: "bob", state: "review", instructions: "Existing task goals remain valid", acceptanceCriteria: criteria, report: "Decisive result" }] }, "todo");
  const region = await screen.findByRole("region", { name: "Delegation and acceptance" });
  expect(within(region).getByText("Existing task goals remain valid")).toBeTruthy();
  expect(within(region).getByText("Decisive result")).toBeTruthy();
  if (criteria.trim()) {
    expect(within(region).getByRole("heading", { name: "Acceptance criteria" })).toBeTruthy();
    expect(within(region).getByText(criteria)).toBeTruthy();
  } else expect(within(region).queryByRole("heading", { name: "Acceptance criteria" })).toBeNull();
});

it("keeps native Stop execution separate from an explicit follow-up pause and passes the observed turn", async () => {
  const f = fixture(undefined, { execution: { agentId: "alice", turnId: "exact-turn", role: "legacy" } }, "todo");
  fireEvent.click(await screen.findByRole("button", { name: "Stop execution" }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("session.stop", { threadId: "alice", turnId: "exact-turn" }));
  expect(f.call.mock.calls.some(([method]) => method === "todo.pause")).toBe(false);
  fireEvent.click(await screen.findByRole("button", { name: "Pause follow-up" }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.pause", expect.objectContaining({ id: "todo", revision: 4 })));
});

it("sends explicit removed phase IDs only after the user removes persisted phases, and clears intent on reopening", async () => {
 const f=fixture(undefined,{},"todo");fireEvent.click(await screen.findByRole("button",{name:"Edit"}));
 fireEvent.click(screen.getByRole("button",{name:"Remove phase 2"}));fireEvent.click(screen.getByRole("button",{name:"Save to-do"}));
 await waitFor(()=>expect(f.call).toHaveBeenCalledWith("todo.edit",expect.objectContaining({removedPhaseIds:["verify"],phases:[expect.objectContaining({id:"plan"})]})));
 fireEvent.click(await screen.findByRole("button",{name:"Edit"}));fireEvent.click(screen.getByRole("button",{name:"Save to-do"}));
 await waitFor(()=>expect(f.call.mock.calls.filter(([m])=>m==="todo.edit")).toHaveLength(2));
 expect(f.call.mock.calls.filter(([m])=>m==="todo.edit")[1][1]).not.toHaveProperty("removedPhaseIds");
});
it("edits priority alone with a minimal CAS metadata request, shows a badge and clears to null", async () => {
  const f = fixture(undefined, { priority: 12 }, "todo");
  expect(await screen.findByText(/P12/)).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  const input = screen.getByRole("spinbutton", { name: "Priority" });
  expect(input).toHaveAttribute("min", "1"); expect(input).toHaveAttribute("max", "999");
  fireEvent.change(input, { target: { value: "1" } }); fireEvent.click(screen.getByRole("button", { name: "Save to-do" }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.edit", expect.objectContaining({ id: "todo", revision: 4, priority: 1 })));
  expect(Object.keys(f.call.mock.calls.find(([method]) => method === "todo.edit")![1] as object).sort()).toEqual(["id", "priority", "requestId", "revision"]);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByRole("spinbutton", { name: "Priority" }), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Save to-do" }));
  await waitFor(() => expect(f.call).toHaveBeenCalledWith("todo.edit", expect.objectContaining({ id: "todo", revision: 4, priority: null })));
});
