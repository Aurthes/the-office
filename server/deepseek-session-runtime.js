"use strict";

const execFile = require("node:util").promisify(require("node:child_process").execFile);
const { ClaudeCodeClient } = require("./claude-code-client");
const { boundHistoryMessages } = require("./codex-session-history");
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
  async readChildren(threadId, parent, child) {
    const state = this.data(this.store.get(threadId));
    if (typeof parent !== "string" || state.nativeId !== parent || !/^[a-f0-9-]{36}$/i.test(parent))
      throw new Error("Invalid Claude parent");
    let result;
    try {
      const { stdout } = await execFile(
        process.execPath,
        [path.join(__dirname, "claude-subagents.mjs"), parent, ...(child ? [child] : [])],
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
        status: "unknown",
        observedAt: Date.now(),
      }));
    return result;
  }
  async subagentHistory({ threadId, parentThreadId, childThreadId, proof }) {
    if (proof !== "native-parent" || typeof childThreadId !== "string" || !/^[\w-]{1,128}$/.test(childThreadId))
      throw new Error("Invalid Claude child");
    const messages = await this.readChildren(threadId, parentThreadId, childThreadId);
    return {
      threadId,
      parentThreadId,
      childThreadId,
      readOnly: true,
      status: "unknown",
      observedAt: Date.now(),
      messages: boundHistoryMessages(messages),
      nextCursor: null,
    };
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
