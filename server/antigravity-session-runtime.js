"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { TextDecoder } = require("node:util");
const { resolveUpload, MAX_ATTACHMENTS } = require("./codex-session-uploads");
const { referenceForPath, describeSessionAssets } = require("./codex-session-assets");
const { AntigravityAcpClient, OFFICE_CLOSED_REQUEST } = require("./antigravity-acp-client");
const { readAntigravityQuota } = require("./antigravity-quota");
const { unavailable } = require("./office-session-runtime");
const { autoOfficePermission } = require("./office-tool-permissions");
const { workAction, currentWorkActivity } = require("./codex-work-activity");
const { conversation, conversations, version, versionChanged } = require("./codex-conversations");
const { diffContextSlices } = require("./codex-office-store");
const {
  DEFAULT_CONVERSATIONS_DIR,
  extractCanonicalFromText,
  classifyCanonicalError,
  readLatestAgyStepIndex,
  inspectAgyTurnOutcome,
  readAgyTranscriptSignature,
  findAgyTranscriptUserInputReceipt,
} = require("./antigravity-step-errors");
const {
  RETRY_DELAY_MS,
  MAX_AUTO_RETRIES,
  isNonRetryableModelIssue,
  sessionStatus,
  recoverySnapshot,
  OfficeAutoRetryScheduler,
} = require("./office-session-recovery");

const MAX_SUBAGENT_ACTIVITIES = 20;
const DEFAULT_WIRE_IDLE_TTL_MS = 20 * 60 * 1000;
const DEFAULT_WIRE_MAX_RSS_MB = 1024;
const DEFAULT_WIRE_RECYCLE_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_MAX_IDLE_WIRES = 4;
const DEFAULT_IDLE_WIRE_GRACE_MS = 2 * 60 * 1000;
const DEFAULT_WIRE_SWEEP_INTERVAL_MS = 60 * 1000;

function readNonNegativeIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function defaultMeasurePidMemoryMb(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  return new Promise(resolve => {
    execFile("ps", ["-o", "rss=", "-p", String(pid)], { timeout: 2000 }, (error, stdout) => {
      if (error || typeof stdout !== "string") return resolve(null);
      const kb = Number(stdout.trim());
      if (!Number.isFinite(kb) || kb <= 0) return resolve(null);
      resolve(kb / 1024);
    });
  });
}
const QUEUE_MODES = Object.freeze([
  Object.freeze({ id: "queue", name: "Queue", allowed: true }),
  Object.freeze({ id: "steer", name: "Steer", allowed: true }),
]);
const DEFAULT_QUEUE_MODE = "steer";
const isQueueMode = value => value === "queue" || value === "steer";
const stopReasons = new Set(["end_turn", "cancelled", "max_tokens", "max_turn_requests", "refusal"]);
const features = Object.freeze({ dictation: false, dictationHTTP: true, dictationReason: null, dictationRetryAt: null, voice: false,
  prediction: false, composer: false, chatReferences: false });
const imageMime = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };
const textMime = { ".txt": "text/plain", ".md": "text/markdown" };

async function attachmentBlocks(id, references, capabilities) {
  if (!Array.isArray(references) || references.length > MAX_ATTACHMENTS) throw unavailable("These attachments");
  const uploads = await Promise.all(references.map(ref => resolveUpload(ref, id)));
  if (uploads.reduce((total, file) => total + file.size, 0) > 20 * 1024 * 1024) throw unavailable("Attachments over 20 MB combined");
  const blocks = await Promise.all(uploads.map(async file => {
    const ext = path.extname(file.name).toLowerCase();
    if (file.image && capabilities.image && imageMime[ext]) {
      return { type: "image", mimeType: imageMime[ext], data: (await fs.promises.readFile(file.path)).toString("base64") };
    }
    if (capabilities.embeddedContext && textMime[ext] && file.size <= 128 * 1024) {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await fs.promises.readFile(file.path));
      if (!text.includes("\0")) return resource(file.name, text, textMime[ext]);
    }
    throw unavailable("This attachment type or size");
  }));
  const assets = uploads.flatMap(file => {
    const asset = referenceForPath(file.path, { label: file.name });
    return asset ? [{ ...asset, ...(file.image ? { inline: true } : { attached: true }) }] : [];
  });
  return { blocks, assets };
}
function attachMessageAssets(item, baseDir) {
  if (!item || !["user", "assistant"].includes(item.role) || item.phase === "commentary" || typeof item.content !== "string") {
    return item ? { ...item } : item;
  }
  const hasLinks = item.content.includes("](") || item.content.includes("# Files mentioned by the user:");
  if (!hasLinks) return { ...item };
  const described = describeSessionAssets(item.content, [], { baseDir });
  if (!described.length) return { ...item };
  const existing = Array.isArray(item.assets) ? item.assets : [];
  if (!existing.length) return { ...item, assets: described };
  const seen = new Set(existing.map(asset => asset.source));
  const merged = [...existing];
  for (const asset of described) {
    if (!seen.has(asset.source)) {
      seen.add(asset.source);
      merged.push(asset);
    }
  }
  return { ...item, assets: merged.slice(0, 40) };
}

function readSelect(result, id) {
  const config = result?.configOptions?.find(option => option.id === id && option.type === "select");
  const options = config?.options?.flatMap(option => Array.isArray(option.options) ? option.options : [option]);
  const choices = [...new Map((options || []).filter(option => typeof option.value === "string" && typeof option.name === "string")
    .map(option => [option.value, { id: option.value, name: option.name, ...(option.description ? { description: option.description } : {}) }])).values()];
  return { choices, selected: choices.find(choice => choice.id === config?.currentValue) ?? null };
}

function readSettings(result) {
  return {
    model: readSelect(result, "model").selected?.id ?? null,
    thought: readSelect(result, "thought_level"),
    mode: readSelect(result, "mode").selected?.name ?? null,
    access: readSelect(result, "mode"),
  };
}

function resource(name, text, mimeType = "text/plain") {
  return { type: "resource", resource: { uri: `file:///office/${encodeURIComponent(name)}`, mimeType, text } };
}

function promptSectionHash(text) {
  return typeof text === "string" && text ? crypto.createHash("sha256").update(text).digest("hex") : null;
}

function supportedDefaultEffort(option) {
  return option?.efforts.includes(option.defaultEffort) ? option.defaultEffort : null;
}

function defaultAccessMode(row, choices = []) {
  if (row.antigravityAccessMode) return row.antigravityAccessMode;
  if (row.settings?.accessMode !== ":read-only" && choices.some(choice => choice.id === "auto")) return "auto";
  return null;
}

const normalizeTokenUsage = raw => {
  if (!raw || typeof raw !== "object") return null;
  const inputTokens = raw.last?.inputTokens;
  if (!Number.isFinite(inputTokens) || inputTokens < 0) return null;
  const outputTokens = Number.isFinite(raw.last?.outputTokens) && raw.last.outputTokens >= 0 ? Math.round(raw.last.outputTokens) : 0;
  const limit = Number.isFinite(raw.modelContextWindow) && raw.modelContextWindow > 0 ? Math.round(raw.modelContextWindow) : null;
  return { last: { inputTokens: Math.round(inputTokens), outputTokens }, modelContextWindow: limit };
};

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_ELICITATION_QUESTIONS = 8;
const MAX_ELICITATION_BYTES = 32_000;

function parseElicitationOptions(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const options = [];
  for (const item of list) {
    if (typeof item === "string") {
      const label = item.trim();
      if (!label) return null;
      options.push({ constValue: item, label });
    } else if (item && typeof item === "object" && typeof item.const === "string" && item.const) {
      const label = typeof item.title === "string" && item.title.trim() ? item.title.trim() : item.const;
      const description = typeof item.description === "string" && item.description.trim() ? item.description.trim() : undefined;
      options.push({ constValue: item.const, label, ...(description ? { description } : {}) });
    } else {
      return null;
    }
  }
  return options;
}

function parseElicitationRequest(params, requestId) {
  if (!params || typeof params !== "object") return null;
  if (params.mode && params.mode !== "form") return null;
  const schema = params.requestedSchema;
  if (!schema || typeof schema !== "object" || schema.type !== "object" || !schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties)) {
    return null;
  }
  const properties = schema.properties;
  const keys = Object.keys(properties);
  if (!keys.length || keys.some(k => !k || UNSAFE_KEYS.has(k))) return null;
  const consumedOther = new Set();
  for (const key of keys) {
    if (key.endsWith("_other")) {
      const base = key.slice(0, -6);
      const otherProp = properties[key];
      if (base && Object.prototype.hasOwnProperty.call(properties, base) && otherProp?.type === "string" && !otherProp.oneOf && !otherProp.enum) {
        consumedOther.add(key);
      }
    }
  }
  const fields = [];
  for (const key of keys) {
    if (consumedOther.has(key)) continue;
    const prop = properties[key];
    if (!prop || typeof prop !== "object") return null;
    const otherKey = `${key}_other`;
    const isOther = consumedOther.has(otherKey);
    const question = typeof prop.title === "string" && prop.title.trim()
      ? prop.title.trim()
      : typeof prop.description === "string" && prop.description.trim()
        ? prop.description.trim()
        : key;
    if (prop.type === "string") {
      const rawOptions = Array.isArray(prop.oneOf) ? prop.oneOf : Array.isArray(prop.enum) ? prop.enum : null;
      const options = rawOptions ? parseElicitationOptions(rawOptions) : null;
      if (rawOptions && !options) return null;
      fields.push({ id: key, question, isMultiSelect: false, isOther: Boolean(isOther && options), otherKey: isOther ? otherKey : null, options });
    } else if (prop.type === "array") {
      const rawItems = Array.isArray(prop.items?.anyOf) ? prop.items.anyOf
        : Array.isArray(prop.items?.oneOf) ? prop.items.oneOf
          : Array.isArray(prop.items?.enum) ? prop.items.enum : null;
      const options = rawItems ? parseElicitationOptions(rawItems) : null;
      if (!options) return null;
      fields.push({ id: key, question, isMultiSelect: true, isOther, otherKey: isOther ? otherKey : null, options });
    } else {
      return null;
    }
    if (fields.length > MAX_ELICITATION_QUESTIONS) return null;
  }
  if (!fields.length) return null;
  const ui = {
    requestId,
    submitted: false,
    questions: fields.map(field => ({
      id: field.id,
      question: field.question,
      ...(field.isMultiSelect ? { isMultiSelect: true } : {}),
      ...(field.isOther ? { isOther: true } : {}),
      ...(field.options?.length ? { options: field.options.map(({ label, description }) => ({ label, ...(description ? { description } : {}) })) } : {}),
    })),
  };
  if (Buffer.byteLength(JSON.stringify(ui)) > MAX_ELICITATION_BYTES) return null;
  return { fields, ui };
}

function buildElicitationContent(fields, answers) {
  if (!answers || typeof answers !== "object" || Array.isArray(answers) || Object.keys(answers).length !== fields.length) {
    throw new Error("请回答每个问题");
  }
  const content = {};
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(answers, field.id)) throw new Error("请回答每个问题");
    const raw = answers[field.id];
    if (field.isMultiSelect) {
      const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : null;
      if (!list || !list.length) throw new Error("答案不能为空或过长");
      const selected = [];
      const custom = [];
      let totalLength = 0;
      for (const entry of list) {
        if (typeof entry !== "string" || !entry.trim()) throw new Error("答案不能为空或过长");
        totalLength += entry.length;
        if (totalLength > 8000) throw new Error("答案不能为空或过长");
        const matched = field.options?.find(option => option.label === entry);
        if (matched) {
          if (!selected.includes(matched.constValue)) selected.push(matched.constValue);
        } else if (field.isOther) {
          custom.push(entry);
        } else {
          throw new Error("请选择后台提供的选项");
        }
      }
      if (!selected.length && !custom.length) throw new Error("答案不能为空或过长");
      if (selected.length) content[field.id] = selected;
      if (custom.length) content[field.otherKey] = custom.join(", ");
    } else {
      if (typeof raw !== "string" || !raw.trim() || raw.length > 8000) throw new Error("答案不能为空或过长");
      if (field.options?.length) {
        const matched = field.options.find(option => option.label === raw);
        if (matched) content[field.id] = matched.constValue;
        else if (field.isOther) content[field.otherKey] = raw;
        else throw new Error("请选择后台提供的选项");
      } else {
        content[field.id] = raw;
      }
    }
  }
  return content;
}

// Fallback classifier used ONLY when agy's structured SQLite DB is missing/unreadable.
function classifyAntigravityWarning(turn) {
  const chunks = [...(turn?.chunks?.values?.() || [])].filter(item => typeof item?.content === "string" && item.content.trim());
  const finalChunk = chunks.at(-1);
  if (!finalChunk) return null;
  const trimmed = finalChunk.content.trim();
  if (!trimmed || trimmed.length > 400 || trimmed.includes("\n\n") || trimmed.includes("```") || trimmed.split("\n").length > 2) return null;
  const match = /^⚠\uFE0F?\s+(.+)$/s.exec(trimmed);
  if (!match) return null;
  const parsed = extractCanonicalFromText(match[1]);
  if (!parsed) return null;
  return classifyCanonicalError({
    httpCode: parsed.httpCode,
    grpcStatus: parsed.grpcStatus,
    message: trimmed,
  });
}

