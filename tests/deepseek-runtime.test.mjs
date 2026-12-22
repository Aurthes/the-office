import { spawn, execFileSync } from "node:child_process";
import { saveUpload } from "../server/codex-session-uploads.js";
import { once } from "node:events";
import { createGatewayClient } from "../server/office-todo-mcp.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, mkdirSync, existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { OfficeSessionRuntime, selectedOfficeBackend } from "../server/office-session-runtime.js";
import { DeepSeekSessionRuntime, deepseekKey } from "../server/deepseek-session-runtime.js";
import { CodexSessionRefresh } from "../server/codex-session-refresh.js";

async function harness(t, query, url = "http://127.0.0.1:1/mcp", overrides = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "office-ds-"));
  const row = {
    id: randomUUID(),
    workspace: directory,
    runtimeProvider: "deepseek",
    settings: { accessMode: ":workspace" },
  };
  const store = {
    data: { sessions: [row] },
    get: () => row,
    list: () => [row],
    save: () => {},
    conversationVersion: () => row.conversationVersion ?? 1,
    sessionFolders: () => [directory],
    pendingQuestions: () => [],
    companyContext: () => ({ title: "Worker" }),
    contextPacket: () => ({ items: [], contextText: "Office test context" }),
  };
  const runtime = new OfficeSessionRuntime(
    store,
    selectedOfficeBackend("deepseek"),
    () =>
      new DeepSeekSessionRuntime({
        directory,
        store,
        query,
        ...overrides,
        apiKey: "mock-provider",
        publish: () => {},
        taskScope: () => ({}),
        replyContext: { prepare() {}, record() {}, decorate: (_, items) => items },
        mcpForSession: () => ({
          server: {
            name: "office_tasks",
            type: "http",
            url,
            headers: [{ name: "Authorization", value: "Bearer test-mcp" }],
          },
          close() {},
        }),
      }),
  );
  await runtime.start();
  t.after(async () => {
    await runtime.active.close();
    rmSync(directory, { recursive: true, force: true });
  });
  async function send(message, id = randomUUID(), attachments = []) {
    const receipt = await runtime.send(row.id, message, id, attachments, { userSend: {} });
    assert.equal(receipt.status, "submitted");
    for (let i = 0; i < 500 && runtime.active.activeTurn(row.id); i++) await delay(30);
    const state = runtime.active.data(row);
    assert.equal(state.turnStatus, "completed", state.error);
    return state;
  }
  return { row, runtime, store, send };
}

test("refuses to select an unconfigured provider", () => {
  assert.throws(() => deepseekKey("  "), /DEEPSEEK_API_KEY/);
});

test("Office sends once, resumes, and refreshes without a query or archive transfer", async (t) => {
  const calls = [];
  const f = await harness(t, async function* (request) {
    calls.push({ ...request, prompt: JSON.stringify((await request.prompt.iterator().next()).value) });
    yield { type: "system", subtype: "init" };
    yield { type: "assistant", uuid: randomUUID(), message: { content: [{ type: "text", text: "test reply" }] } };
    yield {
      type: "result",
      subtype: "success",
      usage: { input_tokens: 8, cache_read_input_tokens: 10, output_tokens: 4 },
    };
  });
  const first = await f.send("first", "unique");
  assert.equal(first.items.at(-1).content, "test reply");
  assert.equal(first.tokenUsage.last.inputTokens, 18);
  await f.send("first", "unique");
  await f.send("second");
  assert.equal(calls.length, 2);
  const { options } = calls[0];
  assert.equal(options.env.ANTHROPIC_BASE_URL, "https://api.deepseek.com/anthropic");
  assert.equal(options.env.ANTHROPIC_AUTH_TOKEN, "mock-provider");
  assert.equal(options.env.ANTHROPIC_MODEL, "deepseek-flash[1m]");
  assert.equal(options.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "deepseek-flash");
  assert.equal(options.env.ANTHROPIC_API_KEY, undefined);
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.mcpServers.office_tasks.headers.Authorization, "Bearer test-mcp");
  assert.equal(options.sessionId, calls[1].options.resume);
  assert.doesNotMatch(readFileSync(first.file, "utf8"), /mock-provider|test-mcp/);
  const refresh = new CodexSessionRefresh({
    store: f.store,
    runtime: f.runtime,
    context: {},
    facts: () => [],
    committed: (id, epoch) => f.runtime.active.refreshed(id, epoch),
  });
  const result = await refresh.refresh({ threadId: f.row.id, mode: "manual", requestId: "reset", expectedVersion: 1 });
  assert.equal(result.status, "completed", result.reason);
  assert.equal(calls.length, 2);
  assert.equal(f.row.previousConversations[0].provider, "deepseek");
  await f.send("fresh");
  assert.notEqual(calls[2].options.sessionId, options.sessionId);
  assert.equal(calls[2].options.resume, undefined);
  assert.doesNotMatch(calls[2].prompt, /first|second|test reply/);
});

