// Opt-in. Real signed-in agy quota, actual Codex app-server with disposable
// auth/data, zero model prompts. Outputs summaries, not provider balances.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const app = fileURLToPath(new URL("../../", import.meta.url));
const agy = process.env.CLAW3D_OFFICE_AGY_BIN;
const codex = process.env.OFFICE_TEST_CODEX_BIN;
assert(path.isAbsolute(agy || "") && path.isAbsolute(codex || ""), "Provide absolute CLAW3D_OFFICE_AGY_BIN and OFFICE_TEST_CODEX_BIN");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "office-live-usage-"));
const trace = path.join(scratch, "trace.jsonl"), launches = path.join(scratch, "codex.txt");
const observer = path.join(scratch, "trace-agy"), codexLauncher = path.join(scratch, "codex-launch");
const hold = path.join(scratch, "hold-project-quota"), observed = path.join(scratch, "project-quota-in-flight");
const preload = path.join(scratch, "project-quota-fixture.cjs");
// Only the optional Codex project API capacity request is mocked. Hold the
// first instance's overview across both selections so its late output has to
// pass the real Gateway fence. The Antigravity command is never mocked.
fs.writeFileSync(preload, `
const fs = require("node:fs");
const original = globalThis.fetch;
const hold = ${JSON.stringify(hold)}, observed = ${JSON.stringify(observed)};
globalThis.fetch = async (url, ...rest) => {
  const parsed = new URL(url);
  if (parsed.origin !== "https://api.openai.com" || parsed.pathname !== "/v1/organization/projects/t372-synthetic/rate_limits") return original(url, ...rest);
  const held = fs.existsSync(hold);
  if (held) {
    fs.writeFileSync(observed, "");
    const until = Date.now() + 12_000;
    while (fs.existsSync(hold) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 15));
  }
  return Response.json({data:[{model:held ? "old-capacity-fixture" : "fresh-capacity-fixture",max_requests_per_1_minute:10}],has_more:false});
};
`);
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
fs.writeFileSync(codexLauncher, `#!/bin/sh
case " $* " in *" app-server "*) printf '%s\\n' "$$" >> ${quote(launches)};; esac
exec ${codex.endsWith(".js") ? quote(process.execPath) + " " : ""}${quote(codex)} "$@"
`, { mode: 0o700 });
fs.writeFileSync(observer, `#!${process.execPath}
const { spawn } = require("node:child_process"), fs = require("node:fs"), { createInterface } = require("node:readline");
const args = process.argv.slice(2), trace = ${JSON.stringify(trace)};
const record = row => fs.appendFileSync(trace, JSON.stringify(row) + "\\n");
record({ command: args[0], args });
const child = spawn(${JSON.stringify(agy)}, args, { stdio:["pipe","pipe","inherit"] });
if (args[0] === "acp") {
  createInterface({ input: process.stdin }).on("line", line => {
    const method = JSON.parse(line).method;
    if (typeof method === "string") record({method});
    child.stdin.write(line + "\\n");
  }).on("close", () => child.stdin.end());
  child.stdout.pipe(process.stdout);
} else {
  let raw = "";
  child.stdout.on("data", chunk => { raw += chunk; process.stdout.write(chunk); });
  child.stdout.on("end", () => {
    try { const value = JSON.parse(raw); record({ noConversation: value.conversation_id === "", turns: value.num_turns, status: value.status }); } catch {}
  });
}
for (const sig of ["SIGTERM","SIGINT"]) process.on(sig, () => child.kill(sig));
child.on("close", code => {
  process.stdin.destroy();
  process.exitCode = code ?? 1;
});
`, { mode: 0o700 });
const portProbe = net.createServer();
portProbe.listen(0, "127.0.0.1");
await once(portProbe, "listening");
const port = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
const token = "disposable-office-usage-live";
const safe = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "LANG"].includes(key) || key.startsWith("LC_")));
const child = spawn(process.execPath, ["--require", preload, path.join(app, "server/codex-office-gateway.js")], { cwd: scratch, stdio: ["ignore", "ignore", "inherit"], env: {
  ...safe, NODE_ENV: "test", CLAW3D_OFFICE_RUNTIME: "codex", CODEX_ADAPTER_PORT: String(port), CLAW3D_GATEWAY_TOKEN: token,
  CLAW3D_OFFICE_DATA_DIR: path.join(scratch, "office"), CLAW3D_OFFICE_CODEX_HOME: path.join(scratch, "codex-home"),
  CLAW3D_CODEX_CONFIG_HOME: path.join(scratch, "foreign"), OPENCLAW_STATE_DIR: path.join(scratch, "studio"),
  CLAW3D_CODEX_BIN: codexLauncher, CLAW3D_OFFICE_AGY_BIN: observer, OPENAI_PROJECT_ID: "t372-synthetic", OPENAI_ADMIN_KEY: "fixture-no-real-credential",
} });
const exit = once(child, "exit");
let ws;
const until = async (fn, label) => {
  const deadline = Date.now() + 12_000;
  do { const value = await fn(); if (value) return value; await delay(35); } while (Date.now() < deadline);
  throw new Error("Timed out: " + label);
};
const pids = () => fs.readFileSync(launches, "utf8").trim().split("\n").map(Number);
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const events = [], calls = new Map();
let seq = 0;
const call = (method, params = {}) => new Promise((resolve, reject) => {
  const id = String(++seq), timer = setTimeout(() => { calls.delete(id); reject(new Error(method + " timed out")); }, 15_000);
  calls.set(id, answer => {
    clearTimeout(timer); calls.delete(id);
    if (answer.ok) resolve(answer.payload);
    else reject(Object.assign(new Error(answer.error?.message), { code: answer.error?.code }));
  });
  ws.send(JSON.stringify({ type: "req", id, method, params }));
});
const withScope = (target, params = {}) => ({ ...params, provider: target.provider, targetRevision: target.revision });
const select = async provider => {
  await call("office.runtime.select", { provider });
  return until(async () => {
    const target = (await call("office.runtime.status")).usageTarget;
    return target?.provider === provider && target.ready && target;
  }, provider + " ready");
};
const denied = { code: "AI_USAGE_TARGET_CHANGED" };

