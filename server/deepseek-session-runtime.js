"use strict";

const execFile = require("node:util").promisify(require("node:child_process").execFile);
const { ClaudeCodeClient, skillDescriptions } = require("./claude-code-client");
const { boundHistoryMessages } = require("./codex-session-history");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { AntigravitySessionRuntime } = require("./antigravity-session-runtime");
const { deepseek: current, deepseekOverrides } = require("./office-runtime-profiles");
const models = [
  { id: current.model, name: "DeepSeek Flash (1M)", efforts: ["high", "max"], defaultEffort: "max" },
  { id: "deepseek-v4-pro[1m]", name: "DeepSeek V4 Pro (1M)", efforts: ["high", "max"], defaultEffort: "max" },
];
const modes = [
  { id: "default", name: "Default" },
  { id: "plan", name: "Plan" },
  { id: "acceptEdits", name: "Auto-accept file edits" },
  { id: "bypassPermissions", name: "Full access" },
];

function deepseekKey(value) {
  const key = value?.trim();
  if (!key) throw new Error("Run node scripts/import-deepseek-key.mjs or set DEEPSEEK_API_KEY for the Office Gateway.");
  const cli = process.env.CLAW3D_OFFICE_CLAUDE_BIN;
  if (cli) {
    if (!path.isAbsolute(cli)) throw new Error("CLAW3D_OFFICE_CLAUDE_BIN must be an absolute path");
    fs.accessSync(cli, fs.constants.X_OK);
    if (!fs.statSync(cli).isFile()) throw new Error("Choose a Claude Code executable");
  }
  return key;
}

