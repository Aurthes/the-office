"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { AntigravitySessionRuntime } = require("./antigravity-session-runtime");
const { officeToolEffect } = require("./office-tool-permissions");

const { deepseek: current } = require("./office-runtime-profiles");
const { model } = current;
const endpoint = "https://api.deepseek.com/anthropic";

function deepseekKey(value) {
  const key = value?.trim();
  if (!key) throw new Error("Set DEEPSEEK_API_KEY in the Office gateway environment before selecting DeepSeek.");
  const cli = process.env.CLAW3D_OFFICE_CLAUDE_BIN;
  if (cli) {
    if (!path.isAbsolute(cli)) throw new Error("CLAW3D_OFFICE_CLAUDE_BIN must be an absolute path");
    fs.accessSync(cli, fs.constants.X_OK);
    if (!fs.statSync(cli).isFile()) throw new Error("Choose a Claude Code executable");
  }
  return key;
}

function sdkOptions(session, configRoot, key, abortController, canUseTool) {
  const { id, cwd, bridge, resume } = session;
  const config = path.join(configRoot, id);
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  // Do not inherit Claude login, default model, gateway credentials or provider switches.
  const env = Object.fromEntries(
    ["HOME", "PATH", "LANG", "TMPDIR", "USER", "SHELL"]
      .filter((name) => process.env[name])
      .map((name) => [name, process.env[name]]),
  );
  Object.assign(env, {
    CLAUDE_CONFIG_DIR: config,
    ENABLE_TOOL_SEARCH: "false",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ANTHROPIC_BASE_URL: endpoint,
    ANTHROPIC_AUTH_TOKEN: key,
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek-flash",
    CLAUDE_CODE_SUBAGENT_MODEL: "deepseek-flash",
    CLAUDE_CODE_EFFORT_LEVEL: "max",
    API_TIMEOUT_MS: "3000000",
  });
  const headers = Object.fromEntries(bridge.headers.map(({ name, value }) => [name, value]));
  return {
    cwd,
    env,
    model,
    includePartialMessages: true,
    ...(resume ? { resume: id } : { sessionId: id }),
    abortController,
    canUseTool,
    permissionMode: "default",
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: { office_tasks: { type: "http", url: bridge.url, headers } },
    ...(process.env.CLAW3D_OFFICE_CLAUDE_BIN ? { pathToClaudeCodeExecutable: process.env.CLAW3D_OFFICE_CLAUDE_BIN } : {}),
  };
}

