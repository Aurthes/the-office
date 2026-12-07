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
  const provider = http.createServer(async (request, response) => {
    request.resume();
    await once(request, "end");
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
  let office = await launch(productPaths ? "codex" : "antigravity");
  const call = (method, params) => office.call(method, params);
  const providers = async () => (await call("office.snapshot")).runtimeProviders.map(row => row.id);
  const newSession = (name, runtimeProvider) =>
    call("session.create", { name, workspace: root, requestId: "new-" + name, ...(runtimeProvider ? { runtimeProvider } : {}) });
  const launchCount = file => read(file).split("\n").filter(Boolean).length;
  if (productPaths) {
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
    await assert.rejects(call("office.backend.status"), /not selected/);
    assert((await call("project.folders.list", { path: root })).entries.includes("office"));
    await assert.rejects(send(codex, "wrong", "Must stay bound to Codex."), /unavailable/);
    await assert.rejects(history(codex), /not selected/);
    const inactive = await call("session.inspect", { threadId: codex, includeHistory: false });
    assert.equal(inactive.controlsAvailable, false);
    assert.equal(inactive.runtimeLabel, "Codex");
    assert.equal(inactive.runtimeInactive, true);
    await assert.rejects(newSession("Disabled Codex", "codex"), /not selected/i);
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
    const original = (await call("question.context", { actorId: worker })).recentSources.find(item => item.excerpt.includes("largest color"));
    assert(original?.itemId);
    const sourcePage = await call("session.messageContext", original);
    assert.equal(sourcePage.messageId, `${original.turnId}:${original.itemId}`);

    const marker = "OFFICE-WAKE-VERIFIED-285";
    const { todo } = await call("todo.create", { actorId: manager, ownerId: manager, title: "Verify scheduled report", requestId: "test-todo",
      executionMode: "phases", phases: [{ title: "Report synthetic verification", assigneeId: worker }] });
    const phaseId = todo.phases[0].id;
    const selected = await call("question.context", { actorId: worker, requestId: "choose-question", taskId: todo.id, phaseId,
      questions: [{ key: "actual", summary: "Verify the wakeup report for the Office task", source: original }], answering: ["actual"] });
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
    assert.equal(notice.replyContext.questions[0].id, selected.opened.actual);
    assert.equal(notice.replyContext.questions[0].sources[0].itemId, original.itemId);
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
    await assert.rejects(history(continued), /not selected/);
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
}