try {
  await until(async () => {
    if (child.exitCode !== null) throw new Error("Gateway exited " + child.exitCode);
    return (await fetch(`http://127.0.0.1:${port}`).catch(() => null))?.ok;
  }, "Gateway listen");
  ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await once(ws, "open");
  ws.on("message", raw => { const f = JSON.parse(raw); if (f.type === "event") events.push(f); else calls.get(f.id)?.(f); });
  await call("connect", { auth: { token } });
  const first = (await call("office.runtime.status")).usageTarget;
  assert(first.ready && first.provider === "codex");
  assert.equal((await call("office.usage", withScope(first))).providers[0].id, "openai");
  const detail = { schemaVersion: 2, window: "rolling24h", includeRecords: true };
  const snapshot = await call("office.usage.detail", withScope(first, detail));
  const [oldCodex] = pids();
  fs.writeFileSync(hold, "");
  const lateOverview = call("office.usage", withScope(first)).then(payload => ({ payload }), error => ({ error }));
  await until(() => fs.existsSync(observed), "old overview in flight");
  const agyTarget = await select("antigravity");
  assert(alive(oldCodex), "a default change must not close a sibling");
  await call("office.runtime.configure", { provider: "codex", enabled: false });
  await until(() => !alive(oldCodex), "old Codex closed");
  await assert.rejects(call("office.usage", withScope(first)), denied);
  await assert.rejects(call("office.usage.detail", withScope(agyTarget, { ...detail, refresh: true })), denied);
  await assert.rejects(call("office.resetCredit.consume", withScope(agyTarget, { creditId: "dummy", idempotencyKey: "must-not-dispatch" })), denied);
  const samples = await Promise.all([call("office.usage", withScope(agyTarget)), call("office.usage", withScope(agyTarget))]);
  assert.deepEqual(samples[0], samples[1]);
  const quota = samples[0];
  assert(quota.status === "available" && quota.groups.length > 0);
  assert(quota.groups.every(group => group.buckets?.some(bucket => bucket.remainingFraction !== null && bucket.resetTime)));
  assert.equal(quota.usage, undefined);
  assert.deepEqual(pids(), [oldCodex], "quota did not start Codex");
  const observerTrace = fs.readFileSync(trace, "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(observerTrace.filter(row => row.command === "usage").map(row => row.args), [["usage", "--output-format", "json"]]);
  assert(observerTrace.some(row => row.status === "SUCCESS" && row.noConversation && row.turns === 0));
  assert(!observerTrace.some(row => /^session\/(?:new|resume|prompt|load)$/.test(row.method)));
  console.log(JSON.stringify({ check: "real AGY quota, coalesced, no Codex relaunch or ACP session traffic", groups: quota.groups.map(group => group.buckets.map(bucket => bucket.window)), turns: 0 }));
  const last = await select("codex");
  await call("office.runtime.configure", { provider: "antigravity", enabled: false });
  assert.notEqual(last.revision, first.revision);
  await until(async () => !(await call("office.runtime.status")).draining.length, "old AGY observer retired");
  fs.unlinkSync(hold);
  assert.equal((await lateOverview).error?.code, denied.code, "old overview must fail even after Codex is selected again");
  assert.equal(pids().length, 2);
  for (const method of ["office.usage", "office.usage.detail", "office.resetCredit.consume"])
    await assert.rejects(call(method, withScope(first, { ...detail, creditId: "fake", idempotencyKey: "must-not-dispatch" })), denied);
  await assert.rejects(call("office.usage.detail", withScope(last, { ...detail, snapshot: snapshot.snapshot })), /expired/i);
  const latest = (await call("office.usage", withScope(last))).providers[0];
  assert.equal(latest.id, "openai");
  assert.equal(latest.api.models[0].model, "fresh-capacity-fixture");
  assert(events.some(frame => frame.event === "office.runtime.changed" && frame.payload.usageTarget?.provider === "antigravity" && !frame.payload.usageTarget.ready));
  assert.equal(child.exitCode, null);
  assert.equal(ws.readyState, WebSocket.OPEN);
  console.log(JSON.stringify({ check: "same Gateway and socket, delayed overview plus stale requests and cursor rejected", passed: true }));
} finally {
  ws?.terminate();
  child.kill("SIGTERM");
  await exit;
  fs.rmSync(scratch, { recursive: true, force: true });
  console.log(JSON.stringify({ check: "isolated processes exited and scratch removed", passed: true }));
}