test(
  "real Claude Agent SDK uses the local Anthropic-compatible endpoint and resumes",
  { timeout: 45000 },
  async (t) => {
    const requests = [];
    const taskInput = {};
    let steer,
      started = 0;

    const scratch = mkdtempSync(path.join(os.tmpdir(), "office-ds-write-"));
    const blockedFile = path.join(scratch, "blocked.txt");
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const server = http.createServer(async (req, res) => {
      let data = "";
      for await (const chunk of req) data += chunk;
      const body = JSON.parse(data || "{}");
      if (req.url === "/mcp") {
        res.setHeader("Content-Type", "application/json");
        const result =
          body.method === "initialize"
            ? {
                protocolVersion: body.params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: "mock", version: "1" },
              }
            : { tools: [] };
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      }
      if (!req.url.startsWith("/anthropic/v1/messages")) {
        res.writeHead(404);
        return res.end();
      }
      requests.push({ body, auth: req.headers.authorization });
      const message = {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "deepseek-flash",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 0 },
      };
      if (!body.stream)
        return res.end(
          JSON.stringify({ ...message, content: [{ type: "text", text: "mock reply" }], stop_reason: "end_turn" }),
        );
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const emit = (type, event) =>
        res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...event }) + "\n\n");
      emit("message_start", { message });
      const messages = JSON.stringify(body.messages);
      if (
        messages.includes("steering test") &&
        !messages.includes("redirect now") &&
        !messages.includes("toolu_check")
      ) {
        await steer();
        await delay(150);
      }
      if (messages.includes("plain steer") && !messages.includes("new direction")) {
        await steer();
        await delay(100);
      }
      const check = messages.includes("steering test") && !messages.includes("toolu_check");
      const write =
        messages.includes("gateway prompt") && messages.includes("toolu_office") && !messages.includes("toolu_write");
      const ask = messages.includes("ask me") && !messages.includes("toolu_ask");
      let call;
      if (messages.includes("start test task") && !messages.includes("toolu_start")) {
        call = { id: "toolu_start", name: "mcp__office_tasks__todo_start", input: taskInput };
      } else if (messages.includes("pause test task") && !messages.includes("toolu_pause")) {
        call = { id: "toolu_pause", name: "mcp__office_tasks__todo_pause", input: { ...taskInput, reason: "Test" } };
      } else if (ask) {
        call = {
          id: "toolu_ask",
          name: "AskUserQuestion",
          input: {
            questions: [{
              question: "Where?",
              header: "Place",
              multiSelect: false,
              options: [
                { label: "North", description: "Go north" },
                { label: "South", description: "Go south" },
              ],
            }],
          },
        };
      } else if (write) {
        call = { id: "toolu_write", name: "Write", input: { file_path: blockedFile, content: "not approved" } };
      } else if (check || (messages.includes("gateway prompt") && !messages.includes("toolu_office"))) {
        call = { id: check ? "toolu_check" : "toolu_office", name: "mcp__office_tasks__todo_list", input: {} };
      }
      const content_block = call
        ? { type: "tool_use", id: call.id, name: call.name, input: {} }
        : { type: "text", text: "" };
      emit("content_block_start", { index: 0, content_block });
      const delta = call
        ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) }
        : { type: "text_delta", text: "mock reply" };
      emit("content_block_delta", { index: 0, delta });
      emit("content_block_stop", { index: 0 });
      emit("message_delta", {
        delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: 2 },
      });
      emit("message_stop", {});
      res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = "http://127.0.0.1:" + server.address().port;
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    const f = await harness(
      t,
      ({ prompt, options }) => {
        started++;
        options.env.ANTHROPIC_BASE_URL = origin + "/anthropic";
        options.env.HOME = options.cwd;
        return query({ prompt, options });
      },
      origin + "/mcp",
    );
    assert.equal((await f.send("first test")).items.at(-1).content, "mock reply");
    const adapter = f.runtime.active;
    f.store.name = (name) => name;
    const source = adapter.data(f.row);
    const configs = readdirSync(adapter.configRoot);
    const journals = readdirSync(adapter.directory);
    const fork = (guard) => adapter.fork({ threadId: f.row.id, name: "rollback" }, guard);
    await assert.rejects(
      fork(() => {
        source.version++;
      }),
      /Conversation changed/,
    );
    const save = f.store.save;
    f.store.save = () => {
      throw Error("disk full");
    };
    await assert.rejects(
      fork(() => {}),
      /disk full/,
    );
    f.store.save = save;
    assert.equal(f.store.data.sessions.length, 1);
    assert.deepEqual(readdirSync(adapter.configRoot), configs);
    assert.deepEqual(readdirSync(adapter.directory), journals);
    assert.equal((await f.send("second test")).items.at(-1).content, "mock reply");
    assert.ok(
      requests.some(
        ({ body }) =>
          JSON.stringify(body.messages).includes("first test") && JSON.stringify(body.messages).includes("second test"),
      ),
    );
    let receipt;
    steer = async () => {
      receipt = await f.runtime.send(f.row.id, "redirect now", randomUUID(), [], { userSend: {} });
    };
    const steered = await f.send("steering test");
    assert.equal(receipt.turnId, steered.lastTurnId);
    assert.equal(started, 3);
    const redirected = requests.filter(
      (r) => r.body.stream && JSON.stringify(r.body.messages).includes("redirect now"),
    );
    assert.equal(redirected.length, 1);
    assert.match(JSON.stringify(redirected[0].body.messages), /toolu_check/);
    steer = async () => {
      receipt = await f.runtime.send(f.row.id, "new direction", randomUUID(), [], { userSend: {} });
    };
    const plain = await f.send("plain steer");
    assert.equal(plain.lastTurnId, receipt.turnId);
    assert.equal(started, 4);
    assert.equal(
      requests.filter((r) => r.body.stream && JSON.stringify(r.body.messages).includes("new direction")).length,
      1,
    );
    await adapter.settingsUpdate(f.row.id, { accessMode: "bypassPermissions", confirmFullAccess: true }, () => {});
    const answer = f.send("ask me");
    const state = f.runtime.active.data(f.row);
    for (let i = 0; i < 300 && !state.questions.size && (i < 10 || state.turn); i++) await delay(15);
    const question = [...state.questions.keys()][0];
    if (question) f.runtime.active.replyQuestions(f.row.id, question, { q0: "North" });
    await answer;
    assert.ok(question, "AskUserQuestion reached the Office form");
    assert.match(JSON.stringify(requests.at(-1).body.messages.at(-1)), /North/);
    const { CLAW3D_UPLOAD_DIR, CLAW3D_GATEWAY_TOKEN } = process.env;
    process.env.CLAW3D_UPLOAD_DIR = scratch;
    process.env.CLAW3D_GATEWAY_TOKEN = "test-only";
    try {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      );
      const upload = await saveUpload(new Request(origin, { method: "POST", body: png }), f.row.id, "example.png");
      await f.send("describe", randomUUID(), [upload.ref]);
      assert.ok(requests.some((r) => JSON.stringify(r.body.messages).includes('"media_type":"image/png"')));
    } finally {
      for (const [k, v] of Object.entries({ CLAW3D_UPLOAD_DIR, CLAW3D_GATEWAY_TOKEN }))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    if (process.env.CLAW3D_OFFICE_CLAUDE_BIN) {
      await checkGateway(origin, requests, blockedFile, taskInput);
      t.diagnostic(
        "Real CLI + disposable Gateway verified MCP, fork/resume, compaction boundary and managed skill expansion",
      );
    }
    assert.ok(requests.every(({ auth, body }) => auth === "Bearer mock-provider" && body.model === "deepseek-flash"));
    await f.runtime.active.settingsUpdate(f.row.id, { model: "deepseek-v4-pro[1m]", effort: "high" }, () => {});
    await f.send("test pro");
    const pro = requests.find(
      (r) => r.body.model === "deepseek-v4-pro" && JSON.stringify(r.body.messages).includes("test pro"),
    );
    assert.ok(pro);
    assert.equal(pro.body.output_config?.effort, "high");
  },
);

