// Exercises the same loopback Gateway with no native executable. Startup, IPC
// and local WebSocket/ledger I/O together get a 12 second integration budget.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const require = createRequire(import.meta.url);
const allCapabilities = { send: true, queue: true, stop: true, approvals: true };

function fixture({ publish, taskScope }) {
  const sessions = new Map(), receipts = new Map();
  const read = id => {
    if (!sessions.has(id)) sessions.set(id, { items: [], version: 1, activeTurnId: null, historyEpoch: "initial", turnKnown: true, stopped: false });
    return sessions.get(id);
  };
  const add = (id, item) => {
    const state = read(id);
    state.items.push({ ...item, version: ++state.version, status: "completed" });
    publish({ type: "sessionChanged", threadId: id });
  };
  function finish(threadId, turnId, status) {
    const state = read(threadId);
    assert.equal(state.activeTurnId, turnId);
    state.activeTurnId = null;
    state.turnStatus = status;
    state.version++;
    publish({ type: "turnEnded", threadId, turnId, status });
    publish({ type: "sessionChanged", threadId });
  }
  process.on("message", ({ type, threadId, requestId, turnId }) => {
    const state = read(threadId);
    if (type === "finish") finish(threadId, turnId, "completed");
    else if (type === "drain") {
      assert(!state.activeTurnId);
      const turnId = "delivery-turn";
      state.activeTurnId = turnId;
      add(threadId, { id: "delivery-item", clientId: requestId, role: "user", content: "Agent test input", turnId });
      receipts.set(requestId, { status: "accepted", turnId });
      publish({ type: "deliveryChanged", threadId });
      finish(threadId, turnId, "completed");
    } else if (type === "disable") {
      state.capabilities = { send: false, queue: false, stop: false, approvals: false };
      state.version++;
      publish({ type: "sessionChanged", threadId });
    }
  });
  return {
    async start() {}, async restore() {}, async close() { process.disconnect(); },
    ready: () => true, async canAuthenticateInput() { return true; }, async requireInputAccount() {},
    admissionState: () => ({ stop: 0, generation: "fixture" }),
    capabilities: id => read(id).capabilities || allCapabilities,
    sessionInfo: () => ({ terminalAvailable: false }),
    state(id) {
      const state = read(id);
      return { ...state, status: state.activeTurnId ? "running" : "idle", busy: Boolean(state.activeTurnId) };
    },
    async attach() {}, async synchronize() {},
    snapshot(id, since) {
      const state = read(id);
      return { ...state, connected: true, approvals: [], items: state.items.filter(item => item.version > (since || 0)) };
    },
    async history(id) { return { threadId: id, historyEpoch: read(id).historyEpoch, messages: read(id).items, nextCursor: null }; },
    async send(id, message, requestId, _attachments, options) {
      const state = read(id), previous = state.activeTurnId;
      if (previous && options.onlyIfIdle) return { status: "busy" };
      const turnId = previous || "turn-" + requestId;
      state.activeTurnId = turnId;
      add(id, { id: requestId, role: "user", turnId, content: message });
      const scope = taskScope(id);
      if (scope.todoId) publish({ type: "turnDispatched", binding: {
        agentId: id, taskId: scope.todoId, phaseId: scope.runningPhaseId, activityRole: scope.activityRole, activityId: scope.activityId,
        previousTurnId: scope.activityTurnId, handoffId: scope.handoffId, turnId, mode: previous ? "steer" : "start",
      } });
      if (options.usage?.trigger === "schedule") finish(id, turnId, "completed");
      return { status: previous ? "steered" : "started", turnId };
    },
    async enqueue(id, _message, requestId, context, originals, guard) {
      assert.equal(read(id).activeTurnId, "turn-human");
      assert.equal(originals[0].uid, "agent-original");
      assert.equal(context.questions[0].summary, "Keep this Q link");
      const origin = context.deliveries[0].origin;
      assert(origin.taskId && origin.phaseId);
      guard();
      assert(!receipts.has(requestId));
      const result = { status: "queued", queueId: requestId };
      receipts.set(requestId, result);
      return result;
    },
    async receipt(_id, requestId) { return receipts.get(requestId) || null; },
    async stop(id, turnId) {
      if (read(id).activeTurnId !== turnId) throw Error("Turn has changed");
      read(id).stopped = true;
      finish(id, turnId, "interrupted");
      return { status: "stopped" };
    },
    replyApproval() { throw Error("Fixture has no approval"); },
  };
}

