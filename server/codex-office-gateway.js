"use strict";
const { usesLocalJournal } = require("./office-runtime-profiles");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const fs = require("node:fs/promises");
const { mkdirSync, realpathSync, watchFile, unwatchFile } = require("node:fs");
const crypto = require("node:crypto");
const { WebSocketServer, WebSocket } = require("ws");
const { BackendReservation, backendBlockers, reserveBackend, verifyBackend } = require("./codex-backend-state");
const { OfficeNotifications } = require("./office-notifications");
const { HEADER: PUSH_IDENTITY_HEADER } = require("./office-push-identity");
const { isDepartmentManager, isCoordinator } = require("../src/lib/office/organization-structure");
const { organizationDepartments } = require("../src/lib/office/department-structure");
const { ceo: CEO_ID } = require("../src/lib/office/identities.json");
const { CodexOfficeAccount } = require("./codex-office-account");
const { modelChoices } = require("./codex-session-settings");
const { CodexOfficeStore } = require("./codex-office-store");
const { CodexBufferRefresh } = require("./codex-buffer-refresh");
const { validateBufferInputs } = require("./codex-buffer-inputs");
const { CodexMaintenanceRefresh } = require("./codex-maintenance-refresh");
const { OfficeGuidedRefresh } = require("./office-guided-refresh");
const { CodexSessionRefresh } = require("./codex-session-refresh");
const { createTaskHandoffRefresh } = require("./codex-task-handoff-refresh");
const { createIdlePreclean } = require("./office-idle-preclean");
const { refreshFacts } = require("./codex-session-refresh-facts");
const { version: conversationVersion } = require("./codex-conversations");
const { OFFICE_CHAT_TOOLS } = require("./codex-session-composer");
const { createUserSessionSend } = require("./office-user-session-send");
const { CodexSessionControls } = require("./codex-session-controls");
const { OfficeSessionStream } = require("./office-session-stream");
const { OfficeSessionRuntime, selectedOfficeBackend, unavailable } = require("./office-session-runtime");
const { CodexSessionWorkspace } = require("./codex-session-workspace");
const { OfficeLocalTerminal } = require("./office-local-terminal");
const { TERMINAL_BROWSER_HEADER, isTerminalBrowser } = require("./office-terminal-browser");
const { CodexOfficeVoice } = require("./codex-office-voice");
const { createOfficeDictation } = require("./office-model-services");
const { createOfficeGoogleDictation } = require("./office-google-dictation");
const { createOfficeVoicePreviews } = require("./office-voice-previews");
const { CodexSessionPredictions } = require("./codex-session-predictions");
const { readAiCenter } = require("./ai-center");
const { fixedInventory, createMcpReporter } = require("./office-management-measurements");
const { OfficeTokenUsage, userUsage } = require("./office-token-usage");
const { consumeOpenAiResetCredit } = require("./ai-center-openai");
const { questionReplyMessage } = require("./codex-session-questions");
const { checkAddress, actorError } = require("./office-address");
const { validateEscalationInput, resolveEscalationManager, formatEscalationMessage, escalationError } = require("./office-escalation");
const { OfficeTodos, activeDelegation, handlingAgentId, isPhaseTask, isTaskMetadataEdit, taskOwnerId } = require("./office-todos");
const { OfficeSchedules } = require("./office-schedules");
const { createHandoffStallGuard } = require("./office-handoff-stall-guard");
const { CodexSessionComposer } = require("./codex-session-composer");
const { CodexMessageSearch } = require("./codex-message-search");
const { OfficeCompany, persistOrganizationPosition, WORKFLOW, WORKER_WORKFLOW, COORDINATOR_WORKFLOW, TASK_WORKFLOW, buildWorkflowForRole } = require("./office-company");
const CODEX_SKILL_POINTER = "\nConsult office-collaboration only for unresolved handoffs, test budgets or job follow-up.";
const nativeWorkerWorkflow = WORKER_WORKFLOW + CODEX_SKILL_POINTER;
const nativeWorkflow = WORKFLOW + CODEX_SKILL_POINTER;
const CODEX_MANAGER_WORKFLOW_DELTA = WORKFLOW.slice(WORKER_WORKFLOW.length).trim();
const CODEX_COORDINATOR_WORKFLOW_DELTA = COORDINATOR_WORKFLOW.trim();

function buildCodexWorkflowForRole(company, { includeTaskWorkflow = true, userDeveloperInstructions = "" } = {}) {
  const roleWorkflow = buildWorkflowForRole(company, { includeTaskWorkflow: false });
  const body = `${roleWorkflow}${CODEX_SKILL_POINTER}${includeTaskWorkflow ? `\n${TASK_WORKFLOW}` : ""}`;
  return userDeveloperInstructions ? `${userDeveloperInstructions}\n${body}` : body;
}

function codexManagerWorkflowDeltaForRole(company) {
  const roleWorkflow = buildWorkflowForRole(company, { includeTaskWorkflow: false });
  if (roleWorkflow === WORKFLOW) return CODEX_MANAGER_WORKFLOW_DELTA;
  if (roleWorkflow === `${WORKER_WORKFLOW}${COORDINATOR_WORKFLOW}`) return CODEX_COORDINATOR_WORKFLOW_DELTA;
  return "";
}
const { OfficeDelegation, taskNotification, directMessage } = require("./office-delegation");
const { OfficeReplyContext, taskReplyContext, sourceOf } = require("./office-reply-context");
const { gatewayMethods } = require("./office-todo-mcp");
const { createOfficeMcpHttpHandler } = require("./office-mcp-http");
const { libraryAccess } = require("./office-library-access");

function deriveSessionMcpCredential(gatewayToken, sessionId) {
  if (typeof gatewayToken !== "string" || !gatewayToken) throw new Error("Gateway token is required for session MCP credential");
  if (typeof sessionId !== "string" || !sessionId) throw new Error("Session ID is required for session MCP credential");
  return crypto.createHmac("sha256", gatewayToken).update(`office-mcp-session:${sessionId}`).digest("base64url");
}

