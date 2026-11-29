import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { workAction } = require("../../server/codex-work-activity");
const { CodexSessionControls } = require("../../server/codex-session-controls");
const office = (tool: string, args: unknown) => ({ id: "item", type: "mcpToolCall", server: "office_tasks", tool, arguments: args, status: "inProgress" });
const context = {
  task: vi.fn((id: string, phase: string) => id === "task-id" ? { code: "T260", title: "Context-aware progress", phaseTitle: phase === "phase-id" ? "Verify mobile status" : undefined, phaseKnown: phase === "phase-id" } : undefined),
  question: (id: string) => id === "question-id" ? "Which progress targets are observable?" : undefined,
  agent: (id: string) => id === "head-id" ? "Office-Head" : undefined,
};
it("describes the explicitly addressed task/phase and edit, not a general assigned goal", () => {
  expect(workAction(office("todo_edit", { id: "task-id", phasePatch: { id: "phase-id", notes: "PRIVATE notes" } }), context)).toEqual({ key: "Updating phase notes", target: "T260 · Verify mobile status" });
  expect(workAction(office("todo_get", { id: "task-id" }), context)).toEqual({ key: "Reading task", target: "T260 · Context-aware progress" });
  expect(workAction(office("todo_start", { id: "task-id", phaseId: "wrong-phase" }), context)).toEqual({ key: "Starting task", target: "T260" });
  expect(workAction(office("todo_get", { id: "missing" }), context)).toEqual({ key: "Reading task" });
  expect(workAction({ type: "commandExecution", command: "unknown-operation" }, context)).toEqual({ key: "Running a command" });
});
it("uses only exact cached/provided question or recipient identity; reading context is distinct", () => {
  expect(workAction(office("question_context", { actorId: "actor" }), context)).toEqual({ key: "Reading question context" });
  expect(workAction(office("question_context", { answering: ["question-id"] }), context)).toEqual({ key: "Updating question context", target: "Which progress targets are observable?" });
  expect(workAction(office("question_context", { answering: ["new"], questions: [{ key: "new", summary: "Improve search targets" }] }), context)).toEqual({ key: "Updating question context", target: "Improve search targets" });
  expect(workAction(office("question_context", { answering: ["missing"] }), context)).toEqual({ key: "Updating question context" });
  expect(workAction(office("session_send", { threadId: "head-id", message: "PRIVATE" }), context)).toEqual({ key: "Contacting a colleague", target: "Office-Head" });
});
it("retains reliable literal destinations inside a generic wrapper without evaluating its code", () => {
  const wrap = (code: string) => workAction({ type: "dynamicToolCall", tool: "exec", arguments: code }, context);
  expect(wrap('text(await tools.mcp__office_tasks__todo_edit({id:"task-id", actorId:actor, phasePatch:{id:"phase-id",notes:"PRIVATE"}}));')).toEqual({ key: "Updating phase notes", target: "T260 · Verify mobile status" });
  expect(wrap('text(await tools.exec_command({cmd:"rg workActivity server/codex-session-controls.js"}));')).toEqual({ key: "Searching files", target: "workActivity · codex-session-controls.js" });
  for (const code of ['if (ok) tools.mcp__office_tasks__todo_get({id:"task-id"})', 'prepare(); tools.mcp__office_tasks__todo_get({id:"task-id"})', 'tools[method]({id:"task-id"})', 'const f=()=>tools.mcp__office_tasks__todo_get({id:"task-id"})', 'text("tools.mcp__office_tasks__todo_get({id:task-id})")']) expect(wrap(code)).toEqual({ key: "Running a script" });
  // Multiple actual operations have no single invented target.
  expect(wrap('await tools.mcp__office_tasks__todo_get({id:"task-id"}); await tools.exec_command({cmd:"pwd"})')).toEqual({ key: "Running a script" });
});
it("shows actual search/file/test targets and rejects dynamic or secret command detail", () => {
  const cmd = (command: string) => workAction({ type: "commandExecution", command });
  expect(cmd("sed -n '1,20p' server/codex-work-activity.js")).toEqual({ key: "Reading files", target: "codex-work-activity.js" });
  expect(cmd("NODE_ENV=test ./node_modules/.bin/vitest run tests/unit/recovery.test.ts")).toEqual({ key: "Running checks", target: "recovery.test.ts" });
  expect(cmd("node scripts/check-progress.cjs")).toEqual({ key: "Running a script", target: "check-progress.cjs" });
  for (const command of ["node -e 'doAnything()'", "echo 'npm test'", "eval 'npm test'", "sed -i 's/a/b/' a.ts", "cat $(chooseFile)", "unknown; npm test"]) expect(cmd(command)).toEqual({ key: "Running a command" });
  for (const query of ["token=secret-value", "Bearer abc", "https://example.com/?key=private", "/Users/private/file", "AKIA1234567890123456"]) {
    const action = workAction({ type: "webSearch", query }); expect(action).toEqual({ key: "Searching the web" });
  }
  expect(workAction({ type: "webSearch", query: "Codex progress events" })).toEqual({ key: "Searching the web", target: "Codex progress events" });
});
it("updates public progress text, clears stale subactions, and isolates late/completed item events", () => {
  const call = vi.fn(), c = new CodexSessionControls({ ready: true, call });
  c.handle({ method: "turn/started", params: { threadId: "chat", turn: { id: "now" } } });
  const item = { ...office("read", {}), server: "documents" };
  c.handle({ method: "item/started", params: { threadId: "chat", turnId: "now", item } });
  const progress = (message: string, turnId = "now") => c.handle({ method: "item/mcpToolCall/progress", params: { threadId: "chat", turnId, itemId: "item", message } });
  progress("Reading the deployment checklist"); expect(c.snapshot("chat").workActivity.text).toBe("Reading the deployment checklist");
  progress("Reading the release checklist"); expect(c.snapshot("chat").workActivity.text).toBe("Reading the release checklist");
  progress("Reading outdated source", "old"); expect(c.snapshot("chat").workActivity.text).toBe("Reading the release checklist");
  progress("Reading token=private"); expect(c.snapshot("chat").workActivity).toMatchObject({ key: "Using a tool" }); expect(c.snapshot("chat").workActivity.text).toBeUndefined();
  c.handle({ method: "item/completed", params: { threadId: "chat", turnId: "now", item: { ...item, status: "completed" } } });
  progress("Reading old checklist"); expect(c.snapshot("chat").workActivity.key).toBe("Working on the response"); expect(call).not.toHaveBeenCalled(); c.close();
});

