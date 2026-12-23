"use strict";
// Office-only MCP bridge. Credentials travel through the child environment,
// never through arguments, model context, or the native Codex App profile.
const { deliveryStage, handoffStage } = require("../src/lib/office/receiptStages");
const readline = require("node:readline");
const { performance } = require("node:perf_hooks");
const crypto = require("node:crypto");
const { candidateMutation, createMcpReporter, bytes, digest, component } = require("./office-management-measurements");
const { compactCompanyContext } = require("./office-company");
const { TASK_FIELD_LIMITS } = require("./office-task-authoring");
const { bookkeeping } = require("./office-todo-progress");
const { WebSocket } = require("ws");
const nullableString = description => ({ type: "string", nullable: true, ...(description ? { description } : {}) });
const phaseNotesProperty = {
  type: "string",
  maxLength: TASK_FIELD_LIMITS.phaseNotes,
  description: "Optional phase notes.",
};
const properties = {
  id: { type: "string" },
  revision: { type: "integer" },
  brief: { type: "boolean" },
  startFirst: { type: "boolean" },
  includeHistory: { type: "boolean", description: "Events and closed details." },
  includeRoster: { type: "boolean", description: "Include staff and departments." },
  actorId: { type: "string" },
  agentId: { type: "string" },
  name: { type: "string" },
  templateId: nullableString(),
  title: { type: "string" },
  documentation: {
    type: "string",
    maxLength: TASK_FIELD_LIMITS.documentation,
    description: "Optional task documentation.",
  },
  allDepartments: { type: "boolean" },
  priority: { type: "integer", nullable: true, minimum: 1, maximum: 999 },
  parentTaskId: { type: "string" },
  watcherIds: { type: "array", items: { type: "string" } },
  departmentId: nullableString(),
  assigneeId: nullableString(),
  ownerId: nullableString(),
  executionMode: { type: "string", enum: ["phases"] },
  handoffId: { type: "string" },
  phases: {
    type: "array",
    items: { type: "object", properties: {
      title: { type: "string" }, notes: phaseNotesProperty,
      assigneeId: nullableString(), acceptanceManagerId: nullableString(),
    }, required: ["title"] },
  },
  appendPhases: {
    type: "array", minItems: 1, maxItems: 20,
    items: { type: "object", properties: {
      title: { type: "string" }, notes: phaseNotesProperty,
      assigneeId: nullableString(), acceptanceManagerId: nullableString(),
    }, required: ["title"] },
  },
  removedPhaseIds: { type: "array", uniqueItems: true, items: { type: "string" } },
  phasePatch: {
    type: "object",
    properties: {
      id: { type: "string" }, title: { type: "string" }, notes: phaseNotesProperty,
      assigneeId: nullableString(), acceptanceManagerId: nullableString(),
    }, required: ["id"],
  },
  restorePhase: { type: "object", description: "UI restore payload (optional)." },
  needsUserDecision: { type: "boolean" },
  phaseId: { type: "string" },
  requestId: { type: "string" },
  reason: { type: "string" },
  status: { type: "string", enum: ["all", "queued", "running", "paused", "done", "archived"] },
  query: { type: "string" },
  offset: { type: "integer" },
  limit: { type: "integer", maximum: 25 },
  instructions: { type: "string", minLength: 1, maxLength: TASK_FIELD_LIMITS.instructions, description: "Scope and limits; executor chooses implementation." },
  acceptanceCriteria: { type: "string", maxLength: TASK_FIELD_LIMITS.acceptanceCriteria, description: "Optional acceptance checks." },
  report: { type: "string", minLength: 1, maxLength: TASK_FIELD_LIMITS.report, description: "Delivery report. Follow up with new facts only." },
  accept: { type: "boolean" },
  notes: { type: "string", minLength: 1, maxLength: TASK_FIELD_LIMITS.reviewNotes, description: "Review notes." },
};
const definitions = [
  ["organization", "Read reporting lines.", ["actorId", "departmentId", "allDepartments"], ["actorId"]],
  ["recruit", "Heads: recruit direct report (templateId: omit/null; optional non-manager title).", ["actorId", "name", "reason", "requestId", "templateId", "title"], ["actorId", "name", "reason", "requestId"]],
  ["rename", "Heads/CEO: rename an Office agent.", ["actorId", "agentId", "name", "requestId"], ["actorId", "agentId", "name", "requestId"]],
  ["set_title", "Heads/CEO: set non-manager title.", ["actorId", "agentId", "title", "requestId"], ["actorId", "agentId", "title", "requestId"]],
  ["delegate", "Assign an Office employee asynchronously. Include phaseId for phases.", ["id", "revision", "actorId", "assigneeId", "instructions", "acceptanceCriteria", "requestId", "phaseId"], ["id", "revision", "actorId", "assigneeId", "instructions", "requestId"]],
  ["submit", "Use phaseId. Include active handoffId or submit to acceptance manager.", ["id", "revision", "actorId", "report", "requestId", "phaseId", "handoffId"], ["id", "revision", "actorId", "report", "requestId"]],
  ["review", "Phase review requires phaseId + exact handoffId.", ["id", "revision", "actorId", "accept", "notes", "requestId", "phaseId", "handoffId"], ["id", "revision", "actorId", "accept", "notes", "requestId"]],
  ["recall", "Only after work stops. Phases need phaseId + exact handoffId.", ["id", "revision", "actorId", "reason", "requestId", "phaseId", "handoffId"], ["id", "revision", "actorId", "reason", "requestId"]],
  ["list", "List tasks and counts.", ["departmentId", "assigneeId", "ownerId", "status", "query", "offset", "limit", "includeRoster"], []],
  ["get", "brief for state. phaseId without brief for full reports.", ["id", "phaseId", "includeHistory", "brief"], ["id"]],
  ["create", "Create phases. startFirst starts your own.", ["actorId", "title", "documentation", "departmentId", "assigneeId", "ownerId", "watcherIds", "priority", "parentTaskId", "phases", "requestId", "executionMode", "startFirst"], ["actorId", "title", "phases", "requestId"]],
  ["edit", "Edit plan, owners or docs.", ["id", "revision", "actorId", "title", "documentation", "departmentId", "assigneeId", "ownerId", "watcherIds", "priority", "phases", "appendPhases", "removedPhaseIds", "phasePatch", "restorePhase", "executionMode", "phaseId", "status"], ["id", "revision", "actorId"]],
  ["start", "Start/resume timer silently.", ["id", "revision", "actorId", "phaseId"], ["id", "revision", "actorId"]],
  ["pause", "Pause phase timer.", ["id", "revision", "actorId", "reason", "phaseId", "needsUserDecision"], ["id", "revision", "actorId"]],
  ["complete", "Complete verified phase. Notes replace phase notes (phase mode).", ["id", "revision", "actorId", "phaseId", "notes"], ["id", "revision", "actorId", "phaseId"]],
  ["reopen", "Reopen phase with time.", ["id", "revision", "actorId", "phaseId"], ["id", "revision", "actorId", "phaseId"]],
  ["archive", "Archive a task.", ["id", "revision", "actorId"], ["id", "revision", "actorId"]],
  ["restore", "Restore a task.", ["id", "revision", "actorId"], ["id", "revision", "actorId"]],
];
properties.urgency = { type: "string", enum: ["normal", "urgent"] };
properties.urgentReason = { type: "string", maxLength: 500 };
for (const definition of definitions) if (["delegate", "submit", "review"].includes(definition[0])) definition[2].push("urgency", "urgentReason");
const editPhasesProperty = {
  type: "array",
  items: { type: "object", properties: {
    id: { type: "string" }, ...properties.phases.items.properties,
  }, required: ["title"] },
  description: "Complete plan; keep IDs unless in removedPhaseIds (prefer phasePatch).",
};
const completeNotes = {
  type: "string",
  minLength: 1,
  maxLength: TASK_FIELD_LIMITS.phaseNotes,
  description: "Optional completion notes.",
};
const LEGACY_TOOL_ALIASES = {
  todo_organization: "org_get",
  todo_recruit: "org_recruit",
  todo_rename: "org_rename",
  todo_company_tools: "company_tools",
  todo_department_assets: "department_assets",
};
function canonicalToolName(name) {
  return Object.prototype.hasOwnProperty.call(LEGACY_TOOL_ALIASES, name) ? LEGACY_TOOL_ALIASES[name] : name;
}
const DEFINITION_TOOL_NAMES = {
  organization: "org_get",
  recruit: "org_recruit",
  rename: "org_rename",
  set_title: "org_set_title",
};
const CANONICAL_GATEWAY_METHODS = {
  org_get: "todo.organization",
  org_recruit: "todo.recruit",
  org_rename: "todo.rename",
  org_set_title: "todo.set_title",
  company_tools: "todo.company_tools",
  department_assets: "todo.department_assets",
};
const tools = definitions.map(([name, description, keys, required]) => ({ name: DEFINITION_TOOL_NAMES[name] || `todo_${name}`, description, annotations: { readOnlyHint: ["list", "get", "organization"].includes(name) }, inputSchema: { type: "object", properties: Object.fromEntries(keys.map(key => [key, name === "complete" && key === "notes" ? completeNotes : name === "edit" && key === "status" ? { type: "string", enum: ["running", "paused"] } : name === "edit" && key === "phases" ? editPhasesProperty : properties[key]])), required } }));
tools.push({ name: "department_assets", description: "Read department assets.", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {
  actorId: properties.actorId, departmentId: { type: "string" }, assetId: { type: "string" }, kind: { type: "string", enum: ["guideline", "workflow", "tool"] }, query: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer", maximum: 25 },
}, required: ["actorId", "departmentId"] } });
tools.push({ name: "company_tools", description: "Read company tools.", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { actorId: properties.actorId, assetId: { type: "string" }, query: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer", maximum: 25 } }, required: ["actorId"] } });
const recipientId = { type: "string", description: "Office session ID: directReports/managers/departments[].coordinators[].id, assigneeId/workerId/managerId (no task/phase/handoff/native ID)." };
tools.push({ name: "session_progress", description: "Read recent public updates on request.", annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: { actorId: properties.actorId, threadId: recipientId }, required: ["actorId", "threadId"] } });
tools.push({ name: "session_send", description: "Steer existing work or resolve missing input. Shared token does not authenticate an individual.", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: {
  urgency: properties.urgency, urgentReason: properties.urgentReason, actorId: properties.actorId, threadId: recipientId, message: { type: "string", description: "Message text. Do not resend assignments or reports." }, requestId: { type: "string" },
}, required: ["actorId", "threadId", "message", "requestId"] } });
tools.push({ name: "escalate", description: "Escalate decision/blocker/risk/conflict/scope to direct manager.", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: {
  actorId: properties.actorId,
  reason: { type: "string", enum: ["decision", "blocker", "risk", "conflict", "scope"] },
  summary: { type: "string", minLength: 1, maxLength: 160 },
  details: { type: "string", minLength: 1, maxLength: 4000 },
  requestId: properties.requestId,
  taskId: { type: "string" },
  phaseId: properties.phaseId,
  managerId: { type: "string", description: "Required if multiple direct managers." },
  urgency: properties.urgency,
  urgentReason: properties.urgentReason,
}, required: ["actorId", "reason", "summary", "details", "requestId"] } });
tools.push({ name: "delivery_status", description: "Read outgoing receipts, backlog & uncertain sends.", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { actorId: properties.actorId, threadId: recipientId }, required: ["actorId"] } });
tools.push({ name: "important_notify", description: "Heads: notify owner of result/decision/block (reuse eventId).", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: {
  actorId: properties.actorId, eventId: { type: "string" }, title: { type: "string" }, brief: { type: "string" }, reason: { type: "string", enum: ["result", "decision", "block"] }, taskId: { type: "string" },
}, required: ["actorId", "eventId", "title", "brief", "reason"] } });
const scheduleConfig = {
  name: { type: "string" },
  threadId: { type: "string" },
  prompt: { type: "string" },
  invocations: { type: "array", uniqueItems: true, items: { type: "integer" }, description: "UTC ms; [] clears." },
  intervalMinutes: { type: "integer" },
  firstRunAt: { type: "integer", description: "UTC ms." },
  enabled: { type: "boolean" },
};
for (const action of ["list", "create", "update", "delete"]) {
  const mutation = action !== "list", config = ["create", "update"].includes(action);
  const scheduleProps = { actorId: properties.actorId,
    ...(config ? scheduleConfig : action === "list" ? { threadId: scheduleConfig.threadId, includeHistory: { type: "boolean" } } : {}),
    ...(["update", "delete"].includes(action) ? { id: { type: "string" } } : {}),
    ...(mutation ? { requestId: { type: "string" } } : {}),
  };
  tools.push({ name: `schedule_${action}`, description: action === "list" ? "Wakeups (default self). includeHistory for all runs and prompts."
    : action === "create" ? "Create owned job wakeup: either invocations OR firstRunAt+intervalMinutes, never both."
    : action === "update" ? "Replace owned job wakeup: either invocations OR firstRunAt+intervalMinutes, never both."
    : "Delete disabled wakeup after turn ends.",
    annotations: { readOnlyHint: !mutation, ...(action === "delete" ? { destructiveHint: true } : {}) },
    inputSchema: { type: "object", properties: scheduleProps, required: Object.keys(scheduleProps).filter(key => config ? !["invocations", "intervalMinutes", "firstRunAt"].includes(key) : action !== "list" || key === "actorId") } });
}
const refreshIntentSchema = { type: "object", properties: { checkpointId: { type: "string" }, independentNewTopic: { type: "boolean" }, nextScope: { type: "object", properties: { taskId: { type: "string" }, phaseId: { type: "string" } }, required: ["taskId"] } }, required: ["checkpointId", "independentNewTopic"] };
properties.refreshIntent = refreshIntentSchema;
for (const definition of tools.filter(tool => tool.name === "todo_delegate")) definition.inputSchema.properties.refreshIntent = refreshIntentSchema;
for (const tool of tools.filter(tool => tool.name === "session_send")) tool.inputSchema.properties.refreshIntent = refreshIntentSchema;
const refreshProperties = {
  startUID: { type: "string" },
  decision: { type: "string", enum: ["new-topic", "mixed", "uncertain"] },
  actorId: properties.actorId,
  threadId: { type: "string" },
  requestId: { type: "string" },
  expectedVersion: { type: "integer" },
  noUntrackedWork: { type: "boolean" },
  noPendingReports: { type: "boolean" },
  turnId: { type: "string" },
  closedScope: { type: "object", properties: { kind: { type: "string", enum: ["conversation", "task"] }, taskId: { type: "string" }, phaseId: { type: "string" } }, required: ["kind"] },
};
for (const [name, description, keys, required, readOnly] of [
  ["session_refresh_from", "Refresh from UID in 10-msg/15m buffer (decision=new-topic).", ["actorId","threadId","startUID","requestId","decision"], ["actorId","startUID","requestId","decision"], false],
  ["session_refresh_status", "Read version, refresh blockers & history dir.", ["actorId","threadId","requestId"], ["actorId"], true],
  ["session_refresh_checkpoint", "Bind version, turnId & closedScope for refresh.", Object.keys(refreshProperties).filter(key => !["startUID", "decision"].includes(key)), ["actorId","requestId","expectedVersion","turnId","closedScope","noUntrackedWork","noPendingReports"], false],
  ["session_refresh", "Start a clean conversation for an idle employee. Old history stays archived.", ["actorId","threadId","requestId","expectedVersion","noUntrackedWork","noPendingReports"], ["actorId","requestId","expectedVersion"], false],
]) tools.push({ name, description, annotations: { readOnlyHint: readOnly }, inputSchema: { type: "object", properties: Object.fromEntries(keys.map(key => [key, refreshProperties[key]])), required } });
tools.push({
  name: "library_access",
  description: "Get 2m local HTTP Library grant (upload: ?name=<enc>, octet-stream).",
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: {
    actorId: properties.actorId,
    scope: { type: "string", enum: ["company", "department"] },
    action: { type: "string", enum: ["list", "download", "upload", "replace", "delete"] },
    entryId: { type: "string" },
    departmentId: { type: "string" },
  }, required: ["actorId", "scope", "action"] },
});
require("./office-tool-permissions").annotateOfficeTools(tools);
for (const tool of tools) if (tool._meta?.["office/permission"]) delete tool._meta["office/permission"].auto;
const { usesLocalJournal } = require("./office-runtime-profiles");
const JOURNAL_EXCLUDED_TOOLS = new Set(["session_refresh_from"]);
function toolsForBackend(backend = process.env.OFFICE_MCP_BACKEND) {
  return usesLocalJournal(backend) ? tools.filter(tool => !JOURNAL_EXCLUDED_TOOLS.has(tool.name)) : tools;
}
function createGatewayClient({ address = process.env.OFFICE_TASK_GATEWAY_URL, token = process.env.OFFICE_TASK_GATEWAY_TOKEN, timeoutMs = 20000 } = {}) {
  let connection, serial = 0, closed = false;
  function retire(current, error) {
    if (current.closed) return;
    current.closed = true;
    if (connection === current) connection = null;
    for (const waiter of current.authWaiters) { clearTimeout(waiter.timer); waiter.reject(error); }
    current.authWaiters.clear();
    for (const request of current.pending.values()) { clearTimeout(request.timer); request.reject(error); }
    current.pending.clear(); current.ws.terminate();
  }
  function send(current, frame) {
    try { current.ws.send(JSON.stringify(frame), error => { if (error) retire(current, new Error("Office task service is disconnected")); }); }
    catch { retire(current, new Error("Office task service is disconnected")); }
  }
  function dispatch(current, request) {
    if (request.sent || !current.ready || current.closed) return;
    request.sent = true; send(current, request.frame);
  }
  function connect() {
    const current = { ws: new WebSocket(address), pending: new Map(), authWaiters: new Set(), ready: false, closed: false };
    current.ws.on("open", () => send(current, { type: "req", id: "auth", method: "connect", params: { auth: { token } } }));
    current.ws.on("message", raw => {
      let frame; try { frame = JSON.parse(String(raw)); } catch { return; }
      if (current.closed || frame.type !== "res") return;
      if (frame.id === "auth" && !current.ready) {
        if (!frame.ok) {
          const error = new Error(frame.error?.message || "Office request failed");
          error.authRejected = true;
          return retire(current, error);
        }
        current.ready = true;
        for (const waiter of current.authWaiters) { clearTimeout(waiter.timer); waiter.resolve(); }
        current.authWaiters.clear();
        for (const request of current.pending.values()) dispatch(current, request);
        return;
      }
      const request = current.pending.get(frame.id);
      if (!request) return;
      current.pending.delete(frame.id); clearTimeout(request.timer);
      if (frame.ok) request.resolve(frame.payload);
      else {
        const error = new Error(frame.error?.message || "Office request failed");
        if (frame.error?.code === "TODO_REVISION_CONFLICT") {
          Object.assign(error, { code: frame.error.code, current: frame.error.current });
        }
        request.reject(error);
      }
    });
    current.ws.on("error", () => retire(current, new Error("Office task service is disconnected")));
    current.ws.on("close", () => retire(current, new Error("Office task connection closed; read the outcome before retrying")));
    return current;
  }
  return {
    verify(verifyTimeoutMs = 2000) {
      return new Promise((resolve, reject) => {
        if (closed || !address || !token) return resolve();
        const current = connection || (connection = connect());
        if (current.ready) return resolve();
        const waiter = { resolve, reject, timer: null };
        waiter.timer = setTimeout(() => {
          current.authWaiters.delete(waiter);
          reject(new Error("Office task auth verification timed out"));
        }, verifyTimeoutMs);
        current.authWaiters.add(waiter);
      });
    },
    call(method, params) {
      return new Promise((resolve, reject) => {
        if (closed || !address || !token) return reject(new Error("Office task service is unavailable"));
        const current = connection || (connection = connect()), id = `call-${++serial}`;
        const request = { resolve, reject, frame: { type: "req", id, method, params } };
        request.timer = setTimeout(() => retire(current, new Error("Office task request timed out; read its outcome before retrying")), timeoutMs);
        current.pending.set(id, request); dispatch(current, request);
      });
    },
    close() { closed = true; if (connection) retire(connection, new Error("Office task service is disconnected")); },
  };
}
let bridge;
function gateway(method, params) { return (bridge ||= createGatewayClient()).call(method, params); }
async function verifyGatewayAuth() {
  try { await (bridge ||= createGatewayClient()).verify(); }
  catch (error) { if (error?.authRejected) throw error; }
}
// Same authenticated Gateway, separate bounded observation connection: a meter
// timeout must never retire a business request. Tool results do not await it.
let measurementBridge;
const measurements = createMcpReporter(batch => (measurementBridge ||= createGatewayClient({ timeoutMs: 2000 })).call("office.usage.management.observe", { events: batch }));

