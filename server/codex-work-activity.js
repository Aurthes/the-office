"use strict";
// Display metadata only. Never execute code, inspect output/reasoning, or ask a
// model to infer intent. Unknown tools/scripts deliberately stay coarse.
const officeActions = {
  todo_get: "Reading task", todo_list: "Finding tasks", todo_edit: "Updating task", todo_create: "Creating task",
  todo_start: "Starting task", todo_pause: "Pausing task", todo_submit: "Submitting task result", todo_review: "Reviewing task result",
  todo_delegate: "Assigning task", question_context: "Updating question context", session_send: "Contacting a colleague",
  schedule_list: "Checking scheduled tasks", schedule_create: "Scheduling follow-up", schedule_update: "Updating follow-up",
};
function basename(value) {
  if (typeof value !== "string") return undefined;
  const name = value.replace(/\\/g, "/").split("/").filter(Boolean).at(-1);
  // File identity, not arbitrary queries, shell arguments, URLs, or prose.
  return name && name.length <= 70 && /^[\p{L}\p{N}_. -]+$/u.test(name) ? name : undefined;
}
function argsObject(value) {
  if (typeof value === "string" && value.length <= 65536) { try { return JSON.parse(value); } catch { return null; } }
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function officeAction(name, args, taskCode) {
  const key = officeActions[name]; if (!key) return null;
  let target;
  if (name.startsWith("todo_") && typeof args?.id === "string") {
    try { const code = taskCode?.(args.id); if (/^T[1-9]\d*$/.test(code)) target = code; } catch { /* Deleted/unknown task: no guessed identity. */ }
    if (!target && /^T[1-9]\d*$/.test(args.id)) target = args.id;
  }
  return { key, ...(target ? { target } : {}) };
}
// A restricted visible generic-wrapper signal: direct literal tool invocations
// in straight-line code. Quoted examples/comments and conditional/indirect code
// are not evidence of the invoked child. No arbitrary script purpose guessing.
function wrapperAction(source) {
  if (typeof source !== "string" || source.length > 65536 || source.includes("`")) return null;
  let code = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '"' || c === "'") { const q = c; code += " "; let closed = false; for (i++; i < source.length; i++) { if (source[i] === "\\") { i++; continue; } if (source[i] === q) { closed = true; break; } } if (!closed) return null; }
    else if (source.slice(i, i + 2) === "//") { while (i < source.length && source[i] !== "\n") i++; code += "\n"; }
    else if (source.slice(i, i + 2) === "/*") { const end = source.indexOf("*/", i + 2); if (end < 0) return null; i = end + 1; code += " "; }
    else code += c;
  }
  if (code.includes("/") || /\b(?:if|for|while|switch|function|class|eval|import|throw|return|break|continue|try|catch)\b|=>|[?]|\|\||&&/.test(code)) return null;
  const calls = [...code.matchAll(/\btools\.mcp__office_tasks__(\w+)\s*\(/g)].map(m => m[1]);
  if (!calls.length || new Set(calls).size !== 1 || !officeActions[calls[0]]) return null;
  return { key: "Running Office tool", target: officeActions[calls[0]] };
}
function workAction(item, taskCode) {
  if (!item || typeof item !== "object") return null;
  if (item.type === "commandExecution") {
    const actions = Array.isArray(item.commandActions) ? item.commandActions.slice(0, 32) : [];
    const kinds = new Set(actions.map(a => a?.type));
    if (kinds.size === 1 && ["read", "search", "listFiles"].includes(actions[0]?.type)) {
      const a = actions[0], target = actions.length === 1 ? basename(a.path) : undefined;
      return { key: ({ read: "Reading files", search: "Searching files", listFiles: "Listing files" })[a.type], ...(target ? { target } : {}) };
    }
    // Only direct, single test/build executables; arbitrary shell stays generic.
    const command = typeof item.command === "string" ? item.command : "";
    const test = /^(?:npm (?:test|run (?:test|typecheck|lint))|(?:npx |\.\/node_modules\/\.bin\/)(?:vitest|tsc|eslint|playwright)|python3? -m (?:pytest|unittest))(?:\s|$)/.test(command);
    if (!/[;&|`$<>\n]/.test(command) && test) {
      const files = command.split(/\s+/).filter(x => /(?:\.test\.[cm]?[jt]sx?|test_[\w-]+\.py)$/.test(x));
      const target = files.length === 1 ? basename(files[0]) : undefined;
      return { key: "Running checks", ...(target ? { target } : {}) };
    }
    if (/^npm run (?:build|build:office)$/.test(command)) return { key: "Building the app" };
    return { key: "Running a command" };
  }
  if (["mcpToolCall", "dynamicToolCall"].includes(item.type)) {
    const args = argsObject(item.arguments), tool = item.tool;
    const name = (item.type === "mcpToolCall" && item.server === "office_tasks" || item.type === "dynamicToolCall" && ["office_tasks", "mcp__office_tasks"].includes(item.namespace)) ? tool
      : typeof tool === "string" && tool.startsWith("mcp__office_tasks__") ? tool.slice(19) : null;
    if (name) return officeAction(name, args, taskCode) || { key: "Using an Office tool" };
    if (["exec", "functions.exec"].includes(tool)) return wrapperAction(typeof item.arguments === "string" ? item.arguments : args?.code) || { key: "Running a script" };
    if (["exec_command", "functions.exec_command"].includes(tool)) return workAction({ type: "commandExecution", command: args?.cmd });
    return { key: "Using a tool" };
  }
  if (item.type === "fileChange") { const target = item.changes?.length === 1 ? basename(item.changes[0].path) : undefined; return { key: "Editing files", ...(target ? { target } : {}) }; }
  const key = { webSearch: "Searching the web", imageView: "Viewing an image", contextCompaction: "Compacting context", collabAgentToolCall: "Working with another agent", sleep: "Waiting" }[item.type];
  return key ? { key } : null;
}
function currentWorkActivity(state, requests = [], questions = []) {
  const turnId = state.activeTurnId;
  if (!turnId) return null;
  if (requests.some(r => r.params.turnId === turnId && !r.submitted)) return { turnId, key: "Waiting for approval" };
  if (questions.some(q => !q.submitted)) return { turnId, key: "Waiting for your answer" };
  const active = [...state.items.values()].filter(item => item.turnId === turnId && item.status === "inProgress" && item.workAction).sort((a, b) => (b.workStartedVersion || 0) - (a.workStartedVersion || 0));
  return { turnId, ...(active[0]?.workAction || { key: "Working on the response" }), parallel: active.length };
}
// Public progress is optional and tool-authored. Recognize only bounded known
// action phrases; do not put arbitrary messages, commands or output on the line.
function progressAction(message) {
  if (typeof message !== "string" || message.length > 160 || /[\r\n`$;{}<>]/.test(message)) return null;
  const text = message.trim().toLowerCase().replace(/[.…]+$/, "");
  const key = new Map([
    ["searching the web", "Searching the web"], ["searching files", "Searching files"],
    ["reading files", "Reading files"], ["listing files", "Listing files"],
    ["editing files", "Editing files"], ["running tests", "Running checks"],
    ["running checks", "Running checks"], ["updating task", "Updating task"],
  ]).get(text);
  return key ? { key } : null;
}
module.exports = { workAction, currentWorkActivity, progressAction };
