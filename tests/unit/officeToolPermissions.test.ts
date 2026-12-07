// @vitest-environment node
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime");
const { tools } = require("../../server/office-todo-mcp");

function fixture(mode = "auto", trigger = "default_fallback") {
  const row = { id: "office", antigravityAccessMode: "default" };
  const wire = { answer: vi.fn(), reject: vi.fn() };
  const runtime = new AntigravitySessionRuntime({ directory: "/unused-office-permission-fixture", publish: vi.fn(), store: { get: () => row } });
  const state = { key: row.id, version: 0, items: [], approvals: new Map(), nativeSettings: { access: { selected: { id: mode } } },
    bridge: { server: { name: "office_tasks" } }, turn: { id: "turn", sequence: 2, client: wire } };
  runtime.sessions.set(row.id, state); runtime.byNative.set("native", row); runtime.wire = wire;
  runtime.agentCapabilities = { _meta: { antigravity: { autoReview: true } } };
  const request = (name: string, input: object = { actorId: row.id }, title = "Office tool") => runtime.frame({
    id: 1, method: "session/request_permission", params: { sessionId: "native", toolCall: { name, title, rawInput: input },
      options: [{ optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }],
      _meta: { antigravity: { autoReview: { mode, decision: "escalated", trigger: { type: trigger } } } } },
  }, wire);
  return { runtime, state, wire, request };
}

it.each(["question_context", "todo_get", "todo_edit", "agent_state_save"])("allows trusted Office %s in effective Auto without a UI approval", name => {
  const f = fixture(); f.request("mcp_office_tasks_" + name);
  expect(f.wire.answer).toHaveBeenCalledExactlyOnceWith(1, { outcome: { outcome: "selected", optionId: "once" } });
  expect(f.state.approvals.size).toBe(0);
});

it.each(["default", "accept-edits", "plan"])("retains the native approval request in %s mode", mode => {
  const f = fixture(mode); f.request("mcp_office_tasks_question_context");
  expect(f.wire.answer).not.toHaveBeenCalled(); expect(f.state.approvals.size).toBe(1);
});

it("keeps an explicit native review requirement even for an Office bookkeeping tool in Auto", () => {
  const f = fixture("auto", "permission_rule"); f.request("mcp_office_tasks_question_context");
  expect(f.wire.answer).not.toHaveBeenCalled(); expect(f.state.approvals.size).toBe(1);
});

it.each([
  ["mcp_other_question_context", { actorId: "office" }],
  ["mcp_office_tasks_new_unclassified_tool", { actorId: "office" }],
  ["mcp_office_tasks_question_context", { actorId: "other" }],
  ["mcp_office_tasks_session_send", { actorId: "office" }],
  ["mcp_office_tasks_library_access", { actorId: "office", action: "delete" }],
] as const)("retains approval for tools or effects outside routine Office access: %s %o", (name, input) => {
  const f = fixture(); f.request(name, input);
  expect(f.wire.answer).not.toHaveBeenCalled(); expect(f.state.approvals.size).toBe(1);
});

it("uses the Library operation rather than its general read-only annotation", () => {
  const f = fixture(); f.request("mcp_office_tasks_library_access", { actorId: "office", action: "list" });
  expect(f.wire.answer).toHaveBeenCalledOnce();
  expect(tools.find((tool: { name: string }) => tool.name === "library_access")._meta["office/permission"].effect).toBe("depends-on-action");
});
