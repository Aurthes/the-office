"use strict";

// This is Office's own tool contract. MCP hints alone cannot distinguish local
// bookkeeping from a tool which sends a message or starts future execution.
const reads = new Set([
  "org_get", "todo_organization", "todo_list", "todo_get",
  "department_assets", "todo_department_assets", "company_tools", "todo_company_tools",
  "session_progress", "delivery_status", "schedule_list", "session_refresh_status",
]);
const bookkeeping = new Set([
  "todo_create", "todo_edit", "org_rename", "todo_rename", "org_set_title", "todo_start", "todo_pause",
  "todo_complete", "todo_reopen", "todo_archive", "todo_restore", "session_refresh_checkpoint",
]);
const workflow = new Set([
  "todo_delegate", "todo_submit", "todo_review", "todo_recall", "session_send", "escalate", "important_notify",
  "schedule_create", "schedule_update", "schedule_delete", "session_refresh", "session_refresh_from",
]);
const manualReview = new Set(["org_recruit", "todo_recruit"]);
const allKnownTools = new Set([...reads, ...bookkeeping, ...workflow, ...manualReview, "library_access"]);
function resolveOfficeToolName(callName) {
  if (typeof callName !== "string" || !callName.startsWith("mcp_office_tasks_")) return null;
  const rest = callName.slice("mcp_office_tasks_".length);
  if (allKnownTools.has(rest)) return rest;
  // Antigravity ACP disambiguates additional per-session MCP servers on a shared wire as mcp_office_tasks_<hex>_<tool>.
  const hashed = /^[a-f0-9]+_([a-z0-9_]+)$/.exec(rest);
  return hashed && allKnownTools.has(hashed[1]) ? hashed[1] : null;
}
function officeToolEffect(name, input) {
  if (reads.has(name)) return "read";
  if (bookkeeping.has(name)) return "bookkeeping";
  if (workflow.has(name)) return "workflow";
  if (name === "library_access") {
    if (["list", "download"].includes(input?.action)) return "read";
    if (["upload", "replace"].includes(input?.action)) return "workflow";
  }
  return "review";
}
function annotateOfficeTools(tools) {
  for (const tool of tools) tool._meta = { ...tool._meta, "office/permission": {
    effect: tool.name === "library_access" ? "depends-on-action" : officeToolEffect(tool.name),
    auto: "Allow trusted Office reads, bookkeeping, and internal workflow; review recruit and delete operations",
  } };
}
function autoOfficePermission({ capabilities, settings, bridge, actorId, request }) {
  const review = request?._meta?.antigravity?.autoReview, call = request?.toolCall;
  if (capabilities?._meta?.antigravity?.autoReview !== true || settings?.access?.selected?.id !== "auto" ||
      review?.mode !== "auto" || review.decision !== "escalated" || review.trigger?.type !== "default_fallback" ||
      bridge?.server?.name !== "office_tasks") return null;
  const toolName = resolveOfficeToolName(call?.name);
  if (!toolName) return null;
  const input = call.rawInput;
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      input.actorId !== undefined && input.actorId !== actorId) return null;
  const effect = officeToolEffect(toolName, input);
  if (effect === "review") return null;
  return Array.isArray(request.options) ? request.options.find(option => option.kind === "allow_once") ?? null : null;
}
module.exports = { annotateOfficeTools, officeToolEffect, resolveOfficeToolName, autoOfficePermission };
