#!/usr/bin/env node
// Test-only wire observer. Forward every frame unchanged. Persist only method,
// prompt RPC ID and outcome, never conversation IDs, text, or credentials.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

export function trace(command, file) {
  const child = spawn(command, [...process.argv.slice(2), "--include-default-customizations=false", "--disable-telemetry"],
    { stdio: ["pipe", "pipe", "inherit"] });
  const prompts = new Set();
  const record = data => appendFileSync(file, JSON.stringify(data) + "\n");
  createInterface({ input: process.stdin }).on("line", line => {
    const frame = JSON.parse(line);
    if (frame.method === "session/prompt") {
      prompts.add(frame.id);
      record({ event: "prompt", id: frame.id });
    }
    child.stdin.write(line + "\n");
  }).on("close", () => child.stdin.end());
  createInterface({ input: child.stdout }).on("line", line => {
    try {
      const frame = JSON.parse(line);
      if (prompts.delete(frame.id)) record({ event: "result", id: frame.id, reason: frame.result?.stopReason, rejected: Boolean(frame.error) });
      if (frame.result?.agentInfo) record({ event: "initialize", version: frame.result.agentInfo.version });
      if (frame.method === "session/update" && frame.params?.update?.sessionUpdate === "tool_call_update") {
        record({ event: "tool", status: frame.params.update.status });
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    process.stdout.write(line + "\n");
  });
  child.on("error", error => { console.error(error.message); process.exit(1); });
  child.on("exit", code => process.exit(code ?? 1));
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
}