function startOfficeGateway({ createRuntime, antigravityMcpServers } = {}) {
let selectedBackend = selectedOfficeBackend(process.env.CLAW3D_OFFICE_RUNTIME);
const token = process.env.CLAW3D_GATEWAY_TOKEN;
if (!token) throw new Error("CLAW3D_GATEWAY_TOKEN is required");
const listenPort = Number(process.env.CODEX_ADAPTER_PORT || 18790);
let boundPort = listenPort;
const mcpAddress = `ws://127.0.0.1:${listenPort}`;
const mcpActors = new Map();
const codexToolToken = crypto.randomBytes(32).toString("base64url");
// Keep the provider key out of terminals, other backends and MCP children.
const { officeDataPath, readDeepSeekKey } = require("./deepseek-credentials");
const deepseekOverride = process.env.DEEPSEEK_API_KEY;
delete process.env.DEEPSEEK_API_KEY;
const codexEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !["CLAW3D_GATEWAY_TOKEN", "CLAW3D_PROXY_TOKEN", "STUDIO_ACCESS_TOKEN"].includes(key)));
function mcpForSession(id) {
  const credential = deriveSessionMcpCredential(token, id);
  const handle = { id };
  mcpActors.set(credential, handle);
  return {
    server: {
      type: "http",
      name: "office_tasks",
      url: `http://127.0.0.1:${boundPort}/mcp`,
      headers: [{ name: "Authorization", value: `Bearer ${credential}` }],
    },
    close: () => {
      if (mcpActors.get(credential) === handle) mcpActors.delete(credential);
    },
  };
}
const { OfficeDelivery } = require("./office-delivery");
const { OfficeUserSends } = require("./office-user-sends");
const { resendUserInput } = require("./office-user-send-recovery");
const officePath = officeDataPath();
function officeDirectory() {
  if (selectedBackend === "codex") return require("./codex-office-client").officeEnvironment(officePath).home;
  mkdirSync(officePath, { recursive: true, mode: 0o700 });
  const directory = realpathSync(officePath);
  if (directory === path.parse(directory).root) throw new Error("Office cannot use the filesystem root as its data directory");
  return directory;
}
const directory = officeDirectory();
const replyContext = new OfficeReplyContext(directory);
const clients = new Set(); let seq = 0, rosterTimer, stopping = false, controls, stream, store, workspace, terminal, voice, login, schedules, composer, todos, codexDictate, googleDictate, delegation, tokenUsage, delivery, refresh, bufferRefresh, maintenanceRefresh, guidedRefresh, idlePreclean, stallGuard;
let restoredSessionStates = Promise.resolve(), native;
const versions = new Map();
const userSends = new OfficeUserSends(directory, { generation: () => native?.scopeGeneration, changed: (id, change) => {
  if (!id) return;
  if (controls) controls.state(id).version++;
  // Discard only changes the saved-copy view; it is not a retry or Stop.
  if (change !== "discard") {
    const adapter = typeof runtime !== "undefined" ? runtime?.forId(id) : null;
    if (userSends.blocked(id)) {
      if (adapter?.cancelRecovery) adapter.cancelRecovery(id);
      else controls?.cancelRetry(id);
    } else if (adapter?.scheduleRecovery) adapter.scheduleRecovery(id);
    else if (controls) {
      const state = controls.state(id);
      if (state.turnStateKnown && !state.activeTurnId) controls.scheduleRetry(id, { id: state.lastTurnId, status: state.turnStatus });
    }
  }
  stream?.changed(id); changed();
} });
// An OpenAI backend maintenance record is not an Office-wide pause.
const reservation = new BackendReservation(directory, () => backendBlockers({ native,store,controls,voice,workspace: terminal,delivery,delegation,stopping }));
const features = { dictation: false, dictationHTTP: true, voice: selectedBackend === "codex", prediction: false, terminal: false, schedules: true, todos: true, composer: selectedBackend === "codex", accountVersion: 0 };
const broadcast = (event, payload) => { const frame = JSON.stringify({ type: "event", event, seq: seq++, payload }); for (const ws of clients) if (ws.readyState === WebSocket.OPEN) ws.send(frame); };
function changed() { if (!rosterTimer) rosterTimer = setTimeout(() => { rosterTimer = null; broadcast("roster.updated", { ts: Date.now() }); }, 150); }
const nativeHome = process.env.CLAW3D_OFFICE_CODEX_HOME || path.join(directory, "codex");
const openCodex = () => new (require("./codex-office-client").CodexOfficeClient)({
  onScopeMetadata: value => tokenUsage?.observeScope(value),
  onNativeRetry: value => { const id = controls?.nativeRetry(value); if (id) stream?.changed(id); },
  onScopeGap: reason => tokenUsage?.scopeGap(reason),
  additionalInstructions: `${nativeWorkerWorkflow}\n${TASK_WORKFLOW}`,
  skillRoots: [path.join(__dirname, "codex-skills")],
  env: { ...codexEnvironment, OFFICE_TASK_GATEWAY_URL: mcpAddress, OFFICE_TASK_GATEWAY_TOKEN: codexToolToken },
  configOverrides: [
    `mcp_servers.office_tasks.command=${JSON.stringify(process.execPath)}`,
    `mcp_servers.office_tasks.args=${JSON.stringify([path.join(__dirname, "office-todo-mcp.js")])}`,
    `mcp_servers.office_tasks.env_vars=${JSON.stringify(["OFFICE_TASK_GATEWAY_URL", "OFFICE_TASK_GATEWAY_TOKEN", ...(process.env.OFFICE_MANAGEMENT_MEASUREMENT_RUN ? ["OFFICE_MANAGEMENT_MEASUREMENT_RUN"] : [])])}`,
    'mcp_servers.office_tasks.enabled=true',
    'mcp_servers.office_tasks.default_tools_approval_mode="auto"',
  ], home: nativeHome, onFrame(frame) {
  if (frame.method === "connection/closed") {
    if (!stopping) {
      accountContext.invalidate();
      console.warn("Office Codex exited");
      stream?.refresh(); changed();
      broadcast("office.account", { changed: true });
      runtime.exited("codex");
    }
    return;
  }
  if (["account/login/completed", "account/updated"].includes(frame.method)) accountContext.invalidate();
  if (frame.method === "account/login/completed") { login = null; features.accountVersion++; store.defaultModel = null; for (const state of controls.states.values()) state.version++; stream.refresh(); broadcast("office.account", { changed: true, success: frame.params.success, error: frame.params.error }); }
  if (["account/login/completed", "account/updated"].includes(frame.method)) codexDictate?.refresh({ reset: true });
  if (frame.method === "account/login/completed") setImmediate(() => void delivery?.flush());
  if (composer?.handleToolCall(frame)) return;
  runtime.handle("codex", frame);
} });
let accountContext = new CodexOfficeAccount(null);
store = new CodexOfficeStore(directory, native, changed, id => Boolean(voice?.active?.threadId === id || runtime.forId(id).activeTurn?.(id) || terminal?.snapshot(id)?.running || terminal?.starts.has(id)), { defaultRuntimeProvider: selectedBackend });
selectedBackend = selectedOfficeBackend(store.data.runtimeSelection?.provider ?? selectedBackend);
store.defaultRuntimeProvider = selectedBackend;
features.voice = features.composer = selectedBackend === "codex";
store.ensureCeo();
tokenUsage = new OfficeTokenUsage({ directory, home: nativeHome, sessions: () => store.data.sessions,
  tasks: () => todos?.rows || new Map(), nativeVersion: null, runtimePending: true,
  nativeContext: () => codexUsageNative(),
  listSources: (p, native) => codexUsageCall(native, "thread/list", p),
  resolveSource: async (threadId, native) => (await codexUsageCall(native, "thread/read", { threadId, includeTurns: false })).thread?.path,
});
if (tokenUsage.management.enabled) {
  for (const item of fixedInventory(nativeWorkerWorkflow, TASK_WORKFLOW)) tokenUsage.management.record({ kind: "inventory", operation: "suppliedToNative", role: "Worker", ...item });
  for (const item of fixedInventory(nativeWorkflow, TASK_WORKFLOW)) tokenUsage.management.record({ kind: "inventory", operation: "suppliedToNative", role: "Head", ...item });
  store.managementMeasurements = tokenUsage.management;
}
// Display lookup only, using already loaded records; no I/O or native RPC.
const workContext = {
  task: (id, phaseId) => { const row = todos?.raw(id), phase = phaseId ? row?.phases.find(p => p.id === phaseId) : null; return { code: row?.code, title: row?.title, phaseTitle: phase?.title, phaseKnown: !phaseId || Boolean(phase) }; },
  question: id => replyContext.questionCache.get(id)?.summary,
  agent: id => store.data.sessions.find(row => row.id === id)?.name,
};
controls = new CodexSessionControls(store, id => store.pendingQuestions(id), { settings: store, features, replyContext, usageMetadata: true, nativeGeneration: () => native?.scopeGeneration, conversationVersion: id => store.conversationVersion(id), userJournal: userSends, nativeThread: id => store.get(id).codexThreadId, reconcileUserSends: id => reconcileUserSends(id),
  workContext,
  changed: id => { stream?.changed(id); changed(); },
  resumed: id => setImmediate(() => delivery?.notify(id)),
  editBlocked: id => voice?.active?.threadId === id || store.starting.has(id),
  history: {
    read: id => store.get(id).historyEpoch,
    reset: (id, historyEpoch, removedTurnId) => {
      const row = store.get(id);
      if (removedTurnId) row.revertedTurnIds = [...new Set([...(row.revertedTurnIds || []), removedTurnId])].slice(-128);
      row.historyEpoch = historyEpoch; store.save();
      broadcast("session.historyReset", { threadId: id, historyEpoch });
    },
    reverted: id => store.reverted(id),
    refused: (id, turnId) => { const row = store.get(id); row.revertedTurnIds = (row.revertedTurnIds || []).filter(id => id !== turnId); store.save(); },
  },
  recovery: {
    read: id => store.data.sessions.find(row => row.id === id)?.recovery,
    write: (id, recovery) => { const row = store.data.sessions.find(row => row.id === id); if (row) { row.recovery = recovery; store.save(); } },
  },
  canRetry: async id => !userSends.blocked(id) && !reservation.held && !stopping && runtime.providerOf(id) === "codex" && runtime.readyForInput(id) && native?.ready && !store.isBusy(id) && !store.starting.has(id)
    && !store.pendingQuestions(id).length && !controls.approvalCount(id) && !controls.questions(id).some(q => !q.submitted)
    && (await account()).loggedIn,
});
// The common entry points use Office session IDs from attach through receipts.
// A runtime publishes state changes and exact turn/delivery facts after applying
// its own protocol evidence. Office alone settles the business records.
function publishRuntimeFact(fact) {
  switch (fact.type) {
    case "sessionChanged": stream?.changed(fact.threadId); break;
    case "subagentActivity": broadcast("session.subagent.activity", { threadId: fact.threadId, activity: fact.activity, ...(fact.reloadChildren ? { reloadChildren: true } : {}) }); break;
    case "rosterChanged": changed(); break;
    case "turnDispatched": idlePreclean?.cancel(fact.threadId || fact.binding?.agentId); stallGuard?.onTurnDispatched(fact.threadId || fact.binding?.agentId); todos?.recordTurn(fact.binding, fact.lastTurn); break;
    case "turnEnded":
      runtime.checkDrains();
      schedules?.turnEnded(fact);
      todos?.finishTurn(fact.threadId, fact.status || "completed", fact.turnId);
      setImmediate(() => {
        bufferRefresh?.terminal(fact.threadId, { id: fact.turnId, status: fact.status });
        if (delivery && (runtime.capabilities(fact.threadId).queueWhenIdle || delivery.pending(fact.threadId).length > 0)) delivery.notify(fact.threadId);
        void idlePreclean?.onTurnEnded(fact.threadId);
        stallGuard?.onTurnEnded(fact);
      });
      break;
    case "deliveryObserved": delivery?.observe(fact.threadId, fact.requestId, fact.receipt, fact.startsTurn); runtime.checkDrains(); break;
    case "deliveryChanged":
      void delivery?.reconcile(fact.threadId).catch(error => console.warn("Queue reconciliation:", error.message));
      break;
  }
}
// The adapter samples task identity at dispatch, before awaiting its reply.
const taskScope = id => todos.context(id);
function openSelectedRuntime(provider) {
  if (createRuntime) return createRuntime({ publish: publishRuntimeFact, taskScope, provider, replyContext, queueUser: input => delivery.enqueue(input) });
  if (usesLocalJournal(provider)) {
    const SessionRuntime = provider === "deepseek" ? require("./deepseek-session-runtime").DeepSeekSessionRuntime
      : require("./antigravity-session-runtime").AntigravitySessionRuntime;
    return new SessionRuntime({ directory, store,
      ...(provider === "deepseek" ? { apiKey: readDeepSeekKey(directory, deepseekOverride) } : { command: process.env.CLAW3D_OFFICE_AGY_BIN }),
      publish: publishRuntimeFact, disconnected: () => runtime.exited(provider), mcpServers: antigravityMcpServers, mcpForSession, replyContext, taskScope, workContext,
      instructions: (_, company) => buildWorkflowForRole(company, { includeTaskWorkflow: true }),
      queueUser: input => delivery.enqueue(input),
      hasQueued: id => delivery.pending(id).length > 0,
      queuedReceipt: (id, requestId) => delivery.receiptFor(id, requestId),
      maintenanceHeld: id => reservation.held || Boolean(maintenanceRefresh?.held(id)),
      canRetry: async id => !reservation.held && !stopping && runtime.providerOf(id) === provider && runtime.readyForInput(id) && !store.isBusy(id) && !store.pendingQuestions(id).length,
      resumed: id => setImmediate(() => delivery?.notify(id)),
      dictationStatus: provider === "deepseek" ? null : () => googleDictate?.status() || { dictation: false, dictationReason: null, dictationRetryAt: null } });
  }
  native = openCodex(); native.reservation = reservation; store.client = native; refresh.native = native; workspace.client = native;
  accountContext = new CodexOfficeAccount(native);
  const { CodexSessionRuntime } = require("./codex-session-runtime");
  const { CodexSubagents } = require("./codex-subagents");
  return new CodexSessionRuntime({
    native, store, controls, account, usage: tokenUsage, publish: publishRuntimeFact,
    observeVoice: frame => { voice?.handle(frame); if (frame.method.startsWith("thread/realtime")) runtime.checkDrains(); }, subagents: new CodexSubagents(store, native, broadcast),
    historyContext: { store, controls, replyContext, userSends,
      journalUnavailable: id => { controls.state(id).version++; stream.changed(id); } },
  });
}
const { coldCodexHistory, reconcileColdCodexQueues } = require("./codex-cold-history");
const { binding: runtimeBinding } = require("./office-runtime-handoff");
const { coldAntigravityHistory, coldAntigravityState } = require("./antigravity-cold-history");
let lastRuntimeStatus;
const agyColdStates = new Map();
const runtime = new OfficeSessionRuntime(store, selectedBackend, openSelectedRuntime, {
  changed: state => {
    const key = JSON.stringify(state);
    if (key === lastRuntimeStatus) return;
    lastRuntimeStatus = key;
    broadcast("office.runtime.changed", runtimeStatus(state));
    stream?.refresh(); changed();
    if (state.providers.some(p => p.ready)) setImmediate(() => void delivery?.flush().catch(error => console.warn("Office Inbox:", error.message)));
  },
  selecting: () => {
    if (stopping || reservation.held) throw new Error("Office maintenance is holding the runtime");
  },
  started: (id, adapter) => {
    if (id === "codex" && adapter.native?.identity) {
      versions.set(id, adapter.native.identity.version);
      tokenUsage.setRuntimeVersion(adapter.native.identity.version);
    }
    if (id === "antigravity") googleDictate?.refresh();
    if (id === "codex") codexDictate?.refresh();
    const record = runtime.records.get(id);
    record.restoring = Promise.resolve().then(() => adapter.restore?.(() => stopping || record.closing) ?? adapter.recoverAll?.())
      .then(() => { if (!stopping) { changed(); return delivery?.flush(); } })
      .catch(error => console.warn(`Could not recover ${id} sessions:`, error.message));
    void Promise.resolve().then(() => adapter.canAuthenticateInput?.()).catch(() => {});
  },
  retired: id => {
    if (id === "codex") login = null;
    else agyColdStates.clear();
  },
  coldState: (provider, id, row) => {
    if (provider === "codex") return { stopped: Boolean(row.recovery?.stopped), turnStatus: row.turnStatus };
    const key = provider + ":" + (row.agyBinding || id);
    if (!agyColdStates.has(key)) agyColdStates.set(key, coldAntigravityState(directory, id, row));
    return agyColdStates.get(key);
  },
  blockRetire: id => id === "codex" && Boolean(voice?.active || refresh?.fences.size),
  drainError: (id, error) => console.warn(`Office ${id} drain reconciliation:`, error.message),
  // Codex settings writes acquire one store mutation token before calling their guard.
  unsettled: (id, updatingCodex, dispatchId) => voice?.active?.threadId === id || store.pendingQuestions(id).length ||
    store.nativeQueueOutstanding(id) || userSends.blocked(id) || refresh?.held(id) ||
    (store.mutableOperations.get(id)?.size ?? 0) > (updatingCodex ? 1 : 0) ||
    delivery?.hasNativeInput(id, dispatchId),
  userReceipt: (id, requestId, message, attachments, options) => {
    if (!options.userSend || options.bufferContinuation) return null;
    // A queued human original keeps its ID even after the native binding changes.
    if (delivery.receiptFor(id, requestId)) {
      if (options.references?.length || options.userSend.sourcePurpose) throw Object.assign(new Error("Operation ID conflict"), { code: "USER_SEND_CONFLICT" });
      const saved = delivery.enqueue({ recipient: id, requestId, message, attachments, sender: { source: "user", name: "You" } });
      return saved.deliveryState === "sent" && saved.turnId
        ? { status: "submitted", turnId: saved.turnId }
        : { status: "queued", journalId: saved.deliveryId };
    }
    const receipt = userSends.check(id, requestId, { message, attachments: attachments || [],
      references: options.references || [], sourcePurpose: options.userSend.sourcePurpose ?? null });
    if (!receipt || receipt.queuedFor && options.userSend.queuedFor === receipt.queuedFor) return null;
    return userSends.receipt(receipt);
  },
  describe: row => ({ ...runtimeBinding(row), ...((row.runtimeProvider ?? "codex") === "codex" ? { runtimeVersion: row.codexRuntimeVersion || versions.get("codex") } : {}) }),
  readCold: (provider, value, id, limit) => provider === "codex" ?
    coldCodexHistory(nativeHome, value, limit) : coldAntigravityHistory(directory, id, value, limit),
  prepare: (provider, id, epoch) => { if (provider === "codex") controls.refreshed(id, epoch); },
  rollback: (id, provider, epoch) => { if (provider === "codex") controls.refreshed(id, epoch); stream?.changed(id); },
  committed: (id, historyEpoch) => {
    broadcast("session.historyReset", { threadId: id, historyEpoch }); stream?.changed(id); changed();
    // Only the first original could claim the handoff. Wake the rest once it settles.
    if (delivery.pending(id).length) setImmediate(() => delivery.notify(id));
  },
});
store.runtimeWrite = (id, permit) => runtime.assertProvider("codex", id, permit);
store.runtimeVersion = () => native?.identity?.version;
function requireCodex() {
  if (!native?.ready || !runtime.ready("codex")) throw unavailable("Codex");
  return native;
}
function requireCapability(id, capability) {
  if (!runtime.capabilities(id)[capability]) throw unavailable("This action");
}
async function createSession(p) {
  const adapter = runtime.forCreation(p.runtimeProvider);
  if (adapter.templates === false && p.templateId != null) throw unavailable("Recruitment templates");
  const session = await store.createSession(p, { provider: adapter.id, useTemplates: adapter.templates !== false });
  // An operation replay returns its original Office ID. Never treat a replay
  // from the previous backend as a newly created session on the selected one.
  runtime.selected(session.threadId);
  return session;
}
function settingsTarget({ provider, ready, revision } = runtime.settingsTarget()) {
  return { provider, ready, ...(revision ? { revision } : {}) };
}
function runtimeStatus(state) {
  const target = settingsTarget();
  return { ...state, settingsTarget: target, usageTarget: target };
}
function settingsRoute(p, write = false) {
  store.get(p.threadId);
  const target = runtime.settingsTarget(p.provider ?? runtime.inputProvider(p.threadId));
  const guard = () => {
    const current = runtime.settingsTarget(target.provider);
    if (!current.ready || current.adapter !== target.adapter ||
        p.targetRevision != null && p.targetRevision !== current.revision) throw unavailable("Settings for the selected backend");
    if (write) refresh.assertAvailable(p.threadId);
  };
  return { target, guard };
}
async function modelDefaults(provider, input, revision = input?.targetRevision) {
  const target = runtime.settingsTarget(provider);
  const guard = () => {
    const current = runtime.settingsTarget(provider);
    if (!current.ready || current.provider !== provider || current.adapter !== target.adapter ||
        revision != null && current.revision !== revision) throw unavailable("Settings for the selected backend");
  };
  guard();
  const models = provider === "codex" ? await modelChoices(target.adapter.native)
    : (await target.adapter.modelCatalog()).models;
  guard();
  const result = await store.modelDefaults(provider, models, input);
  if (input !== undefined) {
    if (provider === "antigravity") {
      await target.adapter.applyAutoCompactOverride?.(result.autoCompactOverride);
    }
    stream.refresh();
  }
  guard();
  return result;
}
function usageUnavailable() {
  return Object.assign(new Error("The AI Center backend changed or is not ready."), { code: "AI_USAGE_TARGET_CHANGED" });
}
function codexUsageNative() {
  const target = runtime.settingsTarget("codex");
  return target.ready && target.provider === "codex" ? target.adapter?.native ?? null : null;
}
async function codexUsageCall(client, method, params) {
  if (!client || client !== codexUsageNative()) throw usageUnavailable();
  try { return await client.call(method, params); }
  finally { if (client !== codexUsageNative()) throw usageUnavailable(); }
}
function usageScope(params, provider) {
  const selected = runtime.settingsTarget(params.provider ?? provider ?? runtime.backend), target = settingsTarget(selected);
  const guard = () => {
    const current = runtime.settingsTarget(target.provider);
    if (!current.ready || current.adapter !== selected.adapter || current.provider !== target.provider ||
        provider && provider !== current.provider ||
        params.targetRevision != null && params.targetRevision !== target.revision ||
        params.provider != null && params.provider !== target.provider) throw usageUnavailable();
  };
  guard();
  return { target, adapter: selected.adapter, guard };
}
const usageOverviewPending = new WeakMap();
function usageOverview(adapter, provider) {
  if (usageOverviewPending.has(adapter)) return usageOverviewPending.get(adapter);
  const pending = Promise.resolve(provider === "codex" ? readAiCenter(adapter.native) : adapter.quota?.() ?? { status: "unavailable" })
    .finally(() => { if (usageOverviewPending.get(adapter) === pending) usageOverviewPending.delete(adapter); });
  usageOverviewPending.set(adapter, pending);
  return pending;
}
async function withUsageTarget(params, provider, read) {
  const scope = usageScope(params, provider);
  try { return await read(scope); }
  finally { scope.guard(); }
}
function sessionRoute(id) {
  const runtimeProvider = runtime.providerOf(id), provider = runtime.inputProvider(id);
  const target = runtime.settingsTarget(provider), capabilities = runtime.capabilities(id, provider);
  const bound = provider === runtimeProvider;
  const input = activeFeatures(provider);
  const types = target.ready && target.adapter.attachmentTypes?.(store.get(id));
  const codex = target.ready && provider === "codex";
  return { runtimeProvider, routeRevision: runtime.revision(id), settingsTarget: settingsTarget(target), capabilities,
    features: { ...input, voice: Boolean(input.voice && capabilities.voice),
      composer: Boolean(bound && codex), prediction: Boolean(bound && codex && input.prediction),
      dictation: Boolean(input.dictation && capabilities.dictation), dictationHTTP: bound && target.ready && input.dictationHTTP,
      chatReferences: Boolean(bound && codex && composer.canReference(id)), attachments: codex || Boolean(types?.length),
      ...(types ? { attachmentTypes: types } : {}) } };
}
const runtimeSnapshot = (id, since) => ({ ...runtime.snapshot(id, since), ...sessionRoute(id) });
stream = new OfficeSessionStream({ attach: id => runtime.attach(id), snapshot: runtimeSnapshot });
const predictions = new CodexSessionPredictions(store, controls, { sample: value => tokenUsage.recordSample(value), unavailable: () => tokenUsage.sampleUnavailable() });
workspace = new CodexSessionWorkspace(native, { roots: row => store.sessionFolders(row) });
terminal = new OfficeLocalTerminal({
  getSession: id => store.get(id),
  checkStart: row => {
    if (stopping || reservation.held || store.mutableOperations.has(row.id)) throw new Error("Office is changing this conversation. Try opening its terminal when it is ready");
    refresh.assertAvailable(row.id);
    store.sessionFolders(row);
  },
  ended: id => { if (!stopping) { changed(); delivery.notify(id); } },
});
features.terminal = terminal.enabled;
composer = new CodexSessionComposer(store, workspace); controls.options.composer = composer;
const messageSearch = new CodexMessageSearch(store, replyContext);
const readMessageContext = p => runtime.selected(p.threadId).messageContext?.(p) ?? messageSearch.context(p);
voice = new CodexOfficeVoice(store, controls, (ws, payload) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "event", event: "session.voice", payload }));
});
const rosterModel = (row, leadership) => store.providerModelSettings(runtime.providerOf(row.id), row, leadership.has(row.id)).current;
const agents = () => {
  const pending = schedules.pendingThreadIds(), leadership = company.modelLeadershipIds();
  return store.list().map(row => {
    const state = runtime.state(row.id);
    return {
      ...row, ...rosterModel(row, leadership),
      hasPendingSchedule: pending.has(row.id),
      status: state.retrying ? "running" : state.status,
      retrying: Boolean(state.retrying),
      ...(Object.hasOwn(state, "turnStatus") ? { turnStatus: state.turnStatus } : {}),
      ...(Object.hasOwn(state, "completedResult") ? { completedResult: state.completedResult } : {}),
      role: row.project,
      identity: { name: row.name, emoji: "💬" },
      needsInput: Boolean(store.pendingQuestions(row.id).length || state.waitingForInput),
    };
  });
};
const key = id => `agent:${id}:main`;
const history = (id, cursor, historyEpoch, conversationVersion) => runtime.history(id, { cursor, historyEpoch, conversationVersion });
async function reconcileUserSends(id) {
  let cursor; const epoch = runtime.state(id).historyEpoch;
  for (let page = 0; page < 4 && userSends.blocked(id); page++) {
    const result = await history(id, cursor, epoch);
    if (!result.nextCursor) return { complete: true };
    cursor = result.nextCursor;
  }
  return { complete: false };
}
async function account(options) { if (!native?.ready) return { loggedIn: false, requiresAuth: false, available: false }; const status = await accountContext.read(options); return { loggedIn: Boolean(status.account) || status.requiresOpenaiAuth === false, email: status.account?.email || null, requiresAuth: status.requiresOpenaiAuth !== false, loginFlow: process.env.CLAW3D_OFFICE_DESKTOP === "1" ? "browser" : "device", login }; }
// Preserve existing UI/service callers without actors. When an agent calls
// schedule_* with actorId, enforce own-session or CEO/department-Head scope.
function assertScheduleTargetAllowed(actorId, targetThreadId) {
  if (!targetThreadId || targetThreadId === actorId) return;
  const people = company.organization();
  const actor = people.find(row => row.id === actorId);
  if (!actor) throw new Error("Choose an existing Office actor");
  const isCeo = actor.id === CEO_ID || /^ceo$/i.test(String(actor.title || "").trim());
  if (isCeo) return;
  const target = people.find(row => row.id === targetThreadId);
  if (target && (target.id === CEO_ID || /^ceo$/i.test(String(target.title || "").trim()))) {
    throw new Error("Only the CEO can manage scheduled tasks for the CEO");
  }
  const directory = organizationDepartments(store.projects(), people, company.descriptions);
  const headedDepartments = isCoordinator(actor)
    ? []
    : directory.filter(department => department.heads.some(head => head.id === actor.id));
  if (!headedDepartments.length) {
    throw new Error("Agents can only manage their own scheduled tasks");
  }
  const inHeadedDepartment = target && headedDepartments.some(department =>
    department.members.some(member => member.id === target.id),
  );
  const isDirectReport = target && Array.isArray(target.reportsTo) && target.reportsTo.includes(actor.id);
  if (!inHeadedDepartment && !isDirectReport) {
    throw new Error("Department Heads can only manage scheduled tasks for themselves or members in their own department");
  }
}
function scheduleInput(p, action = "read") {
  if (Object.hasOwn(p, "actorId")) {
    if (typeof p.actorId !== "string" || !p.actorId.trim()) throw new Error("Choose an existing Office actor");
    store.get(p.actorId);
    if (action === "create") {
      if (typeof p.threadId === "string" && p.threadId.trim()) assertScheduleTargetAllowed(p.actorId, p.threadId);
    } else if (action === "update" || action === "delete" || action === "run") {
      if (typeof p.id === "string" && p.id.trim()) {
        const existing = schedules.get(p.id);
        assertScheduleTargetAllowed(p.actorId, existing.threadId);
      }
      if (action === "update" && typeof p.threadId === "string" && p.threadId.trim()) {
        assertScheduleTargetAllowed(p.actorId, p.threadId);
      }
    }
  }
  return p;
}
schedules = new OfficeSchedules(directory, {
  getSession: id => store.get(id), dispatchAllowed: id => !refresh?.held(id) && !store.get(id).refreshNextRequest, changed: () => { broadcast("schedules.updated", {}); changed(); },
  canSend: async id => {
    if (refresh?.held(id) || userSends.blocked(id) || reservation.held || !runtime.readyForInput(id)) return false;
    const state = runtime.state(id);
    if (state.busy || state.starting || state.stopped || store.pendingQuestions(id).length) return false;
    await runtime.synchronize(id);
    const current = runtime.state(id);
    if (current.busy || current.stopped || current.waitingForInput) return false;
    return runtime.canAuthenticateInput(id);
  },
  send: (id, message, requestId, usage) => runtime.send(id, message, requestId, [], { onlyIfIdle: true, usage }),
});
todos = new OfficeTodos(directory, { projects: () => store.projects(), agents, activeTurn: id => { const state = runtime.state(id); return state.turnKnown && !state.stopped ? state.activeTurnId : null; }, replyContext: id => { const turnId = runtime.state(id).activeTurnId; return turnId ? replyContext.forTask(id, turnId) : null; }, changed: id => { broadcast("todos.updated", { id }); refresh?.workChanged(id, todos?.rows.get(id)); } });
composer.todos = todos;
replyContext.options.task = id => todos.raw(id);
replyContext.options.taskCode = id => todos.rows.get(id)?.code;
replyContext.options.recent = async id => (await history(id)).messages;
replyContext.options.source = async source => {
  const page = await readMessageContext(source);
  return sourceOf(source.threadId, page.messages.find(item => item.id === page.messageId));
};
replyContext.options.onAutoBind = id => {
  try {
    const row = store.get(id);
    const version = conversationVersion(row);
    if (row.questionConversationVersion !== version) {
      row.questionConversationVersion = version;
      store.save();
    }
  } catch { /* Ignore unknown session during auto-bind. */ }
};
store.questionContext = (id, requestId) => {
  const result = replyContext.dispatchBinding(id, requestId), row = store.get(id);
  if (conversationVersion(row) > 1 && row.questionConversationVersion !== conversationVersion(row) && !replyContext.read(id).pending[requestId]?.context) return { ...result, answering: [], context: null };
  return result;
};
const company = new OfficeCompany(store);
store.configureModelDefaults(id => company.modelLeadershipIds().has(id));
const organizationChanged = () => {
  void store.refreshQueuedModelSettings();
  stream.refresh(); changed();
};
watchFile(company.file, { persistent: false, interval: 250 }, organizationChanged);
store.companyContext = id => company.forTurn(id);
store.developerInstructions = (_row, companyContext) => buildCodexWorkflowForRole(companyContext, {
  includeTaskWorkflow: true,
  userDeveloperInstructions: native?.userDeveloperInstructions || "",
});
store.managerWorkflowDelta = (_row, companyContext) => codexManagerWorkflowDeltaForRole(companyContext);
store.initializePosition = (session, title) => company.initializePosition(session, title, (key, id, position) => persistOrganizationPosition(key, id, position, {
  saveError: "Could not save the recruitment position; no employee was created",
  confirmError: "Recruitment position was not confirmed; no employee was created",
}));
const notificationSecret = process.env.CLAW3D_PROXY_TOKEN || "";
const notificationOrigins = new Set((process.env.CLAW3D_PUBLIC_ORIGINS || "").split(",").map(s => s.trim()));
const notifications = new OfficeNotifications(directory, {
  actor: id => { const p = company.context(id); return { head: typeof p.title === "string" && isDepartmentManager(p), name: store.get(id).name }; },
  owner: async identity => {
    if (!notificationSecret) throw new Error("Website reminders require the authenticated web entry");
    if (identity && !notificationOrigins.has(identity.origin)) return { valid: false };
    const port = Number(process.env.CLAW3D_ACCESS_PORT || 3035);
    if (identity && identity.port !== port) return { valid: false };
    const response = await fetch(`http://127.0.0.1:${port}/internal/push-identity`, { method: "POST", headers: { "Content-Type": "application/json", "x-office-proxy-token": notificationSecret }, body: JSON.stringify(identity ? { owner: identity.owner, device: identity.device } : {}), signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error("Website notification identity is unavailable");
    const value = await response.json();
    if (!/^[a-f0-9]{64}$/.test(value.owner) || typeof value.valid !== "boolean") throw new Error("Website notification identity is unavailable");
    return value;
  }, changed: () => broadcast("notifications.updated", {}),
});
const browserIdentity = ws => notifications.identity(ws.pushIdentity, notificationSecret);

store.todoContext = id => ({ ...todos.context(id, { includePause: true }), communication: delivery?.summary(id), departmentId: store.get(id).projectId ?? null });
delegation = new OfficeDelegation({ store, todos, company, stopping: () => stopping || reservation.held,
  canRecall: async id => {
    if (store.data.sessions.find(row => row.id === id)?.archived) return true;
    await runtime.synchronize(id);
    const state = runtime.state(id);
    return !state.busy && !state.starting && !state.retrying;
  },
  canSend: async id => {
    if (!runtime.readyForInput(id)) return false;
    await runtime.synchronize(id);
    const state = runtime.state(id);
    if (state.busy || state.activeTurnId || state.stopped) return false;
    return runtime.canAuthenticateInput(id);
  },
  send: (id, message, requestId, context, usage) => runtime.send(id, message, requestId, [], { onlyIfIdle: true, replyContext: context, usage,
    originalInputs: [{ uid: requestId, sourceKind: usage?.senderId ? "agent" : "office", ...(usage?.senderId ? { senderId: usage.senderId } : {}), payload: { message, attachments: [], references: [] } }],
  }),
});
delivery = new OfficeDelivery({ directory,
  sources: () => delegation.deliverySources(),
  onWorkTurn: (member, turnId) => todos.startDeliveredPhase(member, turnId),
  update: (member, state, error) => todos.delivery(member.taskId, member.id, state, error),
  stopping: () => stopping || reservation.held,
  send: (id, message, requestId, context, _urgent, originalInputs, assertOriginal, source) => {
    if (bufferRefresh?.active.get(id)?.deliveryUID) return runtime.send(id, message, requestId, [], {
      bufferContinuation: true, replyContext: context, originalInputs,
      dispatchGuard: () => { const fence = bufferRefresh.active.get(id); if (!fence) throw new Error("Continuation operation ended before dispatch"); bufferRefresh.dispatchGuard(fence); },
      usage: { purpose: "collaboration_mixed", trigger: "agentMessage", deliveryId: requestId },
    });
    const steer = company.shouldSteerDelivery(source?.sender, id);
    return runtime.enqueue(id, message, requestId, context, originalInputs, () => {
      assertOriginal();
      if (refresh?.held(id) || stopping || reservation.held) throw Object.assign(new Error("Explicit refresh or shutdown holds the saved original"), { nativeDispatchPrevented: true });
    }, { steer });
  },
  receipt: (id, requestId, batch) => runtime.receipt(id, requestId, batch),
  changed: id => broadcast("office.delivery", { recipientId: id }),
});
delegation.deliveryCoordinator = delivery;
refresh = new CodexSessionRefresh({ store, native, controls, runtime, admissionState: id => runtime.admissionState(id),
  facts: (id, trigger, mode) => refreshFacts({ store, controls, userSends, delivery, delegation, schedules, voice, workspace: terminal, todos, reservation, stopping: () => stopping }, id, trigger, mode),
  context: { tools: OFFICE_CHAT_TOOLS,
    taskRelated: (row, id) => Boolean(row && (row.ownerId === id || row.assigneeId === id || row.phases.some(p => p.assigneeId === id || p.acceptanceManagerId === id) || (row.delegations || []).some(h => h.managerId === id || h.workerId === id))),
    taskIds: id => [...todos.rows.values()].filter(row => row.ownerId === id || row.assigneeId === id || row.phases.some(p => p.assigneeId === id || p.acceptanceManagerId === id) || (row.delegations || []).some(h => h.managerId === id || h.workerId === id)).map(row => row.id),
  },
  committed: (id, epoch) => { if (runtime.providerOf(id) === "codex") controls.refreshed(id, epoch); runtime.forId(id).refreshed?.(id, epoch); delivery.retireUncertainBatches?.(id); predictions.cache.delete(id); broadcast("session.historyReset", { threadId: id, historyEpoch: epoch }); stream.changed(id); },
  changed: (id, operation) => { runtime.checkDrains(); broadcast("session.refresh", { threadId: id, operation }); changed(); setImmediate(() => delivery.notify(id)); },
});
maintenanceRefresh = new CodexMaintenanceRefresh({ refresh, account, schedules, delivery });
guidedRefresh = new OfficeGuidedRefresh({ maintenance: maintenanceRefresh });
controls.options.maintenanceHeld = id => reservation.held || maintenanceRefresh.held(id);
bufferRefresh = new CodexBufferRefresh({ refresh, journal: userSends, delivery,
  validate: validateBufferInputs, settle: async () => {},
});
delivery.onPending = id => bufferRefresh.captureInbox(id);
delivery.continuationSource = id => bufferRefresh.active.get(id)?.deliveryUID;
controls.options.queueUserInput = (...args) => bufferRefresh.queueUser(...args);
controls.options.heldInputAllowed = (id, requestId) => {
  const fence = bufferRefresh.active.get(id);
  return Boolean(fence?.committed && fence.dispatchRequestId === requestId && !userSends.unavailable
    && userSends.pending(id).every(input => input.queuedFor === fence.id && !userSends.needsReview(input)));
};
store.refreshFence = id => refresh.held(id);
store.refreshDispatchAllowed = (id, requestId) => (bufferRefresh.held(id) || maintenanceRefresh.held(id)) && refresh.sendAllowed(id, requestId);
controls.options.refreshBlocked = (id, requestId) => refresh.sendAllowed(id, requestId) ? false : refresh.held(id)
  ? "Session refresh is preparing. Nothing was sent; keep your draft." : "The exact next-topic message is reserved. Check refresh status or use Stop before sending another message.";
controls.options.assertRefreshAvailable = id => refresh.assertAvailable(id);
controls.options.cancelRefresh = id => refresh.cancel(id);
controls.options.refreshSettled = (id, requestId) => refresh.settleTrigger(id, requestId);
// Agent messages retain the current conversation. Refresh is an explicit control.
delivery.dispatchReady = (id, source) => {
  const provider = runtime.inputProvider(id);
  if (!runtime.readyForInput(id, provider) || runtime.editing.has(id)) return false;
  if (provider !== runtime.providerOf(id)) return !delivery.hasNativeInput(id) && !runtime.busy(runtime.forId(id), id);
  if (!runtime.capabilities(id).queueWhenIdle) return true;
  const state = runtime.state(id);
  const steer = company.shouldSteerDelivery(source?.sender, id);
  // ACP can hold prior prompt receipts until the turn ends. Only queued input
  // needs an idle session with no other delivery in flight.
  return !state.retrying && !state.waitingForInput && (steer || (!state.busy && !delivery.isSending(id)));
};
delivery.dispatchAllowed = (id, originalId) => runtime.capabilities(id, runtime.inputProvider(id)).queue && !runtime.state(id).stopped &&
  (bufferRefresh.active.get(id)?.deliveryUID ? originalId === bufferRefresh.active.get(id).deliveryUID : !refresh.held(id)) &&
  (!store.get(id).refreshNextRequest || store.get(id).refreshNextRequest.id === originalId && !store.get(id).refreshNextRequest.dispatchRequestId);
const taskHandoffRefresh = createTaskHandoffRefresh({
  store, todos, refresh, delivery,
  waiting: (id, source, result) => delivery.recordWait(id, [source], "task-admission", result.reasons?.length ? result.reasons : [result.reason || result.status]),
});
idlePreclean = createIdlePreclean({ store, todos, refresh, delivery, runtime, stopping: () => stopping });
stallGuard = createHandoffStallGuard({ store, todos, delivery, runtime, controls, schedules, stopping: () => stopping });
delivery.beforeSubmit = (id, source, current) => taskHandoffRefresh.delivery(id, source, source.message, current);
delivery.claimRefreshTrigger = (id, originalId, dispatchId) => refresh.claimTrigger(id, originalId, dispatchId);
delivery.settleRefreshTrigger = (id, requestId) => refresh.settleTrigger(id, requestId);

const userSessionSend = createUserSessionSend({ store, runtime, refresh, automaticRefresh: async () => ({ status: "skipped", reason: "Use the explicit normal-turn refresh-from decision" }), userUsage, buffer: bufferRefresh });

const refreshMethods = new Set([
  "session.refresh.maintenance", "session.refresh.guided", "session.refresh.status", "session.refresh.checkpoint", "session.refresh",
]);
const nativeConversationMethods = new Set([
  "session.refresh.from",
  "session.fork",
  "session.sends.list", "session.sends.read", "session.sends.reconcile", "session.sends.resend", "session.sends.dismiss", "session.sends.discard",
  "session.edit.prepare", "session.edit.commit", "session.composer.options", "session.compact", "session.mcp",
  "session.workspace.list", "session.workspace.read", "session.prediction",
]);
const claudeMethods = new Set(["session.fork","session.composer.options","session.compact","session.mcp"]);
function claudeTools(id) {
  if(runtime.providerOf(id)!=="deepseek")return null;
  if(!runtime.ready("deepseek"))throw unavailable("Claude Code");
  return runtime.selected(id);
}
function blockedNativeMethod(id,method) {
  if(!nativeConversationMethods.has(method))return false;
  if (method === "session.composer.options" && (runtime.inputProvider(id) !== runtime.providerOf(id) ||
      !runtime.ready(runtime.providerOf(id)))) return true;
  if(claudeMethods.has(method) && claudeTools(id))return false;
  return runtime.capabilities(id).nativeConversationTools===false;
}
async function updateSessionSettings(p, bulkGuard) {
  const { target, guard: check } = settingsRoute(p, true);
  const guard = () => { check(); bulkGuard?.(); };
  guard();
  if (!target.adapter.settingsUpdate) throw unavailable("These settings");
  const isBound = runtime.providerOf(p.threadId) === target.provider;
  if (voice.active?.threadId === p.threadId) throw new Error("End the voice call before changing settings");
  try {
    const result = await runtime.updateSettings(p, target, guard);
    if (delivery.pending(p.threadId).length) setImmediate(() => delivery.notify(p.threadId));
    stream.changed(p.threadId);
    return { ...result, ...sessionRoute(p.threadId) };
  }
  finally {
    if (!bulkGuard && isBound && runtime.providerOf(p.threadId) === target.provider && target.provider === "codex" &&
        store.get(p.threadId).settings?.accessMode === ":read-only") await terminal.stopSession(p.threadId);
  }
}

const bulkSwitch = require("./office-bulk-backend").bulkBackend({
  runtime, store, controls, voice, delivery, update: updateSessionSettings,
  choices: p => methods["session.settings.choices"](p),
});

const methods = {
  "session.refresh.maintenance": p => maintenanceRefresh.request(p),
  "session.refresh.guided": p => guidedRefresh.request({ ...p, threadId: p.threadId || p.actorId }),
  "session.refresh.from": p => bufferRefresh.request({ ...p, threadId: p.threadId || p.actorId }),
  "session.refresh.status": p => refresh.status(p.threadId || p.actorId, p.requestId),
  "session.refresh.checkpoint": p => refresh.checkpoint({ ...p, threadId: p.threadId || p.actorId }),
  "session.refresh": p => { if (p.mode && p.mode !== "manual") throw new Error("Automatic refresh is bound internally to one actual send request"); return refresh.refresh({ ...p, mode: "manual", threadId: p.threadId || p.actorId }); },
  "todo.organization": p => company.context(p.actorId, p),
  "todo.department_assets": p => company.departmentAssets(p),
  "library.access": (p, ws) => {
    if (!ws.localAgent) throw new Error("Use the Office agent Library tool.");
    return libraryAccess(p, id => store.get(id), token, process.env.CLAW3D_STUDIO_PORT || 3033);
  },
  "todo.company_tools": p => company.companyTools(p),
  "todo.recruit": p => company.recruit(p),
  "todo.rename": async p => {
    const result = await company.rename(p);
    stream.changed(result.agentId);
    return result;
  },
  "todo.set_title": async p => {
    const result = await company.setTitle(p, (key, id, position) => persistOrganizationPosition(key, id, position, {
      saveError: "Could not save the position title",
      confirmError: "Position title was not confirmed",
    }));
    organizationChanged();
    return result;
  },
  "todo.delegate": async p => {
    const result = await delegation.delegate(p);
    if (p.assigneeId) idlePreclean?.cancel(p.assigneeId);
    return result;
  },
  "todo.submit": async p => {
    const result = await delegation.submit(p);
    const raw = todos.rows.get(p.id);
    const entry = raw ? activeDelegation(raw, isPhaseTask(raw) ? p.phaseId : undefined) : null;
    const workerId = entry?.workerId || p.actorId;
    if (workerId) {
      idlePreclean?.onSubmit(workerId, { taskId: p.id, phaseId: p.phaseId });
      stallGuard?.onHandoffResolved(workerId);
    }
    return result;
  },
  "todo.review": async p => {
    const before = todos.rows.get(p.id);
    const beforeEntry = before ? activeDelegation(before, isPhaseTask(before) ? p.phaseId : undefined) : null;
    const result = await delegation.review(p);
    const workerId = beforeEntry?.workerId;
    if (workerId) {
      stallGuard?.onHandoffResolved(workerId);
      if (p.accept === true) void idlePreclean?.onClosed(workerId, { reason: "accepted", taskId: p.id, phaseId: p.phaseId });
      else if (p.accept === false) idlePreclean?.cancel(workerId);
    }
    return result;
  },
  "todo.recall": async p => {
    const before = todos.rows.get(p.id);
    const beforeEntry = before ? activeDelegation(before, isPhaseTask(before) ? p.phaseId : undefined) : null;
    const result = await delegation.recall(p);
    const workerId = beforeEntry?.workerId;
    if (workerId) {
      stallGuard?.onHandoffResolved(workerId);
      void idlePreclean?.onClosed(workerId, { reason: "recalled", taskId: p.id, phaseId: p.phaseId });
    }
    return result;
  },
  "todo.list": p => todos.list(p),
  "todo.get": p => todos.get(p),
  "todo.create": p => {
    const result = todos.create(p), turnId = p.actorId && runtime.state(p.actorId).activeTurnId;
    if (turnId) {
      const first = p.startFirst === true ? result.todo.phases[0] : null;
      if (first?.status === "running" && first.activity?.agentId === p.actorId) {
        const context = todos.context(p.actorId);
        if (context.todoId === result.todo.id && context.runningPhaseId === first.id) {
          todos.recordTurn({ ...context, taskId: result.todo.id, phaseId: first.id, turnId });
        }
      }
      replyContext.bindTask(p.actorId, result.todo, turnId, first?.id);
    }
    return result;
  },
  ...Object.fromEntries(["edit", "start", "pause", "complete", "reopen", "archive", "restore"].map(action => [`todo.${action}`, p => {
    const beforeTask = todos.rows.get(p.id);
    const beforePhase = p.phaseId ? beforeTask?.phases?.find(ph => ph.id === p.phaseId) : null;
    const result = todos.change(p, action);
    if (action === "start") {
      idlePreclean?.cancel(p.actorId || beforePhase?.assigneeId || beforeTask?.assigneeId);
    } else if (action === "pause") {
      const workerId = beforePhase?.assigneeId || (!isPhaseTask(result.todo) ? beforeTask?.assigneeId : null) || p.actorId;
      if (workerId) stallGuard?.onHandoffResolved(workerId);
    } else if (action === "complete") {
      const workerId = beforePhase?.assigneeId || (!isPhaseTask(result.todo) ? beforeTask?.assigneeId : null) || p.actorId;
      if (workerId) {
        stallGuard?.onHandoffResolved(workerId);
        void idlePreclean?.onClosed(workerId, { reason: "completed", taskId: p.id, phaseId: p.phaseId });
      }
    } else if (action === "archive") {
      for (const entry of beforeTask?.delegations || []) {
        if (entry?.workerId) stallGuard?.onHandoffResolved(entry.workerId);
      }
      if (p.actorId) stallGuard?.onHandoffResolved(p.actorId);
    }
    if (p.actorId && result.todo.status === "running" && !(action === "edit" && isTaskMetadataEdit(p)) && (action === "start" || !isPhaseTask(result.todo))) {
      const context = todos.context(p.actorId), turnId = runtime.state(p.actorId).activeTurnId;
      if (context.todoId === result.todo.id && (!isPhaseTask(result.todo) || context.runningPhaseId === p.phaseId) && turnId) {
        todos.recordTurn({ agentId: p.actorId, taskId: result.todo.id, phaseId: isPhaseTask(result.todo) ? p.phaseId : undefined, ...context, activityRole: context.activityRole, turnId });
        if (action === "start") replyContext.bindTask(p.actorId, result.todo, turnId, isPhaseTask(result.todo) ? p.phaseId : undefined);
      }
    }
    return result;
  }])),
  "todo.run": p => isPhaseTask(todos.raw(p.id)) ? delegation.run(p) : store.once(p, async () => {
    const row = todos.raw(p.id);
    if (row.revision !== p.revision) throw new Error("This to-do changed. Refresh it before starting");
    const recipient = handlingAgentId(row), entry = activeDelegation(row);
    if (!recipient) throw new Error("Assign an agent before starting work");
    store.get(recipient);
    if (entry?.delivery?.state === "pending") { await delegation.deliver(row.id); return { id: row.id, threadId: recipient }; }
    requireCapability(recipient, "send");
    await runtime.requireInputAccount(recipient);
    await runtime.synchronize(recipient);
    const state = runtime.state(recipient);
    if (state.busy || state.starting || state.stopped || store.pendingQuestions(recipient).length || state.waitingForInput) throw new Error("This agent is busy or waiting for input. Open its conversation first");
    if (todos.raw(p.id).revision !== p.revision) throw new Error("This to-do changed. Refresh it before starting");
    const delivery = activeDelegation(row)?.delivery;
    if (delivery?.recipientId === recipient) todos.delivery(row.id, delivery.requestId, "sending");
    todos.startForAgent(recipient, row.id, undefined, p.requestId, true);
    try {
      const result = await runtime.send(recipient, taskNotification(todos.raw(row.id), undefined, undefined, todos.actor(p)), p.requestId, [], { onlyIfIdle: true, replyContext: entry?.replyContext || taskReplyContext(row), usage: { senderId: todos.actor(p)?.source === "agent" ? todos.actor(p).id : null, purpose: "collaboration_mixed", trigger: "todoRun", originId: entry?.id || row.id } });
      if (result.status === "busy") throw new Error("Agent became busy; the task was not sent");
      delegation.settleDirectDispatch({ id: row.id, recipient, requestId: p.requestId,
        deliveryId: delivery?.recipientId === recipient ? delivery.requestId : null }, result);
      return { id: row.id, threadId: recipient };
    } catch (error) { if (delivery?.recipientId === recipient) todos.delivery(row.id, delivery.requestId, "uncertain", error.message); delegation.pauseAttempt(row.id, undefined, recipient, p.requestId, "failed to start"); throw error; }
  }),
  "office.account": async p => {
    if (!runtime.ready("codex")) return { loggedIn: false, requiresAuth: false, available: false };
    const scope = usageScope(p, "codex");
    const result = await account(p);
    scope.guard();
    return result;
  },
  "office.notify": p => notifications.notify(p),
  "office.notifications.settings": async (_p, ws) => notifications.settings(await browserIdentity(ws)),
  "office.notifications.subscribe": async (p, ws) => notifications.subscribe(await browserIdentity(ws), p.subscription),
  "office.notifications.unsubscribe": async (_p, ws) => notifications.unsubscribe(await browserIdentity(ws)),
  "office.notifications.detail": async (p, ws) => notifications.detail(await browserIdentity(ws), p.notificationId),
  "office.usage": p => withUsageTarget(p, null, ({ adapter, target }) => usageOverview(adapter, target.provider)),
  "office.usage.detail": p => withUsageTarget(p, "codex", ({ target, adapter, guard }) => {
    const { provider: _provider, targetRevision: _revision, ...query } = p;
    return tokenUsage.detail(query, { scope: target.revision, guard, native: adapter.native });
  }),
  "office.usage.management.observe": p => tokenUsage.management.fromMcp(p.events),
  "office.resetCredit.consume": p => withUsageTarget(p, "codex", async ({ adapter }) => {
    const result = await consumeOpenAiResetCredit(adapter.native, p);
    usageOverviewPending.delete(adapter);
    return result;
  }),
  "schedule.list": p => { scheduleInput(p, "read"); return { ...schedules.list(), sessions: store.list().map(({ id, name, project }) => ({ id, name, project })) }; },
  "schedule.create": p => store.once(p, () => ({ id: schedules.create(scheduleInput(p, "create")).task.id })),
  "schedule.update": p => store.once(p, () => ({ id: schedules.update(scheduleInput(p, "update")).task.id })),
  "schedule.delete": p => store.once(p, () => schedules.remove(scheduleInput(p, "delete"))),
  "schedule.run": p => store.once(p, () => schedules.runNow(scheduleInput(p, "run"))),
  "office.login": async p => {
    const { adapter, guard } = usageScope(p, "codex");
    const status = await account({ refresh: true });
    guard();
    if (status.loggedIn) return { loggedIn: true };
    if (login?.loginId) await adapter.native.call("account/login/cancel", { loginId: login.loginId });
    guard();
    const browser = process.env.CLAW3D_OFFICE_DESKTOP === "1" && p.flow !== "device";
    const result = await adapter.native.call("account/login/start", { type: browser ? "chatgpt" : "chatgptDeviceCode" }, 30000);
    guard();
    login = result;
    return result;
  },
  "office.backend.status": async () => { requireCodex(); await restoredSessionStates; return { version: native.identity?.version || null, source: native.identity?.source || "unknown", startedAt: native.identity?.startedAt || null, ready: native.ready, reservation: reservation.value ? { jobId: reservation.value.jobId, at: reservation.value.at } : null, blockers: reservation.blockers() }; },
  "office.backend.dismissUnconfirmedDeliveries": async (p, ws) => {
    if (!ws.localMaintenance) throw new Error("A direct local maintenance connection is required");
    await restoredSessionStates;
    return delivery.dismissUnconfirmed(p.batchIds);
  },
  "office.backend.reserve": p => { requireCodex(); return reserveBackend({ restored:restoredSessionStates,reservation,store,native },p); },
  "office.backend.verify": p => { requireCodex(); return verifyBackend({ restored:restoredSessionStates,reservation,controls,store,delivery },p); },
  "office.backend.release": p => {
    requireCodex();
    const released = reservation.release(p.jobId);
    for (const record of runtime.records.values()) {
      if (!record.closing) record.adapter?.recoverAll?.();
    }
    void delegation.flush().catch(error => console.warn("Backend release delivery recovery:", error.message));
    return released;
  },
  "office.runtime.status": () => runtimeStatus(runtime.status()),
  "office.runtime.select": p => runtimeStatus(runtime.select(p.provider)),
  "office.runtime.configure": p => runtimeStatus(runtime.configure(p)),
  "office.snapshot": async () => { await restoredSessionStates; const listed = agents(); return { defaultId: (listed.find(row => runtime.forId(row.id).ready()) || listed[0])?.id, mainKey: "main", agents: listed, projects: store.projects(), creationAvailable: runtime.providers().length > 0, runtimeProviders: runtime.providers() }; },
  "agents.list": async () => methods["office.snapshot"](),
  "project.create": p => store.createProject(p),
  "project.inspect": p => store.inspectProject(p.projectId),
  "project.update": async p => { const result = await store.updateProject(p); broadcast("project.updated", { projectId: result.project.id }); return result; },
  "project.folders.list": async p => {
    const directory = store.directory(p.path || os.homedir());
    const result = native?.ready ? await native.call("fs/readDirectory", { path: directory }) : {
      entries: (await fs.readdir(directory, { withFileTypes: true })).map(entry => ({ fileName: entry.name, isDirectory: entry.isDirectory() })),
    };
    return { directory, parent: path.dirname(directory) === directory ? null : path.dirname(directory),
      entries: result.entries.filter(e => e.isDirectory && typeof e.fileName === "string" && e.fileName && !/[\/\\\0\r\n]/.test(e.fileName) && !e.fileName.startsWith(".")).map(e => e.fileName).sort().slice(0, 300) };
  },
  "session.create": createSession,
  "recruitment.list": () => store.recruitmentTemplates(),
  "recruitment.choices": p => { requireCodex(); return store.recruitmentChoices(p); },
  "recruitment.save": p => { requireCodex(); return store.saveRecruitmentTemplate(p); },
  "recruitment.delete": p => { requireCodex(); return store.deleteRecruitmentTemplate(p); },
  "recruitment.default": p => { requireCodex(); return store.setRecruitmentDefault(p); },
  "session.fork": p => {
    const adapter=claudeTools(p.threadId);
    if(!adapter)return store.forkSession(p);
    const guard=()=>{if(claudeTools(p.threadId)!==adapter)throw unavailable("Claude backend changed"); refresh.assertAvailable(p.threadId);};
    return store.mutation(p.threadId,()=>store.once(p,()=>adapter.fork(p,guard)));
  },
  "session.new": p => { const row = store.get(p.threadId); return createSession({ name: p.name || "New chat", projectId: row.projectId, workspace: row.workspace, runtimeProvider: p.runtimeProvider, requestId: p.requestId }); },
  "session.firefighter": async () => { const result = await store.firefighter(); runtime.selected(result.threadId); return result; },
  "session.rename": p => { runtime.selected(p.threadId); return store.renameSession(p); },
  "session.reassign": p => store.reassignSession(p),
  "session.archive": async p => {
    if (voice.active?.threadId === p.threadId) throw new Error("End the voice call before archiving");
    if (runtime.state(p.threadId).activeTurnId) throw new Error("Stop the active task before archiving");
    const row = store.get(p.threadId), adapter = runtime.selected(row.id);
    todos.assertCanArchiveAgent(p.threadId);
    const result = await store.archiveSession(p);
    schedules.pauseForSession(p.threadId);
    await terminal.stopSession(p.threadId);
    await adapter.closeSession?.(row);
    return result;
  },
  "config.get": async () => ({ exists: true, hash: "office-codex-1", config: { gateway: { reload: { mode: "hot" } }, agents: { list: agents() } } }),
  "sessions.list": async p => {
    const leadership = company.modelLeadershipIds();
    return { sessions: store.list().filter(row => !p.agentId || p.agentId === row.id).map(row => {
      const { model, effort } = { ...row, ...rosterModel(row, leadership) };
      return { key: key(row.id), displayName: row.name, updatedAt: row.updatedAt, model, thinkingLevel: effort };
    }) };
  },
  "sessions.preview": async p => ({ ts: Date.now(), previews: (p.keys || []).map(key => ({ key, status: "empty", items: [] })) }),
  "chat.history": async p => ({ sessionKey: p.sessionKey, ...await history(String(p.sessionKey).split(":")[1], p.cursor) }),
  "session.subagent.list": p => runtime.listSubagents(p),
  "session.subagent.history": p => runtime.subagentHistory(p),
  "session.history": p => { store.get(p.threadId); return runtime.history(p.threadId, p); },
  "session.search": p => { requireCodex(); return messageSearch.search(p); },
  "session.messageContext": readMessageContext,
  "session.inspect": async (p, ws) => { const row = store.get(p.threadId); const state = runtime.state(p.threadId); return { ...store.list().find(row => row.id === p.threadId), ...rosterModel(row, company.modelLeadershipIds()), retrying: Boolean(state.retrying), historyEpoch: state.historyEpoch, ...(Object.hasOwn(state, "turnStatus") ? { turnStatus: state.turnStatus } : {}), ...(Object.hasOwn(state, "completedResult") ? { completedResult: state.completedResult } : {}), ...runtime.sessionInfo(p.threadId), ...sessionRoute(p.threadId), terminalAvailable: Boolean(ws?.officeTerminalBrowser && terminal.available(row)), runtime: "office", readOnly: false, controlsAvailable: runtime.forId(p.threadId).ready() || runtime.ready(runtime.inputProvider(p.threadId)), ...(p.includeHistory === false ? {} : await history(p.threadId)) }; },
  "session.attach": async p => { store.get(p.threadId); await runtime.attach(p.threadId); return runtimeSnapshot(p.threadId); },
  "session.subscribe": (p, ws) => { store.get(p.threadId); return stream.subscribe(ws, p.threadId, p.subscriptionId); },
  "session.unsubscribe": (p, ws) => stream.unsubscribe(ws, p.subscriptionId),
  "session.inbox": p => { store.get(p.threadId); return delivery.incoming(p.threadId, p.cursor, p.known); },
  "session.inbox.dismiss": async p => {
    store.get(p.threadId);
    await restoredSessionStates;
    const batchIds = Array.isArray(p.batchIds) ? p.batchIds : (typeof p.batchId === "string" ? [p.batchId] : null);
    return delivery.dismissUnconfirmed(batchIds, { recipient: p.threadId });
  },
  "session.progress": p => { checkAddress(store, todos, runtime, p); return runtime.progress(p.actorId, p.threadId); },
  "session.delivery": p => { store.get(p.actorId); return { deliveries: delivery.status(p.actorId, p.threadId), inbox: delivery.summary(p.actorId), batches: delivery.receipts(p.actorId) }; },
  "session.sends.list": p => { store.get(p.threadId); return { threadId: p.threadId, ...userSends.list(p.threadId, p.cursor) }; },
  "session.sends.read": p => { store.get(p.threadId); return userSends.read(p.threadId, p.requestId); },
  "session.sends.reconcile": async p => { store.get(p.threadId); await controls.refreshTurn(p.threadId); return reconcileUserSends(p.threadId); },
  "session.sends.dismiss": p => { store.get(p.threadId); return userSends.dismiss(p.threadId, p.requestId); },
  "session.sends.discard": async p => {
    const { threadId, requestId } = p;
    store.get(threadId);
    if (p.confirmed !== true) throw unavailable("Discard without explicit confirmation");
    const row = userSends.get(threadId, requestId);
    if (row?.discardedAt || !userSends.canDiscard(row)) return userSends.discard(threadId, requestId);
    // Check the exact native binding without running the recovery reconciler
    // or mutating any other saved records.
    const owner = runtime.forId(threadId), binding = store.get(threadId).codexThreadId;
    if (!owner.ready() || !owner.native) throw unavailable("Discard while the conversation backend is offline");
    const latest = binding ? (await owner.native.call("thread/turns/list", { threadId: binding, limit: 1,
      itemsView: "notLoaded", sortDirection: "desc" })).data[0] : null;
    const state = controls.state(threadId);
    if (!owner.ready() || owner !== runtime.forId(threadId) || binding !== store.get(threadId).codexThreadId ||
        latest && !["completed", "failed", "interrupted"].includes(latest.status) ||
        state.activeTurnId || state.pendingSends || state.startDispatch ||
        store.starting.has(threadId) || refresh.held(threadId) ||
        [...controls.userSending.values()].some(send => send.threadId === threadId))
      throw unavailable("Discard until the conversation is idle");
    return userSends.discard(threadId, requestId);
  },
  "session.sends.resend": p => resendUserInput({ store, userSends, controls, native, account, reconcileUserSends }, p),
  "session.send": async p => {
    if (Object.hasOwn(p, "actorId")) checkAddress(store, todos, runtime, p);
    idlePreclean?.cancel(p.threadId);
    if (Object.hasOwn(p, "actorId")) {
      requireCapability(p.threadId, "queue");
      const message = directMessage(store, p), sender = store.get(p.actorId);
      if (p.actorId === p.threadId) throw new Error("Continue your current work directly; do not send yourself another model message");
      if (p.attachments?.length || p.references?.length) throw new Error("Agent delivery accepts message text only");
      const scope = todos.context(sender.id);
      const senderTurn = runtime.state(sender.id).activeTurnId;
      const source = replyContext.current(sender.id) || (senderTurn && replyContext.forTask(sender.id, senderTurn));
      const context = { ...(source || {}), ...(scope.todoId ? {
        origin: { taskId: scope.todoId, phaseId: scope.runningPhaseId, handoffId: scope.handoffId, role: scope.activityRole },
      } : {}) };
      // A new contribution carries its own Q/origin, not a recursively copied
      // inbox of earlier correspondents.
      delete context.deliveries;
      return delivery.enqueue({ ...p, recipient: p.threadId, message,
        originalMessage: p.message, sender: { source: "agent", id: sender.id, name: sender.name }, context });
    }
    if (store.get(p.threadId).runtimeHandoff)
      throw new Error("The previous backend handoff is unconfirmed. It was not resent.");
    const route = sessionRoute(p.threadId);
    runtime.assertAccess(p.threadId, route.settingsTarget.provider);
    const referencesAllowed = route.runtimeProvider === "codex" && route.settingsTarget.provider === "codex";
    if (!route.capabilities.send || p.references?.length && !referencesAllowed || p.attachments?.length && !route.features.attachments)
      throw Object.assign(unavailable("This input or its attachments"), { nativeDispatchPrevented: true });
    return userSessionSend(p, directMessage(store, p));
  },
  "session.escalate": async p => {
    const input = validateEscalationInput(p);
    let task = null;
    if (input.taskId) {
      try { task = todos.raw(input.taskId); } catch { task = null; }
    }
    const allowedTaskManagerIds = [];
    if (task) {
      const ownerId = taskOwnerId(task);
      if (ownerId) allowedTaskManagerIds.push(ownerId);
      if (task.ownerId) allowedTaskManagerIds.push(task.ownerId);
      if (task.acceptanceManagerId) allowedTaskManagerIds.push(task.acceptanceManagerId);
      if (input.phaseId && Array.isArray(task.phases)) {
        const phase = task.phases.find(ph => ph.id === input.phaseId);
        if (phase?.acceptanceManagerId) allowedTaskManagerIds.push(phase.acceptanceManagerId);
      }
    }
    const { sender, recipient } = resolveEscalationManager(store, company, p.actorId, input.managerId, { allowedTaskManagerIds });
    if (recipient.id === sender.id) throw escalationError("OFFICE_ESCALATION_NOT_DIRECT_MANAGER", "Cannot escalate to yourself.");
    requireCapability(recipient.id, "queue");
    let senderDepartment;
    if (sender.projectId) {
      try { senderDepartment = store.project(sender.projectId)?.name; } catch { senderDepartment = undefined; }
    }
    const message = formatEscalationMessage({
      sender: { source: "agent", id: sender.id, name: sender.name },
      senderDepartment,
      reason: input.reason,
      summary: input.summary,
      details: input.details,
      task,
      phaseId: input.phaseId,
    });
    idlePreclean?.cancel(recipient.id);
    const scope = todos.context(sender.id);
    const senderTurn = runtime.state(sender.id).activeTurnId;
    const source = replyContext.current(sender.id) || (senderTurn && replyContext.forTask(sender.id, senderTurn));
    const context = {
      ...(source || {}),
      ...(scope.todoId ? {
        origin: { taskId: scope.todoId, phaseId: scope.runningPhaseId, handoffId: scope.handoffId, role: scope.activityRole },
      } : {}),
      escalation: {
        reason: input.reason,
        summary: input.summary,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.phaseId ? { phaseId: input.phaseId } : {}),
        managerId: recipient.id,
      },
    };
    delete context.deliveries;
    const originalMessage = JSON.stringify({
      escalation: true,
      reason: input.reason,
      summary: input.summary,
      details: input.details,
      taskId: input.taskId || null,
      phaseId: input.phaseId || null,
      managerId: recipient.id,
    });
    const isNewEscalation = !(delivery.data?.messages?.[p.requestId] || delivery.archive?.get?.("message", p.requestId));
    const receipt = delivery.enqueue({
      requestId: p.requestId,
      urgency: p.urgency,
      urgentReason: p.urgentReason,
      recipient: recipient.id,
      message,
      originalMessage,
      sender: { source: "agent", id: sender.id, name: sender.name },
      context,
    });
    stallGuard?.onHandoffResolved(sender.id);
    if (isNewEscalation && task) {
      try {
        todos.event(
          task,
          `Escalated (${input.reason}) to ${recipient.name}: ${input.summary}`,
          { source: "agent", id: sender.id, name: sender.name },
          {
            escalation: {
              reason: input.reason,
              summary: input.summary,
              managerId: recipient.id,
              managerName: recipient.name,
              ...(input.phaseId ? { phaseId: input.phaseId } : {}),
            },
          },
        );
        todos.save(task);
        todos.changed(task.id);
      } catch {
        // Task event logging is best-effort after durable delivery enqueue.
      }
      try {
        const activeEntry = activeDelegation(task, input.phaseId);
        const coordId = activeEntry?.state === "working" ? activeEntry.managerId : null;
        if (coordId && coordId !== sender.id && coordId !== recipient.id) {
          const coordPerson = company.organization().find(person => person.id === coordId);
          if (coordPerson && isCoordinator(coordPerson)) {
            const coordRow = store.get(coordId);
            if (coordRow && !coordRow.archived && runtime.capabilities(coordId).queue) {
              const rawFyiId = `${p.requestId}:coord-fyi`;
              const fyiRequestId = rawFyiId.length <= 100
                ? rawFyiId
                : `coord-fyi-${crypto.createHash("sha256").update(rawFyiId).digest("hex").slice(0, 48)}`;
              const taskRef = `[${[task.code, task.title].filter(Boolean).join(" · ") || task.id}](task://${task.id})${input.phaseId ? ` (phase: ${input.phaseId})` : ""}`;
              const fyiMessage = `**[Escalation FYI · ${input.reason}] From agent: ${sender.name}${senderDepartment ? ` (${senderDepartment})` : ""}**\n\n${taskRef}\n\nEscalated to ${recipient.name}: ${input.summary}`;
              delivery.enqueue({
                requestId: fyiRequestId,
                recipient: coordId,
                message: fyiMessage,
                originalMessage: fyiMessage,
                sender: { source: "agent", id: sender.id, name: sender.name },
                context: {
                  escalationFyi: {
                    reason: input.reason,
                    summary: input.summary,
                    taskId: task.id,
                    ...(input.phaseId ? { phaseId: input.phaseId } : {}),
                    managerId: recipient.id,
                  },
                },
              });
            }
          }
        }
      } catch {
        // Coordinator FYI is best-effort.
      }
    }
    return {
      ...receipt,
      recipientId: recipient.id,
      recipientName: recipient.name,
      reason: input.reason,
      escalation: true,
    };
  },
  "session.edit.prepare": p => { store.get(p.threadId); return controls.prepareEdit(p.threadId); },
  "session.edit.commit": async p => {
    store.get(p.threadId);
    if (!(await account()).loggedIn) throw new Error("Sign in to Codex for Office before sending");
    return store.once(p, () => controls.commitEdit(p.threadId, p));
  },
  "session.composer.options": p => claudeTools(p.threadId)?.commands(p) ?? composer.options(p.threadId, p.kind, p.query),
  "session.compact": p => { store.get(p.threadId); if (voice.active?.threadId === p.threadId) throw new Error("End the voice call before compacting"); return store.once(p, () => claudeTools(p.threadId)?.compact(p.threadId,p.requestId) ?? controls.compact(p.threadId)); },
  "session.mcp": async p => { store.get(p.threadId); const claude=claudeTools(p.threadId); if(claude)return claude.mcpStatus(p.threadId); const result = await native.call("mcpServerStatus/list", { limit: 50 }); return { servers: result.data.map(server => ({ name: server.name, status: server.runtimeStatus || server.authStatus, tools: Object.keys(server.tools || {}).length })) }; },
  "session.continue": async p => { store.get(p.threadId); requireCapability(p.threadId, "send"); await runtime.requireInputAccount(p.threadId); const pending = store.pendingQuestions(p.threadId).map(q => q.requestId); const result = await runtime.send(p.threadId, "Continue where you left off.", p.requestId, [], { resumeInterrupted: true }); store.clearQuestions(p.threadId, pending); return result; },
  "session.stop": async p => { store.get(p.threadId); requireCapability(p.threadId, "stop"); idlePreclean?.cancel(p.threadId); refresh.cancel(p.threadId); try { return await runtime.stop(p.threadId, p.turnId); } finally { const row = todos.bound(p.threadId); if (row) broadcast("todos.updated", { id: row.id }); } },
  "office.modelDefaults.get": p => modelDefaults(p.provider, undefined, p.targetRevision),
  "office.modelDefaults.update": p => {
    if (runtime.enabled.size > 1 && !p.targetRevision) throw unavailable("Settings without a backend revision");
    return modelDefaults(p.provider, p);
  },
  "office.codexDefaults.get": p => modelDefaults("codex", undefined, p.targetRevision),
  "office.codexDefaults.update": p => methods["office.modelDefaults.update"]({ ...p, provider: "codex" }),
  "session.settings.choices": async p => {
    const { target, guard } = settingsRoute(p);
    if (!target.ready || !target.adapter.settingsChoices) return { provider: target.provider, ready: false };
    guard();
    const settings = await target.adapter.settingsChoices(p.threadId, runtime.providerOf(p.threadId) === target.provider);
    guard();
    return { ...settings, provider: target.provider, ready: true };
  },
  "session.settings.update": p => updateSessionSettings(p),
  "office.runtime.previewSwitch": bulkSwitch.preview,
  "office.runtime.switchAgent": bulkSwitch.apply,
  "session.voice.options": () => { requireCodex(); return voice.choices(); },
  "session.voice.previews": p => { requireCodex(); return voicePreviews.read(p); },
  "session.voice.start": async (p, ws) => { store.get(p.threadId); if (!(await account()).loggedIn) throw new Error("Sign in to Codex for Office before calling"); if (controls.state(p.threadId).editUncertain && !await controls.reconcileEdit(p.threadId)) throw new Error("A previous rewind is still unconfirmed. Wait before calling."); if (controls.state(p.threadId).editCommit) throw new Error("Wait for the edit to finish before calling"); const brief = p.notificationId === undefined ? undefined : notifications.detail(await browserIdentity(ws), p.notificationId);
    if (brief && brief.headId !== p.threadId) throw new Error("Open the Head associated with this reminder");
    if (!sessionRoute(p.threadId).features.voice || runtime.editing.has(p.threadId)) throw unavailable("Voice");
    return voice.start(ws, p.threadId, p.sdp, p.voiceId, p.voice, brief); },
  "session.voice.stop": async (p, ws) => { store.get(p.threadId); try { return await voice.stop(ws, p.threadId, p.voiceId); } finally { runtime.checkDrains(); } },
  "session.question.reply": async p => {
    store.get(p.threadId);
    const request = store.pendingQuestions(p.threadId).find(q => q.requestId === p.promptId);
    if (!request) { requireCapability(p.threadId, "approvals"); const result = await runtime.replyQuestions(p.threadId, p.promptId, p.answers); changed(); if (runtime.capabilities(p.threadId).queueWhenIdle) setImmediate(() => delivery.notify(p.threadId)); return result; }
    if (!(await account()).loggedIn) throw new Error("Sign in to Codex for Office before answering");
    const result = await controls.send(p.threadId, questionReplyMessage(request, p.answers), p.requestId, [], { usage: { purpose: "chat_work", trigger: "questionReply" } });
    store.clearQuestions(p.threadId, [request.requestId]); return result;
  },
  "session.approval.reply": async p => { store.get(p.threadId); requireCapability(p.threadId, "approvals"); const result = await runtime.replyApproval(p.threadId, p.requestId, p.decision); changed(); if (runtime.capabilities(p.threadId).queueWhenIdle) setImmediate(() => delivery.notify(p.threadId)); return result; },
  "session.workspace.list": p => workspace.files(store.get(p.threadId), p.path, p.root),
  "session.workspace.read": p => workspace.file(store.get(p.threadId), p.path, p.root),
  "session.terminal.subscribe": (p, ws) => terminal.subscribe(ws, p.threadId),
  "session.terminal.unsubscribe": (p, ws) => { terminal.disconnected(ws, p.threadId); return {}; },
  "session.terminal.start": (p, ws) => terminal.start(ws, p.threadId, p.confirmLocalShell),
  "session.terminal.write": (p, ws) => terminal.write(ws, p.threadId, p.handle, p.dataBase64),
  "session.terminal.resize": (p, ws) => terminal.resize(ws, p.threadId, p.handle, p.cols, p.rows),
  "session.terminal.stop": (p, ws) => terminal.stop(ws, p.threadId, p.handle),
  "session.prediction": async (p, ws) => {
    store.get(p.threadId); if (!features.prediction) return null;
    if (typeof p.requestId !== "string" || p.requestId.length > 100) throw new Error("Invalid suggestion request");
    void predictions.suggest(p.threadId).then(prediction => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: "event", event: "session.prediction", payload: { threadId: p.threadId, requestId: p.requestId, prediction } })); }, () => {});
    return { pending: true };
  },
  "models.list": async () => ({ models: (await requireCodex().call("model/list", {})).data.map(m => ({ id: m.model, name: m.displayName, provider: "openai" })) }),
  "status": async () => ({ runtime: "Office", runtimeProviders: runtime.providers(), readOnly: false, features: activeFeatures(), sessions: { recent: store.list().map(r => ({ key: key(r.id), updatedAt: r.updatedAt })) } }),
  "agents.files.get": async () => ({ file: { missing: true } }),
  "exec.approvals.get": async () => ({ file: { agents: {} } }),
};
const voicePreviews = createOfficeVoicePreviews({ home: nativeHome,
  readVoices: async () => (await voice.choices()).voices,
  refreshAuth: () => native.call("account/read", { refreshToken: true }),
});
function activeFeatures(provider = runtime.backend) {
  if (provider === "deepseek") return { ...features, voice: false, composer: false, prediction: false, dictation: false, dictationHTTP: false };
  if (provider === "antigravity") {
    const googleStatus = googleDictate?.status() || { dictation: false, dictationReason: null, dictationRetryAt: null };
    return { ...features, voice: false, composer: false, prediction: false, dictationHTTP: true, ...googleStatus };
  }
  return { ...features, voice: true, composer: true };
}
codexDictate = createOfficeDictation({ token, onUsage: value => tokenUsage.recordDictation(value), findThread: id => store.get(id),
  dictationAllowed: id => runtime.inputProvider(id) === "codex" && runtime.ready("codex") && runtime.providerOf(id) === "codex" && runtime.capabilities(id).dictation !== false, home: nativeHome,
  refreshAuth: () => native.call("account/read", { refreshToken: true }),
  onStatus: status => {
    Object.assign(features, status);
    for (const state of controls.states.values()) state.version++;
    stream.refresh();
  },
});
googleDictate = createOfficeGoogleDictation({ token, directory, onUsage: value => tokenUsage.recordDictation(value), findThread: id => store.get(id),
  dictationAllowed: id => runtime.inputProvider(id) === "antigravity" && runtime.ready("antigravity") && runtime.providerOf(id) === "antigravity" && runtime.forId(id).ready(),
  onStatus: () => {
    runtime.records.get("antigravity")?.adapter?.refreshFeatures?.();
    stream.refresh();
  },
});
const ACTIVE_TOOL_SCOPE_ERROR_PREFIX = "This request is outside the active Office tool scope";
function assertActiveOfficeToolScope(actor, method, input = {}) {
  if (!actor) throw new Error(`${ACTIVE_TOOL_SCOPE_ERROR_PREFIX} (unknown session credential)`);
  if (!gatewayMethods.has(method)) throw new Error(`${ACTIVE_TOOL_SCOPE_ERROR_PREFIX} (unsupported tool method)`);
  if (input.actorId !== undefined && input.actorId !== actor) {
    const message = `${ACTIVE_TOOL_SCOPE_ERROR_PREFIX} (actorId mismatch: got "${input.actorId}", expected "${actor}")`;
    if (["session.send", "session.progress", "session.escalate"].includes(method)) {
      throw actorError(message);
    }
    throw new Error(message);
  }
  const state = runtime.state(actor);
  if (state.stopped) throw new Error(`${ACTIVE_TOOL_SCOPE_ERROR_PREFIX} (session is stopped)`);
  if (!state.activeTurnId) throw new Error(`${ACTIVE_TOOL_SCOPE_ERROR_PREFIX} (no active turn for this session)`);
}
const mcpHttpMeter = createMcpReporter(batch => Promise.resolve(tokenUsage.management.fromMcp(batch)));
const officeMcpHttp = createOfficeMcpHttpHandler({
  resolveActor: credential => mcpActors.get(credential)?.id,
  resolveCompany: actorId => { try { return company.context(actorId); } catch { return null; } },
  meter: mcpHttpMeter,
  backend: id => runtime.providerOf(id),
  dispatch: async (_actor, credential, method, rawParams) => {
    if (!Object.hasOwn(methods, method)) throw new Error("This feature is not available in Office");
    const actor = mcpActors.get(credential)?.id;
    const input = rawParams || {};
    const activeTurnId = actor ? runtime.state(actor).activeTurnId : null;
    try {
      assertActiveOfficeToolScope(actor, method, input);
      const params = { ...input, actorId: actor };
      const sessionId = params.threadId || params.actorId;
      if (sessionId && blockedNativeMethod(sessionId,method)) throw unavailable("This action");
      if (sessionId && refreshMethods.has(method) &&
        runtime.capabilities(sessionId).refresh !== true &&
        runtime.capabilities(sessionId).nativeConversationTools === false) throw unavailable("This action");
      if (method === "session.voice.start" && !sessionRoute(params.threadId).features.voice) throw unavailable("Voice");
      if (params.threadId && !(method === "session.send" && (params.actorId || bufferRefresh.held(params.threadId))) && ["session.send", "session.sends.resend", "session.edit.prepare", "session.edit.commit", "session.compact", "session.continue", "session.settings.update", "session.voice.start", "session.terminal.start", "session.rename", "session.reassign", "session.archive", "session.fork", "session.new"].includes(method)) refresh.assertAvailable(params.threadId);
      const result = await methods[method](params, { localAgent: true });
      if (rawParams?.threadId) stream.changed(rawParams.threadId);
      return result;
    } catch (error) {
      if (actor && activeTurnId) stallGuard?.recordMcpFailure(actor, activeTurnId, { method, message: error?.message });
      throw error;
    }
  },
});
const server = http.createServer((req, res) => {
  const pathname = req.url?.split("?")[0];
  if (pathname === "/mcp") return void officeMcpHttp(req, res);
  if (pathname?.startsWith("/.well-known/")) {
    res.writeHead(404, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Not Found" }));
  }
  if (req.method === "POST" && pathname === "/dictation") {
    const given = Buffer.from(req.headers.authorization || ""), expected = Buffer.from("Bearer " + token);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({ error: "Authentication required Recording kept." }));
    }
    let provider;
    try {
      const id = new URL(req.url, "http://localhost").searchParams.get("threadId");
      if (runtime.inputProvider(id) === runtime.providerOf(id)) provider = runtime.providerOf(id);
    } catch {
      res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({ error: "Session not found or archived. Recording kept." }));
    }
    if (!provider || !runtime.ready(provider)) {
      res.writeHead(409, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({ error: "Dictation is unavailable for this conversation. Recording kept." }));
    }
    const handler = provider === "antigravity" ? googleDictate : provider === "codex" ? codexDictate : null;
    if (handler) return void handler(req, res);
    res.writeHead(409, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ error: "Dictation is unavailable for this Office backend. Recording kept." }));
  }
  const { rules, defaults, warnings, skillRoots } = native?.profile || { rules: [], defaults: [], warnings: [], skillRoots: [] };
  res.writeHead(runtime.providers().length ? 200 : 503, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: runtime.providers().length > 0, backendVersion: native?.identity?.version || null, backendReservation: reservation.value?.jobId || null, runtime: "Office", runtimeProviders: runtime.providers(), agents: store.list().length, readOnly: false, features: activeFeatures(), configuration: { rules, defaults, extraSkillRoots: skillRoots.length, warnings } }));
});
const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });
wss.on("connection", (ws, req) => {
  ws.pushIdentity = req.headers[PUSH_IDENTITY_HEADER];
  ws.localAgent = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress) && !req.headers.origin;
  ws.localMaintenance = ws.localAgent && req.headers["x-office-local-maintenance"] === "1";
  let connected = false;
  const send = frame => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame)); };
  send({ type: "event", event: "connect.challenge", payload: { nonce: crypto.randomUUID() } });
  ws.on("message", async raw => {
    let frame; try { frame = JSON.parse(String(raw)); } catch { return ws.close(1003, "Invalid JSON"); }
    if (frame.type !== "req" || typeof frame.id !== "string") return;
    try {
      let result;
      if (frame.method === "connect") {
        if (connected) throw new Error("Already connected");
        const supplied = frame.params?.auth?.token || "";
        const given = Buffer.from(supplied), expected = Buffer.from(token);
        const operator = given.length === expected.length && crypto.timingSafeEqual(given, expected);
        const codexTool = Buffer.from(codexToolToken);
        ws.officeCodexTool = ws.localAgent && given.length === codexTool.length && crypto.timingSafeEqual(given, codexTool);
        if (!operator && ws.localAgent && mcpActors.has(supplied)) ws.officeTaskCredential = supplied;
        if (!operator && !ws.officeTaskCredential && !ws.officeCodexTool) throw new Error("Invalid gateway token");
        ws.officeTerminalBrowser = operator && isTerminalBrowser(req.headers[TERMINAL_BROWSER_HEADER], token);

        connected = true; if (operator) clients.add(ws);
        result = { type: "hello-ok", protocol: 3, adapterType: "openclaw", server: { version: "office-codex-1", connId: crypto.randomUUID() }, features: { methods: Object.keys(methods).filter(method => !method.startsWith("session.terminal.") || ws.officeTerminalBrowser), events: ["office.runtime.changed", "office.delivery", "session.subagent.status", "session.subagent.activity", "tick", "session.stream", "session.historyReset", "session.refresh", "session.terminal", "session.voice", "roster.updated", "project.updated", "office.account", "session.prediction", "schedules.updated", "todos.updated"] }, snapshot: { health: { agents: agents().map(r => ({ agentId: r.id, name: r.name })), defaultAgentId: store.list()[0]?.id }, sessionDefaults: { mainKey: "main" } }, auth: { role: "operator", scopes: ["operator.read", "operator.write", "operator.approvals"] }, policy: { maxPayload: 262144, maxBufferedBytes: 1048576, tickIntervalMs: 30000, requestTimeoutMs: 20000 } };
      } else {
        if (!connected) throw new Error("Connect first");
        if (!Object.hasOwn(methods, frame.method)) throw new Error("This feature is not available in Office");
        if (frame.method.startsWith("session.terminal.") && !ws.officeTerminalBrowser) throw new Error("Mac terminal requires an authenticated Office browser");
        if (ws.officeCodexTool && !gatewayMethods.has(frame.method)) throw new Error("This request is outside the Office tool scope");
        let params = frame.params || {};
        if (ws.officeTaskCredential) {
          const actor = mcpActors.get(ws.officeTaskCredential)?.id;
          assertActiveOfficeToolScope(actor, frame.method, params);
          params = { ...params, actorId: actor };
        }
        const sessionId = params.threadId || params.actorId;
        if (sessionId && blockedNativeMethod(sessionId,frame.method)) throw unavailable("This action");
        if (sessionId && refreshMethods.has(frame.method) &&
          runtime.capabilities(sessionId).refresh !== true &&
          runtime.capabilities(sessionId).nativeConversationTools === false) throw unavailable("This action");
        if (frame.method === "session.voice.start" && !sessionRoute(params.threadId).features.voice) throw unavailable("Voice");
        if (params.threadId && !(frame.method === "session.send" && (params.actorId || bufferRefresh.held(params.threadId))) && ["session.send", "session.sends.resend", "session.edit.prepare", "session.edit.commit", "session.compact", "session.continue", "session.settings.update", "session.voice.start", "session.terminal.start", "session.rename", "session.reassign", "session.archive", "session.fork", "session.new"].includes(frame.method)) refresh.assertAvailable(params.threadId);
        result = await methods[frame.method](params, ws);
        if (frame.params?.threadId) stream.changed(frame.params.threadId);
      }
      send({ type: "res", id: frame.id, ok: true, payload: result });
    } catch (error) {
      if (ws.officeTaskCredential) {
        const actor = mcpActors.get(ws.officeTaskCredential)?.id;
        const activeTurnId = actor ? runtime.state(actor).activeTurnId : null;
        if (actor && activeTurnId) stallGuard?.recordMcpFailure(actor, activeTurnId, { method: frame.method, message: error?.message });
      } else if (ws.officeCodexTool) {
        const actor = typeof frame.params?.actorId === "string" ? frame.params.actorId : null;
        const activeTurnId = actor && store.data.sessions.some(row => row.id === actor) ? runtime.state(actor).activeTurnId : null;
        if (actor && activeTurnId) stallGuard?.recordMcpFailure(actor, activeTurnId, { method: frame.method, message: error?.message });
      }
      // Only an explicit pre-dispatch refusal of a human send proves it was
      // not sent. Unknown replies and the durable saved-send path stay as-is.
      const unsent = frame.method === "session.send" && !Object.hasOwn(frame.params || {}, "actorId") &&
        error.nativeDispatchPrevented === true;
      const conflict = error.code === "TODO_REVISION_CONFLICT" && error.current;
      const code = conflict || error.code?.startsWith?.("OFFICE_ADDRESS_") || error.code?.startsWith?.("OFFICE_ESCALATION_") ? error.code : unsent ? "SESSION_SEND_NOT_DISPATCHED" :
        ["SESSION_REFRESHING", "SESSION_REFRESH_CANCELLED", "SESSION_REFRESH_INVALID", "SESSION_VERSION_CHANGED", "RUNTIME_FEATURE_UNAVAILABLE", "AI_USAGE_TARGET_CHANGED", "INVALID_PARAMS", "USER_SEND_CONFLICT", "USER_INPUT_UNCONFIRMED", "USER_SEND_NOT_SAVED"].includes(error.code) ? error.code : "UNAVAILABLE";
      send({ type: "res", id: frame.id, ok: false, error: { code, message: error.message, ...(conflict ? { current: conflict } : {}) } });
    }
  });
  ws.on("close", () => { clients.delete(ws); voice.disconnected(ws); stream.disconnected(ws); terminal.disconnected(ws); }); ws.on("error", () => { clients.delete(ws); voice.disconnected(ws); stream.disconnected(ws); terminal.disconnected(ws); });
});
const checkpoint = setInterval(() => { try { todos.checkpoint(); } catch (error) { console.error("Could not save task timer:", error.message); } }, 15000); checkpoint.unref();
const tick = setInterval(() => broadcast("tick", { ts: Date.now() }), 30000); tick.unref();
async function close(code = 0) {
  if (stopping) return; stopping = true; unwatchFile(company.file, organizationChanged); mcpActors.clear(); idlePreclean?.close(); stallGuard?.close(); taskHandoffRefresh?.close?.(); delivery?.close(); clearInterval(tick); clearInterval(checkpoint); todos?.close(); await notifications.close(); clearTimeout(rosterTimer); const dictationClosed = Promise.all([codexDictate?.close(), googleDictate?.close(), voicePreviews?.close(), mcpHttpMeter.flush().catch(() => {})]); schedules.close(); controls.close();
  for (const ws of wss.clients) { stream.disconnected(ws); ws.close(1001, "Office stopping"); }
  wss.close(); server.close(); await dictationClosed; await tokenUsage.close(); await terminal.close(); await runtime.close(); process.exitCode = code;
}
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => void close());
runtime.start().then(() => {
  restoredSessionStates = Promise.all([...runtime.records.values()].map(record => record.restoring))
    .then(() => (!runtime.enabled.has("codex") && !stopping ? reconcileColdCodexQueues(nativeHome, store) : false))
    .then(changed).catch(error => {
      console.warn("Could not restore Office runtime:", error.message);
    });
  server.listen(listenPort, "127.0.0.1", () => {
    boundPort = server.address()?.port || listenPort;
    schedules.start();
    void restoredSessionStates.then(() => { if (!stopping && !reservation.held) return delegation.flush(); }).catch(error => console.warn("Office Inbox restore:", error.message));
    if (native?.profile) console.log(`[office-codex] Configuration discovered: ${native.profile.rules.filter(r => r.status === "shared").length} shared rule files, ${native.profile.defaults.length} inherited defaults`);
    for (const warning of native?.profile.warnings || []) console.warn(`[office-codex] ${warning}`);
    console.log(`[office] ${runtime.providers().map(p => p.id).join(", ") || "no"} runtime ready`);
  });
}).catch(error => { console.error(error.message); void close(1); });
}

if (require.main === module) startOfficeGateway();
module.exports = { startOfficeGateway, deriveSessionMcpCredential, CODEX_SKILL_POINTER, nativeWorkerWorkflow, nativeWorkflow, buildCodexWorkflowForRole, codexManagerWorkflowDeltaForRole };
