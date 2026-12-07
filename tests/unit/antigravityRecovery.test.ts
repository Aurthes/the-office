// @vitest-environment node
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

it("recovers an inProgress turn as stopped without auto-resending and clears stopped on explicit Continue", async () => {
  const directory = mkdtempSync(join(tmpdir(), "agy-restart-continue-"));
  try {
    mkdirSync(join(directory, "antigravity"));
    const row = { id: "chat", workspace: directory, agyBinding: "original-native" }, publish = vi.fn();
    const persistedPath = join(directory, "antigravity/original-native.json");
    writeFileSync(persistedPath, JSON.stringify({
      nativeId: "native-id", epoch: "same-history", turnStatus: "inProgress", stopped: false,
      items: [{ id: "prior:user", turnId: "prior", role: "user", content: "Keep my message", status: "inProgress", delivery: "sending", version: 1 }],
    }));
    const calls: string[] = [];
    let releasePrompt!: () => void;
    const promptDone = new Promise<void>(resolve => { releasePrompt = resolve; });
    let promptEntered!: () => void;
    const entered = new Promise<void>(resolve => { promptEntered = resolve; });
    const wire = {
      call: vi.fn(async (method: string) => {
        calls.push(method);
        if (method === "session/resume") return { configOptions: [] };
        if (method === "session/prompt") { promptEntered(); await promptDone; return { stopReason: "end_turn" }; }
        throw new Error("unexpected " + method);
      }),
    };
    const capabilities = { sessionCapabilities: { resume: true } };
    const prepare = vi.fn(), record = vi.fn();
    const runtime = new AntigravitySessionRuntime({
      directory, publish,
      store: { get: () => row, contextPacket: () => ({ contextText: "", questionText: "" }) },
      replyContext: { decorate: (_id: string, items: unknown[]) => items, prepare, record },
      taskScope: () => ({}),
      mcpForSession: () => ({ server: { name: "office" }, close: () => {} }),
    });
    Object.assign(runtime, { wire, agentCapabilities: capabilities, ready: () => true, client: async () => ({ client: wire, capabilities }) });

    const before = runtime.snapshot(row.id, 0);
    expect(before).toMatchObject({
      connected: true, activeTurnId: null, turnStatus: "failed", stopped: true,
      error: "Office restarted before the previous turn was confirmed. It was not resent.",
    });
    expect(before.items).toEqual([expect.objectContaining({ id: "prior:user", status: "failed", delivery: "unknown" })]);
    expect(calls).toEqual([]);
    expect(() => runtime.enqueue(row.id, "Background agent message", "bg-1")).toThrow(/Wait for the conversation to become eligible/);
    expect(await runtime.send(row.id, "Background idle work", "bg-2", [], { onlyIfIdle: true })).toEqual({ status: "busy" });
    expect(calls).toEqual([]);

    const continued = await runtime.send(row.id, "Continue where you left off.", "continue-1", [], { resumeInterrupted: true });
    expect(continued).toMatchObject({ status: "submitted", turnId: expect.any(String) });
    expect(runtime.snapshot(row.id, 0)).toMatchObject({ activeTurnId: continued.turnId, turnStatus: "inProgress", stopped: false, error: null });
    expect(JSON.parse(readFileSync(persistedPath, "utf8"))).toMatchObject({ stopped: false, turnStatus: "inProgress", error: null });
    await entered;
    expect(prepare).toHaveBeenCalledWith("chat", "continue-1", undefined, "continue");
    expect(calls).toEqual(["session/resume", "session/prompt"]);

    releasePrompt();
    await vi.waitFor(() => expect(runtime.snapshot(row.id, 0)).toMatchObject({ activeTurnId: null, turnStatus: "completed", stopped: false, error: null }));
    expect(JSON.parse(readFileSync(persistedPath, "utf8"))).toMatchObject({ stopped: false, turnStatus: "completed", error: null });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
