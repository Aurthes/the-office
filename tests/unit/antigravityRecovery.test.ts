// @vitest-environment node
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const { AntigravitySessionRuntime } = createRequire(import.meta.url)("../../server/antigravity-session-runtime");
const { AntigravityAcpClient } = createRequire(import.meta.url)("../../server/antigravity-acp-client");

it("labels a pending ACP request as a previous disconnection when the process closes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "agy-close-message-"));
  let client;
  try {
    const executable = join(directory, "idle-acp");
    writeFileSync(executable, "#!/usr/bin/env node\nprocess.stdin.resume();\n", { mode: 0o700 });
    client = new AntigravityAcpClient(executable, () => {}, () => {});
    const pending = client.call("session/prompt", {}, 0);
    const rejected = expect(pending).rejects.toThrow(/disconnected before the previous request.*not resent/);
    await client.close();
    await rejected;
    expect(client.pending.size).toBe(0);
    expect(client.child.exitCode !== null || client.child.signalCode !== null).toBe(true);
  } finally { await client?.close(); rmSync(directory, { recursive: true, force: true }); }
}, 1000); // Local subprocess contract, no external backend connection.

it.each(["Office is stopping", "Native permission denied"])("describes a previous failure without changing readiness or replaying it: %s", error => {
  const directory = mkdtempSync(join(tmpdir(), "agy-recovery-message-"));
  try {
    mkdirSync(join(directory, "antigravity"));
    const row = { id: "chat", agyBinding: "original-native" }, publish = vi.fn();
    const items = [{ id: "prior:user", turnId: "prior", role: "user", content: "Keep my message", status: "failed", delivery: "unknown" }];
    writeFileSync(join(directory, "antigravity/original-native.json"), JSON.stringify({ nativeId: "native-id", epoch: "same-history", items, turnStatus: "failed", error, stopped: true }));
    const runtime = new AntigravitySessionRuntime({ directory, publish, store: { get: () => row }, replyContext: { decorate: (_id: string, items: unknown[]) => items } });
    runtime.ready = () => true;
    const state = runtime.snapshot(row.id, 0);
    expect(state).toMatchObject({ connected: true, activeTurnId: null, historyEpoch: "same-history", turnStatus: "failed", stopped: true, items });
    if (error === "Office is stopping") {
      expect(state.error).toMatch(/disconnected before the previous request/);
      expect(state.error).toContain("not resent");
      expect(state.error).not.toContain("is stopping");
    } else expect(state.error).toBe(error);
    expect(runtime.data(row).nativeId).toBe("native-id");
    expect(publish).not.toHaveBeenCalled();
    expect(runtime.wire).toBeUndefined();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