function compactPhase(phase) {
  return { id: phase.id, title: phase.title, status: phase.status, assigneeId: phase.assigneeId ?? null };
}
function compactDelivery(entry, todo) {
  const delivery = entry?.delivery;
  if (!delivery || typeof delivery !== "object") return undefined;
  const receipt = {};
  if (delivery.requestId !== undefined) receipt.requestId = delivery.requestId;
  if (delivery.state !== undefined) receipt.state = delivery.state;
  if (Object.keys(receipt).length) receipt.stage = deliveryStage(delivery, entry, todo);
  return Object.keys(receipt).length ? receipt : undefined;
}
function findTargetPhase(name, args, todo, handoff) {
  const phases = Array.isArray(todo.phases) ? todo.phases : [];
  if (args.phaseId) return phases.find(phase => phase.id === args.phaseId) || null;
  if (args.phasePatch?.id) return phases.find(phase => phase.id === args.phasePatch.id) || null;
  if (handoff?.phaseId) return phases.find(phase => phase.id === handoff.phaseId) || null;
  if (phases.length === 1 && ["todo_delegate", "todo_submit", "todo_review", "todo_recall", "todo_start", "todo_pause", "todo_complete", "todo_reopen"].includes(name)) {
    return phases[0];
  }
  return null;
}
function findTargetHandoff(name, args, todo, phase) {
  const delegations = Array.isArray(todo.delegations) ? todo.delegations : [];
  if (!delegations.length) return null;
  if (args.handoffId) return delegations.find(entry => entry.id === args.handoffId) || null;
  const phaseId = phase?.id ?? args.phaseId;
  if (name === "todo_delegate") {
    if (phase?.handoffId) return delegations.find(entry => entry.id === phase.handoffId) || null;
    for (let i = delegations.length - 1; i >= 0; i -= 1) {
      const entry = delegations[i];
      if ((!phaseId || entry.phaseId === phaseId) && (!args.assigneeId || entry.workerId === args.assigneeId)) return entry;
    }
    return delegations.at(-1) || null;
  }
  if (["todo_submit", "todo_review", "todo_recall"].includes(name)) {
    if (phase?.handoffId) return delegations.find(entry => entry.id === phase.handoffId) || null;
    for (let i = delegations.length - 1; i >= 0; i -= 1) {
      const entry = delegations[i];
      if (!phaseId || entry.phaseId === phaseId) return entry;
    }
    return null;
  }
  if (phase?.handoffId) return delegations.find(entry => entry.id === phase.handoffId) || null;
  return null;
}
function compactTodoMutation(name, args = {}, todo) {
  const compact = {};
  for (const key of ["id", "code", "revision", "status"]) {
    if (Object.hasOwn(todo, key)) compact[key] = todo[key];
  }
  if (Object.hasOwn(todo, "progress")) compact.progress = todo.progress;
  if ((todo.archived || name === "todo_archive" || name === "todo_restore") && Object.hasOwn(todo, "archived")) {
    compact.archived = todo.archived;
  }
  if (name === "todo_create") {
    if (Object.hasOwn(todo, "executionMode")) compact.executionMode = todo.executionMode;
    for (const key of ["priority", "ownerId", "watcherIds"]) {
      if (args[key] !== undefined && Object.hasOwn(todo, key)) compact[key] = todo[key];
    }
    if (todo.parentTaskId) compact.parentTaskId = todo.parentTaskId;
    if (todo.parentTask) compact.parentTask = todo.parentTask;
    if (Array.isArray(todo.phases)) compact.phases = todo.phases.map(compactPhase);
    return compact;
  }
  if (name === "todo_edit") {
    for (const key of ["priority", "ownerId", "watcherIds"]) {
      if (args[key] !== undefined && Object.hasOwn(todo, key)) compact[key] = todo[key];
    }
    if ((args.phases !== undefined || args.appendPhases !== undefined || args.restorePhase !== undefined) && Array.isArray(todo.phases)) {
      compact.phases = todo.phases.map(compactPhase);
    }
    if (args.phaseId || args.phasePatch?.id) {
      const phase = findTargetPhase(name, args, todo, null);
      if (phase) { compact.phaseId = phase.id; compact.phaseStatus = phase.status; }
    }
    return compact;
  }
  if (name === "todo_delegate") {
    const initialPhase = findTargetPhase(name, args, todo, null);
    const handoff = findTargetHandoff(name, args, todo, initialPhase);
    const phase = initialPhase || findTargetPhase(name, args, todo, handoff);
    const phaseId = phase?.id ?? handoff?.phaseId ?? args.phaseId;
    if (phaseId !== undefined && phaseId !== null) compact.phaseId = phaseId;
    const handoffId = handoff?.id ?? phase?.handoffId;
    if (handoffId !== undefined && handoffId !== null) compact.handoffId = handoffId;
    const assigneeId = handoff?.workerId ?? phase?.assigneeId ?? todo.assigneeId;
    if (assigneeId !== undefined) compact.assigneeId = assigneeId;
    if (handoff) compact.handoffStage = handoffStage(handoff, todo);
    const delivery = compactDelivery(handoff, todo);
    if (delivery) compact.delivery = delivery;
    return compact;
  }
  if (["todo_review", "todo_submit", "todo_recall", "todo_start", "todo_pause", "todo_complete", "todo_reopen"].includes(name)) {
    const initialPhase = findTargetPhase(name, args, todo, null);
    const handoff = findTargetHandoff(name, args, todo, initialPhase);
    const phase = initialPhase || findTargetPhase(name, args, todo, handoff);
    if (phase) {
      compact.phaseId = phase.id;
      compact.phaseStatus = phase.status;
    } else if (args.phaseId) {
      compact.phaseId = args.phaseId;
    }
    if (handoff) {
      compact.handoffId = handoff.id;
      compact.handoffStage = handoffStage(handoff, todo);
      if (handoff.state !== undefined) compact.handoffState = handoff.state;
      const delivery = compactDelivery(handoff, todo);
      if (delivery) compact.delivery = delivery;
    } else if (args.handoffId) {
      compact.handoffId = args.handoffId;
    }
    return compact;
  }
  return compact;
}

