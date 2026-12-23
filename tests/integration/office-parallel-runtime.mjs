// A real loopback Office Gateway, ephemeral Office state and deterministic adapters.
// Run with node tests/integration/office-parallel-runtime.mjs.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ids = ["codex", "antigravity", "deepseek"];
const model = "shared-name";
let fail = true;
function fixture({ provider, publish, queueUser }) {
  const exhausted = new Set();
  const turns = new Map();
  const log = (action, id, requestId) => fs.appendFileSync(process.env.LOG, JSON.stringify([provider, action, id, requestId]) + "\n");
  const models = [{ id: model, efforts: ["medium", "high"] }];
  return {
    id: provider, ready: () => true,
    start() {
      if (provider === "deepseek" && fail) { fail = false; throw Error("injected startup failure"); }
      log("start");
    },
    close() { log("close"); },
    native: { call: async method => {
      assert.equal(method, "model/list");
      return { data: [{ model, supportedReasoningEfforts: models[0].efforts.map(reasoningEffort => ({ reasoningEffort })) }] };
    } },
    modelCatalog: () => ({ models }), quota: () => ({ provider }),
    settingsChoices: () => ({ models, modelAvailable: true, defaults: { model, effort: "medium" } }),
    settingsUpdate(id, settings, guard) {
      guard();
      if (settings.model !== model) throw Error("unknown model");
      log("settings", id, settings);
      return { updated: true };
    },
    canAuthenticateInput: async () => true, requireInputAccount() {},
    capabilities: () => ({ send: true, queue: true, stop: true, nativeConversationTools: provider === "codex",
      voice: provider === "codex", claudeTools: provider === "deepseek" }),
    attachmentTypes: provider === "codex" ? undefined : () => provider === "deepseek" ? [] : [".png"],
    admissionState: () => ({ stop: 0, generation: provider }),
    sessionInfo: () => ({}), attach() {}, synchronize() {},
    state: id => ({ busy: turns.has(id), activeTurnId: turns.get(id), turnKnown: true, status: turns.has(id) ? "running" : "idle" }),
    snapshot: () => ({ version: 1, items: [], approvals: [], connected: true }),
    async send(id, text, requestId, files, options) {
      if (text === "quota") {
        exhausted.add(id);
        throw Error("429 quota_exceeded willRetry=false");
      }
      if (exhausted.has(id)) {
        const receipt = queueUser({ recipient: id, requestId, message: text, sender: { source: "user", name: "You" } });
        return { status: "queued", journalId: receipt.deliveryId };
      }
      if (text === "prevent") throw Error("prevented");
      options.onDispatch();
      log(options.usage?.trigger || "send", id, requestId);
      if (text === "lost") throw Error("lost ACK");
      const turnId = provider + "-" + requestId;
      if (text === "hold") turns.set(id, turnId);
      if (options.usage?.trigger === "schedule") publish({ type: "turnEnded", threadId: id, turnId, status: "completed" });
      return { status: "started", turnId };
    },
    async enqueue(id, text, requestId, context, originals, guard, dispatch) {
      guard();
      if (exhausted.has(id)) throw Object.assign(Error("quota_exceeded"), { nativeDispatchPrevented: true });
      dispatch.onDispatch();
      log("inbox", id, originals[0].uid);
      if (originals[0].uid === "held-mail") {
        for (let i = 0; i < 500 && !fs.existsSync(process.env.LOG + ".release"); i++) await delay(20);
      }
      if (originals[0].uid === "lost-mail") throw Error("lost inbox ACK");
      if (originals[0].uid === "native-mail") return { status: "queued", queueId: "native" };
      return { status: "accepted", turnId: "inbox-turn" };
    },
    stop(id, turnId) {
      assert.equal(turns.get(id), turnId);
      turns.delete(id);
      publish({ type: "turnEnded", threadId: id, turnId, status: "interrupted" });
      return { status: "stopped" };
    },
  };
}

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-parallel-"));
  const log = path.join(root, "log");
  const file = path.join(root, "office", "office.json");
  fs.mkdirSync(path.dirname(file));
  const legacy = "77374e37-7688-477f-b33d-397c1b1c30a9";
  fs.writeFileSync(file, JSON.stringify({
    sessions: [{ id: legacy, name: "read-only", workspace: root, status: "idle", settings: { accessMode: ":read-only" } }],
    requests: {}, projects: [], runtimeSelection: { provider: "codex", handoffAllowed: true },
  }));
  const writes = () => fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const listener = net.createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const token = "test-only";
  const gateway = fork(fileURLToPath(import.meta.url), ["--fixture"], { env: {
    HOME: root, PATH: process.env.PATH, NODE_ENV: "test", LOG: log, CODEX_ADAPTER_PORT: String(port),
    CLAW3D_DATA_DIR: root, CLAW3D_OFFICE_DATA_DIR: path.join(root, "office"),
    CLAW3D_GATEWAY_TOKEN: token, OPENCLAW_STATE_DIR: path.join(root, "studio"),
  }, silent: true });
  const exit = once(gateway, "exit");
  gateway.stderr.pipe(process.stderr);
  gateway.stdout.resume();
  const client = require("../../server/office-todo-mcp").createGatewayClient({ address: "ws://127.0.0.1:" + port, token });
  const call = (method, params = {}) => client.call(method, params);
  const wait = async (condition, reason) => {
    const end = Date.now() + 16000;
    while (Date.now() < end && gateway.exitCode === null) {
      if (await condition()) return;
      await delay(40);
    }
    throw Error(reason);
  };
  try {
    await wait(() => fetch("http://127.0.0.1:" + port + "/health").then(r => r.ok, () => false), "gateway startup");
    const status = () => call("office.runtime.status");
    const entry = async provider => (await status()).providers.find(p => p.id === provider);
    const configure = (provider, flags) => call("office.runtime.configure", { provider, ...flags });
    const create = async (name, runtimeProvider) => (await call("session.create", { workspace: root, name, requestId: name, runtimeProvider })).threadId;
    const snapshot = threadId => call("session.attach", { threadId });
    const route = async (threadId, provider) => ({
      threadId, provider, targetRevision: (await entry(provider)).revision, routeRevision: (await snapshot(threadId)).routeRevision,
    });
    const choose = async (id, provider) => call("session.settings.update", { ...await route(id, provider), settings: { model } });
    const send = (params, requestId, message = "hello") => call("session.send", { ...params, message, requestId });
    assert.deepEqual((await status()).providers.filter(p => p.enabled).map(p => p.id), ["codex"]);
    await assert.rejects(configure("codex", { enabled: false }));
    await configure("antigravity", { enabled: true });
    await configure("deepseek", { enabled: true });
    await wait(async () => (await entry("deepseek")).error, "startup error");
    assert.equal((await entry("codex")).ready, true);
    const failed = await entry("deepseek");
    const preview = target => call("office.runtime.previewSwitch", target);
    const bulk = (target, agent) => call("office.runtime.switchAgent", { ...target, ...agent });
    const staleTarget = { provider: "deepseek", targetRevision: failed.revision };
    await assert.rejects(preview(staleTarget), /unavailable/);
    await configure("deepseek", { retry: true });
    await wait(async () => (await status()).providers.every(p => p.ready), "retry");
    assert.notEqual((await entry("deepseek")).revision, failed.revision);
    await assert.rejects(preview(staleTarget), /changed/);
    const agy = { provider: "antigravity", targetRevision: (await entry("antigravity")).revision };
    await assert.rejects(preview({ provider: "antigravity" }), /unavailable/);
    assert.deepEqual((await call("office.snapshot")).runtimeProviders.map(p => p.id), ids);
    assert.equal((await snapshot(legacy)).runtimeProvider, "codex");
    for (const provider of ids.slice(1)) await assert.rejects(choose(legacy, provider), /read-only/);
    assert(!writes().some(([, , id]) => id === legacy));
    const chats = await Promise.all(ids.map(id => create(id, id)));
    const held = await Promise.all(chats.map((threadId, i) => send({ threadId }, "run" + i, "hold")));
    assert.deepEqual(held.map(row => row.turnId), ids.map((id, i) => id + "-run" + i));
    await assert.rejects(choose(chats[0], "antigravity"), /Finish/);
    assert.equal((await bulk(agy, { threadId: chats[0], routeRevision: "0" })).status, "skipped");
    await configure("deepseek", { enabled: false });
    assert.deepEqual((await status()).draining, [{ id: "deepseek" }]);
    await assert.rejects(send({ threadId: chats[2] }, "no-steer"));
    await Promise.all(chats.map((threadId, i) => call("session.stop", { threadId, turnId: held[i].turnId })));
    await wait(async () => !(await status()).draining.length, "drain");
    await configure("deepseek", { enabled: true });
    await wait(async () => (await entry("deepseek")).ready, "enable");
    const prefs = {};
    for (const [i, provider] of ids.entries()) {
      const targetRevision = (await entry(provider)).revision;
      const leadership = { model, effort: i === 1 ? "medium" : "high" }, others = { model, effort: i === 0 ? "high" : "medium" };
      await call("office.modelDefaults.update", { provider, targetRevision, leadership, others });
      prefs[provider] = [leadership.effort, others.effort];
      if (i) assert.equal((await call("office.usage", { provider, targetRevision })).provider, provider);
    }
    for (const provider of ids) {
      const defaults = await call("office.modelDefaults.get", { provider });
      assert.deepEqual([defaults.leadership.effort, defaults.others.effort], prefs[provider]);
    }
    await assert.rejects(call("office.usage", { provider: "deepseek", targetRevision: failed.revision }));
    await assert.rejects(call("office.modelDefaults.get", { provider: "deepseek", targetRevision: failed.revision }));
    await call("office.runtime.select", { provider: "deepseek" });
    assert.equal((await snapshot(await create("default"))).runtimeProvider, "deepseek");
    const a = await create("a", "codex"), b = await create("b", "codex");
    const before = await snapshot(b);
    await Promise.all(ids.map(async provider => call("session.settings.choices", await route(a, provider))));
    assert.equal((await snapshot(a)).settingsTarget.provider, "codex");
    const original = await route(a, "codex");
    const pending = await choose(a, "antigravity");
    assert.equal(pending.runtimeProvider, "codex");
    assert.equal(pending.settingsTarget.provider, "antigravity");
    assert.deepEqual(pending.features.attachmentTypes, [".png"]);
    assert.equal(pending.features.voice, false);
    assert.deepEqual(await snapshot(b), before);
    await assert.rejects(send(original, "stale"));
    await assert.rejects(send({ threadId: a }, "legacy"));
    await assert.rejects(call("session.settings.update", { ...original, settings: { model } }));
    await assert.rejects(call("session.composer.options", { threadId: a, kind: "command" }));
    await assert.rejects(call("session.voice.start", { threadId: a }));
    await assert.rejects(send({ ...await route(a, "antigravity"), references: [{}] }, "reference"));
    const recording = await fetch("http://127.0.0.1:" + port + "/dictation?threadId=" + a,
      { method: "POST", headers: { Authorization: "Bearer " + token }, body: "test" });
    assert.equal(recording.status, 409);
    assert.equal((await choose(a, "codex")).settingsTarget.provider, "codex");
    await choose(a, "deepseek");
    await assert.rejects(send({ ...await route(a, "deepseek"), attachments: [{}] }, "file"));
    assert(!writes().some(([, kind, id]) => id === a && kind !== "settings"));
    const schedule = await call("schedule.create", { name: "schedule", threadId: a, prompt: "tick", firstRunAt: Date.now() + 60000, intervalMinutes: 60, enabled: true, requestId: "schedule" });
    await call("schedule.run", { id: schedule.id, requestId: "tick" });
    await wait(() => writes().some(([, kind]) => kind === "schedule"), "schedule");
    assert.deepEqual(writes().filter(([, k]) => k === "schedule").map(([p]) => p), ["codex"]);
    const mail = { threadId: await create("mail", "codex"), actorId: b, message: "inbox", requestId: "mail" };
    await choose(mail.threadId, "deepseek");
    await call("session.send", mail);
    await wait(() => writes().some(([, kind]) => kind === "inbox"), "inbox dispatch");
    await call("session.send", mail);
    assert.deepEqual(writes().filter(([, k]) => k === "inbox").map(([p]) => p), ["deepseek"]);

    const miles = await create("Miles", "antigravity");
    await assert.rejects(send({ threadId: miles }, "quota", "quota"), /quota_exceeded/);
    const colleague = requestId => call("session.send", { ...mail, threadId: miles, requestId });
    const inbox = async id => (await call("session.inbox", { threadId: id })).messages;
    await colleague("first");
    await colleague("second");
    await send({ threadId: miles }, "human", "queued prompt");
    const pendingIds = async () => (await inbox(miles)).filter(m => m.state === "pending").map(m => m.uid).sort();
    await wait(async () => (await pendingIds()).length === 3, "three pending originals");
    await assert.rejects(call("session.settings.update", { ...await route(miles, "codex"), settings: { model: "bad" } }), /unknown model/);
    assert.deepEqual(await pendingIds(), ["first", "human", "second"]);
    assert.equal((await bulk(await route(miles, "codex"), {})).status, "switched");
    const deliveries = () => writes().filter(([, k, id]) => k === "inbox" && id === miles);
    await wait(() => deliveries().length >= 3, "backlog migrated");
    await colleague("first");
    assert.equal((await snapshot(miles)).runtimeProvider, "codex");
    const migrated = await route(miles, "codex");
    await send(migrated, "human", "queued prompt");
    await assert.rejects(send(migrated, "human", "changed payload"), /conflict/i);
    assert(!writes().some(([, kind, id]) => id === miles && kind === "send"));
    assert.deepEqual(deliveries().map(([p,,, uid]) => p + "/" + uid).sort(), ["codex/first", "codex/human", "codex/second"]);
    for (const [requestId, state] of [["held-mail", "sending"], ["lost-mail", "uncertain"], ["native-mail", "queued"]]) {
      const threadId = await create(requestId, "codex");
      const submit = () => call("session.send", { ...mail, threadId, requestId });
      await submit();
      await wait(async () => (await inbox(threadId)).some(m => m.state === state), state);
      await assert.rejects(choose(threadId, "antigravity"), /Finish/);
      assert.deepEqual(await bulk(agy, { threadId, routeRevision: "0" }), { status: "skipped", reason: "Queued input" });
      assert((await inbox(threadId)).some(m => m.state === state));
      await submit();
      assert.equal(writes().filter(row => row[3] === requestId).length, 1);
      if (state === "sending") fs.writeFileSync(log + ".release", "ok");
    }
    const target = await route(a, "deepseek");
    await assert.rejects(send(target, "prevent", "prevent"), /prevented/);
    assert.equal((await snapshot(a)).runtimeProvider, "codex");
    const row = id => JSON.parse(fs.readFileSync(file)).sessions.find(r => r.id === id);
    assert.equal(row(a).runtimeHandoff, undefined);
    assert.equal(row(a).inputProvider, "deepseek");
    const result = await send(target, "migrate");
    assert.equal(result.turnId, "deepseek-migrate");
    assert.equal((await snapshot(a)).runtimeProvider, "deepseek");
    await assert.rejects(send(target, "old-route"));
    await send(await route(a, "deepseek"), "migrate");
    assert.equal(writes().filter(row => row[3] === "migrate").length, 1);
    await choose(b, "antigravity");
    const unknown = await route(b, "antigravity");
    await assert.rejects(send(unknown, "uncertain", "lost"), /lost ACK/);
    await assert.rejects(send(unknown, "uncertain", "lost"));
    assert.equal(writes().filter(row => row[3] === "uncertain").length, 1);
    assert.equal(row(b).runtimeHandoff.state, "unknown");
    assert.equal(row(a).runtimeHistory[0].runtimeProvider, "codex");
    assert.equal((await status()).providers.filter(p => p.ready).length, 3);
    assert.deepEqual(writes().filter(([, k]) => k === "close").map(([p]) => p), ["deepseek", "deepseek"]);
    const cold = await create("cold", "codex"), other = await create("other", "deepseek");
    const archived = await create("archived", "codex");
    const oldItem = (await preview(agy)).find(item => item.threadId === archived);
    await call("session.archive", { threadId: archived, requestId: "archive" });
    await assert.rejects(bulk(agy, oldItem), /archived/);
    assert.equal(row(archived).inputProvider, undefined);
    assert(!writes().some(([, kind, id]) => kind === "settings" && id === archived));
    const plan = await preview(agy);
    const item = id => plan.find(p => p.threadId === id);
    assert(!item(archived));
    assert.equal(plan.length, (await call("sessions.list")).sessions.length);
    const start = writes().length;
    for (const id of [cold, other]) {
      assert.equal((await bulk(agy, item(id))).status, "switched");
      assert.equal(row(id).inputProvider, "antigravity");
      assert.equal((await bulk(agy, item(id))).status, "already");
    }
    assert.equal((await bulk(agy, item(legacy))).reason, "Read-only access unsupported");
    const codex = { provider: "codex", targetRevision: (await entry("codex")).revision };
    assert.equal((await bulk(codex, item(b))).reason, "Handoff pending");
    assert.equal(row(b).runtimeHandoff.state, "unknown");
    await assert.rejects(bulk(codex, item(other)), /Route changed/);
    assert.deepEqual(writes().slice(start), [cold, other].map(id =>
      ["antigravity", "settings", id, { model, effort: "medium" }]));
    assert.equal((await status()).target.id, "deepseek");
    await assert.rejects(configure("antigravity", { makeDefault: true, targetRevision: "stale" }), /changed/);
    assert.equal((await status()).target.id, "deepseek");
    const updated = await configure("antigravity", { makeDefault: true, targetRevision: agy.targetRevision });
    assert.equal(updated.target.id, "antigravity");
    assert.equal(row(await create("after bulk")).runtimeProvider, "antigravity");
    assert.equal(JSON.parse(fs.readFileSync(file)).runtimeSelection.provider, "antigravity");
    console.log("PASS bulk routing, cold sessions, archive exclusion, guards, replay and persistence");
    console.log("PASS concurrent turns, drain/retry, per-provider defaults, stale input, capabilities, 429 backlog migration, queue/schedule ownership, rollback and replay");
  } finally {
    client.close();
    if (gateway.exitCode === null) gateway.kill("SIGTERM");
    await exit;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv.includes("--fixture")) require("../../server/codex-office-gateway").startOfficeGateway({ createRuntime: fixture });
else await run();
