// Opt-in test. Uses the signed-in agy installation and disposable Office/Codex
// storage. Each model step has a 50s budget for the external Google service.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const require = createRequire(import.meta.url);
const { saveUpload } = require("../../server/codex-session-uploads");
const hotSettings = process.argv.includes("--settings-hot-switch");
const settingsOnly = hotSettings || process.argv.includes("--settings-only");
const officeAutoTools = process.argv.includes("--office-auto-tools");
const historicalQueue = process.argv.includes("--historical-queue-recovery");
const recoveryOnly = historicalQueue || process.argv.includes("--recovery-only");
const restartRecovery = process.argv.includes("--restart-recovery");
const thinkingOnly = process.argv.includes("--thinking-only");
const productPaths = process.argv.includes("--product-paths");
const project = fileURLToPath(new URL("../../", import.meta.url));
const fixtures = path.join(project, "tests/fixtures/antigravity");
const agy = process.env.CLAW3D_OFFICE_AGY_BIN;
assert(agy && path.isAbsolute(agy), "Set CLAW3D_OFFICE_AGY_BIN to your signed-in agy executable");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-agy-live-"));
const trace = path.resolve(process.env.OFFICE_AGY_TRACE || path.join(root, "wire.jsonl"));
const token = "disposable-office-agy-only";
const codexHome = path.join(root, "codex-home");
const codexBinary = process.env.OFFICE_TEST_CODEX_BIN || path.join(project, "node_modules/@openai/codex/bin/codex.js");
const codexLaunches = path.join(root, "codex-launches"), codexLauncher = path.join(root, "launch-codex");
const agyLaunches = path.join(root, "agy-launches");
const uploads = path.join(root, "uploads");
const gate = path.join(root, "release"), calls = path.join(root, "calls");
const cleanup = [];
const log = label => console.log(new Date().toISOString(), label);
const read = file => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
const wire = () => read(trace).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
const prompts = () => wire().filter(row => row.event === "prompt");
async function until(label, condition, timeout = 50_000) {
  const end = Date.now() + timeout;
  do {
    const result = await condition();
    if (result) return result;
    await delay(45);
  } while (Date.now() < end);
  throw Error(`Timed out: ${label}`);
}

async function launch(mode = "antigravity") {
  const socket = net.createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const server = path.join(project, "server/codex-office-gateway.js");
  const mcp = [{ name: "office_fixture", command: process.env.OFFICE_AGY_PYTHON || "/usr/bin/python3",
    args: [path.join(fixtures, "read-marker.py"), calls, gate], env: [] }];
  const args = productPaths ? [server] : ["-e", `require(${JSON.stringify(server)}).startOfficeGateway({antigravityMcpServers:${JSON.stringify(mcp)}})`];
  const child = spawn(process.execPath, args, {
    cwd: root, stdio: ["ignore", "ignore", "inherit"], env: {
      ...process.env, NODE_ENV: "test", CLAW3D_OFFICE_DATA_DIR: path.join(root, "office"),
      CLAW3D_DATA_DIR: root, OPENCLAW_STATE_DIR: path.join(root, "studio"),
      CLAW3D_OFFICE_CODEX_HOME: codexHome, CLAW3D_CODEX_CONFIG_HOME: path.join(root, "config"),
      CLAW3D_OFFICE_RUNTIME: mode, OPENAI_API_KEY: "", CLAW3D_CODEX_BIN: codexLauncher,
      CLAW3D_UPLOAD_DIR: uploads, OFFICE_TEST_CODEX_LAUNCHES: codexLaunches, OFFICE_TEST_CODEX_BIN: codexBinary, CLAW3D_OFFICE_AGY_BIN: path.join(root, "trace-agy"),
      CLAW3D_GATEWAY_TOKEN: token, CODEX_ADAPTER_PORT: String(port),
    },
  });
  const exited = once(child, "exit");
  const base = `http://127.0.0.1:${port}`;
  let ws, closed = false;
  const close = async () => { if (closed) return; closed = true; ws?.close(); child.kill("SIGTERM"); await exited; };
  cleanup.push(close);
  await until("loopback Gateway readiness", async () => {
    if (child.exitCode !== null) throw Error(`Gateway exited ${child.exitCode}`);
    return (await fetch(base).catch(() => null))?.ok;
  }, 12_000);
  ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await once(ws, "open");
  const events = [], pending = new Map();
  let seq = 0;
  ws.on("message", raw => {
    const frame = JSON.parse(raw);
    if (frame.type === "event") events.push(frame);
    else pending.get(frame.id)?.(frame);
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = String(++seq), timer = setTimeout(() => { pending.delete(id); reject(Error(`${method} timed out`)); }, 12_000);
    pending.set(id, frame => {
      clearTimeout(timer);
      pending.delete(id);
      if (frame.ok) resolve(frame.payload);
      else reject(Error(`${method}: ${frame.error?.message}`));
    });
    ws.send(JSON.stringify({ type: "req", id, method, params }));
  });
  await call("connect", { auth: { token } });
  return { call, events, base, close };
}

