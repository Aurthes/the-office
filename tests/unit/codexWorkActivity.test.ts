import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
const { workAction } = createRequire(import.meta.url)("../../server/codex-work-activity");
const { CodexSessionControls } = createRequire(import.meta.url)("../../server/codex-session-controls");
const office = (tool: string, args: unknown = {}) => ({ id: tool, type: "mcpToolCall", server: "office_tasks", tool, arguments: args, status: "inProgress" });
it("uses native structured actions and bounded file identity, never output or raw command prose", () => {
  expect(workAction({ type: "commandExecution", command: "SECRET", aggregatedOutput: "SECRET", commandActions: [{ type: "search", query: "workActivity", path: "/src/SessionControls.tsx" }] })).toEqual({ key: "Searching files", target: "workActivity · SessionControls.tsx" });
  expect(workAction({ type: "fileChange", changes: [{ path: "/a/b.ts" }] })).toEqual({ key: "Editing files", target: "b.ts" });
  expect(workAction({ type: "commandExecution", command: "python3 arbitrary-script.py" })).toEqual({ key: "Running a script", target: "arbitrary-script.py" });
  expect(workAction({ type: "commandExecution", command: "npm test; send-secret" })).toEqual({ key: "Running a command" });
  expect(workAction({ type: "commandExecution", command: "./node_modules/.bin/vitest run tests/unit/recovery.test.ts" })).toEqual({ key: "Running checks", target: "recovery.test.ts" });
  expect(workAction({ type: "reasoning", summary: ["PRIVATE"], content: ["PRIVATE"] })).toBeNull();
});
it("names Office actions and task codes using existing local metadata without displaying UUIDs or free text", () => {
  expect(workAction(office("todo_edit", { id: "uuid", documentation: "SECRET" }), () => "T260")).toEqual({ key: "Updating task documentation", target: "T260" });
  expect(workAction(office("todo_submit", { id: "uuid" }), () => { throw Error(); })).toEqual({ key: "Submitting task result" });
  expect(workAction(office("question_context", { questions: [{ summary: "SECRET" }] }))).toEqual({ key: "Updating question context", target: "SECRET" });
  expect(workAction({ type: "dynamicToolCall", tool: "mcp__office_tasks__todo_get", arguments: '{"id":"T260"}' })).toEqual({ key: "Reading task", target: "T260" });
});
it("recognizes only visible straight-line child calls in generic execution wrappers", () => {
  const wrap = (arguments_: string) => workAction({ type: "dynamicToolCall", tool: "exec", arguments: arguments_ });
  expect(wrap('text(await tools.mcp__office_tasks__todo_edit({id:"uuid", revision:1}));')).toEqual({ key: "Updating task" });
  for (const code of ['text("tools.mcp__office_tasks__todo_edit({})")', '// tools.mcp__office_tasks__todo_edit({})', 'if(false) tools.mcp__office_tasks__todo_edit({})', 'const f=()=>tools.mcp__office_tasks__todo_edit({})', 'await unknown()', '/tools.mcp__office_tasks__todo_edit({})/', 'return; tools.mcp__office_tasks__todo_edit({})', '`tools.mcp__office_tasks__todo_edit({})`']) expect(wrap(code)).toEqual({ key: "Running a script" });
});
it("tracks actual overlapping starts/completions, scopes late turns, and never invokes native calls to describe work", () => {
  const client = { ready: true, call: vi.fn() }, controls = new CodexSessionControls(client, () => [], { taskCode: () => "T260" });
  const event = (method: string, turnId: string, item: unknown) => controls.handle({ method, params: { threadId: "chat", turnId, item } });
  controls.handle({ method: "turn/started", params: { threadId: "chat", turn: { id: "now" } } });
  event("item/started", "now", office("todo_get"));
  event("item/started", "now", office("todo_edit", { id: "uuid" }));
  expect(controls.snapshot("chat").workActivity).toEqual({ turnId: "now", key: "Updating task", target: "T260", parallel: 2 });
  event("item/completed", "now", { ...office("todo_edit"), status: "completed" });
  expect(controls.snapshot("chat").workActivity.key).toBe("Reading task");
  event("item/started", "old", office("todo_submit"));
  expect(controls.snapshot("chat").workActivity.key).toBe("Reading task");
  event("item/completed", "now", { ...office("todo_get"), status: "completed" });
  expect(controls.snapshot("chat").workActivity.key).toBe("Working on the response");
  controls.handle({ id: 7, method: "item/commandExecution/requestApproval", params: { threadId: "chat", turnId: "now" } });
  expect(controls.snapshot("chat").workActivity.key).toBe("Waiting for approval");
  controls.handle({ method: "turn/completed", params: { threadId: "chat", turn: { id: "now", status: "completed" } } });
  expect(controls.snapshot("chat").workActivity).toBeNull(); expect(client.call).not.toHaveBeenCalled(); controls.close();
});
it("does not revive a finished item from an out-of-order start, and exposes no internal classifier state", () => {
  const c = new CodexSessionControls({ ready: true, call: vi.fn() });
  c.handle({ method: "turn/started", params: { threadId: "a", turn: { id: "t" } } });
  const item = office("todo_get");
  c.handle({ method: "item/completed", params: { threadId: "a", turnId: "t", item: { ...item, status: "completed" } } });
  c.handle({ method: "item/started", params: { threadId: "a", turnId: "t", item } });
  const s = c.snapshot("a"); expect(s.workActivity.key).toBe("Working on the response");
  expect(s.items[0].status).toBe("completed"); expect(s.items[0]).not.toHaveProperty("workAction"); expect(s.items[0]).not.toHaveProperty("workStartedVersion"); c.close();
});
it("uses actual MCP progress only on its live exact item; raw, unknown, completed and late messages never become an action", () => {
  const c = new CodexSessionControls({ ready: true, call: vi.fn() });
  c.handle({ method: "turn/started", params: { threadId: "a", turn: { id: "t" } } });
  const item = { ...office("unfamiliar"), server: "documents" };
  c.handle({ method: "item/started", params: { threadId: "a", turnId: "t", item } });
  const progress = (turnId: string, message: string) => c.handle({ method: "item/mcpToolCall/progress", params: { threadId: "a", turnId, itemId: item.id, message } });
  progress("old", "Searching the web"); expect(c.snapshot("a").workActivity.key).toBe("Using a tool");
  progress("t", "Searching the web"); expect(c.snapshot("a").workActivity.key).toBe("Searching the web");
  progress("t", "Running rm -rf /private"); expect(c.snapshot("a").workActivity.key).toBe("Using a tool");
  c.handle({ method: "item/completed", params: { threadId: "a", turnId: "t", item: { ...item, status: "completed" } } });
  progress("t", "Reading files"); expect(c.snapshot("a").workActivity.key).toBe("Working on the response"); c.close();
});
it("normalizes completed historical native actions without inspecting command/output or changing original content", () => {
  const { sessionItem } = createRequire(import.meta.url)("../../server/codex-session-items");
  const item = { id: "i", type: "commandExecution", command: "raw preserved", aggregatedOutput: "SECRET", commandActions: [{ type: "read", path: "/code/a.ts" }], status: "completed" };
  expect(sessionItem(item, "t")).toMatchObject({ content: "raw preserved", workSummary: { key: "Reading files", target: "a.ts" }, status: "completed" });
});

it("classifies git worktree, rev-parse, hashed office_tasks MCP calls, and direct file tools for Codex", () => {
  expect(workAction({ type: "commandExecution", command: "git worktree add /Users/ys/workspace/.worktrees/claw3d/t387-codex-polish -b t387-codex-polish b8c92be" })).toEqual({ key: "Managing worktrees", target: "t387-codex-polish" });
  expect(workAction({ type: "commandExecution", command: "git worktree list" })).toEqual({ key: "Managing worktrees" });
  expect(workAction({ type: "commandExecution", command: "git -C /Users/ys/workspace/claw3d rev-parse origin/main" })).toEqual({ key: "Inspecting source history", target: "claw3d" });
  expect(workAction({ type: "mcpToolCall", server: "office_tasks_8f3da5ef", tool: "todo_get", arguments: { id: "T387" } })).toEqual({ key: "Reading task", target: "T387" });
  expect(workAction({ type: "dynamicToolCall", tool: "read_file", arguments: { Path: "/repo/src/SessionTranscript.tsx" } })).toEqual({ key: "Reading files", target: "SessionTranscript.tsx" });
});