function compactTodoListRow(todo) {
  if (!todo || typeof todo !== "object") return todo;
  const phaseCount = todo.phases?.length ?? todo.phaseCount;
  return {
    id: todo.id,
    code: todo.code,
    title: todo.title,
    status: todo.status,
    revision: todo.revision,
    ...(todo.priority != null ? { priority: todo.priority } : {}),
    ...(todo.parentTaskId ? { parentTaskId: todo.parentTaskId } : {}),
    ...(todo.parentTask ? { parentTask: todo.parentTask } : {}),
    ...(Array.isArray(todo.childTasks) && todo.childTasks.length ? { childTasks: todo.childTasks } : {}),
    ...(todo.ownerId ? { ownerId: todo.ownerId } : {}),
    ...(todo.assigneeId ? { assigneeId: todo.assigneeId } : {}),
    ...(todo.handlingAgentId && todo.handlingAgentId !== todo.assigneeId ? { handlingAgentId: todo.handlingAgentId } : {}),
    ...(todo.runningPhaseId ? { runningPhaseId: todo.runningPhaseId } : {}),
    ...(phaseCount ? { phaseCount } : {}),
    ...(todo.archived ? { archived: true } : {}),
  };
}

function compactRecord(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const out = {};
  for (const [key, value] of Object.entries(entry)) {
    if (value === null || value === undefined || value === "") continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      out[key] = value.map(item => (item && typeof item === "object" && !Array.isArray(item) ? compactRecord(item) : item));
      continue;
    }
    if (typeof value === "object") {
      const nested = compactRecord(value);
      if (Object.keys(nested).length > 0) out[key] = nested;
      continue;
    }
    out[key] = value;
  }
  return out;
}