it("projects real lifecycle metadata through the controls resolver and preserves parallel/turn boundaries", () => {
  const call = vi.fn(), c = new CodexSessionControls({ ready: true, call }, () => [], { workContext: context });
  c.handle({ method: "turn/started", params: { threadId: "chat", turn: { id: "now" } } });
  c.handle({ method: "item/started", params: { threadId: "chat", turnId: "now", item: office("todo_get", { id: "task-id", phaseId: "phase-id" }) } });
  expect(c.snapshot("chat").workActivity).toMatchObject({ key: "Reading task", target: "T260 · Verify mobile status", parallel: 1 });
  c.handle({ method: "item/started", params: { threadId: "chat", turnId: "now", item: { id: "web", type: "webSearch", query: "Codex progress events", status: "inProgress" } } });
  expect(c.snapshot("chat").workActivity).toMatchObject({ key: "Searching the web", target: "Codex progress events", parallel: 2 });
  c.handle({ method: "item/completed", params: { threadId: "chat", turnId: "now", item: { id: "web", type: "webSearch", query: "Codex progress events", status: "completed" } } });
  expect(c.snapshot("chat").workActivity).toMatchObject({ key: "Reading task", target: "T260 · Verify mobile status", parallel: 1 });
  expect(call).not.toHaveBeenCalled(); c.close();
});