function normalizeWorkspaceKey(workspace) {
  const raw = typeof workspace === "string" && workspace.trim() ? workspace.trim() : os.homedir();
  const resolved = path.resolve(raw);
  try { return fs.realpathSync(resolved); } catch { return resolved; }
}

async function discoverModelCatalog(client, cwd) {
  let sessionId;
  try {
    const response = await client.call("session/new", { cwd, mcpServers: [] });
    sessionId = response.sessionId;
    if (!sessionId) throw new Error("Antigravity did not return an isolated discovery session");
    const model = readSelect(response, "model"), models = [];
    for (const option of model.choices) {
      const native = readSettings(option.id === model.selected?.id ? response :
        await client.call("session/set_config_option", { sessionId, configId: "model", value: option.id }));
      if (native.model !== option.id) throw new Error("Antigravity did not confirm the discovery model");
      models.push({ ...option, efforts: native.thought.choices.map(choice => choice.id),
        effortNames: Object.fromEntries(native.thought.choices.map(choice => [choice.id, choice.name])),
        defaultEffort: native.thought.selected?.id ?? null });
    }
    const access = readSelect(response, "mode");
    return { models, current: model.selected?.id ?? null, access };
  } finally {
    if (sessionId && !client.failure) await client.call("session/close", { sessionId }).catch(() => {});
  }
}