function compactDeliveryStatus(result) {
  if (!result || typeof result !== "object") return result;
  const out = compactRecord(result);
  if (Array.isArray(result.deliveries) && !out.deliveries) out.deliveries = [];
  for (const key of ["deliveries", "batches"]) {
    if (Array.isArray(out[key])) {
      for (const row of out[key]) if (row && typeof row === "object") row.stage = deliveryStage(row);
    }
  }
  if (result.inbox && typeof result.inbox === "object") {
    out.inbox = compactRecord(result.inbox);
    if (out.inbox.statusTool) delete out.inbox.statusTool;
  }
  return out;
}

const DEFAULT_DOC_MAX_CHARS = TASK_FIELD_LIMITS.documentation;
const DEFAULT_FIELD_MAX_CHARS = 2000;
const HISTORY_DOC_MAX_CHARS = TASK_FIELD_LIMITS.documentation;
const HISTORY_FIELD_MAX_CHARS = 1000;
const HISTORY_MAX_EVENTS = 15;
const HISTORY_MAX_DELEGATIONS = 8;
const PHASE_RECENT_CLOSED_DELEGATIONS = 4;

function clipText(value, maxChars) {
  return `${value.slice(0, maxChars)}…`;
}

function applyDocBound(details, maxChars) {
  if (typeof details.documentation === "string" && details.documentation.length > maxChars) {
    details.documentationChars = details.documentation.length;
    details.documentation = clipText(details.documentation, maxChars);
    details.documentationTruncated = true;
  }
}