class DeepSeekSessionRuntime extends AntigravitySessionRuntime {
  constructor(options) {
    const key = deepseekKey(options.apiKey);
    const root = path.join(options.directory, "claude-sessions");
    super({
      ...options,
      maxAutoRetries: 0,
      createClient: (_, emit) =>
        new ClaudeCodeClient({
          root,
          emit,
          profile: { ...deepseekOverrides, ANTHROPIC_AUTH_TOKEN: key },
          query: this.query,
        }),
    });
    this.id = "deepseek";
    this.label = "Claude Code · DeepSeek";
    this.directory = path.join(options.directory, this.id);
    this.query = options.query;
    this.configRoot = root;
    this.readBalance = async () => {
      try {
        const response = await (options.fetch ?? fetch)("https://api.deepseek.com/user/balance", {
          headers: { Authorization: "Bearer " + key },
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) return { status: "failed" };
        const data = await response.json();
        const balances = data.balance_infos
          .filter(
            (b) =>
              ["CNY", "USD"].includes(b.currency) &&
              typeof b.total_balance === "string" &&
              /^-?\d+(?:\.\d+)?$/.test(b.total_balance),
          )
          .map((b) => b.total_balance + " " + b.currency);
        return balances.length ? { status: "available", balances } : { status: "unavailable" };
      } catch {
        return { status: "failed" };
      }
    };
  }
  async start() {
    this.query ??= (await import("@anthropic-ai/claude-agent-sdk")).query;
    await super.start();
  }
  available() {
    return Boolean(this.query);
  }
  quota() {
    return this.readBalance();
  }
  async readChildren(threadId, parent, child, before) {
    const state = this.data(this.store.get(threadId));
    if (typeof parent !== "string" || state.nativeId !== parent || !/^[a-f0-9-]{36}$/i.test(parent))
      throw new Error("Invalid Claude parent");
    let result;
    try {
      const { stdout } = await execFile(
        process.execPath,
        [path.join(__dirname, "claude-subagents.mjs"), parent, ...(child ? [child] : []), ...(before ? [before] : [])],
        {
          env: { CLAUDE_CONFIG_DIR: path.join(this.configRoot, parent) },
          timeout: 10000,
          maxBuffer: 3000000,
        },
      );
      result = JSON.parse(stdout);
    } catch {
      throw new Error("Claude child history unavailable");
    }
    if (this.data(this.store.get(threadId)) !== state || state.nativeId !== parent)
      throw new Error("Claude session changed");
    return result;
  }
  async listSubagents({ threadId }) {
    const result = super.listSubagents({ threadId });
    const parentThreadId = this.data(this.store.get(threadId)).nativeId;
    if (parentThreadId)
      result.agents = (await this.readChildren(threadId, parentThreadId)).map((childThreadId) => ({
        parentThreadId,
        childThreadId,
        historyAvailable: true,
        status: "unknown",
        observedAt: Date.now(),
      }));
    return result;
  }
  async subagentHistory({ threadId, parentThreadId, childThreadId, proof, cursor }) {
    if (proof !== "native-parent" || typeof childThreadId !== "string" || !/^[\w-]{1,128}$/.test(childThreadId))
      throw new Error("Invalid Claude child");
    let before;
    if (cursor != null) {
      try {
        if (typeof cursor !== "string" || cursor.length > 1000) throw Error();
        const saved = JSON.parse(Buffer.from(cursor, "base64url").toString());
        if (
          saved.parentThreadId !== parentThreadId ||
          saved.childThreadId !== childThreadId ||
          typeof saved.before !== "string" ||
          !/^[\w-]{1,128}$/.test(saved.before)
        )
          throw Error();
        before = saved.before;
      } catch {
        throw Error("Invalid Claude history cursor");
      }
    }
    const page = await this.readChildren(threadId, parentThreadId, childThreadId, before);
    const messages = page.messages;
    return {
      threadId,
      parentThreadId,
      childThreadId,
      readOnly: true,
      status: "unknown",
      observedAt: Date.now(),
      messages: boundHistoryMessages(messages),
      nextCursor: page.before
        ? Buffer.from(JSON.stringify({ parentThreadId, childThreadId, before: page.before })).toString("base64url")
        : null,
    };
  }
  capabilities() {
    return { ...super.capabilities(), claudeTools: this.ready() };
  }
  idleSource(id) {
    const row = this.store.get(id),
      state = this.data(row);
    if (
      !state.nativeId ||
      state.turn ||
      state.uncertain ||
      this.scheduler.getRetry(id) ||
      state.turnStatus !== "completed"
    )
      throw Error("Wait for a completed Claude conversation");
    return { row, state };
  }
  commands({ kind, query }) {
    if (kind !== "command") throw Error("Claude offers slash commands only");
    const commands = {
      compact: "Compact Claude context",
      fork: "Branch this conversation",
      mcp: "Last Claude MCP status",
      skills: "List managed skills",
      model: "Model settings",
      permissions: "Permission mode",
      status: "Session status",
      rename: "Rename this chat",
      ...skillDescriptions,
    };
    return {
      options: Object.entries(commands)
        .filter(([name]) => name.startsWith(query || ""))
        .map(([id, description]) => ({ id, kind, name: "/" + id, description })),
    };
  }
  mcpStatus(id) {
    const state = this.data(this.store.get(id));
    const servers = state.wire?.sessions.get(state.nativeId)?.servers;
    if (!servers) throw Error("No Claude MCP observation yet. Send a message first.");
    return { servers };
  }
  compact(id, requestId) {
    this.idleSource(id);
    return this.prompt(id, "/compact", requestId, { onlyIfIdle: true, compact: true });
  }
  async fork(input, guard) {
    if (input.lastTurnId !== undefined) throw Error("Claude forks the current conversation only");
    const { row, state } = this.idleSource(input.threadId);
    const name = this.store.name(input.name || row.name.slice(0, 110) + " (fork)");
    const version = state.version,
      parent = state.nativeId;
    if (!/^[a-f0-9-]{36}$/i.test(parent)) throw Error("Invalid Claude parent");
    let nativeId;
    try {
      const { stdout } = await execFile(process.execPath, [path.join(__dirname, "claude-fork.mjs"), parent], {
        env: { CLAUDE_CONFIG_DIR: path.join(this.configRoot, parent) },
        timeout: 20000,
      });
      if (!/^[a-f0-9-]{36}$/i.test(stdout) || stdout === parent) throw Error();
      nativeId = stdout;
    } catch {
      throw Error("Claude could not create a branch");
    }
    const id = crypto.randomUUID();
    let wroteJournal = false;
    try {
      guard();
      if (this.idleSource(row.id).state !== state || state.version !== version || state.nativeId !== parent)
        throw Error("Conversation changed during fork");
      // Never copy delivery receipts, pending work, role or approval state.
      const branch = {
        id,
        name,
        workspace: row.workspace,
        projectId: row.projectId,
        runtimeProvider: this.id,
        agyBinding: id,
        settings: { ...row.settings },
        updatedAt: Date.now(),
        status: "idle",
        deepseekModel: row.deepseekModel,
        deepseekEffort: row.deepseekEffort,
        deepseekQueueMode: row.deepseekQueueMode,
        deepseekAccessMode: row.deepseekAccessMode === "plan" ? "plan" : "default",
      };
      const items = state.items
        .filter((m) => !m.inboxPending)
        .map(({ id, turnId, role, content, timestamp, status, version, phase }) => ({
          id,
          turnId,
          role,
          content,
          timestamp,
          status,
          version,
          phase,
        }));
      const journal = {
        nativeId,
        epoch: crypto.randomUUID(),
        items,
        turnStatus: "completed",
        lastTurnId: state.lastTurnId,
      };
      fs.writeFileSync(path.join(this.directory, id + ".json"), JSON.stringify(journal), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      wroteJournal = true;
      this.store.data.sessions.push(branch);
      try {
        this.store.save({ durable: true });
      } catch (error) {
        this.store.data.sessions.pop();
        throw error;
      }
      return { threadId: id };
    } catch (error) {
      if (wroteJournal) fs.rmSync(path.join(this.directory, id + ".json"), { force: true });
      fs.rmSync(path.join(this.configRoot, nativeId), { recursive: true, force: true });
      throw error;
    }
  }
  promptCapabilities(row) {
    const base = super.promptCapabilities(row);
    const state = this.sessions.get(row.id);
    const settings = state?.turn && state.claudeSettings;
    return { ...base, image: base.image && (settings || this.modelSettings(row).current).model === current.model };
  }
  modelSettings(row) {
    const stored = this.store.providerModelSettings?.(this.id, row);
    const model = stored?.current.model ?? row.deepseekModel ?? current.model;
    const effort = stored?.current.effort ?? row.deepseekEffort ?? current.effort;
    return {
      current: { model, effort },
      defaults: stored?.defaults ?? current,
      modelOverride: stored?.modelOverride ?? Boolean(row.deepseekModel || row.deepseekEffort),
    };
  }
  async settingsChoices(id, bound) {
    const choices = await super.settingsChoices(id, bound);
    choices.current.accessMode ??= current.accessMode;
    choices.defaults.accessMode = current.accessMode;
    const applied = bound && this.sessions.get(id)?.claudeSettings;
    if (applied) Object.assign(choices.effective, applied);
    return choices;
  }
  async settingsUpdate(id, input, guard) {
    const { confirmAcceptEdits, confirmFullAccess, ...patch } = input || {};
    if (patch.accessMode === "bypassPermissions" && confirmFullAccess !== true)
      throw Error("Confirm full access for this Claude Code session");
    if (patch.accessMode === "acceptEdits" && confirmAcceptEdits !== true)
      throw Error("Confirm automatic file edits for this session");
    return super.settingsUpdate(id, patch, guard);
  }
  modelCatalog() {
    return { models, current: current.model, access: { choices: modes } };
  }
  async prepareTurn(row, state, guard) {
    guard();
    if (row.settings?.accessMode === ":read-only") throw new Error("Claude cannot enforce Office read-only mode");
    const settings = { ...this.modelSettings(row).current, accessMode: row.deepseekAccessMode ?? current.accessMode };
    if (
      !models.some((m) => m.id === settings.model && m.efforts.includes(settings.effort)) ||
      !modes.some((m) => m.id === settings.accessMode)
    )
      throw new Error("Unsupported Claude settings");
    const client = await this.open(row, state);
    guard();
    client.configure(state.nativeId, settings, settings.model === current.model);
    state.claudeSettings = settings;
    return client;
  }
  refreshed(id, epoch) {
    const previous = this.sessions.get(id);
    if (previous?.nativeId && previous.wire) {
      void previous.wire.call("session/close", { sessionId: previous.nativeId }).catch(() => {});
    }
    super.refreshed(id, epoch);
  }
  resolveTurnError() {
    return null;
  }
}

module.exports = { DeepSeekSessionRuntime, deepseekKey };