test("the Office approval ID controls one tool call, and Stop cancels a pending decision", async (t) => {
  const decisions = [];
  const f = await harness(t, async function* ({ options }) {
    yield { type: "system", subtype: "init" };
    const check = (name) => options.canUseTool(name, { actorId: f.row.id }, { signal: options.abortController.signal });
    decisions.push((await check("mcp__office_tasks__todo_get")).behavior);
    decisions.push((await check("mcp__office_tasks__todo_submit")).behavior);
    decisions.push((await check("Bash")).behavior);
    decisions.push((await check("Write")).behavior);
    yield { type: "result", subtype: "success" };
  });
  const id = f.row.id;
  const receipt = await f.runtime.send(id, "request approval", "approval-test", [], { userSend: {} });
  const state = f.runtime.active.data(f.row);
  async function pending() {
    for (let i = 0; i < 100 && !state.approvals.size; i++) await delay(10);
    assert.equal(state.approvals.size, 1);
    return [...state.approvals.keys()][0];
  }
  const first = await pending();
  f.runtime.replyApproval(id, first, "decline");
  const second = await pending();
  assert.throws(() => f.runtime.replyApproval(id, first, "accept"));
  f.runtime.replyApproval(id, second, "accept");
  await pending();
  await f.runtime.stop(id, receipt.turnId);
  for (let i = 0; i < 100 && state.turn; i++) await delay(10);
  assert.equal(state.turnStatus, "interrupted");
  assert.deepEqual(decisions, ["allow", "deny", "allow", "deny"]);
  assert.equal(state.approvals.size, 0);
});