function boundPhase(phase, maxNotesChars) {
  if (!phase || typeof phase !== "object") return phase;
  if (typeof phase.notes === "string" && phase.notes.length > maxNotesChars) {
    return { ...phase, notes: clipText(phase.notes, maxNotesChars), notesTruncated: true };
  }
  return { ...phase };
}

function boundDelegation(entry, todo, maxFieldChars) {
  if (!entry || typeof entry !== "object") return entry;
  const clipInstructions = typeof entry.instructions === "string" && entry.instructions.length > maxFieldChars;
  const clipAcceptance = typeof entry.acceptanceCriteria === "string" && entry.acceptanceCriteria.length > maxFieldChars;
  const clipReport = typeof entry.report === "string" && entry.report.length > maxFieldChars;
  const clipReviewNotes = entry.review && typeof entry.review === "object"
    && typeof entry.review.notes === "string" && entry.review.notes.length > maxFieldChars;
  const out = { ...entry, stage: handoffStage(entry, todo) };
  if (entry.delivery) out.delivery = { ...entry.delivery, stage: deliveryStage(entry.delivery, entry, todo) };
  delete out.replyContext;
  if (clipInstructions) {
    out.instructions = clipText(entry.instructions, maxFieldChars);
    out.instructionsTruncated = true;
  }
  if (clipAcceptance) {
    out.acceptanceCriteria = clipText(entry.acceptanceCriteria, maxFieldChars);
    out.acceptanceCriteriaTruncated = true;
  }
  if (clipReport) {
    out.report = clipText(entry.report, maxFieldChars);
    out.reportTruncated = true;
  }
  if (clipReviewNotes) {
    out.review = { ...entry.review, notes: clipText(entry.review.notes, maxFieldChars), notesTruncated: true };
  }
  return out;
}