class AntigravitySessionRuntime {
  id = "antigravity";
  label = "Antigravity";
  templates = false;
  constructor({ command, directory, store, publish, disconnected, mcpForSession, replyContext, taskScope, instructions, workContext, mcpServers = [], queueUser = null, hasQueued = null, queuedReceipt = null, maintenanceHeld = () => false, canRetry = null, resumed = null, dictationStatus = null, agyConversationsDir = DEFAULT_CONVERSATIONS_DIR, agyBrainDir = null, retryDelayMs = RETRY_DELAY_MS, maxAutoRetries = MAX_AUTO_RETRIES, createClient = null, wireIdleTtlMs = readNonNegativeIntEnv("CLAW3D_AGY_WIRE_IDLE_TTL_MS", DEFAULT_WIRE_IDLE_TTL_MS), wireMaxRssMb = readNonNegativeIntEnv("CLAW3D_AGY_WIRE_MAX_RSS_MB", DEFAULT_WIRE_MAX_RSS_MB), wireRecycleCooldownMs = readNonNegativeIntEnv("CLAW3D_AGY_WIRE_RECYCLE_COOLDOWN_MS", DEFAULT_WIRE_RECYCLE_COOLDOWN_MS), maxIdleWires = readNonNegativeIntEnv("CLAW3D_AGY_MAX_IDLE_WIRES", DEFAULT_MAX_IDLE_WIRES), idleWireGraceMs = readNonNegativeIntEnv("CLAW3D_AGY_IDLE_WIRE_GRACE_MS", DEFAULT_IDLE_WIRE_GRACE_MS), wireSweepIntervalMs = readNonNegativeIntEnv("CLAW3D_AGY_WIRE_SWEEP_INTERVAL_MS", DEFAULT_WIRE_SWEEP_INTERVAL_MS), measurePidMemoryMb = defaultMeasurePidMemoryMb, now = () => Date.now() }) {
    this.command = command;
    this.directory = path.join(directory, "antigravity");
    this.store = store;
    this.publish = publish; this.disconnected = disconnected;
    Object.assign(this, { mcpServers, mcpForSession, replyContext, taskScope, instructions, workContext, queueUser, hasQueued, queuedReceipt, maintenanceHeld, canRetry, resumed, dictationStatus, agyConversationsDir, agyBrainDir });
    this.createClient = createClient || ((cmd, onMessage, onClose, options) => new AntigravityAcpClient(cmd, onMessage, onClose, options));
    this.wireIdleTtlMs = Number.isFinite(wireIdleTtlMs) && wireIdleTtlMs >= 0 ? wireIdleTtlMs : DEFAULT_WIRE_IDLE_TTL_MS;
    this.wireMaxRssMb = Number.isFinite(wireMaxRssMb) && wireMaxRssMb >= 0 ? wireMaxRssMb : DEFAULT_WIRE_MAX_RSS_MB;
    this.wireRecycleCooldownMs = Number.isFinite(wireRecycleCooldownMs) && wireRecycleCooldownMs >= 0 ? wireRecycleCooldownMs : DEFAULT_WIRE_RECYCLE_COOLDOWN_MS;
    this.maxIdleWires = Number.isFinite(maxIdleWires) && maxIdleWires >= 0 ? maxIdleWires : DEFAULT_MAX_IDLE_WIRES;
    this.idleWireGraceMs = Number.isFinite(idleWireGraceMs) && idleWireGraceMs >= 0 ? idleWireGraceMs : DEFAULT_IDLE_WIRE_GRACE_MS;
    this.wireSweepIntervalMs = Number.isFinite(wireSweepIntervalMs) && wireSweepIntervalMs >= 0 ? wireSweepIntervalMs : DEFAULT_WIRE_SWEEP_INTERVAL_MS;
    this.measurePidMemoryMb = typeof measurePidMemoryMb === "function" ? measurePidMemoryMb : defaultMeasurePidMemoryMb;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.sessions = new Map();
    this.minVersions = new Map();
    this.joined = new Map();
    this.byNative = new Map();
    this.wires = new Map();
    this.wireMeta = new WeakMap();
    this.recycling = new Map();
    this.lastRssRecycleAt = new Map();
    this.wireSweepTimer = null;
    this.wireSweepRunning = false;
    this.workspaceGeneration = new Map();
    this.ephemeralClients = new Set();
    this.runtimeGeneration = 0;
    this.started = false;
    this.starting = null;
    this.modelProbe = null;
    this.closed = false;
    this.scheduler = new OfficeAutoRetryScheduler({
      delayMs: retryDelayMs,
      maxAttempts: maxAutoRetries,
      readRecovery: id => this.data(this.store.get(id)).recovery,
      saveRecovery: (id, patch) => {
        const row = this.store.get(id), state = this.data(row);
        this.saveRecovery(row, state, patch);
      },
      maintenanceHeld: id => Boolean(this.maintenanceHeld?.(id)),
      isBlocked: id => {
        const state = this.data(this.store.get(id));
        return Boolean(state.turn || state.approvals.size || state.questions.size);
      },
      canRetry: async id => {
        if (this.closed || !this.ready()) return false;
        const state = this.data(this.store.get(id));
        if (state.turn || state.approvals.size || state.questions.size) return false;
        return this.canRetry ? Boolean(await this.canRetry(id)) : true;
      },
      getLatestTurn: id => {
        const state = this.data(this.store.get(id));
        return { id: state.lastTurnId, status: state.turnStatus, active: Boolean(state.turn) };
      },
      dispatch: (id, { message, requestId, retry }) => this.send(id, message, requestId, [], { automaticRetry: retry }),
      onError: (id, error) => {
        try {
          const row = this.store.get(id), state = this.data(row);
          state.error = error.message;
          try { this.save(state); } catch {}
          this.update(row, state, true);
        } catch {}
      },
      onChanged: id => {
        try {
          const row = this.store.get(id), state = this.data(row);
          this.update(row, state, true);
        } catch {}
      },
    });
  }
  available() {
    if (!this.command || !path.isAbsolute(this.command)) return false;
    try { fs.accessSync(this.command, fs.constants.X_OK); return fs.statSync(this.command).isFile(); } catch { return false; }
  }
  data(row) {
    const key = row.agyBinding || row.id;
    const existing = this.sessions.get(row.id);
    if (existing?.key === key) return existing;
    const minVersion = Math.max(this.minVersions.get(row.id) || 0, existing ? (existing.version || 0) + 1 : 0);
    if (minVersion > 0) this.minVersions.delete(row.id);
    const file = path.join(this.directory, `${key}.json`);
    const stored = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    const items = stored.items || [], uncertain = items.some(item => item.status === "inProgress");
    const storedRecovery = stored.recovery && typeof stored.recovery === "object" ? stored.recovery : {};
    const recovery = {
      attempts: Number.isSafeInteger(storedRecovery.attempts) && storedRecovery.attempts >= 0 ? storedRecovery.attempts : 0,
      stopped: Boolean(storedRecovery.stopped ?? stored.stopped),
      modelIssue: storedRecovery.modelIssue || null,
    };
    const state = { key, file, nativeId: stored.nativeId, items, epoch: stored.epoch || row.historyEpoch || crypto.randomUUID(),
      version: Math.max(items.reduce((version, item) => Math.max(version, item.version || 0), 0) + 1, minVersion),
      recovery, stopVersion: 0, turn: null, approvals: new Map(), questions: new Map(), uncertain,
      lastTurnId: stored.lastTurnId || items.at(-1)?.turnId || null,
      subagentActivities: new Map((stored.subagentActivities || []).map(activity => [activity.id, activity])),
      turnStatus: uncertain ? "interrupted" : stored.turnStatus,
      error: uncertain ? "Office restarted before the previous turn was confirmed. It was not resent." :
        stored.error === "Office is stopping" ? OFFICE_CLOSED_REQUEST : stored.error,
      instructionsHash: typeof stored.instructionsHash === "string" ? stored.instructionsHash : null,
      instructionsNativeId: typeof stored.instructionsNativeId === "string" ? stored.instructionsNativeId : null,
      contextHash: typeof stored.contextHash === "string" ? stored.contextHash : null,
      contextSliceHashes: stored.contextSliceHashes && typeof stored.contextSliceHashes === "object" ? { ...stored.contextSliceHashes } : null,
      contextNativeId: typeof stored.contextNativeId === "string" ? stored.contextNativeId : null,
      tokenUsage: normalizeTokenUsage(stored.tokenUsage) };
    for (const item of items) {
      if (item.status === "inProgress") item.status = "failed";
      if (item.delivery === "sending") item.delivery = "unknown";
    }
    this.sessions.set(row.id, state);
    return state;
  }
  saveRecovery(row, state, patch, { persist = true } = {}) {
    const next = { ...state.recovery, ...patch };
    if (JSON.stringify(next) === JSON.stringify(state.recovery)) return false;
    const resumed = state.recovery.stopped && !next.stopped;
    state.recovery = next;
    if (persist) {
      try { this.save(state); } catch {}
    }
    if (resumed) this.resumed?.(row.id);
    return true;
  }
  save(state) {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const next = state.file + ".tmp";
    fs.writeFileSync(next, JSON.stringify({ nativeId: state.nativeId, epoch: state.epoch, items: state.items,
      lastTurnId: state.lastTurnId, turnStatus: state.turnStatus, error: state.error,
      stopped: Boolean(state.recovery.stopped), recovery: state.recovery,
      instructionsHash: state.instructionsHash || null,
      instructionsNativeId: state.instructionsNativeId || null,
      contextHash: state.contextHash || null,
      contextSliceHashes: state.contextSliceHashes || null,
      contextNativeId: state.contextNativeId || null,
      tokenUsage: state.tokenUsage || null,
      subagentActivities: [...state.subagentActivities.values()] }), { mode: 0o600, flush: true });
    fs.renameSync(next, state.file);
  }
  update(row, state, roster = false) {
    state.version++;
    this.publish({ type: "sessionChanged", threadId: row.id });
    if (roster) this.publish({ type: "rosterChanged" });
  }
  recordUsageUpdate(row, state, update) {
    if (!update || typeof update !== "object") return;
    const used = Number.isFinite(update.used) && update.used >= 0 ? Math.round(update.used) : null;
    if (used === null) return;
    const size = Number.isFinite(update.size) && update.size > 0
      ? Math.round(update.size)
      : (state.tokenUsage?.modelContextWindow ?? null);
    // Avoid flashing 0% on a resumed session that already has known context occupancy.
    if (used === 0 && (state.tokenUsage?.last?.inputTokens ?? 0) > 0) {
      if (size !== null && size !== state.tokenUsage.modelContextWindow) {
        state.tokenUsage = { ...state.tokenUsage, modelContextWindow: size };
        if (!state.turn) {
          try { this.save(state); } catch {}
        }
        this.update(row, state);
      }
      return;
    }
    const next = {
      last: { inputTokens: used, outputTokens: state.tokenUsage?.last?.outputTokens ?? 0 },
      modelContextWindow: size,
    };
    if (state.turn && used > 0) state.turn.usageUpdated = true;
    if (JSON.stringify(next) === JSON.stringify(state.tokenUsage)) return;
    state.tokenUsage = next;
    if (!state.turn) {
      try { this.save(state); } catch {}
    }
    this.update(row, state);
  }
  recordPromptUsage(state, turn, usage) {
    if (!usage || typeof usage !== "object") return;
    const outputTokens = Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0
      ? Math.round(usage.outputTokens)
      : (state.tokenUsage?.last?.outputTokens ?? 0);
    const limit = state.tokenUsage?.modelContextWindow ?? null;
    if (turn?.usageUpdated && state.tokenUsage) {
      state.tokenUsage = { last: { inputTokens: state.tokenUsage.last.inputTokens, outputTokens }, modelContextWindow: limit };
      return;
    }
    const fallbackUsed = Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0
      ? Math.round(usage.totalTokens)
      : (Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0 ? Math.round(usage.inputTokens) : null);
    if (fallbackUsed === null) return;
    state.tokenUsage = { last: { inputTokens: fallbackUsed, outputTokens }, modelContextWindow: limit };
  }
  enabled() { return this.available(); }
  workspaceKey(workspace) { return normalizeWorkspaceKey(workspace); }
  isActiveWire(client) {
    if (!client || client.failure) return false;
    if (this.wire === client) return true;
    const meta = this.wireMeta.get(client);
    return Boolean(meta && this.wires.get(meta.key)?.client === client);
  }
  wireEntryFor(client) {
    const meta = client && this.wireMeta.get(client);
    const entry = meta && this.wires.get(meta.key);
    return entry?.client === client ? entry : null;
  }
  capabilitiesForWire(client) {
    return this.wireEntryFor(client)?.capabilities || this.agentCapabilities || {};
  }
  currentAutoCompactOverride() {
    if (this.id !== "antigravity") return null;
    return this.store?.antigravityAutoCompactOverride?.() ?? null;
  }
  touchWire(entry) {
    if (entry) entry.lastActivityAt = this.now();
  }
  isWireMaintenanceHeld(key, entry) {
    if (!entry?.client || typeof this.maintenanceHeld !== "function") return false;
    for (const [id, state] of this.sessions.entries()) {
      if (!state) continue;
      const onWire = state.wire === entry.client || this.joined.get(state.key) === entry.client;
      let sameWorkspace = false;
      if (!onWire) {
        try { sameWorkspace = this.workspaceKey(this.store.get(id)?.workspace) === key; } catch {}
      }
      if ((onWire || sameWorkspace) && this.maintenanceHeld(id)) return true;
    }
    return false;
  }
  hasQueuedOnWire(key, entry) {
    if (!entry?.client || typeof this.hasQueued !== "function") return false;
    for (const [id, state] of this.sessions.entries()) {
      if (!state) continue;
      const onWire = state.wire === entry.client || this.joined.get(state.key) === entry.client;
      let sameWorkspace = false;
      if (!onWire) {
        try { sameWorkspace = this.workspaceKey(this.store.get(id)?.workspace) === key; } catch {}
      }
      if ((onWire || sameWorkspace) && this.hasQueued(id)) return true;
    }
    return false;
  }
  isWireBusy(key, entry) {
    if (!entry?.client || entry.client.failure) return false;
    if (entry.client.pending?.size > 0) return true;
    for (const [id, state] of this.sessions.entries()) {
      if (!state) continue;
      const onWire = state.wire === entry.client || this.joined.get(state.key) === entry.client;
      let sameWorkspace = false;
      if (!onWire) {
        try { sameWorkspace = this.workspaceKey(this.store.get(id)?.workspace) === key; } catch {}
      }
      if ((onWire || sameWorkspace) && (state.turn || state.approvals.size || state.questions.size)) {
        return true;
      }
    }
    return false;
  }
  async recycleWire(key, entry, reason = null) {
    if (!entry || this.wires.get(key) !== entry) return false;
    const effectiveReason = reason || entry.recycleReason || null;
    entry.recyclePending = false;
    entry.recycleReason = null;
    if (effectiveReason === "rss") this.lastRssRecycleAt.set(key, this.now());
    const client = entry.client;
    this.onWireClosed(key, client);
    const closing = (async () => {
      if (client && typeof client.close === "function") {
        await Promise.resolve(client.close()).catch(() => {});
      }
    })();
    const previous = this.recycling.get(key);
    const chained = previous ? previous.finally(() => closing) : closing;
    this.recycling.set(key, chained);
    try {
      await chained;
    } finally {
      if (this.recycling.get(key) === chained) this.recycling.delete(key);
    }
    return true;
  }
  maybeRecycleWire(key, entry = this.wires.get(key)) {
    if (this.closed || this.id !== "antigravity" || !entry || this.wires.get(key) !== entry) return false;
    if (!entry.recyclePending || entry.client?.failure) return false;
    if (this.isWireBusy(key, entry) || this.isWireMaintenanceHeld(key, entry)) return false;
    void this.recycleWire(key, entry, entry.recycleReason);
    return true;
  }
  wireGovernanceEnabled() {
    if (this.id !== "antigravity" || this.wireSweepIntervalMs <= 0) return false;
    return this.wireIdleTtlMs > 0 || this.wireMaxRssMb > 0 || this.maxIdleWires > 0;
  }
  stopWireSweep() {
    if (this.wireSweepTimer) {
      clearTimeout(this.wireSweepTimer);
      this.wireSweepTimer = null;
    }
  }
  scheduleWireSweep() {
    if (this.closed || !this.wireGovernanceEnabled() || this.wires.size === 0 || this.wireSweepTimer) return;
    this.wireSweepTimer = setTimeout(() => {
      this.wireSweepTimer = null;
      void this.sweepWires().finally(() => this.scheduleWireSweep());
    }, this.wireSweepIntervalMs);
    this.wireSweepTimer.unref?.();
  }
  async measureWireMemoryMb(client) {
    const pid = client?.pid ?? client?.child?.pid ?? null;
    if (!Number.isInteger(pid) || pid <= 0) return null;
    try {
      const value = await this.measurePidMemoryMb(pid);
      return Number.isFinite(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  }
  async sweepWires() {
    if (this.closed || this.id !== "antigravity" || this.wireSweepRunning) return { recycled: [], deferred: [] };
    this.wireSweepRunning = true;
    const recycled = [];
    const deferred = [];
    try {
      const now = this.now();
      const idleCandidates = [];
      for (const [key, entry] of [...this.wires.entries()]) {
        if (this.closed) break;
        if (!entry?.client || entry.client.failure || this.wires.get(key) !== entry) continue;
        const busy = this.isWireBusy(key, entry);
        const held = this.isWireMaintenanceHeld(key, entry);
        if (entry.recyclePending) {
          if (!busy && !held) {
            await this.recycleWire(key, entry, entry.recycleReason);
            recycled.push({ key, reason: entry.recycleReason || "pending" });
          } else {
            deferred.push({ key, reason: entry.recycleReason || "pending" });
          }
          continue;
        }
        const idleMs = Math.max(0, now - (entry.lastActivityAt ?? entry.createdAt ?? now));
        const queued = !busy && !held ? this.hasQueuedOnWire(key, entry) : false;
        if (this.wireIdleTtlMs > 0 && !busy && !held && !queued && idleMs >= this.wireIdleTtlMs) {
          await this.recycleWire(key, entry, "idle-ttl");
          recycled.push({ key, reason: "idle-ttl" });
          continue;
        }
        if (this.wireMaxRssMb > 0) {
          const lastRssAt = this.lastRssRecycleAt.get(key) ?? -Infinity;
          if (now - lastRssAt >= this.wireRecycleCooldownMs) {
            const rssMb = await this.measureWireMemoryMb(entry.client);
            if (this.closed || this.wires.get(key) !== entry || entry.client.failure) continue;
            if (rssMb !== null && rssMb >= this.wireMaxRssMb) {
              if (!this.isWireBusy(key, entry) && !this.isWireMaintenanceHeld(key, entry)) {
                await this.recycleWire(key, entry, "rss");
                recycled.push({ key, reason: "rss", rssMb });
                continue;
              }
              entry.recyclePending = true;
              entry.recycleReason = "rss";
              deferred.push({ key, reason: "rss", rssMb });
              continue;
            }
          }
        }
        if (this.maxIdleWires > 0 && !busy && !held && !queued && idleMs >= this.idleWireGraceMs) {
          idleCandidates.push({ key, entry, lastActivityAt: entry.lastActivityAt ?? entry.createdAt ?? 0 });
        }
      }
      if (!this.closed && this.maxIdleWires > 0 && idleCandidates.length > this.maxIdleWires) {
        idleCandidates.sort((a, b) => a.lastActivityAt - b.lastActivityAt);
        const overflow = idleCandidates.slice(0, idleCandidates.length - this.maxIdleWires);
        for (const { key, entry } of overflow) {
          if (this.wires.get(key) !== entry || entry.client?.failure) continue;
          if (this.isWireBusy(key, entry) || this.isWireMaintenanceHeld(key, entry) || this.hasQueuedOnWire(key, entry)) continue;
          await this.recycleWire(key, entry, "idle-lru");
          recycled.push({ key, reason: "idle-lru" });
        }
      }
      return { recycled, deferred };
    } finally {
      this.wireSweepRunning = false;
    }
  }
  async applyAutoCompactOverride(nextOverride = this.currentAutoCompactOverride()) {
    if (this.closed || this.id !== "antigravity") return { recycled: [], deferred: [] };
    const target = nextOverride ?? null;
    const recycled = [];
    const deferred = [];
    const closers = [];
    for (const [key, entry] of [...this.wires.entries()]) {
      if (!entry?.client || entry.client.failure) continue;
      if ((entry.autoCompactOverride ?? null) === target) {
        entry.recyclePending = false;
        continue;
      }
      if (this.isWireBusy(key, entry)) {
        entry.recyclePending = true;
        deferred.push(key);
      } else {
        recycled.push(key);
        closers.push(this.recycleWire(key, entry));
      }
    }
    if (closers.length) await Promise.allSettled(closers);
    return { recycled, deferred };
  }
  async probeInitialize() {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "office-agy-init-"));
    const client = this.createClient(this.command, () => {}, () => {}, { cwd });
    this.ephemeralClients.add(client);
    try {
      const result = await client.call("initialize", {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: { name: "The Office", version: "1" },
      });
      if (result.protocolVersion !== 1) throw new Error("Unsupported Antigravity ACP protocol version");
      return result.agentCapabilities || {};
    } finally {
      try { await client.close(); }
      finally {
        this.ephemeralClients.delete(client);
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    }
  }
  async probeModelCatalog() {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "office-agy-models-"));
    const client = this.createClient(this.command, () => {}, () => {}, { cwd });
    this.ephemeralClients.add(client);
    try {
      const init = await client.call("initialize", {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: { name: "The Office", version: "1" },
      });
      if (init.protocolVersion !== 1) throw new Error("Unsupported Antigravity ACP protocol version");
      const capabilities = init.agentCapabilities || {};
      if (!capabilities.sessionCapabilities?.close) throw unavailable("Antigravity model options");
      return await discoverModelCatalog(client, cwd);
    } finally {
      try { await client.close(); }
      finally {
        this.ephemeralClients.delete(client);
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    }
  }
  async start() {
    if (this.closed) throw unavailable(this.label + " on this host");
    if (this.connection) { await this.connection; return; }
    if (!this.available()) throw unavailable(this.label + " on this host");
    if (this.started && this.agentCapabilities) return;
    if (this.starting) return this.starting;
    this.starting = this.probeInitialize().then(capabilities => {
      if (this.closed) return;
      this.agentCapabilities = capabilities;
      this.started = true;
      this.recoverAll();
    }).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }
  ready() {
    if (this.closed) return false;
    if (this.wire) return Boolean(!this.wire.failure && this.agentCapabilities) && this.available();
    return Boolean(this.started && this.agentCapabilities) && this.available();
  }
  readDictationStatus() {
    const status = typeof this.dictationStatus === "function" ? this.dictationStatus() : this.dictationStatus;
    return status ? {
      dictation: Boolean(status.dictation),
      dictationReason: status.dictationReason ?? null,
      dictationRetryAt: status.dictationRetryAt ?? null,
    } : { dictation: false, dictationReason: null, dictationRetryAt: null };
  }
  refreshFeatures() {
    for (const state of this.sessions.values()) state.version++;
  }
  capabilities() {
    const enabled = this.ready();
    const dictation = this.readDictationStatus();
    return { send: enabled, stop: enabled, queue: enabled, approvals: enabled,
      nativeConversationTools: false, refresh: true, subagents: true, queueWhenIdle: true, schedules: enabled, voice: false, dictation: enabled && dictation.dictation };
  }
  quota() {
    if (!this.settingsReady()) return { status: "unavailable" };
    if (!this.quotaPending) this.quotaPending = readAntigravityQuota(this.command).finally(() => { this.quotaPending = null; });
    return this.quotaPending;
  }
  settingsReady() {
    if (!this.ready()) return false;
    if (this.wire) return !this.wire.failure;
    return true;
  }
  modelCatalog() {
    if (!this.settingsReady() || !this.agentCapabilities?.sessionCapabilities?.close) throw unavailable("Antigravity model options");
    if (this.wire) {
      const wire = this.wire;
      if (this.modelProbe?.wire === wire) return this.modelProbe.result;
      const result = (async () => {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "office-agy-models-"));
        try {
          return await discoverModelCatalog(wire, cwd);
        } finally {
          fs.rmSync(cwd, { recursive: true, force: true });
        }
      })().catch(error => {
        if (this.modelProbe?.wire === wire) this.modelProbe = null;
        throw error;
      });
      this.modelProbe = { wire, result };
      return result;
    }
    if (this.modelProbe?.pooled) return this.modelProbe.result;
    const probe = { pooled: true, result: null };
    probe.result = this.probeModelCatalog().catch(error => {
      if (this.modelProbe === probe) this.modelProbe = null;
      throw error;
    });
    this.modelProbe = probe;
    return probe.result;
  }
  queueModeOf(row) {
    return isQueueMode(row?.[this.id + "QueueMode"]) ? row[this.id + "QueueMode"] : DEFAULT_QUEUE_MODE;
  }
  modelSettings(row) {
    return this.store.providerModelSettings?.(this.id, row) ?? {
      current: { model: row[this.id + "Model"] ?? null, effort: row[this.id + "Effort"] ?? null },
      modelOverride: Boolean(row[this.id + "Model"] || row[this.id + "Effort"]),
    };
  }
  async settingsChoices(id, isBound) {
    const row = this.store.get(id), catalog = await this.modelCatalog();
    const native = isBound ? this.joinedSettings(id) : null;
    const queueMode = this.queueModeOf(row);
    const { current, defaults, modelOverride } = this.modelSettings(row);
    const selected = catalog.models.find(choice => choice.id === current.model);
    return {
      models: catalog.models, accessModes: catalog.access.choices.map(choice => ({ ...choice, allowed: true })),
      queueModes: QUEUE_MODES.map(mode => ({ ...mode })),
      modelAvailable: catalog.models.length > 0, accessAvailable: catalog.access.choices.length > 0,
      queueModeAvailable: true,
      modelOverride,
      current: { ...current, effort: current.effort ?? supportedDefaultEffort(selected), accessMode: row[this.id + "AccessMode"] ?? null, queueMode },
      effective: { model: native?.model ?? null, effort: native?.thought.selected?.id ?? null, accessMode: native?.access.selected?.id ?? null, queueMode },
      defaults: { ...defaults, accessMode: defaultAccessMode(row, catalog.access.choices) ?? catalog.access.selected?.id ?? null, queueMode: DEFAULT_QUEUE_MODE }, nativeMode: native?.mode ?? null,
    };
  }
  joinedSettings(id) {
    const state = this.sessions.get(id);
    if (!state) return null;
    const joined = this.joined.get(state.key);
    return this.isActiveWire(joined) ? state.nativeSettings : null;
  }
  async settingsUpdate(id, input, guard) {
    const reset = input?.resetModelDefaults === true;
    if (reset && (input.model !== undefined || input.effort !== undefined)) throw new Error("Reset or select a model and effort");
    if (!input || !Object.keys(input).length || !Object.entries(input).every(([key, val]) =>
      (key === "resetModelDefaults" && reset) || ["model", "effort", "accessMode", "queueMode"].includes(key) && typeof val === "string" && val)) throw unavailable(this.label + " settings");
    if (input.queueMode !== undefined && !isQueueMode(input.queueMode)) throw new Error("This queue mode is not available on " + this.label);
    const row = this.store.get(id);
    const editingPair = input.model !== undefined || input.effort !== undefined;
    const catalog = editingPair || input.accessMode !== undefined ? await this.modelCatalog() : null;
    guard();
    if (input.accessMode && !catalog.access.choices.some(choice => choice.id === input.accessMode)) throw new Error("This permission mode is not available on " + this.label);
    const oldModel = row[this.id + "Model"], oldEffort = row[this.id + "Effort"], oldAccess = row[this.id + "AccessMode"], oldQueueMode = row[this.id + "QueueMode"];
    let nextModel = reset ? undefined : oldModel, nextEffort = reset ? undefined : oldEffort;
    if (editingPair) {
      nextModel = input.model ?? this.modelSettings(row).current.model ?? catalog.current;
      const option = catalog.models.find(choice => choice.id === nextModel);
      if (!option) throw new Error("This model is not available on " + this.label);
      if (input.effort && !option.efforts.includes(input.effort)) throw new Error("This Thinking Level is not available for the selected model");
      nextEffort = input.effort ?? (nextModel === oldModel ? oldEffort : undefined);
    }
    const nextAccess = input.accessMode ?? oldAccess;
    const nextQueueMode = input.queueMode ?? oldQueueMode;
    row[this.id + "Model"] = nextModel;
    row[this.id + "Effort"] = nextEffort;
    row[this.id + "AccessMode"] = nextAccess;
    row[this.id + "QueueMode"] = nextQueueMode;
    try { this.store.save({ durable: true }); }
    catch (error) {
      row[this.id + "Model"] = oldModel; row[this.id + "Effort"] = oldEffort;
      row[this.id + "AccessMode"] = oldAccess; row[this.id + "QueueMode"] = oldQueueMode;
      throw error;
    }
    if (reset || editingPair || oldQueueMode !== nextQueueMode) {
      const state = this.sessions.get(row.id);
      if (state) this.update(row, state);
      else this.publish({ type: "sessionChanged", threadId: row.id });
    }
    return { updated: true };
  }
  applyReadback(row, state, result) {
    const settings = readSettings(result), previous = state.nativeSettings;
    state.nativeSettings = settings;
    if (previous?.model !== settings.model || previous?.thought.selected?.id !== settings.thought.selected?.id ||
      previous?.mode !== settings.mode) this.update(row, state);
    return settings;
  }
  async prepareTurn(row, state, guard, accessMode) {
    guard();
    let { model, effort } = this.modelSettings(row).current;
    if (model && !effort) {
      const option = (await this.modelCatalog()).models.find(choice => choice.id === model);
      if (!option) throw new Error("This model is not available on Antigravity");
      effort = supportedDefaultEffort(option);
      guard();
    }
    const client = await this.open(row, state);
    const assertCurrent = () => {
      guard();
      if (!this.isActiveWire(client) || this.joined.get(state.key) !== client) {
        throw Object.assign(new Error("Antigravity disconnected before settings were confirmed. No prompt was sent."), { wireDisconnected: true });
      }
    };
    assertCurrent();
    // Reconfirm the model before changing the Thinking Level.
    const changingEffort = effort && state.nativeSettings?.thought.selected?.id !== effort;
    if (model && (state.nativeSettings?.model !== model || changingEffort)) {
      const result = await client.call("session/set_config_option", { sessionId: state.nativeId, configId: "model", value: model });
      assertCurrent();
      if (this.applyReadback(row, state, result).model !== model) throw new Error("Antigravity did not confirm the selected model. No prompt was sent.");
    }
    if (effort) {
      const native = state.nativeSettings;
      if (!native?.model || !native.thought.choices.some(choice => choice.id === effort))
        throw new Error("This Thinking Level is no longer available for the selected Antigravity model. No prompt was sent.");
      if (native.thought.selected?.id !== effort) {
        const result = await client.call("session/set_config_option", { sessionId: state.nativeId, configId: "thought_level", value: effort });
        assertCurrent();
        const confirmed = this.applyReadback(row, state, result);
        if (confirmed.model !== native.model || confirmed.thought.selected?.id !== effort)
          throw new Error("Antigravity did not confirm the selected Thinking Level. No prompt was sent.");
      }
    }
    if (accessMode === undefined) accessMode = defaultAccessMode(row, state.nativeSettings?.access.choices || []);
    if (accessMode) {
      if (!state.nativeSettings?.access.choices.some(choice => choice.id === accessMode)) throw new Error("This permission mode is no longer available. No prompt was sent.");
      if (state.nativeSettings.access.selected?.id !== accessMode) {
        const result = await client.call("session/set_config_option", { sessionId: state.nativeId, configId: "mode", value: accessMode });
        assertCurrent();
        if (this.applyReadback(row, state, result).access.selected?.id !== accessMode) throw new Error("Antigravity did not confirm the selected permission mode. No prompt was sent.");
      }
    }
    if ((model && state.nativeSettings?.model !== model) || (effort && state.nativeSettings?.thought.selected?.id !== effort))
      throw new Error("Antigravity did not confirm the selected model and Thinking Level. No prompt was sent.");
    return client;
  }
  admissionState(id) {
    const row = this.store.get(id);
    const stop = this.data(row).stopVersion;
    if (this.wire !== undefined) return { stop, generation: this.wire };
    const key = this.workspaceKey(row?.workspace);
    return { stop, generation: `${this.runtimeGeneration}:${this.workspaceGeneration.get(key) || 0}` };
  }
  async requireInputAccount() { if (!this.ready()) throw unavailable(this.label + " on this host"); }
  async canAuthenticateInput() { return this.ready(); }
  hasUnsettledExecution(id) {
    const state = this.sessions.get(id);
    return Boolean(state?.turn || state?.approvals?.size || state?.questions?.size);
  }
  activeTurn(id) { return this.sessions.get(id)?.turn?.id; }
  state(id) {
    const state = this.data(this.store.get(id));
    const retry = this.scheduler.getRetry(id);
    const retrying = Boolean(retry);
    const completedKey = !state.turn && state.turnStatus === "completed" && state.lastTurnId ? state.lastTurnId : null;
    return { status: sessionStatus({ active: Boolean(state.turn), retrying, turnStatus: state.turnStatus }),
      turnStatus: state.turnStatus ?? null,
      completedResult: completedKey ? { key: completedKey, unread: true } : null,
      historyEpoch: state.epoch, activeTurnId: state.turn?.id ?? null, turnKnown: true,
      lastTurnId: state.lastTurnId ?? null,
      turnVersion: state.version,
      inputStopVersion: state.stopVersion,
      approvalCount: state.approvals.size,
      retry,
      stopped: Boolean(state.recovery.stopped), retrying,
      busy: Boolean(state.turn), starting: Boolean(state.turn && !state.turn.client),
      waitingForInput: Boolean(state.approvals.size || state.questions.size) };
  }
  turnIds(id) {
    const row = this.store.get(id), state = this.data(row);
    const seen = new Set();
    const ids = [];
    for (const item of state.items) {
      if (typeof item?.turnId === "string" && item.turnId && !seen.has(item.turnId)) {
        seen.add(item.turnId);
        ids.push(item.turnId);
      }
    }
    return {
      turnIds: ids,
      inProgress: Boolean(state.turn) || state.items.some(item => item.status === "inProgress"),
      bindingKey: state.key,
      hasItems: state.items.length > 0,
    };
  }
  refreshed(id, epoch) {
    void epoch;
    this.scheduler.cancelRetry(id, { notify: false });
    this.scheduler.clearHandled(id);
    const previous = this.sessions.get(id);
    if (previous) {
      const nextFloor = Math.max(this.minVersions.get(id) || 0, previous.version || 0) + 1;
      this.minVersions.set(id, nextFloor);
      const retiredWire = previous.wire;
      const retiredNativeId = previous.nativeId;
      const shouldCloseRetired = Boolean(
        retiredNativeId
        && retiredWire
        && !retiredWire.failure
        && this.isActiveWire(retiredWire)
        && this.joined.get(previous.key) === retiredWire
        && this.capabilitiesForWire(retiredWire)?.sessionCapabilities?.close !== false
      );
      this.sessions.delete(id);
      this.joined.delete(previous.key);
      if (retiredNativeId) {
        if (this.byNative.get(retiredNativeId)?.id === id) this.byNative.delete(retiredNativeId);
        const entry = this.wireEntryFor(retiredWire);
        if (entry?.byNative.get(retiredNativeId)?.id === id) entry.byNative.delete(retiredNativeId);
      }
      previous.bridge?.close?.();
      previous.bridge = null;
      previous.wire = null;
      if (shouldCloseRetired && typeof retiredWire.call === "function") {
        void retiredWire.call("session/close", { sessionId: retiredNativeId }).catch(() => {});
      }
    }
    this.publish({ type: "sessionChanged", threadId: id });
  }
  sessionInfo(id) {
    return { status: this.state(id).status, statusSource: this.label, runtimeLabel: this.label, terminalAvailable: false };
  }
  attach() {}
  synchronize() {}
  receipt(id, requestId, batch) {
    if (this.id !== "antigravity") return null;
    if (!batch || !Array.isArray(batch.members) || !batch.members.length) return null;
    let row, state;
    try {
      row = this.store.get(id);
      state = this.data(row);
    } catch {
      return null;
    }
    if (!state?.nativeId) return null;
    const expected = batch.members.map(member => ({
      uid: member?.id,
      sourceKind: member?.sender?.source === "agent" ? "agent" : member?.sender?.source === "user" ? "human" : "office",
      ...(member?.sender?.id ? { senderId: member.sender.id } : {}),
    }));
    const match = findAgyTranscriptUserInputReceipt(state.nativeId, expected, {
      conversationsDir: this.agyConversationsDir,
      brainDir: this.agyBrainDir,
    });
    if (!match) return null;

    const first = batch.members[0];
    const clientId = first?.sender?.source === "user" && typeof first.id === "string" && first.id ? first.id : requestId;
    const message = typeof first?.message === "string" ? first.message : null;
    let matchedItem = state.items.find(item => item.role === "user" && item.clientId === clientId) || null;
    if (!matchedItem && message !== null) {
      for (let i = state.items.length - 1; i >= 0; i--) {
        const candidate = state.items[i];
        if (candidate.role === "user" && candidate.inboxPending && !candidate.clientId && candidate.content === message) {
          matchedItem = candidate;
          break;
        }
      }
    }
    if (!matchedItem && message !== null) {
      const minTs = Number.isFinite(batch.createdAt) ? batch.createdAt - 5000 : null;
      for (let i = state.items.length - 1; i >= 0; i--) {
        const candidate = state.items[i];
        if (candidate.role === "user" && !candidate.clientId && candidate.content === message &&
            (minTs === null || !Number.isFinite(candidate.timestamp) || candidate.timestamp >= minTs)) {
          matchedItem = candidate;
          break;
        }
      }
    }
    if (matchedItem && (matchedItem.inboxPending || matchedItem.clientId !== clientId)) {
      delete matchedItem.inboxPending;
      matchedItem.clientId = clientId;
      matchedItem.version = ++state.version;
      try { this.save(state); } catch {}
      this.update(row, state);
    }
    const turnId = matchedItem?.turnId || state.lastTurnId || `agy-step-${match.stepIndex ?? "verified"}`;
    return { status: "accepted", turnId };
  }

  archivedFile(nativeThreadId) {
    if (typeof nativeThreadId !== "string" || !nativeThreadId || nativeThreadId.includes("/") || nativeThreadId.includes("\\") || nativeThreadId === "." || nativeThreadId === "..") {
      return null;
    }
    return path.join(this.directory, `${nativeThreadId}.json`);
  }
  readArchivedItems(nativeThreadId) {
    const file = this.archivedFile(nativeThreadId);
    if (!file || !fs.existsSync(file)) return [];
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(stored?.items) ? stored.items : [];
  }
  decorateItems(row, items) {
    return this.replyContext.decorate(row.id, items).map(item => attachMessageAssets(item, row?.workspace));
  }
  messageContext({ threadId, itemId, turnId }) {
    const row = this.store.data.sessions.find(session => session.id === threadId);
    let item = row && this.data(row).items.find(entry => entry.turnId === turnId && entry.id === `${turnId}:${itemId}`);
    if (!item && row && Array.isArray(row.previousConversations) && row.previousConversations.length) {
      const matches = row.previousConversations.filter(entry => Array.isArray(entry.turnIds) && entry.turnIds.includes(turnId));
      if (matches.length > 1) throw new Error("Historical turn identity is ambiguous");
      if (matches.length === 1) {
        item = this.readArchivedItems(matches[0].nativeThreadId)
          .find(entry => entry.turnId === turnId && entry.id === `${turnId}:${itemId}`);
      }
    }
    if (!item) throw unavailable("This message");
    return { threadId, name: row.name, archived: Boolean(row.archived), messageId: item.id,
      messages: this.decorateItems(row, [item]), olderOffset: null, newerOffset: null };
  }
  onWireClosed(key, source) {
    const entry = this.wires.get(key);
    if (!entry || entry.client !== source) return;
    this.wires.delete(key);
    this.workspaceGeneration.set(key, (this.workspaceGeneration.get(key) || 0) + 1);
    const affectedStateKeys = new Set();
    for (const [stateKey, joinedClient] of this.joined.entries()) {
      if (joinedClient === source) {
        this.joined.delete(stateKey);
        affectedStateKeys.add(stateKey);
      }
    }
    const affectedIds = [];
    for (const [id, state] of this.sessions.entries()) {
      if (affectedStateKeys.has(state.key) || state.wire === source) {
        affectedStateKeys.add(state.key);
        state.bridge?.close?.();
        state.bridge = null;
        state.wire = null;
        affectedIds.push(id);
      }
    }
    for (const [nativeId, row] of entry.byNative.entries()) {
      if (this.byNative.get(nativeId)?.id === row.id) this.byNative.delete(nativeId);
    }
    for (const [nativeId, row] of this.byNative.entries()) {
      const state = this.sessions.get(row.id);
      if (!state || affectedStateKeys.has(state.key)) {
        this.byNative.delete(nativeId);
      }
    }
    if (!this.closed) {
      if (this.wires.size === 0) this.stopWireSweep();
      if (!this.available()) this.disconnected?.();
      for (const id of affectedIds) {
        const state = this.sessions.get(id);
        if (state && !state.turn) {
          state.version++;
          this.publish({ type: "sessionChanged", threadId: id });
        }
      }
    }
  }
  async client(workspace) {
    if (this.closed) throw unavailable(this.label + " on this host");
    if (this.connection) return this.connection;
    if (!this.available()) throw unavailable(this.label + " on this host");
    const key = this.workspaceKey(workspace);
    const existing = this.wires.get(key);
    if (existing && !existing.client.failure) {
      if (existing.recyclePending && !this.isWireBusy(key, existing) && !this.isWireMaintenanceHeld(key, existing)) {
        await this.recycleWire(key, existing, existing.recycleReason);
      } else {
        this.touchWire(existing);
        return existing.connection;
      }
    }
    if (this.recycling.has(key)) {
      await this.recycling.get(key).catch(() => {});
      if (this.closed) throw unavailable(this.label + " on this host");
      const raced = this.wires.get(key);
      if (raced && !raced.client.failure) {
        this.touchWire(raced);
        return raced.connection;
      }
    }
    const autoCompactOverride = this.currentAutoCompactOverride();
    const now = this.now();
    const entry = {
      key,
      client: null,
      connection: null,
      capabilities: null,
      byNative: new Map(),
      autoCompactOverride,
      recyclePending: false,
      recycleReason: null,
      createdAt: now,
      lastActivityAt: now,
    };
    const client = this.id === "antigravity"
      ? this.createClient(
          this.command,
          (frame, source) => this.frame(frame, source),
          source => this.onWireClosed(key, source),
          { autoCompactOverride },
        )
      : this.createClient(
          this.command,
          (frame, source) => this.frame(frame, source),
          source => this.onWireClosed(key, source),
        );
    entry.client = client;
    this.wireMeta.set(client, { key });
    entry.connection = client.call("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: "The Office", version: "1" } }).then(result => {
      if (result.protocolVersion !== 1) throw new Error("Unsupported Antigravity ACP protocol version");
      const capabilities = result.agentCapabilities || {};
      const wasStarted = this.started;
      entry.capabilities = capabilities;
      this.agentCapabilities = capabilities;
      this.started = true;
      if (!this.closed && this.wires.get(key)?.client === client && !client.failure) {
        if (!wasStarted) this.recoverAll();
        else this.recoverWorkspace(key);
      }
      return { client, capabilities };
    }).catch(error => {
      if (client.failure && error && typeof error === "object") error.wireDisconnected = true;
      if (this.wires.get(key)?.client === client) this.wires.delete(key);
      void client.close();
      throw error;
    });
    this.wires.set(key, entry);
    this.scheduleWireSweep();
    return entry.connection;
  }
  async open(row, state) {
    let client;
    try {
      const opened = await this.client(row.workspace);
      client = opened.client;
      const capabilities = opened.capabilities;
      this.touchWire(this.wireEntryFor(client));
      if (this.joined.get(state.key) === client) return client;
      state.bridge ||= this.mcpForSession(row.id);
      state.wire = client;
      const params = { cwd: row.workspace, mcpServers: [state.bridge.server, ...this.mcpServers] };
      let result;
      if (state.nativeId) {
        if (!capabilities.sessionCapabilities?.resume) throw unavailable("resume");
        result = await client.call("session/resume", { ...params, sessionId: state.nativeId });
      } else {
        result = await client.call("session/new", params);
        if (typeof result.sessionId !== "string" || !result.sessionId) throw new Error("Antigravity did not return a conversation ID");
        state.nativeId = result.sessionId;
        this.save(state);
      }
      this.joined.set(state.key, client);
      this.byNative.set(state.nativeId, row);
      this.wireEntryFor(client)?.byNative.set(state.nativeId, row);
      this.applyReadback(row, state, result);
      return client;
    } catch (error) {
      if (client?.failure && error && typeof error === "object") error.wireDisconnected = true;
      throw error;
    }
  }
  progressMessages(row) {
    const { items } = this.data(row);
    // AGY records thought chunks as assistant commentary. Only message chunks are public.
    return items.slice(-40).filter(item => item.role === "assistant" && item.phase !== "commentary" && !item.inboxPending);
  }
  history(id, p = {}) {
    const row = this.store.get(id), size = 40;
    if (p.continuous) {
      conversations(row);
      const state = this.data(row);
      const rootVersion = version(row), rootKey = state.key, rootEpoch = state.epoch;
      let selectedVersion = rootVersion, pageCursor;
      if (p.cursor != null) {
        try {
          if (typeof p.cursor !== "string" || p.cursor.length > 16384) throw new Error();
          const saved = JSON.parse(Buffer.from(p.cursor, "base64url").toString());
          if (saved.type !== "office-continuous-v1" || saved.employee !== id || saved.root !== rootKey
            || saved.rootVersion !== rootVersion || saved.rootEpoch !== rootEpoch
            || !Number.isSafeInteger(saved.version) || saved.version < 1 || saved.version > rootVersion
            || (saved.cursor !== null && typeof saved.cursor !== "string")) throw new Error();
          if (p.historyEpoch != null && p.historyEpoch !== rootEpoch) throw new Error();
          selectedVersion = saved.version;
          pageCursor = saved.cursor ?? undefined;
        } catch {
          throw versionChanged("Continuous history cursor changed or belongs to another employee. Reload the latest messages.");
        }
      }
      let visible;
      if (selectedVersion === rootVersion) {
        visible = state.items.filter(item => !item.inboxPending);
      } else {
        const selected = conversation(row, selectedVersion);
        const file = this.archivedFile(selected.nativeThreadId);
        if (!file || !fs.existsSync(file)) {
          if (Array.isArray(selected.turnIds) && selected.turnIds.length > 0) {
            return {
              threadId: row.id,
              messages: [],
              nextCursor: null,
              nextPageVersion: null,
              historyEpoch: rootEpoch,
              conversationVersion: rootVersion,
              pageVersion: selectedVersion,
              readOnly: true,
              historyEnd: "unavailable",
            };
          }
          visible = [];
        } else {
          visible = this.readArchivedItems(selected.nativeThreadId).filter(item => !item.inboxPending);
        }
      }
      const end = pageCursor == null ? visible.length : Number(pageCursor);
      if (!Number.isSafeInteger(end) || end < 0 || end > visible.length) {
        throw new Error("Invalid Antigravity history cursor");
      }
      let start = end, bytes = 0;
      while (start && end - start < size && bytes < 120_000) bytes += Buffer.byteLength(JSON.stringify(visible[--start]));
      const innerNext = start ? String(start) : null;
      const nextVersion = innerNext ? selectedVersion : selectedVersion > 1 ? selectedVersion - 1 : null;
      const nextCursor = nextVersion === null ? null : Buffer.from(JSON.stringify({
        type: "office-continuous-v1",
        employee: id,
        root: rootKey,
        rootVersion,
        rootEpoch,
        version: nextVersion,
        cursor: innerNext,
      })).toString("base64url");
      const readOnly = selectedVersion < rootVersion;
      return {
        threadId: row.id,
        messages: this.decorateItems(row, visible.slice(start, end)).map(message => ({
          ...message,
          conversationVersion: selectedVersion,
          readOnly,
        })),
        nextCursor,
        nextPageVersion: nextVersion,
        historyEpoch: rootEpoch,
        conversationVersion: rootVersion,
        pageVersion: selectedVersion,
        readOnly,
        historyEnd: nextCursor ? undefined : "start",
      };
    }
    if (p.conversationVersion != null) {
      const selected = conversation(row, p.conversationVersion);
      if (!selected.current) {
        const visible = this.readArchivedItems(selected.nativeThreadId).filter(item => !item.inboxPending);
        const epoch = selected.historyEpoch || "0";
        const end = p.cursor == null ? visible.length : Number(p.cursor);
        if (!Number.isSafeInteger(end) || end < 0 || end > visible.length || (p.historyEpoch && epoch !== p.historyEpoch)) throw new Error("Invalid Antigravity history cursor");
        let start = end, bytes = 0;
        while (start && end - start < size && bytes < 120_000) bytes += Buffer.byteLength(JSON.stringify(visible[--start]));
        return { threadId: row.id, conversationVersion: selected.version, historyEpoch: epoch, readOnly: true,
          messages: this.decorateItems(row, visible.slice(start, end)),
          nextCursor: start ? String(start) : null, historyEnd: start ? undefined : "start" };
      }
    }
    const state = this.data(row);
    const visible = state.items.filter(item => !item.inboxPending);
    const end = p.cursor == null ? visible.length : Number(p.cursor);
    if (!Number.isSafeInteger(end) || end < 0 || end > visible.length || (p.historyEpoch && state.epoch !== p.historyEpoch)) throw new Error("Invalid Antigravity history cursor");
    let start = end, bytes = 0;
    while (start && end - start < size && bytes < 120_000) bytes += Buffer.byteLength(JSON.stringify(visible[--start]));
    return { threadId: row.id, historyEpoch: state.epoch, messages: this.decorateItems(row, visible.slice(start, end)),
      nextCursor: start ? String(start) : null, historyEnd: start ? undefined : "start" };
  }
  workActivity(state) {
    const turn = state.turn;
    if (!turn) return null;
    const items = state.items.filter(item => item.turnId === turn.id).map(item => {
      const meta = turn.workMeta?.get(item.id);
      return meta ? { ...item, ...meta } : item;
    });
    const requests = [...state.approvals.values()].map(() => ({ params: { turnId: turn.id }, submitted: false }));
    const questions = [...state.questions.values()].map(question => ({ submitted: Boolean(question.submitted) }));
    return currentWorkActivity({ activeTurnId: turn.id, recovery: { stopped: Boolean(turn.stopped) }, items }, requests, questions);
  }
  snapshot(id, since) {
    const row = this.store.get(id), state = this.data(row);
    const visible = state.items.filter(item => !item.inboxPending);
    const changes = since > 0 ? visible.filter(item => item.version > since).sort((a, b) => a.version - b.version) : visible.slice(-4);
    const items = changes.slice(0, 6);
    const hasMore = changes.length > items.length;
    const native = this.joinedSettings(id);
    return { connected: this.ready(), version: hasMore ? items.at(-1).version : state.version, hasMore, historyEpoch: state.epoch,
      settingsRevision: JSON.stringify([this.modelSettings(row), native?.model ?? null, native?.thought.selected?.id ?? null, native?.mode ?? null, this.queueModeOf(row)]),
      activeTurnId: state.turn?.id ?? null, activeTurnStartedAt: state.turn?.startedAt ?? null,
      workActivity: this.workActivity(state),
      turnStatus: state.turnStatus, error: state.error, stopped: Boolean(state.recovery.stopped),
      tokenUsage: state.tokenUsage || null,
      ...recoverySnapshot({ turnStatus: state.turnStatus, retry: this.scheduler.getRetry(id), recovery: state.recovery, maxAttempts: this.scheduler.maxAttempts }),
      items: this.decorateItems(row, items), approvals: [...state.approvals.values()].slice(0, 2).map(({ ui }) => ui),
      approvalCount: state.approvals.size,
      questions: [...state.questions.values()].slice(0, 3).map(({ ui }) => ui),
      features: { ...features,
        ...this.readDictationStatus(),
        dictationHTTP: true,
        attachments: Boolean(this.agentCapabilities?.promptCapabilities?.image || this.agentCapabilities?.promptCapabilities?.embeddedContext),
        attachmentTypes: this.attachmentTypes(row) } };
  }
  promptCapabilities() {
    return this.agentCapabilities?.promptCapabilities || {};
  }
  attachmentTypes(row) {
    const capability = this.promptCapabilities(row);
    return [...(capability.image ? Object.keys(imageMime) : []), ...(capability.embeddedContext ? Object.keys(textMime) : [])];
  }
  validatePromptInput(message, requestId, hasAttachments) {
    if (typeof message !== "string" || (!message.trim() && !hasAttachments) || Buffer.byteLength(message) > 32_000) {
      throw Object.assign(new Error("Enter message text or attachments, up to 32000 bytes of text."), { code: "INVALID_PARAMS" });
    }
    if (typeof requestId !== "string" || !requestId || requestId.length > 128 || ["__proto__", "prototype", "constructor"].includes(requestId)) {
      throw Object.assign(new Error("An operation ID is required"), { code: "INVALID_PARAMS" });
    }
  }
  enqueueHuman(id, message, requestId, attachments, input) {
    const receipt = this.queueUser({
      recipient: id, requestId, message, attachments,
      sender: { source: "user", name: "You" }, context: input.context || null,
    });
    if (receipt.status === "sent" && receipt.turnId) return { status: "submitted", turnId: receipt.turnId };
    return { status: "queued", journalId: receipt.deliveryId };
  }
  maybeQueueUser(id, message, requestId, attachments, input) {
    if (!this.ready()) throw unavailable(this.label + " on this host");
    this.validatePromptInput(message, requestId, attachments.length > 0);
    const row = this.store.get(id), state = this.data(row);
    const prior = state.items.find(item => item.role === "user" && item.clientId === requestId);
    if (prior) {
      if (prior.content !== message || JSON.stringify(prior.attachments || []) !== JSON.stringify(attachments)) throw Object.assign(new Error("Operation ID conflict"), { code: "USER_SEND_CONFLICT" });
      return { status: "submitted", turnId: prior.turnId };
    }
    if (this.queuedReceipt?.(id, requestId)) return this.enqueueHuman(id, message, requestId, attachments, input);
    if (this.queueModeOf(row) !== "queue") return null;
    if (!state.turn && (state.recovery.stopped || state.uncertain || Boolean(this.scheduler.getRetry(id)) || !this.hasQueued?.(id))) return null;
    if (state.turn?.stopped) throw unavailable("sending while " + this.label + " is stopping");
    input.guard?.();
    return this.enqueueHuman(id, message, requestId, attachments, input);
  }
  send(id, message, requestId, attachments, options = {}) {
    if (options.references?.length || options.beforeUserSend || options.userSend?.sourcePurpose) throw unavailable("References or special dispatch");
    const automaticRetry = options.automaticRetry || null;
    const input = { onlyIfIdle: Boolean(options.onlyIfIdle || options.resumeInterrupted || automaticRetry),
      background: Boolean(options.onlyIfIdle && !options.resumeInterrupted && !automaticRetry),
      automaticRetry,
      context: options.replyContext, trigger: automaticRetry ? "automaticRetry" : options.usage?.trigger,
      originalInputs: options.originalInputs, continuation: Boolean(options.resumeInterrupted || automaticRetry), guard: options.dispatchGuard, runtimeDispatch: options };
    const humanQueueable = Boolean(options.userSend && !options.runtimeHandoff && !input.onlyIfIdle && !options.bufferContinuation && this.queueUser);
    if (!attachments?.length) {
      if (humanQueueable) {
        const queued = this.maybeQueueUser(id, message, requestId, [], input);
        if (queued) return queued;
      }
      return this.prompt(id, message, requestId, input);
    }
    const row = this.store.get(id), state = this.data(row), stopVersion = state.stopVersion;
    if (humanQueueable) {
      if (!this.ready()) throw unavailable(this.label + " on this host");
      this.validatePromptInput(message, requestId, true);
      if (this.queueModeOf(row) === "queue" && state.turn?.stopped) throw unavailable("sending while " + this.label + " is stopping");
    }
    return attachmentBlocks(id, attachments, this.promptCapabilities(this.store.get(id))).then(({ blocks, assets }) => {
      if (state.stopVersion !== stopVersion) throw unavailable("Sending while Antigravity is stopping");
      if (humanQueueable) {
        const queued = this.maybeQueueUser(id, message, requestId, attachments, input);
        if (queued) return queued;
      }
      return this.prompt(id, message, requestId, { ...input, blocks, assets, attachments });
    });
  }
  enqueueBlocked(id, state, { steer = false } = {}) {
    return Boolean((steer ? state.turn?.stopped : state.turn) || state.approvals.size || state.questions.size || state.recovery.stopped || state.uncertain || this.scheduler.getRetry(id) || isNonRetryableModelIssue(state.recovery.modelIssue));
  }
  enqueue(id, message, requestId, context, originalInputs, guard, runtimeDispatch) {
    const steer = Boolean(runtimeDispatch?.steer);
    const first = originalInputs?.[0];
    const human = first?.sourceKind === "human";
    const attachments = human && Array.isArray(first.payload?.attachments) ? first.payload.attachments : [];
    const clientId = human && typeof first?.uid === "string" && first.uid ? first.uid : requestId;
    const input = { onlyIfIdle: !steer, steer, guard, inbox: true, human, clientId, context, originalInputs, runtimeDispatch };
    if (!attachments.length) return this.prompt(id, message, requestId, input);
    const prevented = text => Object.assign(new Error(text), { nativeDispatchPrevented: true });
    if (!this.ready()) throw prevented("Antigravity on this host is unavailable");
    const state = this.data(this.store.get(id)), stopVersion = state.stopVersion;
    if (this.enqueueBlocked(id, state, { steer })) throw prevented("Wait for the conversation to become eligible");
    return attachmentBlocks(id, attachments, this.promptCapabilities(this.store.get(id))).then(({ blocks, assets }) => {
      if (state.stopVersion !== stopVersion || this.enqueueBlocked(id, state, { steer })) throw prevented("Wait for the conversation to become eligible");
      guard?.();
      return this.prompt(id, message, requestId, { ...input, blocks, assets, attachments });
    });
  }
  prompt(id, message, requestId, { onlyIfIdle, compact = false, steer = false, guard, inbox, human = false, clientId = requestId, context, originalInputs, background, automaticRetry = null, trigger, continuation, runtimeDispatch, blocks = [], assets, attachments = [] } = {}) {
    if (!this.ready()) throw unavailable(this.label + " on this host");
    this.validatePromptInput(message, requestId, blocks.length > 0);
    const row = this.store.get(id), state = this.data(row);
    const prevented = message => Object.assign(new Error(message), { nativeDispatchPrevented: true });
    if (inbox && this.enqueueBlocked(id, state, { steer })) throw prevented("Wait for the conversation to become eligible");
    if (automaticRetry) {
      if (this.closed || state.turn || state.recovery.stopped || state.approvals.size || state.questions.size) return { status: "cancelled" };
    } else if (onlyIfIdle && (state.turn || (background && (state.recovery.stopped || state.uncertain || Boolean(this.scheduler.getRetry(id)) || isNonRetryableModelIssue(state.recovery.modelIssue))))) {
      return { status: "busy" };
    }
    const prior = !inbox && state.items.find(item => item.role === "user" && item.clientId === requestId);
    if (prior) {
      if (prior.content !== message || JSON.stringify(prior.attachments || []) !== JSON.stringify(attachments)) throw Object.assign(new Error("Operation ID conflict"), { code: "USER_SEND_CONFLICT" });
      return { status: "submitted", turnId: prior.turnId };
    }
    if (state.approvals.size) throw unavailable("Steer while Antigravity is waiting for approval");
    if (state.questions.size) throw unavailable("Steer while Antigravity is waiting for your answer");
    if (state.turn?.stopped) throw unavailable("sending while " + this.label + " is stopping");
    if (!automaticRetry && !background && !inbox) {
      this.scheduler.cancelRetry(id, { notify: false });
      this.scheduler.clearHandled(id);
    }
    const startedAt = Date.now(), previous = state.turn;
    const turn = previous || { id: crypto.randomUUID(), startedAt, client: null, stopped: false, disconnected: false, written: false,
      pending: new Set(), sequence: 0, latest: null, chunks: new Map(), tools: new Map(),
      thoughts: [], activeThought: null, activeThoughtKey: null, activeMessage: null, activeMessageKey: null, workMeta: new Map() };
    if (previous?.compact) throw unavailable("Steering during compaction");
    if (compact) turn.compact = true;
    if (previous) {
      for (const prior of state.items) {
        if (prior.turnId !== turn.id) continue;
        const meta = turn.workMeta?.get(prior.id) || {};
        if (!meta.workSuppressed) turn.workMeta?.set(prior.id, { ...meta, workSuppressed: true });
      }
    }
    const input = { id: `${turn.id}:${crypto.randomUUID()}`, turnId: turn.id, ...(!inbox ? { clientId: requestId, delivery: "sending" } : { inboxPending: true }),
      role: "user", content: message, ...(attachments.length ? { attachments, assets } : {}), timestamp: startedAt, status: "inProgress", version: state.version + 1 };
    const operation = { input, compact, order: ++turn.sequence, requestId, inbox, human, clientId, context, originalInputs, blocks, runtimeDispatch,
      confirm: null, reject: null, confirmed: false };
    operation.continuation = continuation || trigger === "schedule";
    const handoff = !inbox && runtimeDispatch?.runtimeHandoff;
    const confirmed = handoff || background && trigger !== "schedule" && !inbox
      ? new Promise((resolve, reject) => { operation.confirm = resolve; operation.reject = reject; })
      : null;
    const wasStopped = state.recovery.stopped;
    const before = { turn: state.turn, turnStatus: state.turnStatus, error: state.error, uncertain: state.uncertain, lastTurnId: state.lastTurnId, recovery: { ...state.recovery } };
    state.turn = turn; state.lastTurnId = turn.id; state.items.push(input); state.turnStatus = "inProgress"; state.error = null; state.uncertain = false;
    if (automaticRetry) {
      state.recovery = { ...state.recovery, modelIssue: null };
    } else if (!background && !inbox) {
      state.recovery = { ...state.recovery, attempts: 0, stopped: false, modelIssue: null };
    }
    try { this.save(state); }
    catch (error) {
      state.items.pop(); Object.assign(state, before);
      if (inbox) throw prevented(error.message);
      throw error;
    }
    if (wasStopped && !state.recovery.stopped) this.resumed?.(row.id);
    turn.pending.add(operation);
    turn.activeThought = null; turn.activeThoughtKey = null;
    turn.activeMessage = null; turn.activeMessageKey = null;
    this.update(row, state, true);
    // Register the opening promise and each prompt before yielding to the wire.
    // A busy human input uses the same ACP session and the same Office turn.
    turn.opening ||= this.prepareTurn(row, state, () => {
      if (turn.stopped) throw prevented("Stopped before submission");
      guard?.();
    }, row.antigravityAccessMode);
    const result = this.run(row, state, turn, operation, guard);
    if (inbox) return result;
    void result.catch(() => {});
    if (handoff) return confirmed;
    return { status: "submitted", turnId: turn.id, ...(confirmed ? { confirmation: confirmed } : {}) };
  }
  commitPromptHashes(state, turn, order, nativeId, sent) {
    if (!nativeId || state.nativeId !== nativeId) return false;
    turn.hashOrder ||= { instructions: 0, context: 0 };
    let changed = false;
    if (sent.instructionsHash && order >= turn.hashOrder.instructions) {
      turn.hashOrder.instructions = order;
      if (state.instructionsHash !== sent.instructionsHash || state.instructionsNativeId !== nativeId) {
        state.instructionsHash = sent.instructionsHash;
        state.instructionsNativeId = nativeId;
        changed = true;
      }
    }
    if (sent.contextHash && order >= turn.hashOrder.context) {
      turn.hashOrder.context = order;
      const nextSliceHashes = sent.contextSliceHashes && typeof sent.contextSliceHashes === "object" ? sent.contextSliceHashes : null;
      const slicesChanged = JSON.stringify(state.contextSliceHashes || null) !== JSON.stringify(nextSliceHashes);
      if (state.contextHash !== sent.contextHash || state.contextNativeId !== nativeId || slicesChanged) {
        state.contextHash = sent.contextHash;
        state.contextSliceHashes = nextSliceHashes;
        state.contextNativeId = nativeId;
        changed = true;
      }
    }
    return changed;
  }
  resolveTurnError(state, turn) {
    const outcome = inspectAgyTurnOutcome(state.nativeId, turn.agyStepBefore, {
      conversationsDir: this.agyConversationsDir,
    });
    if (outcome.known) return outcome.error;
    return classifyAntigravityWarning(turn);
  }
  async run(row, state, turn, operation, guard) {
    let result, failure, written = false;
    try {
      turn.client = await turn.opening;
      if (turn.stopped) throw Object.assign(new Error("Stopped before submission"), { nativeDispatchPrevented: true });
      guard?.();
      operation.binding = this.taskScope(row.id);
      if (operation.context || operation.continuation) {
        this.replyContext.prepare(row.id, operation.requestId, operation.context, operation.continuation ? "continue" : "handoff");
      }
      const company = this.store.companyContext?.(row.id);
      const packet = operation.compact ? {} : this.store.contextPacket(row, {
        tasks: this.store.todoContext?.(row.id),
        company,
      }) || {};
      const nativeId = state.nativeId || null;
      const rawInstructions = typeof this.instructions === "function" ? this.instructions(row, company) : this.instructions;
      const instructionsText = typeof rawInstructions === "string" && rawInstructions ? rawInstructions : "";
      const instructionsHash = promptSectionHash(instructionsText);
      const sendInstructions = !operation.compact && Boolean(instructionsHash) && (state.instructionsNativeId !== nativeId || state.instructionsHash !== instructionsHash);
      const useSlices = Array.isArray(packet.slices) && packet.slices.length > 0;
      let contextTexts = [];
      let contextHash = null;
      let contextSliceHashes = null;
      let sendContext = false;
      if (useSlices) {
        const reboundContext = state.contextNativeId !== nativeId;
        const diff = diffContextSlices(packet, {
          sliceHashes: reboundContext ? null : state.contextSliceHashes,
          contextHash: reboundContext ? null : state.contextHash,
          contextSlicesHash: reboundContext ? null : state.contextHash,
        }, { rebound: reboundContext });
        contextTexts = diff.changedSlices.map(slice => slice.text);
        sendContext = contextTexts.length > 0;
        contextHash = diff.nextContextHash;
        contextSliceHashes = diff.nextSliceHashes;
      } else {
        const contextText = typeof packet.contextText === "string" && packet.contextText ? packet.contextText : "";
        contextHash = contextText ? (typeof packet.contextHash === "string" && packet.contextHash ? packet.contextHash : promptSectionHash(contextText)) : null;
        sendContext = Boolean(contextHash) && (state.contextNativeId !== nativeId || state.contextHash !== contextHash);
        if (sendContext) contextTexts = [contextText];
      }
      const text = [
        operation.input.content || "Review the attached material.",
        sendInstructions ? instructionsText : null,
        ...contextTexts,
        operation.runtimeDispatch?.handoffContext || null,
        ...(operation.originalInputs?.length ? ["Original Office message identities: " + JSON.stringify(operation.originalInputs.map(({ uid, sourceKind, senderId }) => ({ uid, sourceKind, senderId })))] : []),
      ].filter(Boolean);
      operation.runtimeDispatch?.onDispatch?.();
      written = true;
      operation.written = true;
      turn.written = true;
      if (this.id === "antigravity" && turn.agyStepBefore === undefined) {
        turn.agyStepBefore = readLatestAgyStepIndex(state.nativeId, { conversationsDir: this.agyConversationsDir });
      }
      const response = await turn.client.call("session/prompt",
        { sessionId: state.nativeId, ...(operation.compact ? {compact:true}:{}), prompt: [{ type: "text", text: text.join("\n\n") }, ...operation.blocks] }, 0);
      if (!stopReasons.has(response.stopReason)) throw new Error("Antigravity returned no recognized prompt outcome");
      result = response;
      if (response.usage) this.recordPromptUsage(state, turn, response.usage);
      const turnError = result.stopReason === "end_turn" ? this.resolveTurnError(state, turn) : null;
      if (result.stopReason === "end_turn" && (!turn.latest || operation.order >= turn.latest.order)) {
        turn.resolvedError = turnError;
      }
      if (result.stopReason !== "cancelled" && !turnError) {
        const committed = this.commitPromptHashes(state, turn, operation.order, nativeId, {
          ...(sendInstructions ? { instructionsHash } : {}),
          ...(sendContext ? { contextHash, contextSliceHashes } : {}),
        });
        if (committed && turn.pending.size > 1) {
          try { this.save(state); } catch {}
        }
      }
      // Confirm inbox items once the corresponding live prompt result arrives
      // (single-operation turns already confirm on the first live ACP frame).
      this.confirm(row, turn, operation);
      if (operation.inbox && operation.input.inboxPending) {
        delete operation.input.inboxPending;
        operation.input.clientId = operation.clientId || operation.requestId;
      }
      if (!turn.latest || operation.order > turn.latest.order) turn.latest = { order: operation.order, reason: result.stopReason };
    } catch (error) {
      failure = error;
      if (written && !operation.confirmed && this.id === "antigravity" && operation.originalInputs?.length) {
        this.confirmOperationFromTranscript(row, state, turn, operation);
      }
      operation.reject?.(error);
      if (!written) error.nativeDispatchPrevented = true;
      if (!turn.stopped) state.error = error.message;
      // Losing the wire leaves native execution interrupted and recoverable via
      // Continue ("Continue where you left off."), never replaying the original input.
      if (turn.client?.failure || error?.wireDisconnected || (this.wire ? Boolean(this.wire.failure) : !this.ready())) turn.disconnected = true;
      if (!written && guard) state.items.splice(state.items.indexOf(operation.input), 1);
    } finally {
      turn.pending.delete(operation);
      operation.input.status = result ? (result.stopReason === "cancelled" ? "interrupted" : "completed") : (turn.disconnected ? "interrupted" : "failed");
      if (!result && !operation.confirmed && !operation.inbox) {
        operation.input.delivery = written && turn.client?.failure ? "unknown" : "failed";
      }
      operation.input.version = ++state.version;
      if (turn.pending.size) {
        this.update(row, state, true);
      } else {
        this.finish(row, state, turn);
      }
    }
    if (failure) throw failure;
    // Return the Office turn ID after agy proves this request ran. No ACP
    // queue ID, original-message ID or reconnect receipt is invented.
    return { status: "accepted", turnId: turn.id };
  }
  confirm(row, turn, operation, live = false) {
    if (!operation || operation.confirmed || !operation.binding) return;
    operation.confirmed = true;
    operation.runtimeDispatch?.onAccepted?.({ turnId: turn.id });
    const state = this.data(row);
    if (operation.inbox) {
      delete operation.input.inboxPending;
      operation.input.clientId = operation.clientId || operation.requestId;
      operation.input.version = ++state.version;
      try { this.save(state); } catch {}
      this.publish({ type: "sessionChanged", threadId: row.id });
      this.publish({ type: "deliveryObserved", threadId: row.id, requestId: operation.requestId, startsTurn: live && operation.order === 1 && !turn.stopped, receipt: { turnId: turn.id } });
    } else {
      delete operation.input.delivery;
      operation.input.version = ++state.version;
    }
    this.replyContext.record(row.id, operation.input, operation.requestId);
    const scope = operation.binding;
    const delivery = operation.context?.deliveries?.[0];
    const sameScope = !operation.inbox || operation.human || (delivery?.taskId === scope.todoId && delivery?.phaseId === scope.runningPhaseId && delivery?.handoffId === scope.handoffId);
    if (operation.order === 1 && sameScope) {
      this.publish({ type: "turnDispatched", binding: { agentId: row.id, turnId: turn.id,
        taskId: scope.todoId, phaseId: scope.runningPhaseId, activityId: scope.activityId,
        handoffId: scope.handoffId, activityRole: scope.activityRole, previousTurnId: scope.activityTurnId,
        mode: "start", dispatchedAt: turn.startedAt } });
    }
    operation.confirm?.({ status: "started", turnId: turn.id });
  }
  expectedIdentitiesFor(operation) {
    if (!Array.isArray(operation?.originalInputs) || !operation.originalInputs.length) return null;
    return operation.originalInputs.map(({ uid, sourceKind, senderId }) => ({
      uid,
      ...(sourceKind ? { sourceKind } : {}),
      ...(senderId ? { senderId } : {}),
    }));
  }
  confirmOperationFromTranscript(row, state, turn, operation) {
    if (this.id !== "antigravity" || !state?.nativeId || !operation || operation.confirmed || !operation.written) return false;
    const expected = this.expectedIdentitiesFor(operation);
    if (!expected) return false;
    const match = findAgyTranscriptUserInputReceipt(state.nativeId, expected, {
      conversationsDir: this.agyConversationsDir,
      brainDir: this.agyBrainDir,
    });
    if (!match) return false;
    this.confirm(row, turn, operation, false);
    return true;
  }
  confirmSteersFromTranscript(row, state, turn) {
    if (this.id !== "antigravity" || !state?.nativeId || !turn || turn.sequence <= 1) return;
    const candidates = [];
    for (const op of turn.pending) {
      if (op.order > 1 && !op.confirmed && op.written && op.originalInputs?.length) candidates.push(op);
    }
    if (!candidates.length) return;
    const sig = readAgyTranscriptSignature(state.nativeId, {
      conversationsDir: this.agyConversationsDir,
      brainDir: this.agyBrainDir,
    });
    if (!sig || sig === turn.lastTranscriptSignature) return;
    turn.lastTranscriptSignature = sig;
    for (const op of candidates) {
      this.confirmOperationFromTranscript(row, state, turn, op);
    }
  }
  confirmSingle(row, turn) {
    if (turn.sequence === 1) this.confirm(row, turn, turn.pending.values().next().value, true);
  }
  confirmLiveFrame(row, state, turn) {
    if (turn.sequence === 1) this.confirmSingle(row, turn);
    else this.confirmSteersFromTranscript(row, state, turn);
  }
  finish(row, state, turn) {
    const reason = turn.latest?.reason;
    const disconnected = Boolean(turn.disconnected || turn.client?.failure);
    let status;
    if (disconnected) {
      status = "interrupted";
    } else if (reason === "cancelled" || (turn.stopped && !reason)) {
      status = "interrupted";
    } else if (reason === "end_turn" && !turn.stopped) {
      const warning = turn.resolvedError !== undefined ? turn.resolvedError : this.resolveTurnError(state, turn);
      if (warning) {
        status = "failed";
        state.error = warning.additionalDetails ? `${warning.message} ${warning.additionalDetails}` : warning.message;
        state.recovery = {
          ...state.recovery,
          modelIssue: {
            layer: "model",
            turnId: turn.id,
            phase: warning.phase,
            code: warning.code,
            message: warning.message,
            ...(warning.additionalDetails ? { additionalDetails: warning.additionalDetails } : {}),
            source: warning.source || "acp-warning",
            willRetry: false,
            attempt: null,
            maxAttempts: null,
            nextRetryAt: null,
          },
        };
      } else {
        status = "completed";
        state.error = null;
        state.recovery = { ...state.recovery, attempts: 0, modelIssue: null };
        this.scheduler.clearHandled(row.id);
      }
    } else {
      status = "failed";
      state.error ||= turn.stopped ? this.label + " did not confirm cancellation." : `${this.label} ended the turn: ${reason || "unknown result"}.`;
    }
    state.lastTurnId = turn.id;
    state.turnStatus = status;
    state.uncertain = Boolean(turn.written && disconnected);
    state.approvals.clear();
    state.questions.clear();
    for (const item of [...turn.chunks.values(), ...turn.tools.values(), ...turn.thoughts]) {
      if (item.status === "inProgress") item.status = status;
      item.version = ++state.version;
    }
    state.turn = null;
    let saveFailed = false;
    try { this.save(state); }
    catch {
      saveFailed = true;
      state.recovery = { ...state.recovery, stopped: true };
      state.error = this.label + " result could not be saved. Check the conversation before retrying.";
    }
    this.update(row, state, true);
    const wireKey = this.wireMeta.get(turn.client || state.wire)?.key ?? this.workspaceKey(row.workspace);
    this.touchWire(this.wires.get(wireKey));
    this.maybeRecycleWire(wireKey);
    this.publish({ type: "turnEnded", threadId: row.id, turnId: turn.id, status, error: state.error, uncertain: state.uncertain });
    if (!saveFailed && (status === "failed" || status === "interrupted")) {
      this.scheduler.scheduleRetry(row.id, { id: turn.id, status });
    }
  }
  stop(id, turnId, options = {}) {
    const row = this.store.get(id), state = this.data(row), turn = state.turn;
    if (turnId && turn?.id !== turnId) throw unavailable("Stop for a turn that is no longer running");
    const persistStopped = options?.persistStopped !== false;
    if (turn?.stopped && (!persistStopped || state.recovery.stopped)) return { status: "stopping" };
    this.scheduler.cancelRetry(id, { notify: false });
    if (persistStopped) state.recovery = { ...state.recovery, stopped: true };
    state.stopVersion++;
    if (turn) turn.stopped = true;
    this.save(state);
    if (turn?.client && !turn.client.failure) {
      turn.client.notify("session/cancel", { sessionId: state.nativeId });
      for (const approval of state.approvals.values()) turn.client.answer(approval.id, { outcome: { outcome: "cancelled" } });
      state.approvals.clear();
      for (const question of state.questions.values()) turn.client.answer(question.id, { action: "cancel" });
      state.questions.clear();
    }
    this.update(row, state, true);
    return { status: turn ? "stopping" : "stopped" };
  }
  async recover(id) {
    const row = this.store.get(id), state = this.data(row);
    if (state.turn) return;
    if (state.turnStatus === "failed" || state.turnStatus === "interrupted") {
      const turnId = state.lastTurnId || state.items.at(-1)?.turnId || `persisted-${state.epoch}`;
      this.scheduler.scheduleRetry(id, { id: turnId, status: state.turnStatus });
    }
  }
  scheduleRecovery(id) { void this.recover(id); }
  cancelRecovery(id) { this.scheduler.cancelRetry(id); }
  recoverWorkspace(key) {
    if (this.closed || typeof this.store?.list !== "function") return;
    for (const row of this.store.list()) {
      if ((row.runtimeProvider === this.id || this.sessions.has(row.id)) && this.workspaceKey(row.workspace) === key) {
        void this.recover(row.id).catch(() => {});
      }
    }
  }
  recoverAll() {
    if (this.closed || typeof this.store?.list !== "function") return;
    for (const row of this.store.list()) {
      if (row.runtimeProvider === this.id || this.sessions.has(row.id)) {
        void this.recover(row.id).catch(() => {});
      }
    }
  }
  async restore(stopping = () => false) {
    const rows = this.store.list().filter(row => row.runtimeProvider === this.id);
    for (const row of rows) {
      if (stopping()) break;
      try {
        await this.recover(row.id);
        this.publish({ type: "sessionChanged", threadId: row.id });
      } catch (error) {
        console.warn(`Could not restore ${this.label} session status ${row.id}: ${error.message}`);
      }
    }
  }
  replyApproval(id, requestId, decision) {
    const row = this.store.get(id);
    const state = this.data(row), approval = state.approvals.get(requestId);
    if (!approval || !state.turn?.client || !approval.ui.decisions.includes(decision)) throw new Error("This approval or decision is no longer available");
    const selected = approval.options.find(o => o.kind === (decision === "accept" ? "allow_once" : "reject_once"));
    state.turn.client.answer(approval.id, { outcome: selected ?
      { outcome: "selected", optionId: selected.optionId } : { outcome: "cancelled" } });
    state.approvals.delete(requestId);
    if (!selected) return this.stop(id, state.turn.id);
    this.update(row, state, true);
    return { submitted: true };
  }
  replyQuestions(id, promptId, answers) {
    const row = this.store.get(id);
    const state = this.data(row), entry = state.questions.get(String(promptId));
    if (!entry || entry.submitted || !state.turn?.client || state.turn.client.failure) {
      throw new Error("问题已结束或答案已提交，请核对当前会话");
    }
    const content = buildElicitationContent(entry.fields, answers);
    state.turn.client.answer(entry.id, { action: "accept", content });
    entry.submitted = true;
    state.questions.delete(String(promptId));
    this.update(row, state, true);
    return { status: "submitted" };
  }
  frame(frame, source) {
    if (!this.isActiveWire(source)) return;
    const params = frame.params || {};
    const wireEntry = this.wireEntryFor(source);
    this.touchWire(wireEntry);
    const row = wireEntry ? wireEntry.byNative.get(params.sessionId) : this.byNative.get(params.sessionId);
    const state = row && this.data(row);
    if (state && this.joined.has(state.key) && this.joined.get(state.key) !== source) return;
    const turn = state?.turn;
    if (frame.method === "session/request_permission" && frame.id !== undefined) {
      if (!turn || turn.stopped) return source.answer(frame.id, { outcome: { outcome: "cancelled" } });
      this.confirmLiveFrame(row, state, turn);
      const automatic = autoOfficePermission({ capabilities: this.capabilitiesForWire(source), settings: state.nativeSettings,
        bridge: state.bridge, actorId: row.id, request: params });
      if (automatic) return source.answer(frame.id, { outcome: { outcome: "selected", optionId: automatic.optionId } });
      const requestId = crypto.randomUUID(), options = Array.isArray(params.options) ? params.options : [];
      const title = typeof params.toolCall?.title === "string" ? params.toolCall.title : "";
      const detail = JSON.stringify(params.toolCall?.rawInput ?? null);
      const subject = title.slice(0, 2000);
      const decisions = [options.some(o => o.kind === "reject_once") ? "decline" : "cancel"];
      if (subject && title.length <= 2000 && detail.length <= 4000 && options.some(o => o.kind === "allow_once")) decisions.unshift("accept");
      state.approvals.set(requestId, { id: frame.id, options, ui: { requestId, method: "runtime/toolPermission",
        summary: { ...(typeof params.toolCall?.name === "string" ? { tool: params.toolCall.name } : {}),
          message: subject || "Antigravity did not identify this tool request." },
        params: { message: subject || "Antigravity did not identify this tool request." }, details: detail === "null" ? undefined : detail.slice(0, 4000), supported: true, decisions } });
      this.update(row, state, true); return;
    }
    if (frame.method === "elicitation/create" && frame.id !== undefined) {
      if (!turn || turn.stopped) return source.answer(frame.id, { action: "cancel" });
      this.confirmLiveFrame(row, state, turn);
      const requestId = crypto.randomUUID();
      const parsed = parseElicitationRequest(params, requestId);
      if (!parsed) return source.answer(frame.id, { action: "decline" });
      state.questions.set(requestId, { id: frame.id, toolCallId: params.toolCallId || null, submitted: false, fields: parsed.fields, ui: parsed.ui });
      this.update(row, state, true); return;
    }
    if (frame.id !== undefined) { source.reject(frame.id); return; }
    if (!state || frame.method !== "session/update") return;
    const update = params.update || {};
    if (update.sessionUpdate === "config_option_update") {
      if (this.joined.get(state.key) === source && state.nativeId === params.sessionId &&
        Array.isArray(update.configOptions)) this.applyReadback(row, state, update);
      return;
    }
    if (update.sessionUpdate === "usage_update") {
      if (this.joined.get(state.key) === source && state.nativeId === params.sessionId) {
        this.recordUsageUpdate(row, state, update);
      }
      return;
    }
    if (!turn) return;
    if (["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(update.sessionUpdate)) this.confirmLiveFrame(row, state, turn);
    const version = state.version + 1;
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
      if (!update.content.text) return;
      turn.activeThought = null; turn.activeThoughtKey = null;
      const key = typeof update.messageId === "string" && update.messageId ? update.messageId : null;
      let item = key
        ? turn.chunks.get(key) || null
        : turn.activeMessage && state.items.at(-1) === turn.activeMessage && turn.activeMessageKey === null ? turn.activeMessage : null;
      if (!item) {
        const index = turn.chunks.size;
        item = { id: turn.id + ":msg-" + index, turnId: turn.id, role: "assistant",
          content: "", status: "inProgress", timestamp: Date.now() };
        turn.chunks.set(key || "response:" + index, item); state.items.push(item);
        this.replyContext.record(row.id, item);
      }
      turn.activeMessage = item; turn.activeMessageKey = key;
      item.content = (item.content + update.content.text).slice(0, 32_000); item.version = version;
      this.update(row, state);
    } else if (update.sessionUpdate === "agent_thought_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
      if (!update.content.text) return;
      turn.activeMessage = null; turn.activeMessageKey = null;
      const key = typeof update.messageId === "string" && update.messageId ? update.messageId : null;
      let item = turn.activeThought && state.items.at(-1) === turn.activeThought && turn.activeThoughtKey === key ? turn.activeThought : null;
      if (!item) {
        item = { id: turn.id + ":thought-" + turn.thoughts.length, turnId: turn.id, role: "assistant",
          phase: "commentary", content: "", status: "inProgress", timestamp: Date.now() };
        turn.thoughts.push(item); state.items.push(item);
        turn.activeThought = item; turn.activeThoughtKey = key;
      }
      if (item.content.length >= 32_000) {
        if (item.truncated) return;
        item.truncated = true;
      } else {
        const next = item.content + update.content.text;
        item.content = next.slice(0, 32_000);
        if (next.length > 32_000) item.truncated = true;
      }
      item.version = version;
      this.update(row, state);
    } else if (["tool_call", "tool_call_update"].includes(update.sessionUpdate) && typeof update.toolCallId === "string") {
      let item = turn.tools.get(update.toolCallId);
      if (!item && update.sessionUpdate === "tool_call") {
        turn.activeThought = null; turn.activeThoughtKey = null;
        turn.activeMessage = null; turn.activeMessageKey = null;
        item = { id: turn.id + ":tool-" + turn.tools.size, turnId: turn.id, role: "tool", content: "",
          status: "inProgress", timestamp: Date.now() };
        turn.tools.set(update.toolCallId, item); state.items.push(item);
      }
      if (!item) return;
      const meta = turn.workMeta?.get(item.id) || {};
      const rawTool = { ...(meta.rawTool || {}), ...(update.name ? { name: update.name } : {}),
        ...(update.kind ? { kind: update.kind } : {}), ...(update.title ? { title: update.title } : {}),
        ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
        ...(Array.isArray(update.locations) ? { locations: update.locations } : {}) };
      const action = workAction({ type: "acpToolCall", ...rawTool }, this.workContext);
      if (action) item.workSummary = action;
      if (typeof update.title === "string") item.content = update.title.slice(0, 1000);
      if (item.status === "inProgress" && (update.status === "completed" || update.status === "failed" || update.status === "cancelled")) {
        item.status = update.status === "cancelled" ? "failed" : update.status;
      }
      turn.workMeta?.set(item.id, { ...meta, rawTool, workAction: action || meta.workAction || null,
        workObserved: true, workStartedVersion: meta.workStartedVersion ?? version });
      this.observeDelegation(row, state, item, update);
      item.version = version; this.update(row, state);
    }
  }
  listSubagents({ threadId }) {
    const state = this.data(this.store.get(threadId));
    return { threadId, agents: [], activities: [...state.subagentActivities.values()] };
  }
  observeDelegation(row, state, item, update) {
    const activities = state.subagentActivities, previous = activities.get(item.id);
    if (!previous && (update.sessionUpdate !== "tool_call" || update.name !== "invoke_subagent")) return;
    // These phases describe the parent's delegation call, never a child process.
    const phase = update.status === "completed" ? "callFinished" : update.status === "failed" ? "callFailed" : "requested";
    if (previous && (previous.phase !== "requested" || phase === "requested")) return;
    const role = update.rawInput?.Role;
    const title = previous?.title || (typeof role === "string" ? role.slice(0, 120) : "");
    const activity = { id: item.id, title, phase };
    activities.set(item.id, activity);
    if (activities.size > MAX_SUBAGENT_ACTIVITIES) activities.delete(activities.keys().next().value);
    this.publish({ type: "subagentActivity", threadId: row.id, activity, ...(this.id === "deepseek" && phase !== "requested" ? { reloadChildren: true } : {}) });
  }
  async closeSession(row) {
    this.scheduler.cancelRetry(row.id, { notify: false });
    this.scheduler.clearHandled(row.id);
    const state = this.sessions.get(row.id), client = this.joined.get(state?.key);
    state?.bridge?.close?.();
    if (state) state.bridge = null;
    if (!state?.nativeId || !client || client.failure) {
      if (state) {
        this.joined.delete(state.key);
        if (state.nativeId) {
          if (this.byNative.get(state.nativeId)?.id === row.id) this.byNative.delete(state.nativeId);
          const entry = this.wireEntryFor(client || state.wire);
          if (entry?.byNative.get(state.nativeId)?.id === row.id) entry.byNative.delete(state.nativeId);
        }
        state.wire = null;
      }
      this.sessions.delete(row.id);
      return;
    }
    await client.call("session/close", { sessionId: state.nativeId }).catch(() => {});
    this.joined.delete(state.key);
    if (this.byNative.get(state.nativeId)?.id === row.id) this.byNative.delete(state.nativeId);
    const entry = this.wireEntryFor(client);
    if (entry?.byNative.get(state.nativeId)?.id === row.id) entry.byNative.delete(state.nativeId);
    state.wire = null;
    this.sessions.delete(row.id);
  }
  async close() {
    this.closed = true;
    this.stopWireSweep();
    this.runtimeGeneration++;
    this.scheduler.close();
    this.modelProbe = null;
    const toClose = new Set();
    if (this.process && typeof this.process.close === "function") toClose.add(this.process);
    if (this.wire && typeof this.wire.close === "function") toClose.add(this.wire);
    for (const entry of this.wires.values()) {
      if (entry.client && typeof entry.client.close === "function") toClose.add(entry.client);
    }
    for (const client of this.ephemeralClients) {
      if (client && typeof client.close === "function") toClose.add(client);
    }
    const pendingRecycles = [...this.recycling.values()];
    this.wires.clear();
    this.recycling.clear();
    this.lastRssRecycleAt.clear();
    this.ephemeralClients.clear();
    this.joined.clear();
    this.byNative.clear();
    for (const state of this.sessions.values()) {
      state.bridge?.close?.();
      state.bridge = null;
      state.wire = null;
    }
    await Promise.allSettled([...pendingRecycles, ...[...toClose].map(wire => wire.close())]);
  }
}
module.exports = { AntigravitySessionRuntime, normalizeWorkspaceKey, classifyAntigravityWarning, parseElicitationRequest, buildElicitationContent };
