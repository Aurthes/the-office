#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { createGatewayClient } = require("../server/office-todo-mcp");
const ownFile = fileURLToPath(import.meta.url);
const atomic = (file, value) => { const tmp = file + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 }); fs.renameSync(tmp, file); };

export async function runBatch({ call, plan, save }) {
  const refreshPolicy = { replaceEmpty: true, keepTerminal: true, continueScheduled: true };
  const result = { runId: plan.runId, mode: plan.mode, refreshPolicy, startedAt: Date.now(), status: "running", targets: [] };
  save(result);
  const inventory = await call("office.snapshot", {});
  const selected = plan.targets?.length ? inventory.agents.filter(row => plan.targets.includes(row.id)) : inventory.agents;
  if (plan.targets?.some(id => !selected.some(row => row.id === id))) throw Error("Selected employee is absent from the current roster");
  if (!inventory.agents.some(row => row.id === plan.actorId)) throw Error("Invoker is absent from the current roster");
  // Independent controller is already durable; invoking turn is handled last.
  selected.sort((a, b) => Number(a.id === plan.actorId) - Number(b.id === plan.actorId));
  result.inventory = selected.map(({ id, name }) => ({ id, name })); save(result);
  for (const row of selected) {
    const requestId = `${plan.runId}-${row.id}`;
    const target = { id: row.id, name: row.name, requestId, status: "requesting" };
    result.targets.push(target); save(result); // reserve before an interrupt or send
    try {
      const before = await call("session.refresh.status", { actorId: plan.actorId, threadId: row.id });
      target.before = { version: before.conversationVersion, nativeThreadId: before.nativeThreadId, stateRevision: before.stateRevision }; save(result);
      target.operation = await call("session.refresh.maintenance", { actorId: plan.actorId, threadId: row.id, requestId, mode: plan.mode, refreshPolicy, resultPath: plan.resultPath });
      target.status = target.operation.status;
      const after = await call("session.refresh.status", { actorId: plan.actorId, threadId: row.id, requestId });
      target.after = { version: after.conversationVersion, nativeThreadId: after.nativeThreadId, stateRevision: after.stateRevision, operation: after.operation };
    } catch (error) {
      target.status = "uncertain"; target.error = error.message;
      // A read is safe after transport loss; never invoke the mutation again.
      try { target.receipt = await call("session.refresh.status", { actorId: plan.actorId, threadId: row.id, requestId }); } catch (readError) { target.receiptError = readError.message; }
    }
    target.finishedAt = Date.now(); save(result);
  }
  result.status = "finished"; result.finishedAt = Date.now(); save(result);
  return result;
}

async function main(args) {
  if (args.includes("--help")) {
    console.log("node scripts/refresh-office-conversations.mjs --actor EMPLOYEE_ID [--idle-only] [--target EMPLOYEE_ID ...] [--output-dir DIR]\nDefault: all current employees including busy, invoking employee last. Returns independent controller PID and result path. Credentials: OFFICE_TASK_GATEWAY_URL and OFFICE_TASK_GATEWAY_TOKEN.\nRead result.json after transport loss; never rerun an uncertain operation. Existing workspace terminals stay open. Waiting and future schedules remain scheduled. Voice and unresolved input blockers are reported. This command does not restart services or business jobs."); return;
  }
  if (args[0] === "--controller") {
    const dir = args[1], file = path.join(dir, "result.json"), plan = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf8"));
    const client = createGatewayClient({ timeoutMs: 120000 });
    try { await runBatch({ call: (method, params) => client.call(method, params), plan, save: value => atomic(file, value) }); }
    catch (error) { const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}; atomic(file, { ...result, status: "failed", error: error.message, finishedAt: Date.now() }); process.exitCode = 1; }
    finally { client.close(); }
    return;
  }
  let actorId, mode = "include-busy", outputDir, targets = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--idle-only") mode = "idle-only";
    else if (["--actor", "--target", "--output-dir"].includes(arg)) {
      const value = args[++i]; if (!value || value.startsWith("--")) throw Error(`Missing ${arg} value`);
      if (arg === "--actor") actorId = value;
      else if (arg === "--target") targets.push(value);
      else outputDir = value;
    } else throw Error(`Unknown argument ${arg}; see --help`);
  }
  if (!actorId) throw Error("--actor is required; see --help");
  if (!process.env.OFFICE_TASK_GATEWAY_URL || !process.env.OFFICE_TASK_GATEWAY_TOKEN) throw Error("OFFICE_TASK_GATEWAY_URL and OFFICE_TASK_GATEWAY_TOKEN are required");
  const runId = "refresh-" + crypto.randomBytes(8).toString("hex");
  const dir = outputDir ? path.resolve(outputDir) : path.join(os.homedir(), ".local/share/claw3d/maintenance", runId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const resultPath = path.join(dir, "result.json");
  if (fs.existsSync(path.join(dir, "plan.json")) || fs.existsSync(resultPath)) throw Error("Output directory already contains a run; inspect it instead of restarting");
  atomic(path.join(dir, "plan.json"), { runId, actorId, mode, targets: [...new Set(targets)], resultPath });
  atomic(resultPath, { runId, status: "starting", targets: [] });
  const log = fs.openSync(path.join(dir, "controller.log"), "a", 0o600);
  try {
    const child = spawn(process.execPath, [ownFile, "--controller", dir], { detached: true, stdio: ["ignore", log, log], cwd: path.dirname(ownFile), env: process.env });
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref(); console.log(JSON.stringify({ runId, pid: child.pid, resultPath, log: path.join(dir, "controller.log") }));
  } finally { fs.closeSync(log); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === ownFile) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