function catalogPointer({ tool, total }) {
  return { tool, total };
}

function scheduleStatus(task) {
  const state = { ...task };
  if (task.enabled === false && task.prompt) {
    delete state.prompt;
    state.promptOmitted = true;
  }
  if (task.runs?.length > 1) {
    state.runs = task.runs.slice(-1);
    state.runsOmitted = task.runs.length - 1;
  }
  return state;
}

// Only model-facing responses are compact. Gateway/UI data and stored evidence
// stay complete; task reads retain every phase and handoff report.
function modelResult(name, args, result) {
  const canonical = canonicalToolName(name);
  if (canonical === "schedule_list") {
    const tasks = result.tasks.filter(task => task.threadId === (args.threadId ?? args.actorId));
    return { tasks: args.includeHistory ? tasks : tasks.map(scheduleStatus) };
  }
  if (canonical === "todo_list" && Array.isArray(result?.todos)) {
    const out = { ...result, todos: result.todos.map(compactTodoListRow) };
    if (!args?.includeRoster) {
      delete out.agents;
      delete out.departments;
    }
    return out;
  }
  if (canonical === "org_get" && result && typeof result === "object") {
    // Asset catalogs have their own tools. Keep discovery and counts, not entries.
    const context = compactCompanyContext(result);
    if (context.companyTools) context.companyTools = catalogPointer(context.companyTools);
    for (const department of context.departments) {
      if (department.assets) department.assets = catalogPointer(department.assets);
    }
    return context;
  }
  if ((name === "session_send" || name === "escalate") && result?.deliveryState) return { ...result, stage: deliveryStage(result) };
  if (name === "delivery_status" && result && typeof result === "object") {
    return compactDeliveryStatus(result);
  }
  if (!result?.todo) return result;
  const todo = result.todo;
  if (name === "todo_get") {
    const targetPhaseId = typeof args?.phaseId === "string" && args.phaseId ? args.phaseId : null;
    if (args?.brief === true && !args.includeHistory) {
      const phases = (todo.phases || []).filter(p => !targetPhaseId || p.id === targetPhaseId);
      const delegations = (todo.delegations || []).filter(d => (!targetPhaseId || d.phaseId === targetPhaseId)
        && !["accepted", "recalled"].includes(d.state));
      const header = compactTodoListRow(todo);
      if (targetPhaseId) delete header.title;
      return { todo: {
        ...header, brief: true, executionMode: todo.executionMode,
        ...(todo.acceptanceManagerId ? { acceptanceManagerId: todo.acceptanceManagerId } : {}),
        ...(todo.reviewerId ? { reviewerId: todo.reviewerId } : {}),
        phases: phases.map(p => compactRecord({ ...compactPhase(p), acceptanceManagerId: p.acceptanceManagerId,
          handlingAgentId: p.handlingAgentId, reviewerId: p.reviewerId, handoffId: p.handoffId, timing: p.startedAt != null })),
        delegations: delegations.map(d => ({ id: d.id, phaseId: d.phaseId, managerId: d.managerId,
          workerId: d.workerId, state: d.state, stage: handoffStage(d, todo), delivery: compactDelivery(d, todo) })),
      }, serverTime: result.serverTime };
    }
    // Source links remain on the stored card. Never echo nested conversation
    // context to the model. A scoped read fits a complete submission.
    const details = { ...todo };
    delete details.replyContext;
    if (args?.includeHistory) {
      applyDocBound(details, HISTORY_DOC_MAX_CHARS);
      if (Array.isArray(todo.events)) {
        const filtered = todo.events.filter(e => !bookkeeping(e?.message));
        const kept = filtered.length > HISTORY_MAX_EVENTS ? filtered.slice(-HISTORY_MAX_EVENTS) : filtered;
        details.events = kept;
        const omitted = todo.events.length - kept.length;
        if (omitted > 0) details.eventsOmitted = omitted;
      }
      if (Array.isArray(todo.phases)) {
        const targetPhaseLimit = Math.max(completeNotes.maxLength, HISTORY_FIELD_MAX_CHARS);
        details.phases = todo.phases.map(p => boundPhase(p, p.id === targetPhaseId ? targetPhaseLimit : HISTORY_FIELD_MAX_CHARS));
      }
      if (Array.isArray(todo.delegations)) {
        const scoped = targetPhaseId ? todo.delegations.filter(e => e && e.phaseId === targetPhaseId) : todo.delegations;
        const kept = scoped.length > HISTORY_MAX_DELEGATIONS ? scoped.slice(-HISTORY_MAX_DELEGATIONS) : scoped;
        details.delegations = kept.map(entry => boundDelegation(entry, todo, targetPhaseId ? properties.report.maxLength : HISTORY_FIELD_MAX_CHARS));
        if (scoped.length > HISTORY_MAX_DELEGATIONS) {
          details.delegationsOmitted = scoped.length - HISTORY_MAX_DELEGATIONS;
        }
      }
      return { ...result, todo: details };
    }
    delete details.events;
    applyDocBound(details, DEFAULT_DOC_MAX_CHARS);
    if (Array.isArray(todo.phases)) {
      if (targetPhaseId) {
        details.totalPhases = todo.phases.length;
        details.phases = todo.phases.filter(p => p && p.id === targetPhaseId).map(p => boundPhase(p, DEFAULT_FIELD_MAX_CHARS));
      } else {
        details.phases = todo.phases.map(p => {
          if (!p || p.status !== "done") return boundPhase(p, DEFAULT_FIELD_MAX_CHARS);
          return {
            id: p.id,
            title: p.title,
            status: p.status,
            ...(p.assigneeId ? { assigneeId: p.assigneeId } : {}),
            ...(p.notes ? { notesOmitted: true } : {}),
          };
        });
      }
    }
    // Keep full details for active delegations; when an explicit phaseId is
    // requested, also retain up to the 4 most recent closed delegations (with
    // original worker reports) so acceptance managers can inspect prior work.
    if (Array.isArray(todo.delegations)) {
      const scoped = targetPhaseId ? todo.delegations.filter(e => e && e.phaseId === targetPhaseId) : todo.delegations;
      const isClosed = entry => Boolean(entry && (entry.state === "accepted" || entry.state === "recalled"));
      if (targetPhaseId) {
        const closed = scoped.filter(isClosed);
        const keptClosed = new Set(closed.slice(-PHASE_RECENT_CLOSED_DELEGATIONS));
        const omittedClosed = closed.length - keptClosed.size;
        details.delegations = scoped
          .filter(entry => !isClosed(entry) || keptClosed.has(entry))
          .map(entry => boundDelegation(entry, todo, properties.report.maxLength));
        if (omittedClosed > 0) details.closedDelegations = omittedClosed;
      } else {
        const active = [];
        let closedCount = 0;
        for (const entry of scoped) {
          if (isClosed(entry)) closedCount += 1;
          else active.push(boundDelegation(entry, todo, DEFAULT_FIELD_MAX_CHARS));
        }
        details.delegations = active;
        if (closedCount > 0) details.closedDelegations = closedCount;
      }
    }
    return { ...result, todo: details };
  }
  return { ...result, todo: compactTodoMutation(name, args, todo) };
}
function gatewayMethod(name) {
  const canonical = canonicalToolName(name);
  if (Object.prototype.hasOwnProperty.call(CANONICAL_GATEWAY_METHODS, canonical)) {
    return CANONICAL_GATEWAY_METHODS[canonical];
  }
  if (canonical === "session_progress") return "session.progress";
  if (canonical === "escalate") return "session.escalate";
  return canonical === "library_access" ? "library.access" : canonical === "important_notify" ? "office.notify" : canonical.startsWith("schedule_") ? `schedule.${canonical.slice(9)}` : canonical === "delivery_status" ? "session.delivery" : canonical === "session_send" ? "session.send" : canonical.startsWith("session_refresh") ? ({ session_refresh: "session.refresh", session_refresh_from: "session.refresh.from", session_refresh_status: "session.refresh.status", session_refresh_checkpoint: "session.refresh.checkpoint" })[canonical] : `todo.${canonical.slice(5)}`;
}
const gatewayMethods = new Set(tools.map(tool => gatewayMethod(tool.name)));
async function handle(frame, { call = gateway, verify = call === gateway ? verifyGatewayAuth : null, meter = measurements, projectionEnabled = meter.projectionEnabled === true, backend = process.env.OFFICE_MCP_BACKEND } = {}) {
  const activeTools = toolsForBackend(backend);
  if (frame.method === "initialize") {
    if (verify) await verify();
    return { protocolVersion: frame.params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "office_tasks", version: "1" } };
  }
  if (frame.method === "ping") return {};
  if (frame.method === "tools/list") {
    if (verify) await verify();
    if (meter.enabled) { try {
      const catalog = JSON.stringify({ tools: activeTools }), parts = { todo: 0, question: 0, other: 0 };
      for (const tool of activeTools) parts[component(tool.name)] += bytes(JSON.stringify(tool));
      meter.record({ kind: "catalog", component: "catalogPacket", operation: "discoveredToNative", bytes: bytes(catalog),
        todoBytes: parts.todo, questionBytes: parts.question, sharedBytes: parts.other,
        wrapperBytes: bytes(catalog) - parts.todo - parts.question - parts.other,
        toolCount: activeTools.length, sourceHash: digest(catalog) });
    } catch { /* numeric observation is optional */ } }
    return { tools: activeTools };
  }
  if (frame.method === "tools/call") {
    const resolvedName = canonicalToolName(frame.params?.name);
    const tool = activeTools.find(tool => tool.name === resolvedName);
    if (!tool) {
      try { meter.record({ kind: "gap", reason: "unknownOfficeTool" }); } catch { /* best effort */ }
      throw new Error("Unknown Office task tool");
    }
    const started = performance.now(), callId = crypto.randomUUID(), args = frame.params.arguments || {};
    let gatewayDurationMs, shadow, resultIdentity = {};
    function finish(response) {
      if (meter.enabled) { try {
        const argumentText = JSON.stringify(args), resultText = response.content.map(item => item.text || "").join("\n");
        meter.record({ kind: "mcp", component: component(tool.name), tool: tool.name, callId,
          officeAgentId: args.actorId, operation: tool.annotations?.readOnlyHint ? "read" : "mutation", status: response.isError ? "error" : "success",
          argumentBytes: bytes(argumentText), resultBytes: bytes(resultText), wireBytes: bytes(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: response })),
          durationMs: performance.now() - started, gatewayDurationMs, clock: "mcpMonotonic", intervalStartMs: started, intervalEndMs: performance.now(),
          argumentFingerprint: meter.fingerprint(argumentText), fingerprint: meter.fingerprint(resultText),
          ...resultIdentity, ...(shadow || {}), projectionEnabled });
      } catch { /* telemetry cannot fail or change a business response */ } }
      return response;
    }
    try {
      const params = { ...args };
      delete params.includeHistory;
      delete params.includeRoster;
      if (tool.name === "todo_get") { delete params.phaseId; delete params.brief; }
      if (tool.name === "todo_create") params.executionMode ||= "phases";
      if (tool.name.startsWith("schedule_") && (typeof params.actorId !== "string" || !params.actorId.trim())) throw new Error("Your Office actorId is required");
      if ((tool.name === "session_send" || tool.name === "escalate") && (typeof params.actorId !== "string" || !params.actorId.trim()))
        throw new Error("Your Office actorId is required [OFFICE_ADDRESS_INVALID_ACTOR] Use your own Office agentId.");
      if (tool.name === "schedule_list") {
        if (params.threadId === undefined) params.threadId = params.actorId;
        if (typeof params.threadId !== "string" || !params.threadId.trim()) throw new Error("Choose an Office target threadId");
      }
      const gatewayStarted = performance.now();
      const result = await call(gatewayMethod(tool.name), params);
      gatewayDurationMs = performance.now() - gatewayStarted;
      let visible = modelResult(tool.name, args, result);
      if (meter.enabled) resultIdentity = { taskId: visible?.todo?.id, phaseCount: result?.todo?.phases?.length, taskCount: visible?.todos?.length };
      if ((meter.enabled || projectionEnabled) && tool.name.startsWith("todo_") && !tool.annotations?.readOnlyHint && visible?.todo) {
        const candidate = candidateMutation(visible, args);
        if (meter.enabled) shadow = { oldBytes: bytes(JSON.stringify(visible)), candidateBytes: bytes(JSON.stringify(candidate.visible)), omittedRows: candidate.omittedRows, handoffRows: visible.todo.delegations?.length || 0 };
        if (projectionEnabled) visible = candidate.visible;
      }
      return finish({ content: [{ type: "text", text: JSON.stringify(visible) }] });
    }
    catch (error) {
      const text = error.code === "TODO_REVISION_CONFLICT" && error.current
        ? JSON.stringify({ code: error.code, attempt: "rejected_before_write", current: error.current })
        : error.message;
      return finish({ isError: true, content: [{ type: "text", text }] });
    }
  }
  throw new Error("Method not found");
}
if (require.main === module) {
  readline.createInterface({ input: process.stdin }).on("line", line => {
    let frame; try { frame = JSON.parse(line); } catch { return; }
    if (frame.id === undefined) return;
    void handle(frame).then(result => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\n"), error => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: error.message } }) + "\n"));
  }).on("close", () => { void measurements.flush().finally(() => { bridge?.close(); measurementBridge?.close(); }); });
}
module.exports = { tools, toolsForBackend, handle, createGatewayClient, gatewayMethods, gatewayMethod, modelResult, LEGACY_TOOL_ALIASES, canonicalToolName };