async function run() {
  const began = Date.now();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-runtime-boundary-"));
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const token = "local-runtime-boundary-test";
  const gateway = fork(fileURLToPath(import.meta.url), ["--fixture"], { env: {
    ...process.env, HOME: root, NODE_ENV: "test", OPENAI_API_KEY: "", CODEX_API_KEY: "",
    CODEX_HOME: path.join(root, "source"), CLAW3D_CODEX_CONFIG_HOME: path.join(root, "source"),
    CLAW3D_DATA_DIR: root, OPENCLAW_STATE_DIR: path.join(root, "studio"), CLAW3D_OFFICE_DATA_DIR: path.join(root, "office"),
    CLAW3D_OFFICE_CODEX_HOME: path.join(root, "office/codex"), CLAW3D_CODEX_BIN: path.join(root, "must-not-exist"),
    CLAW3D_GATEWAY_TOKEN: token, CODEX_ADAPTER_PORT: String(port),
  }, silent: true });
  const exited = once(gateway, "exit");
  gateway.stdout.resume();
  gateway.stderr.pipe(process.stderr);
  const events = [], pending = new Map();
  let ws, serial = 0;
  const wait = async (read, label) => {
    for (;;) {
      const value = await read();
      if (value) return value;
      if (gateway.exitCode !== null || Date.now() - began > 12000) throw Error(label);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  try {
    const url = `http://127.0.0.1:${port}/health`;
    await wait(() => fetch(url).then(response => response.ok, () => false), "Gateway readiness");
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.on("message", raw => {
      const frame = JSON.parse(String(raw));
      if (frame.type === "event") events.push(frame);
      else pending.get(frame.id)?.(frame);
    });
    await once(ws, "open");
    const call = (method, params) => new Promise((resolve, reject) => {
      const id = String(++serial);
      const timer = setTimeout(() => { pending.delete(id); reject(Error(`Timed out: ${method}`)); }, 2500);
      pending.set(id, frame => {
        clearTimeout(timer); pending.delete(id);
        if (frame.ok) resolve(frame.payload);
        else reject(Error(`${method}: ${frame.error.message}`));
      });
      ws.send(JSON.stringify({ type: "req", id, method, params }));
    });
    await call("connect", { auth: { token } });
    const create = async name => (await call("session.create", { workspace: root, name, requestId: name })).threadId;
    const target = await create("Target"), sender = await create("Sender");
    await call("session.subscribe", { threadId: target, subscriptionId: "fixture-sub" });
    const stream = filter => wait(() => events.find(e => e.event === "session.stream" && filter(e.payload)), "Session stream");
    assert.deepEqual((await stream(payload => payload.subscriptionId === "fixture-sub")).payload.capabilities, allCapabilities);
    const human = await call("session.send", { threadId: target, message: "Office human input", requestId: "human" });
    assert.deepEqual(human, { status: "started", turnId: "turn-human" });
    const steer = await call("session.send", { threadId: target, message: "Office steer", requestId: "steer" });
    assert.deepEqual(steer, { status: "steered", turnId: human.turnId });
    const { todo } = await call("todo.create", { actorId: sender, ownerId: sender, title: "Origin task", requestId: "task",
      executionMode: "phases", phases: [{ title: "Work", assigneeId: sender }] });
    const phaseId = todo.phases[0].id;
    await call("todo.start", { actorId: sender, id: todo.id, phaseId, revision: todo.revision });
    const source = await call("session.send", { threadId: sender, message: "Question source item", requestId: "sender-source" });
    const boundTask = await call("todo.get", { id: todo.id });
    assert.equal(boundTask.todo.phases[0].execution?.turnId, source.turnId);
    await call("question.context", { actorId: sender, questions: [{ key: "fixture", summary: "Keep this Q link" }], answering: ["fixture"], requestId: "source" });
    const original = { actorId: sender, threadId: target, requestId: "agent-original", message: "Agent test input" };
    await call("session.send", original);
    const delivery = async () => (await call("session.delivery", { actorId: sender, threadId: target })).deliveries.find(row => row.deliveryId === original.requestId);
    const queued = await wait(async () => { const row = await delivery(); return row?.status === "queued" && row; }, "Inbox queue receipt");
    assert(!queued.result.turnId);
    assert.equal((await call("session.inbox", { threadId: target })).messages[0].state, "queued");
    await assert.rejects(call("session.stop", { threadId: sender, turnId: "stale-target" }), /Turn has changed/);
    await call("session.stop", { threadId: sender, turnId: source.turnId });
    const stoppedTask = await call("todo.get", { id: todo.id });
    assert.equal(stoppedTask.todo.phases[0].startedAt, null);
    gateway.send({ type: "finish", threadId: target, turnId: human.turnId });
    gateway.send({ type: "drain", threadId: target, requestId: queued.result.queueId });
    await wait(async () => (await delivery())?.result.turnId === "delivery-turn", "Inbox turn receipt");
    const accepted = await delivery();
    await call("session.send", original);
    assert.deepEqual(await delivery(), accepted);
    const history = await call("session.history", { threadId: target, continuous: true });
    assert.deepEqual(history.messages.map(item => item.content), ["Office human input", "Office steer", "Agent test input"]);
    await stream(payload => payload.items.some(item => item.id === "delivery-item"));

    const schedule = await call("schedule.create", { name: "Fixture schedule", threadId: target, prompt: "Scheduled work", firstRunAt: Date.now() + 60000, intervalMinutes: 60, enabled: true, requestId: "schedule" });
    await call("schedule.run", { id: schedule.id, requestId: "run-schedule" });
    await wait(async () => (await call("schedule.list")).tasks.find(task => task.id === schedule.id)?.runs.at(-1)?.status === "completed", "Schedule completion fact");

    gateway.send({ type: "disable", threadId: target });
    await stream(payload => payload.capabilities?.queue === false);
    for (const [method, params] of [
      ["session.send", { message: "Blocked human", requestId: "bad-human" }],
      ["session.send", { actorId: sender, message: "Blocked delivery", requestId: "bad-agent" }],
      ["session.stop", { turnId: "missing" }],
      ["session.approval.reply", { requestId: "missing", decision: "accept" }],
    ]) await assert.rejects(call(method, { ...params, threadId: target }), /unavailable for this conversation/);
    assert.equal((await call("session.inbox", { threadId: target })).messages.length, 0);
    console.log(JSON.stringify({ passed: true, elapsedMs: Date.now() - began, checks: ["human start/steer", "Q and task origin, Inbox queued then accepted", "task dispatch and completion", "history and stream", "exact Stop", "schedule completion", "unsupported capabilities"] }));
  } finally {
    ws?.terminate();
    if (gateway.exitCode === null) gateway.kill("SIGTERM");
    await exited;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv.includes("--fixture")) {
  const { startOfficeGateway } = require("../../server/codex-office-gateway");
  assert.equal(typeof startOfficeGateway, "function", "Gateway must expose its runtime assembly");
  startOfficeGateway({ createRuntime: fixture });
} else await run();
