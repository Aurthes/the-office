// @vitest-environment node
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime");
const { tools } = require("../../server/office-todo-mcp");
const { officeToolEffect } = require("../../server/office-tool-permissions");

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

const autoAllowedTools = [
  "org_get", "todo_list", "todo_get", "department_assets", "company_tools",
  "session_progress", "delivery_status", "schedule_list", "session_refresh_status",
  "todo_create", "todo_edit", "org_rename", "org_set_title", "todo_start", "todo_pause",
  "todo_complete", "todo_reopen", "todo_archive", "todo_restore", "session_refresh_checkpoint",
  "todo_delegate", "todo_submit", "todo_review", "todo_recall", "session_send", "escalate", "important_notify",
  "schedule_create", "schedule_update", "schedule_delete", "session_refresh", "session_refresh_from",
];

const legacyAutoAllowedAliases = [
  "todo_organization", "todo_department_assets", "todo_company_tools", "todo_rename",
];

it.each([...autoAllowedTools, ...legacyAutoAllowedAliases])("allows trusted Office %s (including hashed ACP instance names) in Auto without a UI approval", name => {
  for (const callName of [`mcp_office_tasks_${name}`, `mcp_office_tasks_22ad10b0_${name}`]) {
    const f = fixture();
    f.request(callName, ["todo_list", "todo_get"].includes(name) ? {} : { actorId: "office" });
    expect(f.wire.answer).toHaveBeenCalledExactlyOnceWith(1, { outcome: { outcome: "selected", optionId: "once" } });
    expect(f.state.approvals.size).toBe(0);
  }
});

it("classifies every tool exported by office-todo-mcp without silent omissions", () => {
  const names = tools.map((tool: { name: string }) => tool.name);
  expect(new Set([...autoAllowedTools, "org_recruit", "library_access"])).toEqual(new Set(names));
  for (const name of [...autoAllowedTools, ...legacyAutoAllowedAliases]) {
    expect(["read", "bookkeeping", "workflow"]).toContain(officeToolEffect(name));
  }
  expect(officeToolEffect("org_recruit")).toBe("review");
  expect(officeToolEffect("todo_recruit")).toBe("review");
});

it.each(["default", "accept-edits", "plan"])("retains the native approval request with summary in %s mode", mode => {
  const f = fixture(mode); f.request("mcp_office_tasks_22ad10b0_todo_start", { actorId: "office" }, "Run mcp_office_tasks_22ad10b0_todo_start");
  expect(f.wire.answer).not.toHaveBeenCalled();
  expect(f.state.approvals.size).toBe(1);
  const approval = [...f.state.approvals.values()][0];
  expect(approval.ui.summary).toEqual({
    tool: "mcp_office_tasks_22ad10b0_todo_start",
    message: "Run mcp_office_tasks_22ad10b0_todo_start",
  });
});

it("keeps an explicit native review requirement even for an Office bookkeeping tool in Auto", () => {
  const f = fixture("auto", "permission_rule"); f.request("mcp_office_tasks_todo_start");
  expect(f.wire.answer).not.toHaveBeenCalled(); expect(f.state.approvals.size).toBe(1);
});

it.each([
  ["mcp_office_tasks_agent_state_get", { actorId: "office" }],
  ["mcp_office_tasks_22ad10b0_agent_state_save", { actorId: "office" }],
  ["mcp_office_tasks_question_context", { actorId: "office" }],
  ["mcp_other_todo_start", { actorId: "office" }],
  ["mcp_office_tasks_new_unclassified_tool", { actorId: "office" }],
  ["mcp_office_tasks_22ad10b0_new_unclassified_tool", { actorId: "office" }],
  ["mcp_office_tasks_todo_start", { actorId: "other" }],
  ["mcp_office_tasks_22ad10b0_todo_start", { actorId: "other" }],
  ["mcp_office_tasks_org_recruit", { actorId: "office" }],
  ["mcp_office_tasks_todo_recruit", { actorId: "office" }],
  ["mcp_office_tasks_library_access", { actorId: "office", action: "delete" }],
] as const)("retains approval for tools or effects outside routine Office access: %s %o", (name, input) => {
  const f = fixture(); f.request(name, input);
  expect(f.wire.answer).not.toHaveBeenCalled(); expect(f.state.approvals.size).toBe(1);
});

it("allows Library list/download/upload/replace in Auto while retaining delete review", () => {
  for (const action of ["list", "download", "upload", "replace"]) {
    const f = fixture(); f.request("mcp_office_tasks_93aba6da_library_access", { actorId: "office", action });
    expect(f.wire.answer).toHaveBeenCalledOnce();
    expect(f.state.approvals.size).toBe(0);
  }
  expect(tools.find((tool: { name: string }) => tool.name === "library_access")._meta["office/permission"].effect).toBe("depends-on-action");
});
