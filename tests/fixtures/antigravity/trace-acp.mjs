#!/usr/bin/env node
// Test-only wire observer. Forward every frame unchanged. Persist only method,
// prompt RPC ID and outcome, never conversation IDs, text, or credentials.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

export function trace(command, file) {
  const child = spawn(command, [...process.argv.slice(2), "--include-default-customizations=false", "--disable-telemetry"],
    { stdio: ["pipe", "pipe", "inherit"] });
  const prompts = new Set(), config = new Map(), newProbes = new Set(), probes = new Set(), permissions = new Set();
  const record = data => appendFileSync(file, JSON.stringify(data) + "\n");
  createInterface({ input: process.stdin }).on("line", line => {
    const frame = JSON.parse(line);
    if (!frame.method && permissions.delete(frame.id)) record({ event: "permissionReply", outcome: frame.result?.outcome });
    if (frame.method === "session/prompt") {
      prompts.add(frame.id);
      record({ event: "prompt", id: frame.id });
    }
    if (["session/new", "session/close", "session/resume", "session/set_config_option"].includes(frame.method)) {
      const discovery = probes.has(frame.params.sessionId);
      if (frame.method === "session/new" && frame.params.mcpServers.length === 0) newProbes.add(frame.id);
      if (frame.method === "session/set_config_option") config.set(frame.id, {
        key: frame.params.configId, requested: frame.params.value, discovery,
      });
      record({ event: frame.method, ...(frame.method === "session/new" ? { isolated: frame.params.mcpServers.length === 0 } : {}),
        ...(frame.method === "session/set_config_option" && discovery ? { discovery: true } : {}) });
      if (frame.method === "session/close") probes.delete(frame.params.sessionId);
    }
    child.stdin.write(line + "\n");
  }).on("close", () => child.stdin.end());
  createInterface({ input: child.stdout }).on("line", line => {
    try {
      const frame = JSON.parse(line);
      if (frame.method === "session/request_permission") {
        permissions.add(frame.id);
        const review = frame.params?._meta?.antigravity?.autoReview;
        record({ event: "permissionReview", tool: frame.params?.toolCall?.name,
          mode: review?.mode, decision: review?.decision, trigger: review?.trigger?.type });
      }
      if (!frame.method && newProbes.delete(frame.id) && frame.result?.sessionId) probes.add(frame.result.sessionId);
      if (prompts.delete(frame.id)) record({ event: "result", id: frame.id, reason: frame.result?.stopReason, rejected: Boolean(frame.error) });
      if (config.has(frame.id) && !frame.method) {
        const { key, requested, discovery } = config.get(frame.id);
        const current = frame.result?.configOptions?.find(option => option.id === key)?.currentValue;
        record({ event: key === "model" ? "modelAck" : key === "thought_level" ? "thinkingAck" : "otherConfigAck",
          requested, current, ...(discovery ? { discovery: true } : {}) });
        config.delete(frame.id);
      }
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