// Translate the Office session lifecycle in-process. Only the official SDK
// starts Claude Code. A workspace may host several independent employees.
class DeepSeekClient {
  constructor({ root, emit, query, key }) {
    Object.assign(this, { root, emit, query, key });
    this.sessions = new Map();
    this.pending = new Map();
  }
  async call(method, params) {
    if (method === "initialize")
      return {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { resume: true },
          promptCapabilities: { embeddedContext: true },
        },
      };
    if (method === "session/new" || method === "session/resume") {
      const resume = method === "session/resume";
      const id = resume ? params.sessionId : crypto.randomUUID();
      if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) || this.sessions.has(id))
        throw new Error("Invalid or duplicate Claude session");
      const bridge = params.mcpServers[0];
      if (bridge?.name !== "office_tasks" || bridge.type !== "http") throw new Error("Office MCP bridge unavailable");
      this.sessions.set(id, { id, cwd: params.cwd, bridge, resume });
      return { sessionId: id };
    }
    const session = this.sessions.get(params.sessionId);
    if (!session) throw new Error("Unknown Claude session");
    if (method === "session/close") {
      session.controller?.abort();
      this.sessions.delete(session.id);
      return {};
    }
    if (method !== "session/prompt" || session.controller) throw new Error("Unsupported or concurrent Claude request");
    return this.prompt(session, params.prompt);
  }
  permission(session, name, input, signal) {
    const prefix = "mcp__office_tasks__";
    if (name.startsWith(prefix) && officeToolEffect(name.slice(prefix.length), input) === "read")
      return { behavior: "allow", updatedInput: input };
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const cancel = () => this.answer(id, {});
      this.pending.set(id, (result) => {
        signal.removeEventListener("abort", cancel);
        resolve(
          result?.outcome?.outcome === "selected" && result.outcome.optionId === "allow"
            ? { behavior: "allow", updatedInput: input }
            : { behavior: "deny", message: "Office declined the request" },
        );
      });
      if (signal.aborted) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      this.emit(
        {
          method: "session/request_permission",
          id,
          params: {
            sessionId: session.id,
            toolCall: { name, title: name, rawInput: input },
            options: [
              { kind: "allow_once", optionId: "allow" },
              { kind: "reject_once", optionId: "deny" },
            ],
          },
        },
        this,
      );
    });
  }
  answer(id, value) {
    const resolve = this.pending.get(id);
    this.pending.delete(id);
    resolve?.(value);
  }
  notify(method, { sessionId }) {
    if (method === "session/cancel") this.sessions.get(sessionId)?.controller?.abort();
  }
  async prompt(session, blocks) {
    const controller = (session.controller = new AbortController());
    const update = (value) =>
      this.emit({ method: "session/update", params: { sessionId: session.id, update: value } }, this);
    try {
      const prompt = blocks
        .map((block) => {
          if (block.type === "text") return block.text;
          if (block.type === "resource" && typeof block.resource?.text === "string") return JSON.stringify(block.resource);
          throw new Error("Unsupported Claude attachment");
        })
        .join("\n\n");
      const options = sdkOptions(session, this.root, this.key, controller, (name, input, context) =>
        this.permission(session, name, input, context.signal),
      );
      let result,
        lastUsage,
        streaming = false;
      for await (const message of this.query({ prompt, options })) {
        if (controller.signal.aborted) return { stopReason: "cancelled" };
        if (message.session_id && message.session_id !== session.id) throw new Error("Unexpected Claude session");
        if (message.type === "system" && message.subtype === "init") session.resume = true;
        if (message.type === "stream_event" && !message.parent_tool_use_id) {
          const event = message.event;
          if (event.type === "message_start") streaming = false;
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            streaming = true;
            update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: event.delta.text } });
          }
        }
        if (message.type === "assistant" && !message.parent_tool_use_id) {
          lastUsage = message.message.usage;
          if (message.error) throw new Error("Claude reported an API error");
          for (const block of message.message.content) {
            if (!streaming && block.type === "text")
              update({ sessionUpdate: "agent_message_chunk", messageId: message.uuid, content: block });
            if (block.type === "tool_use")
              update({ sessionUpdate: "tool_call", toolCallId: block.id, title: block.name, status: "in_progress" });
          }
        }
        if (message.type === "user" && Array.isArray(message.message.content)) {
          for (const block of message.message.content)
            if (block.type === "tool_result")
              update({
                sessionUpdate: "tool_call_update",
                toolCallId: block.tool_use_id,
                status: block.is_error ? "failed" : "completed",
              });
        }
        if (message.type === "result") result = message;
      }
      if (controller.signal.aborted) return { stopReason: "cancelled" };
      if (!result || result.is_error || result.subtype !== "success") throw new Error("No successful SDK result");
      // The SDK result aggregates every tool round. Refresh eligibility uses the last context window.
      const usage = lastUsage || result.usage || {};
      return {
        stopReason: "end_turn",
        usage: {
          inputTokens:
            (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0),
          outputTokens: usage.output_tokens || 0,
        },
      };
    } catch {
      if (controller.signal.aborted) return { stopReason: "cancelled" };
      // Neither raw SDK errors nor the MCP environment belong in Office history.
      throw new Error("Claude Code / DeepSeek request failed. Check the gateway key, model and session availability.");
    } finally {
      controller.abort();
      session.controller = null;
    }
  }
  async close() {
    for (const session of this.sessions.values()) session.controller?.abort();
    for (const id of this.pending.keys()) this.answer(id, {});
    this.sessions.clear();
  }
}

class DeepSeekSessionRuntime extends AntigravitySessionRuntime {
  constructor(options) {
    const key = deepseekKey(options.apiKey);
    const root = path.join(options.directory, "claude-sessions");
    super({
      ...options,
      maxAutoRetries: 0,
      createClient: (_, emit) => new DeepSeekClient({ root, emit, key, query: this.query }),
    });
    this.id = "deepseek";
    this.label = "Claude Code · DeepSeek";
    this.directory = path.join(options.directory, this.id);
    this.query = options.query;
  }
  async start() {
    this.query ??= (await import("@anthropic-ai/claude-agent-sdk")).query;
    await super.start();
  }
  available() {
    return Boolean(this.query);
  }
  queueModeOf() {
    return "queue";
  }
  capabilities() {
    return { ...super.capabilities(), subagents: false };
  }
  quota() {
    return { status: "unavailable" };
  }
  modelSettings() {
    return { current, defaults: current, modelOverride: false };
  }
  async settingsChoices() {
    return {
      ...this.modelSettings(),
      effective: current,
      accessModes: [],
      models: [{ id: model, name: model, efforts: ["max"] }],
      queueModes: [{ id: "queue", name: "Queue" }],
      modelAvailable: false,
      accessAvailable: false,
      queueModeAvailable: false,
    };
  }
  async settingsUpdate() {
    throw new Error("The DeepSeek pilot uses fixed Claude Code settings");
  }
  async modelCatalog() {
    throw new Error("DeepSeek uses a fixed model");
  }
  async prepareTurn(row, state, guard) {
    guard();
    if (row.settings?.accessMode === ":read-only") throw new Error("Claude cannot enforce Office read-only mode");
    const client = await this.open(row, state);
    guard();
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

module.exports = { DeepSeekSessionRuntime, DeepSeekClient, deepseekKey };
