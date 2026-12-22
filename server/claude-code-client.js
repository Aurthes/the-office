"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { officeToolEffect } = require("./office-tool-permissions");

const { PassThrough } = require("node:stream");

const { setTimeout: delay } = require("node:timers/promises");
const skillRoot = path.join(__dirname, "codex-skills");
const skillDescriptions = {
  "office-collaboration": "Office handoffs and job follow-up",
  "office-library": "Save an Office Library document",
};
const managedSkills = Object.keys(skillDescriptions);
function installSkills(config) {
  // Only the bundled markdown tree enters the plugin. No user or project hooks.
  const root = fs.mkdtempSync(path.join(config, "office-plugin-"));
  try {
    fs.mkdirSync(path.join(root, ".claude-plugin"));
    fs.writeFileSync(
      path.join(root, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "office", description: "Office workflows", version: "1.0.0" }),
    );
    for (const name of managedSkills)
      fs.cpSync(path.join(skillRoot, name), path.join(root, "skills", name), { recursive: true });
    return root;
  } catch (error) {
    fs.rmSync(root, { force: true, recursive: true });
    throw error;
  }
}
function userMessage(session, blocks) {
  const content = blocks.flatMap((block) => {
    if (block.type === "text") return block.text ? [block] : [];
    if (block.type === "resource" && typeof block.resource?.text === "string")
      return [{ type: "text", text: JSON.stringify(block.resource) }];
    if (block.type === "image" && ["image/jpeg", "image/png"].includes(block.mimeType) && session.acceptsImages)
      return [{ type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } }];
    throw new Error("Unsupported Claude attachment. The selected model cannot accept this content.");
  });
  return {
    type: "user",
    uuid: crypto.randomUUID(),
    session_id: session.id,
    parent_tool_use_id: null,
    message: { role: "user", content },
  };
}

function questionSchema(questions) {
  const properties = {};
  for (const [i, q] of questions.entries()) {
    const values = q.options.map((o) => ({ const: o.label, description: o.description }));
    properties["q" + i] = {
      title: q.question,
      ...(q.multiSelect ? { type: "array", items: { anyOf: values } } : { type: "string", oneOf: values }),
    };
    properties["q" + i + "_other"] = { type: "string" };
  }
  return { type: "object", properties };
}

function sdkOptions(session, configRoot, profile, abortController, canUseTool) {
  const {
    id,
    cwd,
    bridge,
    resume,
    settings: { model, effort, accessMode },
  } = session;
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
    ...profile,
    ANTHROPIC_MODEL: model,
    CLAUDE_CODE_EFFORT_LEVEL: effort,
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
    effort,
    permissionMode: accessMode,
    ...(accessMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
    settingSources: [],
    plugins: [{ type: "local", path: installSkills(config) }],
    skills: managedSkills.map((name) => "office:" + name),
    strictMcpConfig: true,
    mcpServers: { office_tasks: { type: "http", url: bridge.url, headers } },
    ...(process.env.CLAW3D_OFFICE_CLAUDE_BIN
      ? { pathToClaudeCodeExecutable: process.env.CLAW3D_OFFICE_CLAUDE_BIN }
      : {}),
  };
}

