// Opt-in test. Uses the signed-in agy installation and disposable Office/Codex
// storage. Each model step has a 50s budget for the external Google service.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const project = fileURLToPath(new URL("../../", import.meta.url));
const fixtures = path.join(project, "tests/fixtures/antigravity");
const agy = process.env.CLAW3D_OFFICE_AGY_BIN;
assert(agy && path.isAbsolute(agy), "Set CLAW3D_OFFICE_AGY_BIN to your signed-in agy executable");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-agy-live-"));
const trace = path.resolve(process.env.OFFICE_AGY_TRACE || path.join(root, "wire.jsonl"));
const token = "disposable-office-agy-only";
const codexHome = path.join(root, "codex-home");
const codexBinary = process.env.OFFICE_TEST_CODEX_BIN || path.join(project, "node_modules/@openai/codex/bin/codex.js");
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

async function launch() {
  const socket = net.createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const server = path.join(project, "server/codex-office-gateway.js");
  const mcp = [{ name: "office_fixture", command: process.env.OFFICE_AGY_PYTHON || "/usr/bin/python3",
    args: [path.join(fixtures, "read-marker.py"), calls, gate], env: [] }];
  const child = spawn(process.execPath, ["-e", `require(${JSON.stringify(server)}).startOfficeGateway({antigravityMcpServers:${JSON.stringify(mcp)}})`], {
    cwd: root, stdio: ["ignore", "ignore", "inherit"], env: {
      ...process.env, NODE_ENV: "test", CLAW3D_OFFICE_DATA_DIR: path.join(root, "office"),
      CLAW3D_OFFICE_CODEX_HOME: codexHome, CLAW3D_CODEX_CONFIG_HOME: path.join(root, "config"),
      OPENAI_API_KEY: "", CLAW3D_CODEX_BIN: codexBinary, CLAW3D_OFFICE_AGY_BIN: path.join(root, "trace-agy"),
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
  const provider = http.createServer(async (request, response) => {
    request.resume();
    await once(request, "end");
    const id = "resp_codex_test", item = { type: "message", role: "assistant", id: "msg_codex_test",
      content: [{ type: "output_text", text: "CODEX-614" }] };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const value of [{ type: "response.created", response: { id } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, output: [item], usage: { input_tokens: 8, output_tokens: 3 } } }]) {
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
  fs.writeFileSync(path.join(root, "trace-agy"), `#!/usr/bin/env node\nimport(${JSON.stringify(path.join(fixtures, "trace-acp.mjs"))}).then(({ trace }) => trace(${JSON.stringify(agy)},${JSON.stringify(trace)}));\n`, { mode: 0o700 });
  let office = await launch();
  const call = (method, params) => office.call(method, params);
  const newSession = (name, runtimeProvider) =>
    call("session.create", { name, workspace: root, requestId: `new-${name}`, ...(runtimeProvider ? { runtimeProvider } : {}) });
  assert.deepEqual((await call("office.snapshot")).runtimeProviders.map(row => row.id), ["codex", "antigravity"]);
  const { threadId: codex } = await newSession("Codex");
  const { threadId } = await newSession("Antigravity", "antigravity");
  const attach = () => call("session.attach", { threadId });
  const history = id => call("session.history", { threadId: id || threadId });
  const send = (requestId, message, actorId) => call("session.send", { threadId, requestId, message, ...(actorId ? { actorId } : {}) });
  const deliveries = async () => (await call("session.delivery", { actorId: codex, threadId })).deliveries;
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
  assert.equal((await call("session.inspect", { threadId: codex, includeHistory: false })).statusSource, "Office Codex runtime");
  await assert.rejects(call("session.voice.start", { threadId }), /unavailable/);
  const dictation = await fetch(`${office.base}/dictation?threadId=${threadId}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "audio/wav" }, body: "fixture",
  });
  assert.equal(dictation.status, 409);
  assert.match((await dictation.json()).error, /unavailable/);
  await call("session.send", { threadId: codex, requestId: "codex-one", message: "Loopback Codex marker prompt." });
  await until("Codex reply through the same Gateway", async () => (await history(codex)).messages.some(item =>
    item.role === "assistant" && item.content.includes("CODEX-614")), 15_000);
  assert.equal((await history()).messages.length, 0);
  log("Both providers selectable. Real Codex answered through loopback. Voice and dictation blocked for Antigravity.");

  const turn = await send("start", "Call the office_fixture read_fixture_marker MCP tool exactly once. Use no other tools. After it returns, reply with the marker.");
  assert.deepEqual(await send("start", "Call the office_fixture read_fixture_marker MCP tool exactly once. Use no other tools. After it returns, reply with the marker."), turn);
  const approval = await until("approval event", () => office.events.find(frame => frame.event === "session.stream" &&
    JSON.stringify(frame.payload.approvals).includes("read_fixture_marker"))?.payload.approvals[0]);
  assert(approval.decisions.includes("accept"));
  await assert.rejects(send("approval-steer", "Must not enter native history."), /waiting for approval/);
  const queued = await send("queue", "Reply with exactly QUEUED-284. Use no tools.", codex);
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
  const codexHistory = (await history(codex)).messages;
  assert(codexHistory.some(item => item.content.includes("CODEX-614")));
  assert(!codexHistory.some(item => /STEER-917|ORBIT-416|QUEUED-284/.test(item.content)));
  assert(!before.some(item => item.content.includes("CODEX-614")));
  log("Approval mapped once, streaming shown, Steer changed answer, queued Agent ran once in a separate turn.");

  const originalEpoch = (await history()).historyEpoch;
  await office.close();
  office = await launch();
  const restored = await history();
  assert.equal(restored.historyEpoch, originalEpoch);
  assert.deepEqual(restored.messages, before);
  assert((await history(codex)).messages.some(item => item.content.includes("CODEX-614")));
  const continuation = await send("follow-up", "Use no tools. In the first tool result in this conversation, what synthetic marker beginning with ORBIT did you receive? Reply with just the marker.");
  await waitIdle();
  assert((await history()).messages.some(item => item.turnId === continuation.turnId && item.role === "assistant" && item.content.includes("ORBIT-416")));
  log("Gateway restart preserved history and native agy context.");

  await call("session.subscribe", { threadId, subscriptionId: "stop" });
  const running = await send("stop-run", "Use no tools. Write a numbered list of 100 imaginary plants. Include a full sentence for each item.");
  await until("native ACP prompt before Stop", () => prompts().length === 5);
  await send("held", "This inbox message must stay pending after Stop.", codex);
  await call("session.stop", { threadId, turnId: running.turnId });
  await until("native cancellation", async () => (await attach()).turnStatus === "interrupted");
  assert.equal(await stateOf("held"), "pending");
  assert.equal(prompts().length, 5);
  assert(wire().some(row => row.event === "result" && row.reason === "cancelled"));
  log("Stop confirmed by ACP. Pending Agent original remains held. PASS.");
} finally {
  for (const close of cleanup.reverse()) await close();
  fs.rmSync(root, { recursive: true, force: true });
}