test("provider errors are redacted and never replayed automatically", async (t) => {
  let attempts = 0;
  const f = await harness(t, async function* () {
    attempts++;
    yield { type: "result", subtype: "success", is_error: true, result: "mock-provider test-mcp" };
  });
  await f.runtime.send(f.row.id, "test", "error-id", [], { userSend: {} });
  const state = f.runtime.active.data(f.row);
  for (let i = 0; i < 100 && state.turn; i++) await delay(10);
  assert.equal(state.turnStatus, "failed");
  assert.doesNotMatch(readFileSync(state.file, "utf8"), /mock-provider|test-mcp/);
  assert.equal(attempts, 1);
  assert.equal(Boolean(f.runtime.active.scheduler.getRetry(f.row.id)), false);
});

// Run a disposable gateway using the real SDK and local CLI. This wrapper only
// changes the provider origin. The MCP endpoint is the actual gateway.
async function checkGateway(origin, requests, blockedFile, taskInput) {
  const root = path.dirname(blockedFile);
  const wrapper = path.join(root, "local-claude");
  const cli = process.env.CLAW3D_OFFICE_CLAUDE_BIN;
  assert.ok(path.isAbsolute(cli));
  writeFileSync(wrapper, "#!/bin/sh\nexport ANTHROPIC_BASE_URL=" + origin + '/anthropic\nexec "' + cli + '" "$@"\n', {
    mode: 0o700,
  });
  const listener = http.createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const token = randomUUID();
  // Exercise the same one-time importer used by a Gateway without a key in its environment.
  const office = path.join(root, "office");
  const { deepseekOverrides } = await import("../server/office-runtime-profiles.js");
  const lines = Object.entries({ ...deepseekOverrides, ANTHROPIC_AUTH_TOKEN: "mock-provider" }).map(
    ([name, value]) => "  " + name + "='" + value + "' \\",
  );
  writeFileSync(
    path.join(root, ".zshrc"),
    ["_claude_deepseek() {", ...lines, '  command claude "$@"', "}", ""].join("\n"),
  );
  execFileSync(process.execPath, ["scripts/import-deepseek-key.mjs"], {
    env: { HOME: root, PATH: process.env.PATH, CLAW3D_OFFICE_DATA_DIR: office },
  });
  const gateway = spawn(process.execPath, ["server/codex-office-gateway.js"], {
    env: {
      HOME: root,
      PATH: process.env.PATH,
      NODE_ENV: "test",
      CLAW3D_OFFICE_RUNTIME: "deepseek",
      CLAW3D_OFFICE_CLAUDE_BIN: wrapper,
      CLAW3D_DATA_DIR: root,
      OPENCLAW_STATE_DIR: path.join(root, "studio"),
      CLAW3D_OFFICE_DATA_DIR: path.join(root, "office"),
      CLAW3D_GATEWAY_TOKEN: token,
      CODEX_ADAPTER_PORT: String(port),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let error = "";
  gateway.stderr.on("data", (chunk) => {
    error += chunk;
  });
  const exited = once(gateway, "exit");
  const client = createGatewayClient({ address: "ws://127.0.0.1:" + port, token });
  try {
    let ready = false;
    for (let i = 0; i < 150 && gateway.exitCode === null; i++) {
      if (
        await fetch("http://127.0.0.1:" + port + "/health").then(
          (response) => response.ok,
          () => false,
        )
      ) {
        ready = true;
        break;
      }
      await delay(50);
    }
    assert.ok(ready, error.slice(0, 300));
    const status = await client.call("office.runtime.status", {});
    assert.deepEqual(status.target, { id: "deepseek", ready: true });
    const { threadId } = await client.call("session.create", { name: "Test", workspace: root, requestId: "pilot" });
    const choices = await client.call("session.settings.choices", { threadId, provider: "deepseek" });
    assert.equal(choices.current.model, "deepseek-flash[1m]");
    assert.equal(choices.current.queueMode, "steer");
    const defaults = await client.call("office.modelDefaults.get", { provider: "deepseek" });
    assert.equal(defaults.others.effort, "max");
    assert.equal(defaults.leadership.effort, "max");
    await client.call("session.settings.update", {
      threadId,
      provider: "deepseek",
      settings: { queueMode: "queue", effort: "high" },
    });
    const saved = await client.call("session.settings.choices", { threadId, provider: "deepseek" });
    assert.equal(saved.current.queueMode, "queue");
    assert.equal(saved.current.effort, "high");
    const response = await client.call("session.send", {
      threadId,
      message: "gateway prompt",
      requestId: "gateway-send",
    });
    assert.equal(response.status, "submitted");
    await settle(threadId, "Write");
    assert.equal(existsSync(blockedFile), false);
    const history = await client.call("session.history", { threadId });
    assert.ok(JSON.stringify(history).includes("mock reply"));
    assert.doesNotMatch(JSON.stringify(history), /mock-provider|Bearer /);
    const actual = requests.find(({ body }) => JSON.stringify(body.messages).includes("gateway prompt"));
    assert.ok(actual);
    const result = requests
      .flatMap((r) => r.body.messages)
      .flatMap((m) => m.content)
      .find((block) => block.tool_use_id === "toolu_office");
    assert.ok(result && !result.is_error, JSON.stringify(result)?.slice(0, 190));
    assert.match(JSON.stringify(result.content), /todos/);
    assert.ok(!actual.body.tools.some((tool) => tool.name === "mcp__office_tasks__session_refresh_from"));
    assert.ok(actual.body.tools.some((tool) => tool.name === "mcp__office_tasks__todo_get"));
    const commands = await client.call("session.composer.options", { threadId, kind: "command", query: "" });
    assert.ok(commands.options.some((c) => c.id === "office-library"));
    await assert.rejects(client.call("session.composer.options", { threadId, kind: "file", query: "" }));
    const mcp = await client.call("session.mcp", { threadId });
    assert.equal(mcp.servers[0].name, "office_tasks");
    assert.equal(mcp.servers[0].status, "connected");
    assert.doesNotMatch(JSON.stringify(mcp), /headers|Bearer|http:/);
    await assert.rejects(client.call("session.fork", { threadId, requestId: "bad-fork", lastTurnId: "foreign" }));
    await assert.rejects(
      client.call("session.settings.update", {
        threadId,
        provider: "deepseek",
        settings: { accessMode: "acceptEdits" },
      }),
    );
    await client.call("session.settings.update", {
      threadId,
      provider: "deepseek",
      settings: { accessMode: "acceptEdits", confirmAcceptEdits: true },
    });
    const editsFork = await client.call("session.fork", { threadId, requestId: "edits-fork", name: "Edits branch" });
    const editsSettings = await client.call("session.settings.choices", { ...editsFork, provider: "deepseek" });
    assert.equal(editsSettings.current.accessMode, "default");
    assert.ok(choices.accessModes.some((m) => m.id === "bypassPermissions" && m.allowed));
    await client.call("session.settings.update", {
      threadId,
      provider: "deepseek",
      settings: { accessMode: "bypassPermissions", confirmFullAccess: true },
    });
    const { todo } = await client.call("todo.create", {
      actorId: threadId,
      title: "Test Claude MCP",
      executionMode: "phases",
      phases: [{ title: "Start", assigneeId: threadId }],
      requestId: "full-access-mcp",
    });
    Object.assign(taskInput, { actorId: threadId, id: todo.id, phaseId: todo.phases[0].id, revision: todo.revision });
    await client.call("session.send", { threadId, message: "start test task", requestId: "mcp-write" });
    await settle(threadId);
    const started = await client.call("todo.get", { id: todo.id });
    const startResult = requests.flatMap((r) => r.body.messages).flatMap((m) => m.content)
      .find((block) => block.tool_use_id === "toolu_start");
    assert.ok(startResult && !startResult.is_error, JSON.stringify(startResult)?.slice(0, 200));
    assert.equal(started.todo.phases[0].status, "running");
    const fork = { threadId, requestId: "clone-one", name: "Claude branch" };
    const branch = await client.call("session.fork", fork);
    assert.notEqual(branch.threadId, threadId);
    const branchSettings = await client.call("session.settings.choices", { ...branch, provider: "deepseek" });
    assert.equal(branchSettings.current.accessMode, "default");
    await client.call("session.settings.update", {
      threadId,
      provider: "deepseek",
      settings: { accessMode: "default" },
    });
    taskInput.revision = started.todo.revision;
    await client.call("session.send", { threadId, message: "pause test task", requestId: "mcp-decline" });
    await settle(threadId, "mcp__office_tasks__todo_pause");
    assert.equal((await client.call("todo.get", { id: todo.id })).todo.phases[0].status, "running");
    assert.deepEqual(await client.call("session.fork", fork), branch);
    const branchHistory = await client.call("session.history", branch);
    assert.match(JSON.stringify(branchHistory), /gateway prompt/);
    async function settle(id, declineTool) {
      let declined = false;
      for (let i = 0; i < 200; i++) {
        const snapshot = await client.call("session.attach", { threadId: id });
        if (snapshot.approvals?.length) {
          assert.equal(snapshot.approvals[0].summary.tool, declineTool);
          assert.equal(declined, false);
          await client.call("session.approval.reply", {
            threadId: id,
            requestId: snapshot.approvals[0].requestId,
            decision: "decline",
          });
          declined = true;
        }
        if (!snapshot.activeTurnId) {
          assert.equal(snapshot.turnStatus, "completed", snapshot.error);
          assert.equal(declined, Boolean(declineTool));
          return;
        }
        await delay(50);
      }
      assert.fail("Claude did not settle");
    }
    await client.call("session.send", { ...branch, message: "branch alone", requestId: "branch-test" });
    await settle(branch.threadId);
    const afterFork = requests.find((r) => JSON.stringify(r.body.messages).includes("branch alone"));
    assert.ok(afterFork);
    assert.match(JSON.stringify(afterFork.body.messages), /gateway prompt/);
    assert.doesNotMatch(JSON.stringify(await client.call("session.history", { threadId })), /branch alone/);
    await client.call("session.compact", { threadId, requestId: "compact-one" });
    await settle(threadId);
    const historyAfter = await client.call("session.history", { threadId });
    assert.match(JSON.stringify(historyAfter), /Context compacted/);
    await client.call("session.send", { threadId, message: "/office-library sample", requestId: "skill-one" });
    await settle(threadId);
    const skillRequest = JSON.stringify(requests.at(-1).body.messages);
    assert.ok(skillRequest.includes("library_access") && skillRequest.includes("sample"), "managed skill expanded");
  } finally {
    client.close();
    if (gateway.exitCode === null) gateway.kill("SIGTERM");
    await exited;
  }
}

test("Claude profile settings stay isolated, reject permission escalation and roll back on save failure", async (t) => {
  const calls = [];
  const f = await harness(t, async function* ({ options }) {
    calls.push(options);
    yield { type: "system", subtype: "init" };
    yield { type: "result", subtype: "success" };
  });
  const a = f.runtime.active,
    id = f.row.id;
  const change = (patch) => a.settingsUpdate(id, patch, () => {});
  f.row.antigravityModel = "gemini";
  f.row.antigravityQueueMode = "queue";
  assert.equal(a.queueModeOf(f.row), "steer");
  await assert.rejects(change({ accessMode: "bypassPermissions" }), /Confirm full access/);
  await assert.rejects(change({ accessMode: "bypassPermissions", confirmAcceptEdits: true }), /Confirm full access/);
  assert.equal(f.row.deepseekAccessMode, undefined);
  await assert.rejects(change({ model: "wrong" }));
  await change({ model: "deepseek-v4-pro[1m]", effort: "high", accessMode: "plan", queueMode: "queue" });
  assert.equal(f.row.antigravityModel, "gemini");
  assert.equal(a.attachmentTypes(f.row).includes(".png"), false);
  await f.send("plan");
  assert.equal(calls[0].model, "deepseek-v4-pro[1m]");
  assert.equal(calls[0].env.ANTHROPIC_MODEL, calls[0].model);
  assert.equal(calls[0].permissionMode, "plan");
  assert.equal(calls[0].env.CLAUDE_CODE_EFFORT_LEVEL, "high");
  f.store.save = () => {
    throw new Error("disk full");
  };
  await assert.rejects(change({ queueMode: "steer", accessMode: "default" }), /disk full/);
  assert.equal(f.row.deepseekAccessMode, "plan");
  assert.equal(f.row.deepseekQueueMode, "queue");
  f.store.save = () => {};
  await change({ resetModelDefaults: true, accessMode: "default" });
  await f.send("default");
  assert.equal(calls[1].model, "deepseek-flash[1m]");
  assert.equal(calls[1].permissionMode, "default");
  await change({ accessMode: "bypassPermissions", confirmFullAccess: true });
  await f.send("full");
  assert.equal(calls[2].permissionMode, "bypassPermissions");
  assert.equal(calls[2].allowDangerouslySkipPermissions, true);
  await change({ accessMode: "default" });
  await f.send("normal");
  assert.equal(calls[3].permissionMode, "default");
  assert.equal(calls[3].allowDangerouslySkipPermissions, undefined);
});

test("Claude delegation activity and history require a verified current parent and child", async (t) => {
  const f = await harness(t, async function* () {
    yield {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "call1", name: "Agent", input: { description: "Verify" } }] },
    };
    yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call1" }] } };
    yield { type: "result", subtype: "success" };
  });
  const state = await f.send("delegate");
  const parent = state.nativeId,
    child = "a1234567890123456",
    threadId = f.row.id;
  const project = path.join(f.row.workspace, "claude-sessions", parent, "projects", "-tmp-demo");
  const dir = path.join(project, parent, "subagents");
  mkdirSync(dir, { recursive: true });
  const record =
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private" },
          { type: "text", text: "verified" },
        ],
      },
      uuid: randomUUID(),
      sessionId: parent,
    }) + "\n";
  writeFileSync(path.join(project, parent + ".jsonl"), record);
  writeFileSync(path.join(dir, "agent-" + child + ".jsonl"), record);
  const list = await f.runtime.listSubagents({ threadId });
  assert.equal(list.activities[0].phase, "callFinished");
  assert.equal(list.agents[0].childThreadId, child);
  const read = (patch) =>
    f.runtime.subagentHistory({
      threadId,
      parentThreadId: parent,
      childThreadId: child,
      proof: "native-parent",
      ...patch,
    });
  const page = await read();
  assert.equal(page.messages[0].content, "verified");
  assert.doesNotMatch(JSON.stringify(page), /private/);
  let parentUuid = null;
  const records = Array.from({ length: 55 }, (_, i) => {
    const r = JSON.parse(record);
    r.parentUuid = parentUuid;
    r.uuid = randomUUID();
    parentUuid = r.uuid;
    r.message.content[1].text = "record " + i;
    return JSON.stringify(r);
  });
  writeFileSync(path.join(dir, "agent-" + child + ".jsonl"), records.join("\n") + "\n");
  const latest = await read();
  assert.equal(latest.messages.length, 50);
  const previous = await read({ cursor: latest.nextCursor });
  assert.equal(previous.messages.length, 5);
  assert.equal(previous.nextCursor, null);
  assert.deepEqual(
    [...previous.messages, ...latest.messages].map((m) => m.content),
    records.map((_, i) => "record " + i),
  );
  await assert.rejects(read({ cursor: "not-a-cursor" }));
  const long = JSON.parse(record);
  const text = "𠮷".repeat(40000) + "fin";
  long.message.content[1].text = text;
  writeFileSync(path.join(dir, "agent-" + child + ".jsonl"), JSON.stringify(long) + "\n");
  const tail = await read();
  assert.ok(tail.nextCursor);
  const head = await read({ cursor: tail.nextCursor });
  assert.equal([...head.messages, ...tail.messages].map((m) => m.content).join(""), text);

  await assert.rejects(read({ childThreadId: "unlinked" }));
  await assert.rejects(read({ parentThreadId: randomUUID() }));
  await assert.rejects(read({ childThreadId: "../escape" }));
});
test("DeepSeek balance uses only the fixed endpoint and never reflects upstream errors", async (t) => {
  let fail = false,
    seen;
  const f = await harness(t, () => {}, undefined, {
    fetch: async (url, opts) => {
      seen = { url, opts };
      if (fail) throw Error("mock-provider");
      return Response.json({ balance_infos: [{ currency: "CNY", total_balance: "1.25", extra: "mock-provider" }] });
    },
  });
  assert.deepEqual(await f.runtime.active.quota(), { status: "available", balances: ["1.25 CNY"] });
  assert.equal(seen.url, "https://api.deepseek.com/user/balance");
  assert.equal(seen.opts.redirect, "error");
  assert.equal(seen.opts.headers.Authorization, "Bearer mock-provider");
  fail = true;
  assert.deepEqual(await f.runtime.active.quota(), { status: "failed" });
});

