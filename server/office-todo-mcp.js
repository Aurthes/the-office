"use strict";
// Office-only MCP bridge. Credentials travel through the child environment,
// never through arguments, model context, or the native Codex App profile.
const readline = require("node:readline");
const { performance } = require("node:perf_hooks");
const crypto = require("node:crypto");
const { candidateMutation, createMcpReporter, bytes, digest, component } = require("./office-management-measurements");
const { WebSocket } = require("ws");
const nullableString = description => ({ type: "string", nullable: true, ...(description ? { description } : {}) });
const properties = {
  id: { type: "string" },
  revision: { type: "integer" },
  includeHistory: { type: "boolean" },
  actorId: { type: "string" },
  name: { type: "string" },
  templateId: nullableString(),
  title: { type: "string" },
  documentation: { type: "string" },
  allDepartments: { type: "boolean" },
  priority: { type: "integer", nullable: true, minimum: 1, maximum: 999 },
  watcherIds: { type: "array", items: { type: "string" } },
  departmentId: nullableString(),
  assigneeId: nullableString(),
  ownerId: nullableString(),
  executionMode: { type: "string", enum: ["phases"] },
  handoffId: { type: "string" },
  phases: {
    description: "Complete plan keeping existing IDs unless in removedPhaseIds; use phasePatch for local edits.",
    type: "array",
    items: { type: "object", properties: {
      id: { type: "string" }, title: { type: "string" }, notes: { type: "string" },
      assigneeId: nullableString(), acceptanceManagerId: nullableString(),
    }, required: ["title"] },
  },
  appendPhases: {
    type: "array", minItems: 1, maxItems: 20,
    items: { type: "object", properties: {
      title: { type: "string" }, notes: { type: "string" },
      assigneeId: nullableString(), acceptanceManagerId: nullableString(),
    }, required: ["title"] },
  },
  removedPhaseIds: { type: "array", uniqueItems: true, items: { type: "string" } },
  phasePatch: {
    type: "object",
    properties: {
      id: { type: "string" }, title: { type: "string" }, notes: { type: "string" },
      assigneeId: nullableString(), acceptanceManagerId: nullableString(),
    }, required: ["id"],
  },
  restorePhase: {
    type: "object",
    properties: {
      phase: { type: "object", properties: {
        id: { type: "string" }, title: { type: "string" }, notes: { type: "string" },
        assigneeId: nullableString(), assigneeName: nullableString(), acceptanceManagerId: nullableString(),
        status: { type: "string", enum: ["queued"] },
        elapsedMs: { type: "integer", description: "Must be 0." },
        startedAt: nullableString("Must be null."),
        completedAt: nullableString("Must be null."),
      }, required: ["id", "title", "notes", "assigneeId", "assigneeName", "status", "elapsedMs", "startedAt", "completedAt"] },
      index: { type: "integer" },
      sourceRevision: { type: "integer" },
      sourceItemId: { type: "string" },
      sourceReceiptSha256: { type: "string" },
    }, required: ["phase", "index"],
    description: "Restore a deleted queued zero-time phase at index; server does not read evidence files.",
  },
  needsUserDecision: { type: "boolean" },
  phaseId: { type: "string" },
  requestId: { type: "string" },
  reason: { type: "string" },
  status: { type: "string", enum: ["all", "queued", "running", "paused", "done", "archived"] },
  query: { type: "string" },
  offset: { type: "integer" },
  limit: { type: "integer", maximum: 25 },
  instructions: { type: "string", minLength: 1, maxLength: 6000, description: "Outcome & constraints; refer to already shared context rather than restating it; executor chooses implementation." },
  acceptanceCriteria: { type: "string", maxLength: 3000, description: "Optional additional observable success conditions." },
  report: { type: "string", minLength: 1, maxLength: 6000, description: "Conclusion, limits & evidence link. Follow-ups contain only new facts; omit bookkeeping unless requested, exceptional or decision-relevant." },
  accept: { type: "boolean" },
  notes: { type: "string", minLength: 1, maxLength: 6000, description: "Manager verification conclusion, decisive evidence and important limits (link full check records instead of reproducing them), or return feedback." },
};
const definitions = [
  ["organization", "Read your role, managers, reports, and department directory (allDepartments=true or departmentId; null=Open Workspace).", ["actorId", "departmentId", "allDepartments"], ["actorId"]],
  ["recruit", "Heads: recruit one persistent direct report when no suitable report is available (templateId: omit=default, null=fresh).", ["actorId", "name", "reason", "requestId", "templateId"], ["actorId", "name", "reason", "requestId"]],
  ["delegate", "Hand off a phase (pass phaseId) to an available employee, leaving implementation to the executor. Reuse requestId on retry.", ["id", "revision", "actorId", "assigneeId", "instructions", "acceptanceCriteria", "requestId", "phaseId"], ["id", "revision", "actorId", "assigneeId", "instructions", "requestId"]],
  ["submit", "Submit phase work (pass phaseId). With an active handoff use its exact handoffId; else submit directly to the recorded independent acceptance manager.", ["id", "revision", "actorId", "report", "requestId", "phaseId", "handoffId"], ["id", "revision", "actorId", "report", "requestId"]],
  ["review", "Verify submitted phase (pass phaseId, handoffId) and accept with evidence or return feedback. Accepting root completes phase.", ["id", "revision", "actorId", "accept", "notes", "requestId", "phaseId", "handoffId"], ["id", "revision", "actorId", "accept", "notes", "requestId"]],
  ["recall", "Take an unfinished handoff back (pass phaseId, handoffId) with reason after stopping worker; never claims acceptance.", ["id", "revision", "actorId", "reason", "requestId", "phaseId", "handoffId"], ["id", "revision", "actorId", "reason", "requestId"]],
  ["list", "List compact task summaries, totals, and available agents; filter by departmentId, assigneeId, ownerId, status, or query.", ["departmentId", "assigneeId", "ownerId", "status", "query", "offset", "limit"], []],
  ["get", "Read task revision, phases, documentation, open handoffs, and latest route reports (includeHistory=true for full history).", ["id", "includeHistory"], ["id"]],
  ["create", "Create a new phase-mode task card (define phases and owner; reuse requestId on retry).", ["actorId", "title", "documentation", "departmentId", "assigneeId", "ownerId", "watcherIds", "priority", "phases", "requestId", "executionMode"], ["actorId", "title", "phases", "requestId"]],
  ["edit", "Update task plan, owners, or documentation (including archived tasks); use phasePatch/appendPhases for local changes.", ["id", "revision", "actorId", "title", "documentation", "departmentId", "assigneeId", "ownerId", "watcherIds", "priority", "phases", "appendPhases", "removedPhaseIds", "phasePatch", "restorePhase", "executionMode", "phaseId", "status"], ["id", "revision", "actorId"]],
  ["start", "Start or resume timing for the phase Assignee (pass phaseId in phase mode); sends no message.", ["id", "revision", "actorId", "phaseId"], ["id", "revision", "actorId"]],
  ["pause", "Pause follow-up with a reason; set needsUserDecision only when a real user decision is required.", ["id", "revision", "actorId", "reason", "phaseId", "needsUserDecision"], ["id", "revision", "actorId"]],
  ["complete", "Complete a verified phase (pass phaseId) after recording evidence; final phase archives the task.", ["id", "revision", "actorId", "phaseId"], ["id", "revision", "actorId", "phaseId"]],
  ["reopen", "Reopen a phase preserving time (Owner or recorded acceptance manager after handoffs close).", ["id", "revision", "actorId", "phaseId"], ["id", "revision", "actorId", "phaseId"]],
  ["archive", "Archive a to-do from the active board while retaining history.", ["id", "revision", "actorId"], ["id", "revision", "actorId"]],
  ["restore", "Restore an archived unfinished to-do (completed work stays archived: add/reopen a phase instead).", ["id", "revision", "actorId"], ["id", "revision", "actorId"]],
];
properties.urgency = { type: "string", enum: ["normal", "urgent"] };
properties.urgentReason = { type: "string", maxLength: 500 };
for (const definition of definitions) if (["delegate", "submit", "review"].includes(definition[0])) definition[2].push("urgency", "urgentReason");
const tools = definitions.map(([name, description, keys, required]) => ({ name: `todo_${name}`, description, annotations: { readOnlyHint: ["list", "get", "organization"].includes(name) }, inputSchema: { type: "object", properties: Object.fromEntries(keys.map(key => [key, name === "edit" && key === "status" ? { type: "string", enum: ["running", "paused"] } : properties[key]])), required } }));
tools.push({ name: "todo_department_assets", description: "Read a department's guidelines, workflows, and tools (list first, then pass assetId). Read-only reference.", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {
  actorId: properties.actorId, departmentId: { type: "string" }, assetId: { type: "string" }, kind: { type: "string", enum: ["guideline", "workflow", "tool"] }, query: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer", maximum: 25 },
}, required: ["actorId", "departmentId"] } });
tools.push({ name: "todo_company_tools", description: "Read company-wide shared tool catalog (list first, then pass assetId). Read-only reference.", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { actorId: properties.actorId, assetId: { type: "string" }, query: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer", maximum: 25 } }, required: ["actorId"] } });
tools.push({ name: "session_send", description: "Message a colleague (actorId -> threadId) in their current conversation via Office's durable queue; Stop holds originals. Reuse requestId on retry. Shared credential does not authenticate an individual.", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: {
  urgency: properties.urgency, urgentReason: properties.urgentReason, actorId: properties.actorId, threadId: { type: "string" }, message: { type: "string" }, requestId: { type: "string" },
}, required: ["actorId", "threadId", "message", "requestId"] } });
tools.push({ name: "delivery_status", description: "Read outgoing message receipts, queued backlog, and uncertain outcomes; never blindly replay uncertain sends.", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { actorId: properties.actorId, threadId: { type: "string" } }, required: ["actorId"] } });
tools.push({ name: "important_notify", description: "Heads: notify the website owner of a verified result, decision, or blocker; reuse eventId to merge updates.", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: {
  actorId: properties.actorId, eventId: { type: "string" }, title: { type: "string" }, brief: { type: "string" }, reason: { type: "string", enum: ["result", "decision", "block"] }, taskId: { type: "string" },
}, required: ["actorId", "eventId", "title", "brief", "reason"] } });
const scheduleConfig = {
  name: { type: "string" },
  threadId: { type: "string" },
  prompt: { type: "string" },
  invocations: { type: "array", uniqueItems: true, items: { type: "integer" }, description: "UTC epoch ms; [] clears." },
  intervalMinutes: { type: "integer" },
  firstRunAt: { type: "integer", description: "UTC epoch ms." },
  enabled: { type: "boolean" },
};
for (const action of ["list", "create", "update", "delete"]) {
  const mutation = action !== "list", config = ["create", "update"].includes(action);
  const scheduleProps = { actorId: properties.actorId,
    ...(config ? scheduleConfig : action === "list" ? { threadId: scheduleConfig.threadId } : {}),
    ...(["update", "delete"].includes(action) ? { id: { type: "string" } } : {}),
    ...(mutation ? { requestId: { type: "string" } } : {}),
  };
  tools.push({ name: `schedule_${action}`, description: action === "list" ? "Read Office wakeups for threadId (defaults to actorId), including nextRunAt and recent runs."
    : action === "create" ? "Register a wakeup on an Office executor. Provide either invocations OR firstRunAt+intervalMinutes, never both. For ETA D: wait if D <= 5 min, else wake at now+D/2; verify with schedule_list."
    : action === "update" ? "Replace the full wakeup config. Provide either invocations OR firstRunAt+intervalMinutes, never both. Rearm at now+D/2 when D > 5 min; disable before deleting."
    : "Delete a disabled wakeup after its active turn finishes; does not stop the job.",
    annotations: { readOnlyHint: !mutation, ...(action === "delete" ? { destructiveHint: true } : {}) },
    inputSchema: { type: "object", properties: scheduleProps, required: Object.keys(scheduleProps).filter(key => config ? !["invocations", "intervalMinutes", "firstRunAt"].includes(key) : action !== "list" || key !== "threadId") } });
}
const sourceSchema = { type: "object", properties: Object.fromEntries(["threadId", "turnId", "itemId"].map(key => [key, { type: "string" }])), required: ["threadId", "turnId", "itemId"] };
tools.push({ name: "question_context", description: "Select or register the semantic Q/step answered before public replies (new user messages clear selection; actorId-only reads recentSources when ambiguous).", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: {
  actorId: properties.actorId, requestId: properties.requestId,
  questions: { type: "array", items: { type: "object", properties: { key: { type: "string" }, summary: { type: "string" }, parentQuestionId: { type: "string" }, source: sourceSchema }, required: ["key", "summary"] } },
  answering: { type: "array", items: { type: "string" } }, taskId: { type: "string" }, phaseId: properties.phaseId,
}, required: ["actorId"] } });
const stateSections = { type: "object", properties: Object.fromEntries(["focus", "decisions", "followUp", "links"].map(key => [key, { type: "string" }])), required: ["focus", "decisions", "followUp", "links"] };
tools.push({ name: "agent_state_get", description: "Read saved Agent State for your actorId (or agentId for handover); returns revision 0 if empty.", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { actorId: properties.actorId, agentId: { type: "string" } }, required: ["actorId"] } });
tools.push({ name: "agent_state_save", description: "Replace your condensed Agent State (focus, decisions, followUp, links; <=2,400 chars/section, <=6,000 total) using CAS revision.", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: { actorId: properties.actorId, revision: properties.revision, sections: stateSections }, required: ["actorId", "revision", "sections"] } });
const refreshIntentSchema = { type: "object", properties: { checkpointId: { type: "string" }, independentNewTopic: { type: "boolean", description: "Must be true." }, nextScope: { type: "object", properties: { taskId: { type: "string" }, phaseId: { type: "string" } }, required: ["taskId"] } }, required: ["checkpointId", "independentNewTopic"] };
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
  stateRevision: { type: "integer", minimum: 0 },
  stateVerified: { type: "boolean", description: "Must be true." },
  noUntrackedWork: { type: "boolean", description: "Must be true." },
  noPendingReports: { type: "boolean", description: "Must be true." },
  turnId: { type: "string" },
  closedScope: { type: "object", properties: { kind: { type: "string", enum: ["conversation", "task"] }, taskId: { type: "string" }, phaseId: { type: "string" } }, required: ["kind"] },
};
for (const [name, description, keys, required, readOnly] of [
  ["session_refresh_from", "Refresh from an inclusive message UID in the 10-msg/15-min buffer when decision=new-topic; finish turn normally after waiting/endTurnRequired.", ["actorId","threadId","startUID","requestId","decision"], ["actorId","startUID","requestId","decision"], false],
  ["session_refresh_status", "Read conversation version, State revision, refresh blockers, history directory, and operation receipt.", ["actorId","threadId","requestId"], ["actorId"], true],
  ["session_refresh_checkpoint", "Bind State revision, turnId, and version, attesting concluded scope, no untracked work, and no pending reports.", Object.keys(refreshProperties).filter(key => !["startUID", "decision"].includes(key)), ["actorId","requestId","expectedVersion","stateRevision","turnId","closedScope","noUntrackedWork","noPendingReports"], false],
  ["session_refresh", "Manually refresh an idle, reconciled conversation while preserving Office identity, State, tasks, and prior history.", ["actorId","threadId","requestId","expectedVersion","stateRevision","stateVerified","noUntrackedWork","noPendingReports"], ["actorId","requestId","expectedVersion","stateRevision"], false],
]) tools.push({ name, description, annotations: { readOnlyHint: readOnly }, inputSchema: { type: "object", properties: Object.fromEntries(keys.map(key => [key, refreshProperties[key]])), required } });
tools.push({
  name: "library_access",
  description: "Get a 2-min local HTTP grant to list/download/upload/replace/delete in Company or your department Library (upload: ?name=<encoded>, application/octet-stream). Never share grants.",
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
const ANTIGRAVITY_EXCLUDED_TOOLS = new Set(["session_refresh", "session_refresh_from", "session_refresh_status", "session_refresh_checkpoint"]);
function toolsForBackend(backend = process.env.OFFICE_MCP_BACKEND) {
  return backend === "antigravity" ? tools.filter(tool => !ANTIGRAVITY_EXCLUDED_TOOLS.has(tool.name)) : tools;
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
      else request.reject(new Error(frame.error?.message || "Office request failed"));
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

// Only model-facing responses are compact. Gateway/UI data and stored evidence
// stay complete; task reads retain every phase and handoff report.
function modelResult(name, args, result) {
  if (name === "question_context") return args.answering || args.questions?.length
    ? { answering: result.answering, ...(result.opened && Object.keys(result.opened).length ? { opened: result.opened } : {}) } : result;
  if (name === "todo_list") return { ...result, todos: result.todos.map(todo => {
    const summary = { ...todo, phaseCount: todo.phases.length };
    delete summary.phases; delete summary.replyContext; delete summary.delegations;
    return summary;
  }) };
  if (!result?.todo) return result;
  const todo = result.todo;
  if (name === "todo_get") {
    if (args.includeHistory) return result;
    const details = { ...todo }; delete details.events;
    // Keep open work and the latest evidence on each actual reporting route.
    // Older rounds remain addressable by ID through the explicit history read.
    const latest = new Map();
    for (const entry of todo.delegations || []) latest.set(JSON.stringify([entry.phaseId, entry.managerId, entry.workerId]), entry.id);
    if (todo.delegations) details.delegations = todo.delegations.map(entry => {
      if (!["accepted", "recalled"].includes(entry.state) || latest.get(JSON.stringify([entry.phaseId, entry.managerId, entry.workerId])) === entry.id) return entry;
      const { id, phaseId, managerId, workerId, state, createdAt, submittedAt } = entry;
      return { id, phaseId, managerId, workerId, state, createdAt, submittedAt, detailsOmitted: true };
    });
    return { ...result, todo: details };
  }
  const fields = ["id", "code", "revision", "executionMode", "status", "archived", "assigneeId", "ownerId", "watcherIds", "priority", "handlingAgentId", "reviewerId", "progress"];
  return { ...result, todo: {
    ...Object.fromEntries(fields.filter(key => Object.hasOwn(todo, key)).map(key => [key, todo[key]])),
    phases: todo.phases.map(({ id, title, completedAt, assigneeId, status, handlingAgentId, reviewerId, handoffId }) => ({ id, title, completedAt, assigneeId, status, handlingAgentId, reviewerId, handoffId })),
    ...(todo.delegations ? { delegations: todo.delegations.map(({ id, phaseId, managerId, workerId, state, delivery }) => ({ id, phaseId, managerId, workerId, state, delivery })) } : {}),
  } };
}
function gatewayMethod(name) {
  return name === "library_access" ? "library.access" : name === "important_notify" ? "office.notify" : name.startsWith("schedule_") ? `schedule.${name.slice(9)}` : name === "delivery_status" ? "session.delivery" : name === "session_send" ? "session.send" : name === "question_context" ? "question.context" : name.startsWith("session_refresh") ? ({ session_refresh: "session.refresh", session_refresh_from: "session.refresh.from", session_refresh_status: "session.refresh.status", session_refresh_checkpoint: "session.refresh.checkpoint" })[name] : name === "agent_state_get" ? "agent.state.get" : name === "agent_state_save" ? "agent.state.save" : `todo.${name.slice(5)}`;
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
    const tool = activeTools.find(tool => tool.name === frame.params?.name);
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
      if (tool.name === "todo_create") params.executionMode ||= "phases";
      if ((tool.name === "session_send" || tool.name.startsWith("schedule_")) && (typeof params.actorId !== "string" || !params.actorId.trim())) throw new Error("Your Office actorId is required");
      if (tool.name === "schedule_list") {
        if (params.threadId === undefined) params.threadId = params.actorId;
        if (typeof params.threadId !== "string" || !params.threadId.trim()) throw new Error("Choose an Office target threadId");
      }
      const gatewayStarted = performance.now();
      const result = await call(gatewayMethod(tool.name), params);
      gatewayDurationMs = performance.now() - gatewayStarted;
      let visible = tool.name === "schedule_list" ? { tasks: result.tasks.filter(task => task.threadId === params.threadId) } : modelResult(tool.name, args, result);
      if (meter.enabled) resultIdentity = { taskId: visible?.todo?.id, phaseCount: visible?.todo?.phases?.length, taskCount: visible?.todos?.length };
      if ((meter.enabled || projectionEnabled) && tool.name.startsWith("todo_") && !tool.annotations?.readOnlyHint && visible?.todo) {
        const candidate = candidateMutation(visible, args);
        if (meter.enabled) shadow = { oldBytes: bytes(JSON.stringify(visible)), candidateBytes: bytes(JSON.stringify(candidate.visible)), omittedRows: candidate.omittedRows, handoffRows: visible.todo.delegations?.length || 0 };
        if (projectionEnabled) visible = candidate.visible;
      }
      return finish({ content: [{ type: "text", text: JSON.stringify(visible) }] });
    }
    catch (error) { return finish({ isError: true, content: [{ type: "text", text: error.message }] }); }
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
module.exports = { tools, toolsForBackend, handle, createGatewayClient, gatewayMethods };