try {
  fs.writeFileSync(trace, "");
  fs.writeFileSync(codexLauncher, `#!/bin/sh
printf '%s\\n' "$*" >> "$OFFICE_TEST_CODEX_LAUNCHES"
exec "$OFFICE_TEST_CODEX_BIN" "$@"
`, { mode: 0o700 });
  const codexPayloads = [];
  const provider = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (body) codexPayloads.push(JSON.parse(body));
    const id = "resp_codex_test", item = { type: "message", role: "assistant", id: "msg_codex_test",
      content: [{ type: "output_text", text: "CODEX-614" }] };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const value of [{ type: "response.created", response: { id } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, output: [item], usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } } }]) {
      response.write(`data: ${JSON.stringify(value)}\n\n`);
    }
    response.end();
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  cleanup.push(async () => { provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve)); });
  fs.mkdirSync(codexHome, { mode: 0o700 });
  fs.writeFileSync(path.join(codexHome, "config.toml"), `model = "gpt-6.1-sol"
model_provider = "office_check"
[model_providers.office_check]
name = "Local test fixture"
base_url = "http://127.0.0.1:${provider.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
`);
  fs.writeFileSync(path.join(root, "trace-agy"), `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(agyLaunches)}, "spawned\\n");\nimport(${JSON.stringify(path.join(fixtures, "trace-acp.mjs"))}).then(({ trace }) => trace(${JSON.stringify(agy)},${JSON.stringify(trace)}));\n`, { mode: 0o700 });
  let office = await launch(productPaths || recoveryOnly || restartRecovery ? "codex" : "antigravity");
  const call = (method, params) => office.call(method, params);
  const route = async (threadId, provider) => {
    const { providers } = await call("office.runtime.status");
    const { routeRevision } = await call("session.attach", { threadId });
    return { threadId, provider, routeRevision, targetRevision: providers.find(p => p.id === provider)?.revision };
  };
  const disable = provider => call("office.runtime.configure", { provider, enabled: false });
  const providers = async () => (await call("office.snapshot")).runtimeProviders.map(row => row.id);
  const newSession = (name, runtimeProvider) =>
    call("session.create", { name, workspace: root, requestId: "new-" + name, ...(runtimeProvider ? { runtimeProvider } : {}) });
  const launchCount = file => read(file).split("\n").filter(Boolean).length;
  if (officeAutoTools) {
    const { threadId } = await newSession("Office Auto permission fixture");
    await call("session.settings.update", { threadId, provider: "antigravity", settings: {
      model: "gemini-4-hydrogen", effort: "high", accessMode: "auto",
    } });
    const sent = await call("session.send", { threadId, requestId: "auto-office-greeting",
      message: "Hi. Read one task list with todo_list (limit 1), then reply exactly HELLO-AUTO-TOOL. Use no other tool." });
    await until("Auto Office bookkeeping and greeting without a prompt", async () => {
      const state = await call("session.attach", { threadId });
      assert.equal(state.approvals.length, 0, "Auto unexpectedly showed an Office bookkeeping approval");
      if (state.turnStatus === "failed") throw Error(state.error);
      if (state.turnStatus !== "completed") return false;
      return (await call("session.history", { threadId })).messages.some(item => item.turnId === sent.turnId &&
        item.role === "assistant" && item.content.trim() === "HELLO-AUTO-TOOL");
    });
    assert(wire().some(row => row.event === "permissionReview" && row.tool === "mcp_office_tasks_todo_list" &&
      row.mode === "auto" && row.trigger === "default_fallback"));
    assert(wire().some(row => row.event === "permissionReply" && row.outcome?.outcome === "selected" && row.outcome?.optionId === "allow"));
    log("PASS real todo_list ran in Auto and greeting completed without an approval card.");
    const { threadId: worker2 } = await newSession("Office Auto worker 2");
    await call("session.settings.update", { threadId: worker2, provider: "antigravity", settings: {
      model: "gemini-4-hydrogen", effort: "high",
    } });
    const workerSent = await call("session.send", { threadId: worker2, requestId: "auto-office-worker2-list",
      message: "Call the Office todo_list tool once with your actorId omitted, then reply exactly WORKER2-AUTO-OK. Use no other tool." });
    await until("Second session defaults to Auto and handles hashed MCP tool name without a prompt", async () => {
      const state = await call("session.attach", { threadId: worker2 });
      assert.equal(state.approvals.length, 0, "Second worker unexpectedly showed an Office approval");
      if (state.turnStatus === "failed") throw Error(state.error);
      if (state.turnStatus !== "completed") return false;
      return (await call("session.history", { threadId: worker2 })).messages.some(item => item.turnId === workerSent.turnId &&
        item.role === "assistant" && item.content.trim() === "WORKER2-AUTO-OK");
    });
    assert.equal((await call("session.settings.choices", { threadId: worker2, provider: "antigravity" })).effective.accessMode, "auto");
    assert(wire().some(row => row.event === "permissionReview" && /^mcp_office_tasks_[a-f0-9]+_todo_list$/.test(row.tool)));
    log("PASS second worker defaulted to Auto and ran hashed todo_list without an approval card.");
    await call("session.send", { threadId, requestId: "auto-untrusted-fixture",
      message: "Call the read_fixture_marker MCP tool once, then report whether it was allowed. Do not call any Office tool." });
    const approval = await until("unconfigured external MCP tool still asks in Auto", async () => {
      const state = await call("session.attach", { threadId });
      return state.approvals[0];
    });
    assert.match(approval.params.message, /read_fixture_marker/);
    assert.match(approval.summary?.message || "", /read_fixture_marker/);
    assert.match(approval.summary?.tool || "", /read_fixture_marker/);
    assert.equal(read(calls).split("\n").filter(line => line === "called").length, 0);
    await call("session.approval.reply", { threadId, requestId: approval.requestId, decision: "decline" });
    await until("declined tool turn finished", async () => {
      const state = await call("session.attach", { threadId });
      return !state.activeTurnId && state.turnStatus === "completed";
    });
    assert.equal(read(calls).split("\n").filter(line => line === "called").length, 0);
    assert.equal(prompts().length, 3);
    log("PASS external MCP fallback still prompted with summary and decline prevented execution. Three native prompts only.");
  } else if (restartRecovery) {
    const { threadId: legacy } = await newSession("Idle Codex before selection");
    await call("office.runtime.select", { provider: "antigravity" });
    await until("selected agy ready", async () => (await call("office.runtime.status")).target.ready, 12_000);
    await disable("codex");
    const { threadId } = await newSession("Restart recovery fixture");
    const settings = { model: "gemini-4-hydrogen", effort: "high", accessMode: "auto" };
    await call("session.settings.update", { threadId, provider: "antigravity", settings });
    const finished = async () => {
      const state = await call("session.attach", { threadId });
      if (state.turnStatus === "failed") throw Error(state.error);
      return !state.activeTurnId && state.turnStatus === "completed";
    };
    await call("session.send", { threadId, requestId: "before-restart", message: "Use no tools. Remember the synthetic marker REBOOT-729. Reply with just that marker." });
    await until("native first reply", finished);
    const history = await call("session.history", { threadId });
    assert(history.messages.some(item => item.role === "assistant" && item.content.trim() === "REBOOT-729"));
    const file = path.join(root, "office", "office.json");
    const row = JSON.parse(read(file)).sessions.find(row => row.id === threadId);
    const stateFile = path.join(root, "office", "antigravity", `${row.agyBinding || row.id}.json`);
    const nativeId = JSON.parse(read(stateFile)).nativeId;
    const codexCount = launchCount(codexLaunches);
    await office.close();
    office = await launch("codex"); // Unchanged deployment bootstrap must not override an explicit selection.
    assert.deepEqual((await call("office.runtime.status")).target, { id: "antigravity", ready: true });
    assert.equal(launchCount(codexLaunches), codexCount, "Restart launched the wrong native backend");
    assert.deepEqual(JSON.parse(read(file)).sessions.find(entry => entry.id === threadId), row);
    assert.equal(JSON.parse(read(stateFile)).nativeId, nativeId);
    assert.deepEqual(await call("session.history", { threadId }), history);
    const inspection = await call("session.inspect", { threadId, includeHistory: false });
    assert.equal(inspection.controlsAvailable, true);
    assert.equal(inspection.settingsTarget.provider, "antigravity");
    const prior = await call("session.inspect", { threadId: legacy, includeHistory: false });
    assert.equal(prior.controlsAvailable, false);
    assert.equal(prior.runtimeProvider, "codex");
    const choices = await call("session.settings.choices", { threadId, provider: "antigravity" });
    assert.deepEqual(choices.current, { ...settings, queueMode: choices.defaults.queueMode });
    assert(choices.models.some(model => model.id === settings.model));
    assert.equal(prompts().length, 1, "Restart or inspection resent a native prompt");
    const continuation = await call("session.send", { threadId, requestId: "after-restart", message: "Use no tools. Reply with just the synthetic REBOOT marker from my previous message." });
    await until("native continuation on the same conversation", finished);
    assert((await call("session.history", { threadId })).messages.some(item => item.turnId === continuation.turnId && item.role === "assistant" && item.content.trim() === "REBOOT-729"));
    assert.equal(JSON.parse(read(stateFile)).nativeId, nativeId);
    assert.equal(prompts().length, 2);
    log("PASS unchanged-bootstrap Gateway restart restored agy, model, input capability, chat IDs/history and real native continuation; no replay.");
    await office.close();
    const uncertain = JSON.parse(read(stateFile));
    uncertain.items.push({ id: "uncertain:user", clientId: "uncertain", turnId: "uncertain", role: "user", content: "Unconfirmed fixture; never resend", status: "inProgress", delivery: "sending", version: 10000 });
    uncertain.turnStatus = "inProgress";
    fs.writeFileSync(stateFile, JSON.stringify(uncertain));
    office = await launch("codex");
    const recovered = await call("session.attach", { threadId });
    assert.equal(recovered.activeTurnId, null);
    assert.equal(recovered.turnStatus, "failed");
    assert.match(recovered.error, /not resent/);
    const pending = (await call("session.history", { threadId })).messages.find(item => item.clientId === "uncertain");
    assert.equal(pending.delivery, "unknown");
    assert.equal(prompts().length, 2);
    assert.equal(launchCount(codexLaunches), codexCount);
    log("PASS unconfirmed input remained visible and was not replayed across another full Gateway restart.");
  } else if (recoveryOnly) {
    const { threadId } = await newSession("Backend recovery fixture");
    const send = requestId => call("session.send", { threadId, requestId, message: "Use no tools. Reply exactly CODEX-614." });
    const finished = async () => {
      const state = await call("session.attach", { threadId });
      if (state.turnStatus === "failed") throw Error(state.error);
      return !state.activeTurnId && state.turnStatus === "completed";
    };
    const first = await send("recovery-first");
    await until("first Codex turn", finished);
    const second = await send("recovery-second");
    await until("second Codex turn", finished);
    let replacement;
    if (historicalQueue) {
      replacement = (await newSession("Replacement Codex context")).threadId;
      await call("session.send", { threadId: replacement, requestId: "replacement-context",
        message: "Use no tools. Reply exactly CODEX-614." });
      await until("replacement Codex context", async () => (await call("session.attach", { threadId: replacement })).turnStatus === "completed");
    }
    await office.close();
    // Reproduce an old exact-turn ownership receipt after a newer turn ended.
    // The fixture has an empty prior conversation, as a refreshed Office chat can.
    const file = path.join(root, "office", "office.json");
    const data = JSON.parse(fs.readFileSync(file));
    const row = data.sessions.find(row => row.id === threadId);
    const priorNative = row.codexThreadId;
    row.queuedInputs = { "fixture-old-queue": { turnId: first.turnId,
      binding: { nativeThreadId: row.codexThreadId }, queueId: "old-queue" } };
    row.conversationVersion = 2;
    row.previousConversations = [{ version: 1,
      nativeThreadId: historicalQueue ? priorNative : "00000000-0000-4000-8000-000000000099",
      turnIds: historicalQueue ? [first.turnId, second.turnId] : [] }];
    if (historicalQueue) row.codexThreadId = data.sessions.find(row => row.id === replacement).codexThreadId;
    fs.writeFileSync(file, JSON.stringify(data));
    office = await launch("codex");
    const choose = async provider => {
      await call("office.runtime.select", { provider });
      await until(provider + " ready", async () => (await call("office.runtime.status")).target.ready, 12_000);
      await disable(provider === "codex" ? "antigravity" : "codex");
      await until(provider + " ready without pending close", async () => {
        const status = await call("office.runtime.status");
        return status.target.id === provider && status.target.ready && !status.draining.length;
      }, 12_000);
    };
    await choose("antigravity");
    assert(!JSON.parse(fs.readFileSync(file)).sessions.find(row => row.id === threadId).queuedInputs["fixture-old-queue"]);
    if (historicalQueue) {
      const restoredRow = JSON.parse(fs.readFileSync(file)).sessions.find(row => row.id === threadId);
      assert.equal(restoredRow.codexThreadId, row.codexThreadId);
      assert.equal(restoredRow.conversationVersion, 2);
      assert.equal((await call("session.inspect", { threadId, includeHistory: false })).controlsAvailable, false);
      assert.equal(prompts().length, 0);
      log("PASS retained native conversation's terminal queue reconciled after context replacement; agy ready; no model prompt or input replay.");
    }
    log("Old terminal queue reconciled; idle Codex retired.");
    if (!historicalQueue) {
    await choose("codex");
    await choose("antigravity");
    const choice = () => call("session.settings.choices", { threadId, provider: "antigravity" });
    const options = await choice();
    assert.deepEqual(options.accessModes.map(mode => mode.id), ["default", "accept-edits", "auto", "plan"]);
    for (const [index, mode] of ["accept-edits", "auto"].entries()) {
      await call("session.settings.update", { ...await route(threadId, "antigravity"),
        settings: { model: options.current.model, accessMode: mode } });
      assert.equal((await choice()).current.accessMode, mode);
      const submitted = await call("session.send", { ...await route(threadId, "antigravity"), requestId: "recovery-agy-" + index,
        message: "Use no tools. Reply exactly with the CODEX- marker from the prior assistant replies." });
      await until("Antigravity context and " + mode, async () => {
        if (!await finished()) return false;
        return (await call("session.history", { threadId })).messages.some(item => item.role === "assistant" && item.turnId === submitted.turnId && item.content.trim() === "CODEX-614");
      });
      assert.equal((await choice()).effective.accessMode, mode);
    }
    assert.equal(prompts().length, 2);
    assert(wire().some(row => row.event === "otherConfigAck" && row.requested === "accept-edits" && row.current === "accept-edits"));
    assert(wire().some(row => row.event === "otherConfigAck" && row.requested === "auto" && row.current === "auto"));
    assert.equal((await call("office.runtime.status")).target.ready, true);
    log("PASS bidirectional switching, prior context, native permission ACKs, two completed ACP prompts, live Gateway.");
    }
  } else if (thinkingOnly) {
    const { threadId } = await newSession("AGY Thinking Level fixture");
    const choice = () => call("session.settings.choices", { threadId, provider: "antigravity" });
    const set = settings => call("session.settings.update", { threadId, provider: "antigravity", settings });
    const neon = "gemini-4-neon", carbon = "gemini-4-carbon";
    const initial = await choice();
    const models = new Map(initial.models.map(model => [model.id, model]));
    const orchestrator = initial.models.find(model => model.name.startsWith("Orchestrator"));
    assert.equal(models.get(neon).effortNames.xhigh, "Extra");
    assert(!models.get(carbon).efforts.includes("xhigh"));
    assert(orchestrator && !orchestrator.efforts.length);
    assert.equal(initial.nativeMode, null);
    assert.equal(initial.accessAvailable, true);
    await assert.rejects(set({ model: carbon, effort: "xhigh" }), /Thinking Level/);
    await assert.rejects(set({ mode: "plan" }), /unavailable/i);
    await assert.rejects(set({ accessMode: ":danger-full-access" }), /unavailable/i);
    await set({ model: neon, effort: "xhigh" });
    const staged = await choice();
    assert.deepEqual(staged.current, { model: neon, effort: "xhigh", accessMode: null });
    assert.deepEqual(staged.effective, { model: null, effort: null, accessMode: null });
    const business = () => wire().filter(event => !event.discovery &&
      ["session/new", "session/resume", "session/close", "modelAck", "thinkingAck", "otherConfigAck", "prompt"].includes(event.event));
    assert.deepEqual(business(), [{ event: "session/new", isolated: true }, { event: "session/close" }]);
    log("Saved explicit Neon Extra without an Office native session or prompt. Carbon rejects Extra. Orchestrator has no Thinking Level.");
    await call("session.send", { threadId, requestId: "t382-neon-extra",
      message: "Use no tools. Reply with exactly T382-NEON-EXTRA." });
    await until("Neon Extra turn", async () => {
      const state = await call("session.attach", { threadId });
      if (state.turnStatus === "failed") throw Error(state.error);
      return state.turnStatus === "completed" && (await call("session.history", { threadId })).messages
        .some(item => item.role === "assistant" && item.content.includes("T382-NEON-EXTRA"));
    });
    assert.deepEqual(business().slice(2), [{ event: "session/new", isolated: false },
      { event: "modelAck", requested: neon, current: neon },
      { event: "thinkingAck", requested: "xhigh", current: "xhigh" }, { event: "prompt", id: prompts()[0]?.id }]);
    const applied = await choice();
    assert.deepEqual(applied.effective, staged.current);
    assert.equal(typeof applied.nativeMode, "string");
    const afterTurn = wire().length;
    await set({ model: carbon });
    const changed = await choice();
    assert.deepEqual(changed.current, { model: carbon, effort: null, accessMode: null });
    assert.deepEqual(changed.effective, applied.effective);
    await set({ model: orchestrator.id });
    assert.equal((await choice()).current.effort, null);
    assert.equal(wire().length, afterTurn);
    assert.equal(launchCount(codexLaunches), 0);
    log("PASS real native model ACK, then Extra ACK, then exactly one finished prompt. Subsequent saves remained Office-only.");
  } else if (settingsOnly) {
    const chooseBackend = async mode => {
      if (!hotSettings) {
        await office.close();
        office = await launch(mode);
        return;
      }
      await until("old target generation retired", async () => !(await call("office.runtime.status")).draining.some(row => row.id === mode), 12_000);
      await call("office.runtime.select", { provider: mode });
      await until(mode + " target ready", async () => {
        const { target } = await call("office.runtime.status");
        return target.id === mode && target.ready;
      }, 12_000);
      await disable(mode === "codex" ? "antigravity" : "codex");
    };
    const { threadId } = await newSession("AGY settings fixture");
    const choice = provider => call("session.settings.choices", { threadId, provider });
    const set = async (provider, settings) => call("session.settings.update", { ...await route(threadId, provider), settings });
    const snapshot = () => call("session.attach", { threadId });
    const markers = async (id, marker) => {
      const { settingsTarget } = await snapshot();
      await call("session.send", { ...await route(threadId, settingsTarget.provider), requestId: id, message: "Use no tools. Reply exactly " + marker });
      await until(marker, async () => {
        const state = await snapshot();
        if (state.turnStatus === "failed") throw Error(state.error);
        return state.turnStatus === "completed" && (await call("session.history", { threadId })).messages
          .some(item => item.role === "assistant" && item.content.includes(marker));
      });
    };
    const before = await choice("antigravity");
    assert.equal(before.modelAvailable, true);
    assert.equal(before.accessAvailable, true);
    assert(before.accessModes.some(mode => mode.id === "default"));
    assert.equal(before.effective.model, null);
    assert.equal(before.current.model, null);
    const model = before.models.find(m => m.id !== before.defaults.model && m.id.includes("gemini")).id;
    await assert.rejects(set("antigravity", { accessMode: ":danger-full-access", confirmFullAccess: true }), /unavailable/i);
    await assert.rejects(set("antigravity", { model: "gpt-6.2-sol" }), /not available on Antigravity/);
    await assert.rejects(set("codex", { model }), /unavailable/i);
    await set("antigravity", { model });
    const saved = await choice("antigravity");
    assert.equal(saved.current.model, model);
    assert.equal(saved.effective.model, null);
    assert.deepEqual(wire().filter(e => !e.discovery && (e.event.startsWith("session/") || e.event === "prompt")),
      [{ event: "session/new", isolated: true }, { event: "session/close" }]);
    log("AGY actual model catalog + persisted intent. Only one isolated discovery session; no user open/resume, prompt, bound model write or Access widening.");
    await markers("t369-model-1", "OFFICE_R04_FIRST");
    assert.equal((await choice("antigravity")).effective.model, model);
    assert.deepEqual(wire().filter(e => e.event === "session/new").map(e => e.isolated), [true, false]);
    assert.deepEqual(wire().filter(e => !e.discovery && e.event === "modelAck"), [{ event: "modelAck", requested: model, current: model }]);
    assert(wire().findIndex(e => !e.discovery && e.event === "modelAck") < wire().findIndex(e => e.event === "prompt"));
    // Same Office row, different target. The standalone path switches via restart.
    await chooseBackend("codex");
    const codex = await choice("codex");
    assert(codex.accessModes.some(mode => mode.id === ":read-only"));
    assert.equal(codex.effective.model, null);
    const cp = codex.models.find(m => m.id !== codex.defaults.model).id;
    await assert.rejects(set("codex", { model: cp, accessMode: ":danger-full-access" }), /confirm|确认/);
    await set("codex", { model: cp });
    assert.equal((await choice("codex")).current.model, cp);
    const storedRow = () => JSON.parse(read(path.join(root, "office", "office.json"))).sessions.find(row => row.id === threadId);
    assert(!storedRow().codexThreadId);
    assert.equal(storedRow().settings.accessMode, ":workspace");
    assert.equal(storedRow().settings.model, cp);
    assert.equal(storedRow().antigravityModel, model);

    const afterRestart = wire().length;
    await chooseBackend("antigravity");
    const resumedSaved = await choice("antigravity");
    assert.equal(resumedSaved.current.model, model);
    assert.equal(resumedSaved.effective.model, null);
    assert(!wire().slice(afterRestart).some(e => e.event === "session/resume"));
    await set("antigravity", { model });
    await markers("t369-model-2", "OFFICE_R04_RESUMED");
    const secondWire = wire().slice(afterRestart);
    assert(secondWire.some(e => e.event === "session/resume"));
    assert.deepEqual(secondWire.filter(e => !e.discovery && e.event === "modelAck"), [{ event: "modelAck", requested: model, current: model }]);
    assert(secondWire.findIndex(e => !e.discovery && e.event === "modelAck") < secondWire.findIndex(e => e.event === "prompt"));
    assert.equal((await choice("antigravity")).effective.model, model);
    assert.equal(storedRow().settings.model, cp);
    if (hotSettings) {
      await chooseBackend("codex");
      await set("codex", { model: cp, accessMode: ":read-only" });
      const codexAgain = await choice("codex");
      assert.equal(codexAgain.current.model, cp);
      assert.equal(codexAgain.current.accessMode, ":read-only");
      assert.equal(codexAgain.effective.model, null);
      assert(!storedRow().codexThreadId);
      await markers("t369-model-codex", "CODEX-614");
      assert.equal(codexPayloads.at(-1).model, cp);
      assert.match(JSON.stringify(codexPayloads.at(-1).input), /read-only/);
      assert(storedRow().codexThreadId, "Only the real send committed the new Codex binding");
      log("Both target selections completed without restarting Gateway. A real Codex turn used its saved model and read-only policy after lazy handoff.");
    }
    log("Codex and AGY retain independent picks. AGY resume restores the requested model and reads it back before the next actual prompt. PASS.");
  } else if (productPaths) {
    assert.deepEqual(await providers(), ["codex"]);
    const firstCodexCalls = read(codexLaunches);
    assert.equal(firstCodexCalls.split("\n").filter(args => args.includes("app-server --listen stdio://")).length, 1);
    assert.equal(launchCount(agyLaunches), 0);
    await assert.rejects(newSession("Disabled Antigravity", "antigravity"), /not selected/i);
    const browser = await call("office.snapshot");
    const codex = browser.defaultId;
    const { threadId: codexFirefighter } = await call("session.firefighter");
    const { threadId: codexCreation } = await newSession("Replay existing creation");
    const attach = threadId => call("session.attach", { threadId });
    const history = threadId => call("session.history", { threadId });
    const send = (threadId, id, message, attachments) =>
      call("session.send", { threadId, requestId: id, message, ...(attachments ? { attachments } : {}) });
    const answered = (threadId, marker) => until(marker, async () => {
      const state = await attach(threadId);
      if (state.turnStatus === "failed") throw Error(state.error);
      if (state.activeTurnId) return false;
      return (await history(threadId)).messages.some(item => item.role === "assistant" && item.content.toLowerCase().includes(marker.toLowerCase()));
    });
    await send(codex, "legacy-codex", "Use this Codex fixture.");
    await answered(codex, "CODEX-614");
    // Simulate a pre-selector record to exercise the legacy implicit Codex binding.
    await office.close();
    const statePath = path.join(root, "office", "office.json");
    const persisted = JSON.parse(read(statePath));
    delete persisted.sessions.find(row => row.id === codex).runtimeProvider;
    fs.writeFileSync(statePath, JSON.stringify(persisted));
    const codexMaintenance = path.join(root, "office", "backend-upgrade-reservation.json");
    const maintenance = JSON.stringify({ jobId: "test-codex-upgrade", at: Date.now() });
    fs.writeFileSync(codexMaintenance, maintenance);

    office = await launch("antigravity");
    assert.deepEqual(await providers(), ["antigravity"]);
    assert.equal(read(codexLaunches), firstCodexCalls, "Selecting Antigravity must not invoke the configured Codex executable");
    assert.equal(launchCount(agyLaunches), 1);
    assert.equal((await call("office.account")).available, false);
    await assert.rejects(call("office.backend.status"), /unavailable/);
    assert((await call("project.folders.list", { path: root })).entries.includes("office"));
    await assert.rejects(send(codex, "wrong", "Must stay bound to Codex."), /unavailable/);
    assert((await history(codex)).messages.some(item => item.content.includes("CODEX-614")));
    const inactive = await call("session.inspect", { threadId: codex, includeHistory: false });
    assert.equal(inactive.controlsAvailable, false);
    assert.equal(inactive.runtimeLabel, "Codex");
    assert.equal(inactive.runtimeInactive, true);
    await assert.rejects(newSession("Disabled Codex", "codex"), /unavailable/i);
    await assert.rejects(newSession("Replay existing creation"), /not selected/i);
    const { threadId: fresh } = await call("session.new", { threadId: codex, requestId: "new-from-inactive" });
    assert.equal((await call("session.inspect", { threadId: fresh, includeHistory: false })).runtimeLabel, "Antigravity");
    const { threadId: agyFirefighter } = await call("session.firefighter");
    assert.notEqual(agyFirefighter, codexFirefighter);
    assert.equal((await call("session.firefighter")).threadId, agyFirefighter);
    const { threadId: continued } = await newSession("Native continuation", "antigravity");
    await send(continued, "remember", "Remember the synthetic marker STONE-391. Reply exactly STONE-391. Use no tools.");
    await answered(continued, "STONE-391");
    await office.close();

    office = await launch("antigravity");
    assert.deepEqual(await providers(), ["antigravity"]);
    assert.equal(read(codexLaunches), firstCodexCalls, "Restarting Antigravity must not invoke Codex");
    const { threadId: worker } = await newSession("Antigravity only worker");
    assert.equal((await call("session.inspect", { threadId: worker, includeHistory: false })).runtimeLabel, "Antigravity");
    const { threadId: manager } = await newSession("Antigravity only manager", "antigravity");
    await call("session.stop", { threadId: manager });
    await send(continued, "resume-existing", "What synthetic marker did I ask you to remember? Reply only with the marker. Use no tools.");
    await until("new reply from original ACP context", async () => (await attach(continued)).turnStatus === "completed" &&
      (await history(continued)).messages.filter(item => item.role === "assistant" && item.content.includes("STONE-391")).length === 2);
    log("Antigravity started and resumed native context without invoking the configured Codex executable. The old Codex binding is unavailable, not migrated.");

    const fixturePng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAIAAADYYG7QAAAAQUlEQVR4nO3OQQ0AMBAEofNvupWx8yBBAHf3YvYDISEhoZj9QEhISChmPxASEhKK2Q+EhISEYvYDISEhoZj9oB368AX3eWaj93YAAAAASUVORK5CYII=", "base64");
    const upload = async (name, body) => (await saveUpload(new Request("http://localhost/upload", { method: "POST", body }),
      worker, name, { root: uploads, key: token })).ref;
    const png = await upload("swatch.png", fixturePng), context = await upload("marker.txt", "PAYLOAD-683");
    assert((await attach(worker)).features.attachmentTypes.includes(".png"));
    const bad = await upload("unsupported.pdf", "%PDF-test");
    await assert.rejects(send(worker, "unsupported", "This must be rejected", [bad]), /unavailable/);
    await send(worker, "media", "State the largest color in the provided image and reproduce the text resource marker verbatim. No tools. Give only color then marker.", [png, context]);
    await answered(worker, "blue payload-683");
    log("Antigravity-only Office delivered PNG and embedded text. Unsupported binary was rejected.");

    const mediaHistory = await history(worker);
    assert(mediaHistory.messages.some(item => item.role === "user" && item.assets?.some(asset => asset.kind === "image")));
    const original = mediaHistory.messages.flatMap(item => item.replyContext?.questions || []).flatMap(q => q.sources).find(item => item.excerpt.includes("largest color"));
    assert(original?.itemId);
    const sourcePage = await call("session.messageContext", original);
    assert.equal(sourcePage.messageId, `${original.turnId}:${original.itemId}`);

    const marker = "OFFICE-WAKE-VERIFIED-285";
    const { todo } = await call("todo.create", { actorId: manager, ownerId: manager, title: "Verify scheduled report", requestId: "test-todo",
      executionMode: "phases", phases: [{ title: "Report synthetic verification", assigneeId: worker }] });
    const phaseId = todo.phases[0].id;


    await call("todo.start", { actorId: worker, id: todo.id, phaseId, revision: todo.revision });
    const { id: scheduleId } = await call("schedule.create", { actorId: worker, threadId: worker, name: "One wakeup",
      enabled: true, invocations: [Date.now() + 500], requestId: "test-wakeup",
      prompt: `This is the requested verification of the current Office task. Use the actual office_tasks MCP, no shell commands. Read todo_get for task ${todo.id}. Then use todo_submit on the same task and phase ${phaseId} using its returned revision, your Office actorId ${worker}, report "${marker}", requestId "wake-report". The independent reviewer is already set. After the tool succeeds, stop without any further task mutation.` });
    const approved = new Set();
    const report = await until("same task submitted by real Office MCP after scheduled wakeup", async () => {
      const state = await attach(worker);
      if (state.turnStatus === "failed") throw Error(state.error);
      for (const approval of state.approvals) {
        if (approved.has(approval.requestId)) continue;
        assert.match(approval.params.message, /^Run mcp_office_tasks_(?:[0-9a-f]{8}_)?todo_(?:get|submit)$/);
        assert(approval.decisions.includes("accept"));
        approved.add(approval.requestId);
        await call("session.approval.reply", { threadId: worker, requestId: approval.requestId, decision: "accept" });
      }
      const task = (await call("todo.get", { id: todo.id })).todo;
      return task.delegations?.find(entry => entry.workerId === worker && entry.managerId === manager && entry.report?.includes(marker)) && task;
    }, 75_000);
    assert.equal(report.id, todo.id);
    assert.equal(report.phases[0].status, "review");
    const notice = report.delegations.find(entry => entry.workerId === worker);
    assert.equal(notice.replyContext.taskId, todo.id);
    assert(!notice.replyContext.questions.some(q => q.sources.some(source => source.itemId === original.itemId)), "unrelated media must not become the task origin");
    assert.equal(notice.delivery.state, "pending");
    const runs = async () => (await call("schedule.list")).tasks.find(row => row.id === scheduleId).runs;
    await until("one scheduled run completed", async () => (await runs()).length === 1 && (await runs())[0].status === "completed");
    assert.equal((await runs())[0].threadId, worker);
    log(`Real scheduled Office wakeup wrote one report to the same task/phase. Native MCP approvals handled: ${approved.size}.`);

    const { todo: direct } = await call("todo.create", { actorId: manager, ownerId: manager, title: "Verify direct task dispatch", requestId: "direct-todo",
      executionMode: "phases", phases: [{ title: "Verify direct task startup", assigneeId: worker }] });
    const directRun = await call("todo.run", { actorId: manager, id: direct.id, phaseId: direct.phases[0].id,
      revision: direct.revision, requestId: "direct-run" });
    assert.equal(directRun.threadId, worker);
    await until("direct task is correlated with its turn", async () => {
      const state = (await call("todo.get", { id: direct.id })).todo;
      return state.phases[0].activity?.turnId;
    });
    const directState = await attach(worker);
    if (directState.activeTurnId) {
      await call("session.stop", { threadId: worker, turnId: directState.activeTurnId });
      await until("direct task stopped", async () => !(await attach(worker)).activeTurnId);
    }
    await office.close();

    assert.equal(read(codexMaintenance), maintenance, "Antigravity neither honors nor mutates the Codex maintenance reservation");
    fs.unlinkSync(codexMaintenance);
    const beforeCodex = launchCount(agyLaunches);
    office = await launch("codex");
    assert.deepEqual(await providers(), ["codex"]);
    assert.equal((await call("session.firefighter")).threadId, codexFirefighter);
    assert.equal((await newSession("Replay existing creation")).threadId, codexCreation);
    assert.equal(launchCount(agyLaunches), beforeCodex, "Selecting Codex must not invoke the configured agy executable");
    assert.equal(read(codexLaunches).split("\n").filter(args => args.includes("app-server --listen stdio://")).length, 2);
    assert((await history(codex)).messages.some(item => item.role === "assistant" && item.content.includes("CODEX-614")));
    const savedAgy = await call("session.inspect", { threadId: continued, includeHistory: false });
    assert.equal(savedAgy.runtimeLabel, "Antigravity");
    assert.equal(savedAgy.controlsAvailable, false);
    assert((await history(continued)).messages.length > 0);
    await assert.rejects(send(continued, "wrong-runtime", "Do not migrate this chat."), /unavailable/);
    log("Both directions: only the selected backend was invoked. Codex history recovered under its original identity. PASS.");
  } else {
  const { threadId: sender } = await newSession("Agent sender");
  const { threadId } = await newSession("Antigravity", "antigravity");
  const attach = () => call("session.attach", { threadId });
  const history = id => call("session.history", { threadId: id || threadId });
  const send = (requestId, message, actorId) => call("session.send", { threadId, requestId, message, ...(actorId ? { actorId } : {}) });
  const deliveries = async () => (await call("session.delivery", { actorId: sender, threadId })).deliveries;
  const stateOf = async id => (await deliveries()).find(row => row.deliveryId === id)?.status;
  const waitIdle = () => until("completed turn", async () => {
    const state = await attach();
    if (state.turnStatus === "failed") throw Error(state.error);
    return state.activeTurnId === null && state.turnStatus === "completed" && state;
  });
  await call("session.subscribe", { threadId, subscriptionId: "live" });
  const snapshot = await attach();
  assert.equal(snapshot.features.voice, false);
  assert.equal(snapshot.features.dictation, false);
  assert.equal((await call("session.inspect", { threadId, includeHistory: false })).runtimeLabel, "Antigravity");
  assert.deepEqual(await providers(), ["antigravity"]);
  assert.equal(launchCount(codexLaunches), 0);
  await assert.rejects(call("session.voice.start", { threadId }), /unavailable/);
  const dictation = await fetch(`${office.base}/dictation?threadId=${threadId}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "audio/wav" }, body: "fixture",
  });
  assert.equal(dictation.status, 409);
  assert.match((await dictation.json()).error, /unavailable/);
  assert.equal((await history()).messages.length, 0);
  log("Only Antigravity started. Voice and dictation blocked for Antigravity.");

  const turn = await send("start", "Call the office_fixture read_fixture_marker MCP tool exactly once. Use no other tools. After it returns, reply with the marker.");
  assert.deepEqual(await send("start", "Call the office_fixture read_fixture_marker MCP tool exactly once. Use no other tools. After it returns, reply with the marker."), turn);
  const approval = await until("approval event", () => office.events.find(frame => frame.event === "session.stream" &&
    JSON.stringify(frame.payload.approvals).includes("read_fixture_marker"))?.payload.approvals[0]);
  assert(approval.decisions.includes("accept"));
  await assert.rejects(send("approval-steer", "Must not enter native history."), /waiting for approval/);
  const queued = await send("queue", "Reply with exactly QUEUED-284. Use no tools.", sender);
  assert.equal(queued.status, "saved");
  assert.equal(await stateOf("queue"), "pending");
  assert.equal(prompts().length, 1);
  await call("session.approval.reply", { threadId, requestId: approval.requestId, decision: "accept" });
  await until("tool started", () => read(calls).includes("called"), 7_000);
  const steer = await send("steer", "After the tool finishes, prefix your answer with STEER-917. Do not call any new tools.");
  assert.equal(steer.turnId, turn.turnId);
  const first = prompts()[0].id;
  await until("old ACP prompt returned early", () => wire().some(row => row.event === "result" && row.id === first && row.reason === "end_turn"), 4_000);
  assert.equal((await attach()).activeTurnId, turn.turnId);
  assert.equal((await attach()).turnStatus, "inProgress");
  assert.equal((await call("session.inspect", { threadId, includeHistory: false })).status, "running");
  assert.equal(await stateOf("queue"), "pending");
  assert.equal(prompts().length, 2);
  assert(!wire().some(row => row.event === "tool" && row.status === "completed"));
  log("Real ACP returned old prompt while tool was blocked. Office kept active turn and Agent original pending.");
  fs.writeFileSync(gate, "release");
  await until("Agent delivery result", async () => await stateOf("queue") === "sent");
  await waitIdle();
  const before = (await history()).messages;
  const combined = before.find(item => item.role === "assistant" && item.turnId === turn.turnId)?.content;
  assert(combined?.includes("STEER-917") && combined.includes("ORBIT-416"), combined);
  const stream = office.events.filter(frame => frame.event === "session.stream").map(frame => frame.payload);
  assert(stream.some(frame => frame.activeTurnId === turn.turnId &&
    frame.items.some(item => item.role === "assistant" && (item.content || item.append))), "Expected an assistant chunk while the turn was active");
  const queueItem = before.find(item => item.role === "user" && item.content.includes("QUEUED-284"));
  assert(queueItem && queueItem.turnId !== turn.turnId);
  assert(before.some(item => item.turnId === queueItem.turnId && item.role === "assistant" && item.content.includes("QUEUED-284")));
  const [delivery] = await deliveries();
  assert.equal(delivery.result.turnId, queueItem.turnId);
  assert.equal(delivery.batchId, queueItem.clientId);
  assert.equal(delivery.result.queueId, undefined);
  assert.equal(read(calls).split("\n").filter(line => line === "called").length, 1);
  assert.equal((await history(sender)).messages.length, 0);
  log("Approval mapped once, streaming shown, Steer changed answer, queued Agent ran once in a separate turn.");

  const originalEpoch = (await history()).historyEpoch;
  await office.close();
  office = await launch();
  const restored = await history();
  assert.equal(restored.historyEpoch, originalEpoch);
  assert.deepEqual(restored.messages, before);
  assert.equal(launchCount(codexLaunches), 0);
  const continuation = await send("follow-up", "Use no tools. In the first tool result in this conversation, what synthetic marker beginning with ORBIT did you receive? Reply with just the marker.");
  await waitIdle();
  assert((await history()).messages.some(item => item.turnId === continuation.turnId && item.role === "assistant" && item.content.includes("ORBIT-416")));
  log("Gateway restart preserved history and native agy context.");

  await call("session.subscribe", { threadId, subscriptionId: "stop" });
  const running = await send("stop-run", "Use no tools. Write a numbered list of 100 imaginary plants. Include a full sentence for each item.");
  await until("native ACP prompt before Stop", () => prompts().length === 5);
  await send("held", "This inbox message must stay pending after Stop.", sender);
  await call("session.stop", { threadId, turnId: running.turnId });
  await until("native cancellation", async () => (await attach()).turnStatus === "interrupted");
  assert.equal(await stateOf("held"), "pending");
  assert.equal(prompts().length, 5);
  assert(wire().some(row => row.event === "result" && row.reason === "cancelled"));
  log("Stop confirmed by ACP. Pending Agent original remains held. PASS.");
  }
} finally {
  for (const close of cleanup.reverse()) await close();
  fs.rmSync(root, { recursive: true, force: true });
  if (thinkingOnly || recoveryOnly || restartRecovery || officeAutoTools) log("Isolated Gateway and loopback closed; scratch removed: " + !fs.existsSync(root));
}