test("duplicate Steer stays on one stream and Stop cannot replay a pending input", async (t) => {
  const texts = [];
  let starts = 0;
  const f = await harness(t, async function* ({ prompt }) {
    starts++;
    yield { type: "system", subtype: "init" };
    for await (const input of prompt) texts.push(JSON.stringify(input.message.content));
  });
  const send = (text, requestId) => f.runtime.send(f.row.id, text, requestId, [], { userSend: {} });
  const first = await send("initial message", "first-id");
  const steer = await send("second message", "second-id");
  assert.equal(steer.turnId, first.turnId);
  const duplicate = await send("second message", "second-id");
  assert.equal(duplicate.turnId, first.turnId);
  for (let i = 0; i < 100 && texts.length < 2; i++) await delay(10);
  assert.equal(texts.length, 2);
  assert.match(texts[1], /second message/);
  await f.runtime.stop(f.row.id, first.turnId);
  const state = f.runtime.active.data(f.row);
  for (let i = 0; i < 100 && state.turn; i++) await delay(10);
  assert.equal(state.turnStatus, "interrupted");
  assert.equal(texts.length, 2);
  assert.equal(starts, 1);
});

test("Claude Queue leaves busy input in the Office inbox", async (t) => {
  const queued = [];
  const f = await harness(
    t,
    async function* ({ prompt }) {
      yield { type: "system", subtype: "init" };
      for await (const input of prompt) assert.doesNotMatch(JSON.stringify(input), /later message/);
    },
    undefined,
    {
      queueUser: (input) => {
        queued.push(input);
        return { status: "queued", deliveryId: "delivery" };
      },
    },
  );
  await f.runtime.active.settingsUpdate(f.row.id, { queueMode: "queue" }, () => {});
  const send = (text, id) => f.runtime.send(f.row.id, text, id, [], { userSend: {} });
  const first = await send("start here", "start");
  const later = await send("later message", "later");
  assert.equal(later.status, "queued");
  assert.equal(queued.length, 1);
  assert.equal(queued[0].message, "later message");
  await f.runtime.stop(f.row.id, first.turnId);
});

