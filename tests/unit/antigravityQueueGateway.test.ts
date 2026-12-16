// @vitest-environment node
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { createGatewayClient } = require("../../server/office-todo-mcp");
const gatewayScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../server/codex-office-gateway.js");

const dirs: string[] = [];
afterEach(() => {
  dirs.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true }));
});

const fakeAgyScript = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const rl = require("node:readline").createInterface({ input: process.stdin });
const logFile = path.join(process.env.HOME, "acp.jsonl");
const pidFile = path.join(process.env.HOME, "acp.pid");
const log = entry => fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
let serial = 0;
const pending = [];
const configOptions = [
  { id: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
  { id: "thought_level", type: "select", currentValue: "high", options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
  { id: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] },
];
fs.writeFileSync(pidFile, String(process.pid));
process.on("SIGUSR1", () => {
  const next = pending.shift();
  if (next) {
    log({ method: "prompt/released", id: next.id });
    console.log(JSON.stringify({ jsonrpc: "2.0", id: next.id, result: { stopReason: "end_turn" } }));
  }
});
rl.on("line", line => {
  const frame = JSON.parse(line);
  log({ method: frame.method, id: frame.id, params: frame.params, autoCompactOverride: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? null, config: Object.fromEntries(configOptions.map(option => [option.id, option.currentValue])) });
  if (frame.method === "session/cancel") {
    while (pending.length) {
      const item = pending.shift();
      console.log(JSON.stringify({ jsonrpc: "2.0", id: item.id, result: { stopReason: "cancelled" } }));
    }
    return;
  }
  if (frame.id === undefined) return;
  if (frame.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { close: true, resume: true }, promptCapabilities: { image: true, embeddedContext: true } },
    } }));
    return;
  }
  if (frame.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "agy-" + (++serial), configOptions } }));
    return;
  }
  if (frame.method === "session/set_config_option") {
    const option = configOptions.find(entry => entry.id === frame.params?.configId);
    if (option && typeof frame.params?.value === "string") option.currentValue = frame.params.value;
    console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { configOptions } }));
    return;
  }
  if (frame.method === "session/close") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { configOptions } }));
    return;
  }
  if (frame.method === "session/prompt") {
    pending.push({ id: frame.id });
    if (JSON.stringify(frame.params.prompt).includes("Confirm delegated work")) {
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: frame.params.sessionId,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Working" } },
      } }));
    }
    return;
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }));
});
`;

it.each(["queue and steer", "phase timing"])("wires Antigravity %s through the Gateway", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t384-agy-gw-"));
  dirs.push(root);
  const agyBin = path.join(root, "fake-agy");
  const logFile = path.join(root, "acp.jsonl");
  const pidFile = path.join(root, "acp.pid");
  fs.writeFileSync(agyBin, fakeAgyScript, { mode: 0o700 });

  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = (listener.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => listener.close(() => resolve()));

  const token = "t384-agy-token";
  const gateway = spawn(process.execPath, [gatewayScript], {
    env: {
      ...process.env,
      HOME: root,
      NODE_ENV: "test",
      CLAW3D_OFFICE_RUNTIME: "antigravity",
      CLAW3D_OFFICE_AGY_BIN: agyBin,
      CLAW3D_DATA_DIR: root,
      OPENCLAW_STATE_DIR: path.join(root, "studio"),
      CLAW3D_OFFICE_DATA_DIR: path.join(root, "office"),
      CLAW3D_OFFICE_CODEX_HOME: path.join(root, "office/codex"),
      CLAW3D_UPLOAD_DIR: path.join(root, "uploads"),
      CLAW3D_GATEWAY_TOKEN: token,
      CODEX_ADAPTER_PORT: String(port),
      FIXTURE_LOG: logFile,
      FIXTURE_PID: pidFile,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  gateway.stderr.on("data", chunk => { stderr += chunk; });
  const exited = once(gateway, "exit");
  const client = createGatewayClient({ address: `ws://127.0.0.1:${port}`, token });
  const readPrompts = () =>
    fs.existsSync(logFile)
      ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.method === "session/prompt")
      : [];

  try {
    await vi.waitFor(async () => expect((await fetch(`http://127.0.0.1:${port}/health`)).ok, stderr).toBe(true), { timeout: 8000 });
    const head = await client.call("session.create", { name: "AGY Lead", workspace: root, requestId: "create-head" });
    const created = await client.call("session.create", { name: "AGY Worker", workspace: root, requestId: "create-agy" });
    const threadId = created.threadId;

    if (scenario === "phase timing") {
      const actorId = head.threadId;
      const { todo } = await client.call("todo.create", { actorId, ownerId: actorId, requestId: "task",
        title: "Automatic timer", executionMode: "phases", phases: [{ title: "Verify", assigneeId: actorId }] });
      const id = todo.id, phaseId = todo.phases[0].id;
      await client.call("todo.delegate", { id, phaseId, actorId, revision: todo.revision, assigneeId: threadId,
        instructions: "Confirm delegated work", requestId: "delegate" });
      const read = async () => (await client.call("todo.get", { id })).todo;
      await vi.waitFor(async () => expect((await read()).phases[0].execution?.agentId).toBe(threadId), { timeout: 3000 });
      const running = await read();
      const handoffId = running.delegations[0].id;
      expect(running.phases[0]).toMatchObject({ status: "running", startedAt: expect.any(Number), handoffId });
      await client.call("todo.submit", { actorId: threadId, id, phaseId, handoffId, revision: running.revision,
        report: "Verified", requestId: "report" });
      expect((await read()).phases[0]).toMatchObject({ status: "review", startedAt: null });
      return;
    }
    const provider = "antigravity";
    const leadership = { model: "gemini-4-neon", effort: "high" };
    const others = { model: "gemini-4-neon", effort: "medium" };
    const initial = await client.call("office.modelDefaults.get", { provider });
    expect(initial).toMatchObject({ leadership, others, autoCompactOverride: null });
    await expect(client.call("office.modelDefaults.update", { provider, leadership, others: { ...others, effort: "bad" } })).rejects.toThrow();
    await expect(client.call("office.modelDefaults.update", { provider, leadership, others, autoCompactOverride: "101%" })).rejects.toThrow();
    await expect(client.call("office.modelDefaults.update", { provider: "codex", leadership, others })).rejects.toThrow();
    expect(await client.call("office.modelDefaults.get", { provider })).toEqual(initial);
    const { ceo } = require("../../src/lib/office/identities.json");
    for (const id of [ceo, head.threadId]) {
      expect(await client.call("session.settings.choices", { threadId: id, provider })).toMatchObject({
        current: leadership, defaults: leadership, modelOverride: false,
      });
    }
    const initialChoices = await client.call("session.settings.choices", { threadId, provider: "antigravity" });
    expect(initialChoices).toMatchObject({
      provider: "antigravity",
      ready: true,
      queueModeAvailable: true,
      queueModes: [{ id: "queue", name: "Queue", allowed: true }, { id: "steer", name: "Steer", allowed: true }],
      modelOverride: false,
      current: { ...others, queueMode: "steer" },
      effective: { queueMode: "steer" },
      defaults: { queueMode: "steer" },
    });

    // Busy send under default Steer mode injects immediately into active turn.
    const t1 = await client.call("session.send", { threadId, message: "Gateway turn 1", requestId: "gw-1" });
    expect(t1).toMatchObject({ status: "submitted" });
    await vi.waitFor(() => expect(readPrompts()).toHaveLength(1));

    expect(readPrompts()[0].config).toMatchObject({ model: others.model, thought_level: "medium" });
    await client.call("session.settings.update", { threadId, provider, settings: leadership });
    const steered = await client.call("session.send", { threadId, message: "Gateway steer 2", requestId: "gw-2" });
    expect(steered).toEqual({ status: "submitted", turnId: t1.turnId });
    await vi.waitFor(() => expect(readPrompts()).toHaveLength(2));

    expect(readPrompts()[1].config.thought_level).toBe("medium");
    expect(await client.call("session.settings.choices", { threadId, provider })).toMatchObject({
      modelOverride: true, current: leadership, effective: others,
    });
    await client.call("session.settings.update", { threadId, provider, settings: { resetModelDefaults: true } });
    const runningList = await client.call("agents.list", {});
    expect(runningList.agents.find((a: { id: string }) => a.id === threadId)).toMatchObject({
      status: "running",
      turnStatus: "inProgress",
      completedResult: null,
    });

    // Finish both prompts in Turn 1 cleanly (wait for the first SIGUSR1 delivery
    // so POSIX signal coalescing cannot merge two back-to-back SIGUSR1 signals).
    const readReleased = () =>
      fs.existsSync(logFile)
        ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.method === "prompt/released")
        : [];
    process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGUSR1");
    await vi.waitFor(() => expect(readReleased()).toHaveLength(1));
    process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGUSR1");
    await vi.waitFor(async () => expect((await client.call("session.attach", { threadId })).activeTurnId).toBeNull());

    const completedList = await client.call("agents.list", {});
    expect(completedList.agents.find((a: { id: string }) => a.id === threadId)).toMatchObject({
      status: "idle",
      turnStatus: "completed",
      completedResult: { key: t1.turnId, unread: true },
    });

    // Switch to Queue mode and verify busy send queues via OfficeDelivery and drains after Turn 2 finishes.
    await client.call("session.settings.update", { threadId, provider: "antigravity", settings: { queueMode: "queue" } });
    const queueChoices = await client.call("session.settings.choices", { threadId, provider: "antigravity" });
    expect(queueChoices).toMatchObject({
      current: { queueMode: "queue" },
      effective: { queueMode: "queue" },
      defaults: { queueMode: "steer" },
    });

    const t2 = await client.call("session.send", { threadId, message: "Gateway turn 2", requestId: "gw-3" });
    expect(t2).toMatchObject({ status: "submitted" });
    await vi.waitFor(() => expect(readPrompts()).toHaveLength(3));

    const queued = await client.call("session.send", { threadId, message: "Gateway queued 4", requestId: "gw-4" });
    expect(queued).toEqual({ status: "queued", journalId: "gw-4" });
    expect(readPrompts()).toHaveLength(3);
    await client.call("office.modelDefaults.update", { provider, leadership, others: leadership, autoCompactOverride: "200K" });
    expect(await client.call("office.modelDefaults.get", { provider })).toMatchObject({ autoCompactOverride: "200K" });
    expect(await client.call("session.settings.choices", { threadId, provider })).toMatchObject({
      modelOverride: false, current: leadership, effective: others,
    });

    process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGUSR1");
    await vi.waitFor(() => expect(readPrompts()).toHaveLength(4));
    expect(readPrompts()[2].autoCompactOverride).toBeNull();
    expect(readPrompts()[3].config.thought_level).toBe("high");
    expect(readPrompts()[3].autoCompactOverride).toBe("200K");
    expect(readPrompts()[3].params.prompt[0].text).toContain("Gateway queued 4");

    // While active in Queue mode, enqueue another message then Stop -> queued message stays held.
    const held = await client.call("session.send", { threadId, message: "Hold on stop", requestId: "gw-5" });
    expect(held).toEqual({ status: "queued", journalId: "gw-5" });
    await client.call("session.stop", { threadId });
    await vi.waitFor(async () => expect((await client.call("session.attach", { threadId })).activeTurnId).toBeNull());
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(readPrompts()).toHaveLength(4);
    expect((await client.call("session.inbox", { threadId })).messages).toEqual([
      expect.objectContaining({ uid: "gw-5", state: "pending" }),
    ]);
  } finally {
    client.close();
    gateway.kill("SIGTERM");
    await exited;
  }
}, 15000);
