"use strict";
const { safeText, fileTarget, targets, shellAction, wrapperCalls } = require("./codex-work-targets");
const { resolveOfficeToolName } = require("./office-tool-permissions");
// Display only evidence from the invoked tool or its exact explicit destination.
// No inference from the employee's general task, code/output or hidden reasoning.
const officeActions = {
  todo_get: "Reading task", todo_list: "Finding tasks", todo_edit: "Updating task", todo_create: "Creating task",
  todo_start: "Starting task", todo_pause: "Pausing task", todo_submit: "Submitting task result", todo_review: "Reviewing task result",
  todo_delegate: "Assigning task", question_context: "Updating question context", session_send: "Contacting a colleague",
  schedule_list: "Checking scheduled tasks", schedule_create: "Scheduling follow-up", schedule_update: "Updating follow-up",
};
function argsObject(value) {
  if (typeof value === "string" && value.length <= 65536) { try { return JSON.parse(value); } catch { return null; } }
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function contextOf(value) { return typeof value === "function" ? { task: id => ({ code: value(id) }) } : value || {}; }
function officeAction(name, args, resolver) {
  let key = officeActions[name]; if (!key) return null;
  const context = contextOf(resolver); let target;
  if (name.startsWith("todo_")) {
    const phaseId = args?.phaseId || args?.phasePatch?.id;
    if (typeof args?.id === "string") {
      let row; try { row = context.task?.(args.id, phaseId); } catch { /* Missing target stays unknown. */ }
      const code = /^T[1-9]\d*$/.test(row?.code) ? row.code : /^T[1-9]\d*$/.test(args.id) ? args.id : undefined;
      const title = phaseId ? row?.phaseKnown === false ? undefined : row?.phaseTitle : row?.title;
      target = targets([code, safeText(title)]);
    }
    if (name === "todo_create") target = safeText(args?.title);
    if (name === "todo_list") target = safeText(args?.query);
    if (name === "todo_edit") {
      const categories = [args?.phasePatch && "Updating task phase", args?.documentation !== undefined && "Updating task documentation", args?.phases && "Updating task plan", args?.title !== undefined && "Renaming task", args?.priority !== undefined && "Updating task priority", args?.assigneeId !== undefined && "Updating task assignment", args?.watcherIds !== undefined && "Updating task watchers"].filter(Boolean);
      if (categories.length === 1) key = categories[0];
      if (categories.length === 1 && args?.phasePatch && Object.keys(args.phasePatch).filter(k => k !== "id").join() === "notes") key = "Updating phase notes";
    }
  } else if (name === "question_context") {
    if (!args?.answering?.length && !args?.questions?.length) key = "Reading question context";
    const selected = args?.answering || (args?.questions || []).map(q => q.key);
    const names = (Array.isArray(selected) ? selected.slice(0, 8) : []).map(id => {
      const defined = args?.questions?.find(q => q.key === id || q.id === id);
      try { return safeText(defined?.summary || context.question?.(id)); } catch { return undefined; }
    });
    target = targets(names);
    if (!target && args?.questions?.length === 1) target = safeText(args.questions[0]?.summary);
  } else if (name === "session_send" || name.startsWith("schedule_")) {
    try { target = (name.startsWith("schedule_") ? safeText(args?.name) : undefined) || safeText(context.agent?.(args?.threadId)); } catch { /* No identity guessing. */ }
  }
  return { key, ...(target ? { target } : {}) };
}
function wrapperAction(source, context) {
  const calls = wrapperCalls(source); if (!calls || calls.length !== 1) return null;
  const { name, args } = calls[0];
  if (name.startsWith("mcp__office_tasks__")) return officeAction(name.slice(19), args, context);
  if (name === "exec_command") return shellAction(args?.cmd);
  if (name === "web__run") {
    if (args?.search_query?.length) { const target = args.search_query.length === 1 ? safeText(args.search_query[0]?.q, 64) : undefined; return { key: "Searching the web", ...(target ? { target } : {}) }; }
    if (args?.open?.length || args?.find?.length || args?.click?.length) return { key: "Reading a web page" };
  }
  return null;
}
function urlHostTarget(value) {
  if (typeof value !== "string") return undefined;
  try {
    const u = new URL(value);
    return ["https:", "http:"].includes(u.protocol) && !u.username && !u.password ? safeText(u.hostname) : undefined;
  } catch { return undefined; }
}
function acpToolAction(item, context) {
  const args = argsObject(item.rawInput) || {};
  const rawName = typeof item.name === "string" ? item.name.trim() : "";
  const name = rawName.startsWith("default_api:") ? rawName.slice(12) : rawName;
  const kind = typeof item.kind === "string" ? item.kind.toLowerCase() : "";
  const locations = Array.isArray(item.locations) ? item.locations.slice(0, 32).map(loc => fileTarget(loc?.path)) : [];
  const officeName = resolveOfficeToolName(name) || (name.startsWith("mcp__office_tasks__") ? name.slice(19) : null);
  if (officeName) return officeAction(officeName, args, context) || { key: "Using an Office tool" };
  if (["invoke_subagent", "send_message", "define_subagent", "manage_subagents", "swarm"].includes(name)) {
    const target = safeText(args.Role || args.role || args.name, 48);
    return { key: "Working with another agent", ...(target ? { target } : {}) };
  }
  const cmd = typeof args.CommandLine === "string" ? args.CommandLine : typeof args.command === "string" ? args.command : typeof args.cmd === "string" ? args.cmd : null;
  if (["run_command", "exec_command", "bash", "shell", "terminal"].includes(name) || (kind === "execute" && cmd)) {
    const parsed = cmd ? shellAction(cmd) : null;
    if (parsed) return parsed;
    const summary = safeText(args.toolSummary, 68);
    return { key: "Running a command", ...(summary ? { target: summary } : {}) };
  }
  if (["read_file", "view_file", "view_file_outline", "view_code_item", "read_resource"].includes(name) || kind === "read") {
    const rawPath = args.Path || args.path || args.AbsolutePath || args.File || args.file;
    const target = targets([fileTarget(rawPath), ...locations]);
    if (typeof rawPath === "string" && /\.(?:png|jpe?g|webp|gif|svg)$/i.test(rawPath)) {
      return { key: "Viewing an image", ...(target ? { target } : {}) };
    }
    return { key: "Reading files", ...(target ? { target } : {}) };
  }
  if (["edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "apply_patch"].includes(name) || ["edit", "delete", "move"].includes(kind)) {
    const target = targets([fileTarget(args.Path || args.path || args.TargetFile || args.File || args.file), ...locations]);
    return { key: "Editing files", ...(target ? { target } : {}) };
  }
  if (["list_dir", "list_files", "ls"].includes(name)) {
    const target = targets([fileTarget(args.DirectoryPath || args.Path || args.path), ...locations]);
    return { key: "Listing files", ...(target ? { target } : {}) };
  }
  if (["grep_search", "find_by_name", "search_files", "glob", "ripgrep"].includes(name) || kind === "search") {
    const target = targets([safeText(args.Query || args.query || args.Pattern || args.pattern, 48),
      fileTarget(args.SearchPath || args.SearchDirectory || args.Path || args.path), ...locations]);
    return { key: "Searching files", ...(target ? { target } : {}) };
  }
  if (["search_web", "web_search"].includes(name)) {
    const target = safeText(args.query || args.Query, 64);
    return { key: "Searching the web", ...(target ? { target } : {}) };
  }
  if (["read_url_content", "fetch_url", "web_fetch"].includes(name) || kind === "fetch") {
    const target = urlHostTarget(args.Url || args.url || args.uri);
    return { key: "Reading a web page", ...(target ? { target } : {}) };
  }
  if (kind === "execute") {
    const summary = safeText(args.toolSummary, 68);
    return { key: "Running a command", ...(summary ? { target: summary } : {}) };
  }
  if (typeof item.title === "string") {
    const prog = progressAction(item.title);
    if (prog) return prog;
  }
  return { key: "Using a tool" };
}
function workAction(item, context) {
  if (!item || typeof item !== "object") return null;
  if (item.type === "acpToolCall") return acpToolAction(item, context);
  if (item.type === "commandExecution") {
    const actions = Array.isArray(item.commandActions) ? item.commandActions.slice(0, 32) : [];
    if (actions.length && actions.every(a => ["read", "search", "listFiles"].includes(a?.type))) {
      const kinds = new Set(actions.map(a => a.type)), key = kinds.size === 1 ? ({ read: "Reading files", search: "Searching files", listFiles: "Listing files" })[actions[0].type] : "Inspecting files";
      const target = targets(actions.flatMap(a => [a.type === "search" ? safeText(a.query, 48) : undefined, fileTarget(a.path) || fileTarget(a.name)]));
      return { key, ...(target ? { target } : {}) };
    }
    return shellAction(item.command) || { key: "Running a command" };
  }
  if (["mcpToolCall", "dynamicToolCall"].includes(item.type)) {
    const args = argsObject(item.arguments), tool = item.tool;
    const isOfficeServer = item.type === "mcpToolCall" && typeof item.server === "string" && (item.server === "office_tasks" || item.server.startsWith("office_tasks_"));
    const name = (isOfficeServer || item.type === "dynamicToolCall" && ["office_tasks", "mcp__office_tasks"].includes(item.namespace)) ? tool
      : resolveOfficeToolName(tool) || (typeof tool === "string" && tool.startsWith("mcp__office_tasks__") ? tool.slice(19) : null);
    if (name) return officeAction(name, args, context) || { key: "Using an Office tool" };
    if (["exec", "functions.exec"].includes(tool)) return wrapperAction(typeof item.arguments === "string" ? item.arguments : args?.code, context) || { key: "Running a script" };
    if (["exec_command", "functions.exec_command"].includes(tool)) return workAction({ type: "commandExecution", command: args?.cmd }, context);
    if (typeof tool === "string" && ["run_command", "read_file", "view_file", "edit_file", "write_file", "write_to_file", "apply_patch", "grep_search", "find_by_name", "list_dir", "search_web", "read_url_content"].includes(tool)) {
      return acpToolAction({ name: tool, rawInput: args }, context);
    }
    return { key: "Using a tool" };
  }
  if (item.type === "fileChange") { const target = Array.isArray(item.changes) ? targets(item.changes.slice(0, 32).map(c => fileTarget(c?.path))) : undefined; return { key: "Editing files", ...(target ? { target } : {}) }; }
  if (item.type === "webSearch") {
    let target = safeText(item.query, 64);
    if (["openPage", "findInPage"].includes(item.action?.type)) { try { const u = new URL(item.action.url); target = ["https:", "http:"].includes(u.protocol) && !u.username && !u.password ? safeText(u.hostname) : undefined; } catch { target = undefined; } return { key: "Reading a web page", ...(target ? { target } : {}) }; }
    return { key: "Searching the web", ...(target ? { target } : {}) };
  }
  if (item.type === "imageView") { const target = fileTarget(item.path); return { key: "Viewing an image", ...(target ? { target } : {}) }; }
  const key = { contextCompaction: "Compacting context", collabAgentToolCall: "Working with another agent", sleep: "Waiting" }[item.type];
  return key ? { key } : null;
}
function currentWorkActivity(state, requests = [], questions = []) {
  const turnId = state.activeTurnId;
  if (!turnId) return null;
  if (requests.some(r => r.params.turnId === turnId && !r.submitted)) return { turnId, key: "Waiting for approval" };
  if (questions.some(q => !q.submitted)) return { turnId, key: "Waiting for your answer" };
  if (state.recovery?.stopped) return { turnId, key: "Stopping" };
  const items = [...state.items.values()].filter(item => item.turnId === turnId);
  const notes = items.filter(i => i.publicProgress && !i.workSuppressed)
    .sort((a, b) => Number(b.workObserved !== false) - Number(a.workObserved !== false) || (b.workProgressVersion || 0) - (a.workProgressVersion || 0));
  const report = notes[0]?.publicProgress;
  const active = items.filter(item => item.workObserved !== false && item.status === "inProgress" && item.workAction).sort((a, b) => (b.workStartedVersion || 0) - (a.workStartedVersion || 0));
  const last = !active.length ? items.filter(i => i.status === "completed" && i.workSummary && !i.workSuppressed).sort((a, b) => b.version - a.version)[0] : null;
  return { turnId, ...(active[0]?.workAction || { key: "Working on the response" }), parallel: active.length,
    ...(report ? { report } : {}), ...(last ? { lastAction: last.workSummary } : {}) };
}
function progressAction(message) {
  const text = safeText(message, 120); if (!text || /\s--?[A-Za-z]/.test(text)) return null;
  const generic = { "searching the web": "Searching the web", "searching files": "Searching files", "reading files": "Reading files", "listing files": "Listing files", "editing files": "Editing files", "running tests": "Running checks", "running checks": "Running checks", "updating task": "Updating task" }[text.toLowerCase().replace(/[.…]+$/, "")];
  if (generic) return { key: generic };
  if (!/^(?:Searching|Reading|Listing|Checking|Updating|Indexing|Fetching|Loading|Processing|Analyzing|Preparing|Saving|Writing|Building|Compiling|Waiting)\b/i.test(text) && !/^(?:正在)?(?:搜索|查找|读取|列出|检查|更新|索引|获取|加载|处理|分析|准备|保存|写入|构建|编译|等待)/.test(text)) return null;
  return { key: "Reported tool progress", text };
}
module.exports = { workAction, currentWorkActivity, progressAction };