test("retry transient local startup once, never replay consumed input or expose SDK errors", async (t) => {
  let starts = 0;
  const f = await harness(t, async function* ({ prompt }) {
    starts++;
    if (starts === 1) throw Object.assign(Error("spawn"), { code: "EAGAIN" });
    await prompt.iterator().next();
    if (starts > 2) throw Object.assign(Error("mock-provider"), { code: "EAGAIN" });
    yield { type: "system", subtype: "api_retry", attempt: 1, max_retries: 2, error: "mock-provider" };
    yield { type: "result", subtype: "success" };
  });
  const state = await f.send("start");
  assert.equal(starts, 2);
  assert.ok(state.items.some((item) => item.content.includes("Claude API retry 1 of 2")));
  await f.runtime.send(f.row.id, "consumed", randomUUID(), [], { userSend: {} });
  for (let i = 0; i < 120 && state.turn; i++) await delay(10);
  assert.equal(state.turnStatus, "failed");
  assert.equal(starts, 3);
  assert.doesNotMatch(readFileSync(state.file, "utf8"), /mock-provider/);
});
test("Stop during local startup backoff prevents another launch", async (t) => {
  let attempts = 0;
  const f = await harness(t, async function* () {
    attempts++;
    throw Object.assign(Error("spawn"), { code: "EMFILE" });
  });
  const receipt = await f.runtime.send(f.row.id, "stop retry", randomUUID(), [], { userSend: {} });
  for (let i = 0; i < 100 && !attempts; i++) await delay(5);
  await f.runtime.stop(f.row.id, receipt.turnId);
  await delay(300);
  assert.equal(attempts, 1);
  assert.equal(f.runtime.active.data(f.row).turnStatus, "interrupted");
});