// Translate the Office session lifecycle in-process. Only the official SDK
// starts Claude Code. A workspace may host several independent employees.
class ClaudeCodeClient {
  constructor({ root, emit, query, profile }) {
    Object.assign(this, { root, emit, query, profile });
    this.sessions = new Map();
    this.pending = new Map();
  }
  configure(id, settings, acceptsImages) {
    const session = this.sessions.get(id);
    if (!session || session.running) throw new Error("Claude session unavailable for settings");
    Object.assign(session, { settings, acceptsImages });
  }
  async call(method, params) {
    if (method === "initialize")
      return {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { resume: true },
          promptCapabilities: { embeddedContext: true, image: true },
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
    if (method !== "session/prompt") throw new Error("Unsupported Claude request");
    const message = userMessage(session, params.prompt);
    if (params.compact) message.message.content = "/compact";
    else if (message.message.content.length === 1 && message.message.content[0].type === "text") {
      const text = message.message.content[0].text;
      const name = /^\/(office-[a-z-]+)(?:\s|$)/.exec(text)?.[1];
      if (managedSkills.includes(name)) message.message.content = "/office:" + text.slice(1);
    }
    // One SDK stream owns the entire busy turn. A result closes input, then
    // the CLI drains any messages already accepted before EOF.
    if (session.running && !session.input.writable) {
      const previous = await session.running;
      if (previous.stopReason === "cancelled") return previous;
      if (this.sessions.get(session.id) !== session) throw new Error("Claude session closed");
    }
    if (session.input?.writable) {
      session.input.write(message);
      return session.running;
    }
    const input = (session.input = new PassThrough({ objectMode: true }));
    input.write(message);
    session.running = this.prompt(session, input, params.compact).finally(() => {
      session.running = null;
      session.input = null;
    });
    return session.running;
  }
  permission(session, name, input, signal) {
    const questions = name === "AskUserQuestion" ? input?.questions : null;
    if (
      name === "AskUserQuestion" &&
      (!Array.isArray(questions) ||
        !questions.length ||
        questions.some((q) => !q?.question || !Array.isArray(q.options) || q.options.some((o) => !o?.label)))
    )
      return { behavior: "deny", message: "Invalid question" };
    const prefix = "mcp__office_tasks__";
    if (name.startsWith(prefix) && officeToolEffect(name.slice(prefix.length), input) === "read")
      return { behavior: "allow", updatedInput: input };
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const cancel = () => this.answer(id, {});
      this.pending.set(id, (result) => {
        signal.removeEventListener("abort", cancel);
        if (questions && result?.action === "accept") {
          const answers = Object.fromEntries(
            questions.map(({ question }, i) => {
              const key = "q" + i;
              return [
                question,
                [result.content[key], result.content[key + "_other"]].flat().filter(Boolean).join(", "),
              ];
            }),
          );
          return resolve({ behavior: "allow", updatedInput: { ...input, answers } });
        }
        resolve(
          result?.outcome?.outcome === "selected" && result.outcome.optionId === "allow"
            ? { behavior: "allow", updatedInput: input }
            : { behavior: "deny", message: "Office declined the request" },
        );
      });
      if (signal.aborted) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      if (questions)
        return this.emit(
          {
            method: "elicitation/create",
            id,
            params: {
              sessionId: session.id,
              mode: "form",
              requestedSchema: questionSchema(questions),
            },
          },
          this,
        );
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
  async *runQuery(prompt, options, session) {
    // Retry one transient local launch error only before Claude can have
    // consumed a message. Never replay an API request or a tool operation.
    for (let attempt = 0; ; attempt++) {
      let observed = false;
      try {
        const query = this.query({ prompt, options });
        for await (const message of query) {
          observed = true;
          if (message.type === "system" && message.subtype === "init") {
            let servers = message.mcp_servers || [];
            if (query.mcpServerStatus)
              try {
                servers = await query.mcpServerStatus();
              } catch {
                /* Use the SDK init snapshot if status lookup failed. */
              }
            session.servers = servers
              .filter((s) => s.name === "office_tasks")
              .map((s) => ({ name: s.name, status: s.status, tools: s.tools?.length ?? null }));
          }
          yield message;
        }
        return;
      } catch (error) {
        if (
          attempt ||
          observed ||
          prompt.readableDidRead !== false ||
          prompt.destroyed ||
          !["EAGAIN", "EMFILE", "ENFILE"].includes(error?.code)
        )
          throw error;
        await delay(250, undefined, { signal: options.abortController.signal });
      }
    }
  }
  async prompt(session, prompt, compact) {
    let plugin;

    const controller = (session.controller = new AbortController());
    const update = (value) =>
      this.emit({ method: "session/update", params: { sessionId: session.id, update: value } }, this);
    try {
      controller.signal.addEventListener(
        "abort",
        () => {
          if (prompt.writable) prompt.end();
        },
        { once: true },
      );
      const options = sdkOptions(session, this.root, this.profile, controller, (name, input, context) =>
        this.permission(session, name, input, context.signal),
      );
      plugin = options.plugins[0].path;
      let compacted = false;
      let result,
        lastUsage,
        streaming = false;
      for await (const message of this.runQuery(prompt, options, session)) {
        if (controller.signal.aborted) return { stopReason: "cancelled" };
        if (message.session_id && message.session_id !== session.id) throw new Error("Unexpected Claude session");
        if (message.type === "system" && message.subtype === "init") session.resume = true;
        if (message.type === "system" && message.subtype === "compact_boundary") compacted = true;
        if (
          message.type === "system" &&
          message.subtype === "api_retry" &&
          Number.isSafeInteger(message.attempt) &&
          Number.isSafeInteger(message.max_retries)
        ) {
          update({
            sessionUpdate: "agent_thought_chunk",
            content: {
              type: "text",
              text: "Claude API retry " + message.attempt + " of " + message.max_retries + "\n",
            },
          });
        }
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
              update({
                sessionUpdate: "tool_call",
                toolCallId: block.id,
                title: block.name,
                status: "in_progress",
                ...(["Agent", "Task"].includes(block.name)
                  ? { name: "invoke_subagent", rawInput: { Role: block.input?.description } }
                  : {}),
              });
          }
        }
        if (message.type === "user" && !message.parent_tool_use_id && Array.isArray(message.message.content)) {
          for (const block of message.message.content)
            if (block.type === "tool_result")
              update({
                sessionUpdate: "tool_call_update",
                toolCallId: block.tool_use_id,
                status: block.is_error ? "failed" : "completed",
              });
        }
        if (message.type === "result") {
          if (!result?.is_error) result = message;
          if (prompt.writable) prompt.end();
        }
      }
      if (controller.signal.aborted) return { stopReason: "cancelled" };
      if (!result || result.is_error || result.subtype !== "success") throw new Error("No successful SDK result");
      if (compact)
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: compacted ? "Context compacted." : "Claude reported no compaction boundary." },
        });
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
      throw new Error("Claude Code request failed. Check the gateway key, model and session availability.");
    } finally {
      controller.abort();
      session.controller = null;
      if (plugin) fs.rmSync(plugin, { recursive: true, force: true });
    }
  }
  async close() {
    for (const session of this.sessions.values()) session.controller?.abort();
    for (const id of this.pending.keys()) this.answer(id, {});
    this.sessions.clear();
  }
}

module.exports = { ClaudeCodeClient, skillDescriptions };
