"use strict";

// This is Office's own tool contract. MCP hints alone cannot distinguish local
// bookkeeping from a tool which sends a message or starts future execution.
const reads = new Set([
  "todo_organization", "todo_list", "todo_get", "todo_department_assets", "todo_company_tools",
  "delivery_status", "schedule_list", "agent_state_get", "session_refresh_status",
]);
const bookkeeping = new Set([
  "question_context", "agent_state_save", "todo_create", "todo_edit", "todo_start", "todo_pause",
  "todo_complete", "todo_reopen", "todo_archive", "todo_restore", "session_refresh_checkpoint",
]);
function officeToolEffect(name, input) {
  if (reads.has(name)) return "read";
  if (bookkeeping.has(name)) return "bookkeeping";
  if (name === "library_access" && ["list", "download"].includes(input?.action)) return "read";
  return "review";
}
function annotateOfficeTools(tools) {
  for (const tool of tools) tool._meta = { ...tool._meta, "office/permission": {
    effect: tool.name === "library_access" ? "depends-on-action" : officeToolEffect(tool.name),
    auto: "Allow trusted reads and bookkeeping; review other operations",
  } };
}
function autoOfficePermission({ capabilities, settings, bridge, actorId, request }) {
  const review = request?._meta?.antigravity?.autoReview, call = request?.toolCall;
  if (capabilities?._meta?.antigravity?.autoReview !== true || settings?.access?.selected?.id !== "auto" ||
      review?.mode !== "auto" || review.decision !== "escalated" || review.trigger?.type !== "default_fallback" ||
      bridge?.server?.name !== "office_tasks" || typeof call?.name !== "string" ||
      !call.name.startsWith("mcp_office_tasks_")) return null;
  const input = call.rawInput;
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      input.actorId !== undefined && input.actorId !== actorId) return null;
  const effect = officeToolEffect(call.name.slice("mcp_office_tasks_".length), input);
  if (effect === "review") return null;
  return Array.isArray(request.options) ? request.options.find(option => option.kind === "allow_once") ?? null : null;
}
module.exports = { annotateOfficeTools, officeToolEffect, autoOfficePermission };
