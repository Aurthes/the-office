// @vitest-environment node
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { AntigravitySessionRuntime, classifyAntigravityWarning } = require("../../server/antigravity-session-runtime");
const { AntigravityAcpClient } = require("../../server/antigravity-acp-client");
const { coldAntigravityState } = require("../../server/antigravity-cold-history");

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()?.();
  vi.useRealTimers();
});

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

it("recovers an inProgress turn as interrupted without auto-resending or marking userStopped, and clears error on explicit Continue", async () => {
  const directory = mkdtempSync(join(tmpdir(), "agy-restart-continue-"));
  try {
    mkdirSync(join(directory, "antigravity"));
    const row = { id: "chat", workspace: directory, agyBinding: "original-native", runtimeProvider: "antigravity" }, publish = vi.fn();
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
      store: { get: () => row, list: () => [row], contextPacket: () => ({ contextText: "", questionText: "" }) },
      replyContext: { decorate: (_id: string, items: unknown[]) => items, prepare, record },
      taskScope: () => ({}),
      mcpForSession: () => ({ server: { name: "office" }, close: () => {} }),
    });
    closers.push(() => runtime.close());
    Object.assign(runtime, { wire, agentCapabilities: capabilities, ready: () => true, client: async () => ({ client: wire, capabilities }) });

    const before = runtime.snapshot(row.id, 0);
    expect(before).toMatchObject({
      connected: true, activeTurnId: null, turnStatus: "interrupted", stopped: false, retryStopped: false,
      retryAt: null, retrying: false, retryAttempt: 0, retryMaxAttempts: 3, retryExhausted: false, modelRecovery: null,
      error: "Office restarted before the previous turn was confirmed. It was not resent.",
    });
    expect(runtime.state(row.id)).toMatchObject({ status: "error", stopped: false, retrying: false });
    expect(before.items).toEqual([expect.objectContaining({ id: "prior:user", status: "failed", delivery: "unknown" })]);
    expect(calls).toEqual([]);
    expect(() => runtime.enqueue(row.id, "Background agent message", "bg-1")).toThrow(/Wait for the conversation to become eligible/);
    expect(await runtime.send(row.id, "Background idle work", "bg-2", [], { onlyIfIdle: true })).toEqual({ status: "busy" });
    expect(calls).toEqual([]);

    const continued = await runtime.send(row.id, "Continue where you left off.", "continue-1", [], { resumeInterrupted: true });
    expect(continued).toMatchObject({ status: "submitted", turnId: expect.any(String) });
    expect(runtime.snapshot(row.id, 0)).toMatchObject({ activeTurnId: continued.turnId, turnStatus: "inProgress", stopped: false, retryStopped: false, error: null });
    expect(JSON.parse(readFileSync(persistedPath, "utf8"))).toMatchObject({ stopped: false, turnStatus: "inProgress", error: null });
    await entered;
    expect(prepare).toHaveBeenCalledWith("chat", "continue-1", undefined, "continue");
    expect(calls).toEqual(["session/resume", "session/prompt"]);

    releasePrompt();
    await vi.waitFor(() => expect(runtime.snapshot(row.id, 0)).toMatchObject({ activeTurnId: null, turnStatus: "completed", stopped: false, error: null }));
    expect(runtime.state(row.id)).toMatchObject({ status: "idle", stopped: false, retrying: false });
    expect(JSON.parse(readFileSync(persistedPath, "utf8"))).toMatchObject({ stopped: false, turnStatus: "completed", error: null });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

describe("Antigravity shared recovery parity", () => {
  function setupRuntime(options: { initialPersisted?: Record<string, unknown>; maintenanceHeld?: () => boolean; promptImpl?: (params: Record<string, unknown>, runtime: InstanceType<typeof AntigravitySessionRuntime>, wire: Record<string, unknown>) => Promise<{ stopReason: string }> } = {}) {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "agy-shared-recovery-")));
    mkdirSync(join(directory, "antigravity"), { recursive: true });
    const row = { id: "11111111-1111-4111-8111-111111111111", workspace: directory, agyBinding: "22222222-2222-4222-8222-222222222222", runtimeProvider: "antigravity" };
    const persistedPath = join(directory, `antigravity/${row.agyBinding}.json`);
    if (options.initialPersisted) {
      writeFileSync(persistedPath, JSON.stringify(options.initialPersisted));
    }
    const prompts: Array<Record<string, unknown>> = [];
    const publish = vi.fn();
    let runtime!: InstanceType<typeof AntigravitySessionRuntime>;
    const wire: Record<string, unknown> = {
      failure: null as Error | null,
      call: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "session/new") return { sessionId: "native-agy", configOptions: [] };
        if (method === "session/resume") return { sessionId: params.sessionId, configOptions: [] };
        if (method === "session/prompt") {
          prompts.push(params);
          if (options.promptImpl) return options.promptImpl(params, runtime, wire);
          return { stopReason: "end_turn" };
        }
        return {};
      }),
      notify: vi.fn(),
      answer: vi.fn(),
      reject: vi.fn(),
    };
    const capabilities = { sessionCapabilities: { resume: true } };
    const makeRuntime = () => {
      const instance = new AntigravitySessionRuntime({
        directory,
        agyConversationsDir: join(directory, "agy-conversations"),
        publish,
        maintenanceHeld: options.maintenanceHeld,
        store: { get: () => row, list: () => [row], contextPacket: () => ({ contextText: "", questionText: "" }) },
        replyContext: { decorate: (_id: string, items: unknown[]) => items, prepare: vi.fn(), record: vi.fn() },
        taskScope: () => ({}),
        mcpForSession: () => ({ server: { name: "office" }, close: () => {} }),
      });
      Object.assign(instance, { wire, agentCapabilities: capabilities, ready: () => !wire.failure, client: async () => ({ client: wire, capabilities }) });
      closers.push(() => instance.close());
      return instance;
    };
    runtime = makeRuntime();
    closers.push(() => rmSync(directory, { recursive: true, force: true }));
    return { directory, persistedPath, row, wire, prompts, publish, get runtime() { return runtime; }, restart: async () => { await runtime.close(); runtime = makeRuntime(); return runtime; } };
  }

  it("classifies standalone canonical AGY 429/401 fallback warning chunks as non-retryable failed turns without prose false positives", async () => {
    // Direct fallback classifier checks (canonical HTTP/gRPC codes only; prose-only strings return null without SQLite DB)
    const makeTurn = (text: string) => ({ chunks: new Map([["m1", { content: text }]]) });
    expect(classifyAntigravityWarning(makeTurn("\n⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h7m53s.\n"))).toMatchObject({
      phase: "rate_limited",
      code: "resource_exhausted",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ UNAUTHENTICATED (code 401): Please sign in again to continue."))).toMatchObject({
      phase: "action_required",
      code: "auth_required",
    });
    // Prose-only strings without canonical HTTP/gRPC codes must NOT trigger fallback regexes
    expect(classifyAntigravityWarning(makeTurn("⚠ Individual quota reached. Please upgrade your subscription."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("⚠ Please sign in again to continue."))).toBeNull();
    // Negative cases: ordinary assistant replies mentioning ⚠ or quota must NOT trigger
    expect(classifyAntigravityWarning(makeTurn("In production logs, AGY emitted:\n⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("⚠ RESOURCE_EXHAUSTED (code 429):\n\nHere is how we handle quota limits in Office."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("⚠ Be careful editing quota.ts because line 12 parses JSON."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("```text\n⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached.\n```"))).toBeNull();

    vi.useFakeTimers();
    const warningText = "\n⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h7m53s.\n";
    const f = setupRuntime({
      promptImpl: async (_params, runtime, wire) => {
        runtime.frame({
          method: "session/update",
          params: { sessionId: "native-agy", update: { sessionUpdate: "agent_message_chunk", messageId: "w1", content: { type: "text", text: warningText } } },
        }, wire);
        return { stopReason: "end_turn" };
      },
    });

    await f.runtime.send(f.row.id, "Run analysis", "quota-req-1", [], { userSend: {} });
    await vi.advanceTimersByTimeAsync(0);

    expect(f.runtime.state(f.row.id)).toMatchObject({ status: "error", stopped: false, retrying: false });
    expect(f.runtime.snapshot(f.row.id, 0)).toMatchObject({
      activeTurnId: null,
      turnStatus: "failed",
      stopped: false,
      retryStopped: false,
      retryAt: null,
      retrying: false,
      retryExhausted: false,
      error: warningText.trim(),
      modelRecovery: {
        layer: "model",
        phase: "rate_limited",
        code: "resource_exhausted",
        source: "acp-warning",
        message: warningText.trim(),
        willRetry: false,
        attempt: null,
        maxAttempts: null,
        nextRetryAt: null,
      },
    });
    // Must NOT auto-retry a non-retryable quota failure
    await vi.advanceTimersByTimeAsync(60000);
    expect(f.prompts).toHaveLength(1);
  });

  it("classifies standalone AGY 4xx/5xx and gRPC model API warnings as failed turns and auto-retries retryable errors without false positives", async () => {
    const makeTurn = (text: string) => ({ chunks: new Map([["m1", { content: text }]]) });

    // Retryable model API failures -> phase: "failed"
    expect(classifyAntigravityWarning(makeTurn("\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n"))).toEqual({
      phase: "failed",
      code: "not_found",
      message: "⚠ NOT_FOUND (code 404): Requested entity was not found.",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ INTERNAL (code 500): Internal error encountered."))).toEqual({
      phase: "failed",
      code: "internal",
      message: "⚠ INTERNAL (code 500): Internal error encountered.",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ UNAVAILABLE (code 503): The service is currently unavailable."))).toEqual({
      phase: "failed",
      code: "unavailable",
      message: "⚠ UNAVAILABLE (code 503): The service is currently unavailable.",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ DEADLINE_EXCEEDED (code 504): Deadline exceeded."))).toEqual({
      phase: "failed",
      code: "deadline_exceeded",
      message: "⚠ DEADLINE_EXCEEDED (code 504): Deadline exceeded.",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ BAD_GATEWAY (code 502): Bad Gateway"))).toEqual({
      phase: "failed",
      code: "bad_gateway",
      message: "⚠ BAD_GATEWAY (code 502): Bad Gateway",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ SERVICE_UNAVAILABLE (code 503): Upstream temporarily unavailable."))).toEqual({
      phase: "failed",
      code: "service_unavailable",
      message: "⚠ SERVICE_UNAVAILABLE (code 503): Upstream temporarily unavailable.",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ HTTP 502: Bad Gateway"))).toEqual({
      phase: "failed",
      code: "http_502",
      message: "⚠ HTTP 502: Bad Gateway",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ API error (code 503): Backend overloaded."))).toEqual({
      phase: "failed",
      code: "http_503",
      message: "⚠ API error (code 503): Backend overloaded.",
    });

    // Non-retryable gRPC/HTTP 403/429 API warnings fit existing schema phases
    expect(classifyAntigravityWarning(makeTurn("⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted."))).toEqual({
      phase: "rate_limited",
      code: "resource_exhausted",
      message: "⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted.",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ PERMISSION_DENIED (code 403): Caller does not have permission."))).toEqual({
      phase: "action_required",
      code: "permission_denied",
      message: "⚠ PERMISSION_DENIED (code 403): Caller does not have permission.",
    });

    // False-positive protection: prose, code blocks, and multi-paragraph markdown mentioning ⚠ + 404/NOT_FOUND must return null
    expect(classifyAntigravityWarning(makeTurn("In production logs, AGY emitted:\n⚠ NOT_FOUND (code 404): Requested entity was not found."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("⚠ NOT_FOUND (code 404): Requested entity was not found.\n\nHere is how Office retries it."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("```text\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n```"))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("⚠ Watch out: the endpoint returns 404 when the entity is missing."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("⚠ Note: NOT_FOUND (code 404) can occur if the cache key is stale."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("⚠ NOT_FOUND (code 404) is expected in this negative unit test."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("⚠ Not found: I could not locate foo.ts in this repository."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("⚠ Internal note: do not merge before CI passes."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("⚠ HTTP 404 is expected when polling before creation."))).toBeNull();

    // End-to-end runtime check: 404 warning with stopReason "end_turn" fails the turn (not completed) and triggers OfficeAutoRetryScheduler
    vi.useFakeTimers();
    const warningText = "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n";
    let callCount = 0;
    const f = setupRuntime({
      promptImpl: async (_params, runtime, wire) => {
        callCount++;
        if (callCount === 1) {
          runtime.frame({
            method: "session/update",
            params: { sessionId: "native-agy", update: { sessionUpdate: "agent_message_chunk", messageId: "w404", content: { type: "text", text: warningText } } },
          }, wire);
          return { stopReason: "end_turn" };
        }
        runtime.frame({
          method: "session/update",
          params: { sessionId: "native-agy", update: { sessionUpdate: "agent_message_chunk", messageId: "ok1", content: { type: "text", text: "Recovered and finished." } } },
        }, wire);
        return { stopReason: "end_turn" };
      },
    });

    await f.runtime.send(f.row.id, "Run task", "not-found-req-1", [], { userSend: {} });
    await vi.advanceTimersByTimeAsync(0);

    expect(f.runtime.state(f.row.id)).toMatchObject({
      status: "running",
      turnStatus: "failed",
      completedResult: null,
      stopped: false,
      retrying: true,
    });
    expect(f.runtime.snapshot(f.row.id, 0)).toMatchObject({
      activeTurnId: null,
      turnStatus: "failed",
      stopped: false,
      retryStopped: false,
      retryAt: Date.now() + 15000,
      retrying: false,
      retryAttempt: 1,
      retryMaxAttempts: 3,
      retryExhausted: false,
      error: warningText.trim(),
      modelRecovery: {
        layer: "model",
        phase: "failed",
        code: "not_found",
        message: warningText.trim(),
        source: "acp-warning",
        willRetry: false,
        attempt: null,
        maxAttempts: null,
        nextRetryAt: null,
      },
    });

    // Auto-retry fires after 15s and completes cleanly
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.prompts).toHaveLength(2);
    expect((f.prompts[1].prompt as Array<{ text: string }>)[0].text).toContain("Continue where you left off.");
    expect(f.runtime.state(f.row.id)).toMatchObject({
      status: "idle",
      turnStatus: "completed",
      stopped: false,
      retrying: false,
    });
    expect(f.runtime.snapshot(f.row.id, 0)).toMatchObject({
      activeTurnId: null,
      turnStatus: "completed",
      retryAt: null,
      retryAttempt: 0,
      retryExhausted: false,
      error: null,
      modelRecovery: null,
    });
  });

  it("auto-retries persisted interrupted turns via restore()/recover() with 15s x 3 budget persisted across restarts", async () => {
    vi.useFakeTimers();
    let shouldFail = true;
    const f = setupRuntime({
      initialPersisted: {
        nativeId: "native-agy",
        epoch: "same-history",
        turnStatus: "inProgress",
        stopped: false,
        items: [{ id: "prior:user", turnId: "prior-turn", role: "user", content: "Original unconfirmed prompt", status: "inProgress", delivery: "sending", version: 1 }],
      },
      promptImpl: async () => {
        if (shouldFail) throw new Error("Transient upstream failure");
        return { stopReason: "end_turn" };
      },
    });

    await f.runtime.restore();
    expect(f.runtime.state(f.row.id)).toMatchObject({ status: "running", retrying: true, stopped: false });
    expect(f.runtime.snapshot(f.row.id, 0)).toMatchObject({
      turnStatus: "interrupted",
      retryAttempt: 1,
      retryMaxAttempts: 3,
      retryStopped: false,
      retryExhausted: false,
    });
    expect(f.runtime.snapshot(f.row.id, 0).retryAt).toBe(Date.now() + 15000);

    // Attempt 1 fails -> restarts -> Attempt 2 fails -> Attempt 3 fails -> retryExhausted
    for (let attempt = 1; attempt <= 3; attempt++) {
      await vi.advanceTimersByTimeAsync(15000);
      expect(f.prompts).toHaveLength(attempt);
      expect((f.prompts[attempt - 1].prompt as Array<{ text: string }>)[0].text).toContain("Continue where you left off.");
      expect((f.prompts[attempt - 1].prompt as Array<{ text: string }>)[0].text).not.toContain("Original unconfirmed prompt");
      expect(JSON.parse(readFileSync(f.persistedPath, "utf8")).recovery.attempts).toBe(attempt);
      if (attempt < 3) {
        const restarted = await f.restart();
        await restarted.restore();
      }
    }

    expect(f.runtime.snapshot(f.row.id, 0)).toMatchObject({
      turnStatus: "failed",
      retryAt: null,
      retrying: false,
      retryAttempt: 3,
      retryExhausted: true,
      stopped: false,
    });
    expect(f.runtime.state(f.row.id)).toMatchObject({ status: "error", retrying: false, stopped: false });

    // No 4th attempt
    await vi.advanceTimersByTimeAsync(60000);
    expect(f.prompts).toHaveLength(3);

    // Explicit new human message resets attempts and clears error on completion
    shouldFail = false;
    await f.runtime.send(f.row.id, "Fresh instruction", "human-reset-1", [], { userSend: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.runtime.snapshot(f.row.id, 0)).toMatchObject({ turnStatus: "completed", retryAttempt: 0, retryExhausted: false, error: null });
    expect(f.runtime.state(f.row.id)).toMatchObject({ status: "idle", retrying: false, stopped: false });
  });

  it("separates explicit stop() from ACP wire disconnect and honors maintenanceHeld + recoverAll()", async () => {
    vi.useFakeTimers();
    let held = false;
    let promptGate!: { resolve: (r: { stopReason: string }) => void; reject: (e: Error) => void };
    const f = setupRuntime({
      maintenanceHeld: () => held,
      promptImpl: () => new Promise((resolve, reject) => { promptGate = { resolve, reject }; }),
    });

    // 1. ACP wire disconnect -> interrupted, NOT userStopped, arms 15s retry
    const sent = await f.runtime.send(f.row.id, "Do work", "disc-1", [], { userSend: {} });
    await vi.advanceTimersByTimeAsync(0);
    const disconnectError = new Error("Antigravity runtime disconnected");
    f.wire.failure = disconnectError;
    promptGate.reject(disconnectError);
    await vi.advanceTimersByTimeAsync(0);

    expect(f.runtime.snapshot(f.row.id, 0)).toMatchObject({
      turnStatus: "interrupted",
      stopped: false,
      retryStopped: false,
      retryAttempt: 1,
    });
    expect(f.runtime.snapshot(f.row.id, 0).retryAt).toBe(Date.now() + 15000);

    // 2. Maintenance hold defers retry without consuming attempt; recoverAll re-arms after release
    f.wire.failure = null;
    held = true;
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.prompts).toHaveLength(1);
    expect(JSON.parse(readFileSync(f.persistedPath, "utf8")).recovery.attempts).toBe(0);

    held = false;
    f.runtime.recoverAll();
    expect(f.runtime.snapshot(f.row.id, 0).retryAt).toBe(Date.now() + 15000);

    // 3. Explicit stop() cancels pending retry, marks userStopped, and suppresses future recover()
    f.runtime.stop(f.row.id);
    expect(f.runtime.snapshot(f.row.id, 0)).toMatchObject({ stopped: true, retryStopped: true, retryAt: null });
    expect(f.runtime.state(f.row.id)).toMatchObject({ status: "error", stopped: true, retrying: false });
    await f.runtime.recover(f.row.id);
    await vi.advanceTimersByTimeAsync(60000);
    expect(f.prompts).toHaveLength(1);
    expect(sent.turnId).toBeTruthy();

    // 4. Cold state reflects interrupted/error status and explicit stopped flag accurately
    expect(coldAntigravityState(f.directory, f.row.id, { agyBinding: f.row.agyBinding })).toMatchObject({
      stopped: true,
      status: "error",
      turnStatus: "interrupted",
    });
  });

  it("does not drop auto-retry when canRetry transiently returns false and resumes once ready via recoverAll()", async () => {
    vi.useFakeTimers();
    let busy = false;
    let promptGate!: { resolve: (r: { stopReason: string }) => void; reject: (e: Error) => void };
    let promptCalls = 0;
    const f = setupRuntime({
      promptImpl: () => {
        promptCalls++;
        if (promptCalls === 1) return new Promise((resolve, reject) => { promptGate = { resolve, reject }; });
        return Promise.resolve({ stopReason: "end_turn" });
      },
    });
    f.runtime.canRetry = async () => !busy;

    await f.runtime.send(f.row.id, "Do work", "transient-canretry-1", [], { userSend: {} });
    await vi.advanceTimersByTimeAsync(0);
    const disconnectError = new Error("Antigravity runtime disconnected");
    f.wire.failure = disconnectError;
    promptGate.reject(disconnectError);
    await vi.advanceTimersByTimeAsync(0);

    expect(f.runtime.snapshot(f.row.id, 0)).toMatchObject({ turnStatus: "interrupted", retryAttempt: 1 });
    // Timer fires while agy is still disconnected (!ready()) -> deferred without consuming attempt
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.prompts).toHaveLength(1);
    expect(JSON.parse(readFileSync(f.persistedPath, "utf8")).recovery.attempts).toBe(0);
    expect(f.runtime.snapshot(f.row.id, 0).retryAt).toBeNull();

    // Wire recovers, but transient busy gate blocks canRetry on the next attempt too
    f.wire.failure = null;
    busy = true;
    f.runtime.recoverAll();
    expect(f.runtime.snapshot(f.row.id, 0).retryAt).toBe(Date.now() + 15000);
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.prompts).toHaveLength(1);
    expect(JSON.parse(readFileSync(f.persistedPath, "utf8")).recovery.attempts).toBe(0);

    // Transient busy gate clears -> recoverAll() re-arms and dispatches Continue
    busy = false;
    f.runtime.recoverAll();
    expect(f.runtime.snapshot(f.row.id, 0).retryAt).toBe(Date.now() + 15000);
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.prompts).toHaveLength(2);
    expect((f.prompts[1].prompt as Array<{ text: string }>)[0].text).toContain("Continue where you left off.");
    expect(f.runtime.snapshot(f.row.id, 0)).toMatchObject({ turnStatus: "completed", retryAttempt: 0, error: null });
  });

  it("triggers recoverAll() automatically when Antigravity ACP reconnects via client() after a deferred retry", async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "agy-reconnect-recover-")));
    closers.push(() => rmSync(directory, { recursive: true, force: true }));
    mkdirSync(join(directory, "antigravity"), { recursive: true });
    const promptsLog = join(directory, "prompts.log");
    const executable = join(directory, "fake-agy");
    writeFileSync(executable, `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", line => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\\n");
  if (frame.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } });
  if (frame.method === "session/resume") return reply({ sessionId: frame.params.sessionId, configOptions: [] });
  if (frame.method === "session/prompt") {
    fs.appendFileSync(${JSON.stringify(promptsLog)}, JSON.stringify(frame.params.prompt) + "\\n");
    return reply({ stopReason: "end_turn" });
  }
  reply({});
});
`, { mode: 0o700 });

    const row = { id: "chat-reconnect", workspace: directory, agyBinding: "binding-reconnect", runtimeProvider: "antigravity" };
    writeFileSync(join(directory, `antigravity/${row.agyBinding}.json`), JSON.stringify({
      nativeId: "native-reconnect",
      epoch: "epoch-1",
      lastTurnId: "interrupted-turn-1",
      turnStatus: "interrupted",
      stopped: false,
      recovery: { attempts: 0, stopped: false, modelIssue: null },
      items: [{ id: "interrupted-turn-1:user", turnId: "interrupted-turn-1", role: "user", content: "Original work", status: "failed", delivery: "unknown", version: 1 }],
    }));

    const runtime = new AntigravitySessionRuntime({
      command: executable,
      directory,
      retryDelayMs: 25,
      publish: vi.fn(),
      store: { get: () => row, list: () => [row], contextPacket: () => ({ contextText: "", questionText: "" }) },
      replyContext: { decorate: (_id: string, items: unknown[]) => items, prepare: vi.fn(), record: vi.fn() },
      taskScope: () => ({}),
      mcpForSession: () => ({ server: { name: "office" }, close: () => {} }),
    });
    closers.push(() => runtime.close());

    // 1. Arm recovery while ACP is disconnected -> 25ms timer fires with !ready(), defers and clears handledTurns
    await runtime.recover(row.id);
    expect(runtime.snapshot(row.id, 0).retryAt).not.toBeNull();
    await vi.waitFor(() => expect(runtime.snapshot(row.id, 0).retryAt).toBeNull(), { timeout: 1000 });
    expect(runtime.snapshot(row.id, 0).retryAttempt).toBe(0);

    // 2. Reconnect ACP via start() / client() -> initialize triggers recoverAll(), re-arms and completes Continue
    await runtime.start();
    await vi.waitFor(() => expect(runtime.snapshot(row.id, 0)).toMatchObject({ turnStatus: "completed", error: null }), { timeout: 1000 });
    expect(readFileSync(promptsLog, "utf8")).toContain("Continue where you left off.");
  }, 2000);

  it("classifies HTTP 400 INVALID_ARGUMENT and 4xx ACP warnings as non-retryable failures without committing prompt hashes, and retries transient 5xx warnings with bounded 15s x 3 budget", async () => {
    const makeTurn = (text: string) => ({ chunks: new Map([["m1", { content: text }]]) });

    // Direct classifier assertions: 400 / 4xx / 429 / 5xx / transport / false positives
    expect(classifyAntigravityWarning(makeTurn("\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n"))).toEqual({
      phase: "action_required",
      code: "invalid_argument",
      message: "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
      additionalDetails: "Refresh this session or switch models before retrying.",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ transport error (HTTP 400): bad request"))).toMatchObject({
      phase: "action_required",
      code: "invalid_argument",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ FAILED_PRECONDITION (code 400): Context window invalid"))).toMatchObject({
      phase: "action_required",
      code: "invalid_argument",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ PERMISSION_DENIED (code 403): Model access denied"))).toMatchObject({
      phase: "action_required",
      code: "permission_denied",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ UNIMPLEMENTED (code 422): Unsupported field"))).toMatchObject({
      phase: "action_required",
      code: "request_rejected",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ RESOURCE_EXHAUSTED (code 429): Rate limit exceeded"))).toMatchObject({
      phase: "rate_limited",
      code: "resource_exhausted",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ HTTP 429: Too many requests"))).toMatchObject({
      phase: "rate_limited",
      code: "rate_limited",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ INTERNAL (code 500): Internal error encountered."))).toEqual({
      phase: "failed",
      code: "internal",
      message: "⚠ INTERNAL (code 500): Internal error encountered.",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ UNAVAILABLE (code 503): The service is currently unavailable."))).toEqual({
      phase: "failed",
      code: "unavailable",
      message: "⚠ UNAVAILABLE (code 503): The service is currently unavailable.",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ DEADLINE_EXCEEDED (code 504): Request timed out."))).toEqual({
      phase: "failed",
      code: "deadline_exceeded",
      message: "⚠ DEADLINE_EXCEEDED (code 504): Request timed out.",
    });
    expect(classifyAntigravityWarning(makeTurn("⚠ transport error: unexpected EOF from upstream"))).toEqual({
      phase: "failed",
      code: "transport_error",
      message: "⚠ transport error: unexpected EOF from upstream",
    });

    // False-positive guards
    expect(classifyAntigravityWarning(makeTurn("⚠ Be careful editing file.ts on line 400."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("⚠ Note: internal helper foo() assumes sorted input."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("⚠ Port 5000 is already used by dev server."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("Logs showed:\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument."))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("```text\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n```"))).toBeNull();
    expect(classifyAntigravityWarning(makeTurn("⚠ INVALID_ARGUMENT (code 400):\n\nHere is why this happened."))).toBeNull();

    // Runtime end-to-end 1: HTTP 400 INVALID_ARGUMENT -> failed, red error state, actionable hint, NO auto-retry, NO commitPromptHashes
    vi.useFakeTimers();
    const invalidArgText = "\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n";
    const f400 = setupRuntime({
      promptImpl: async (_params, runtime, wire) => {
        runtime.frame({
          method: "session/update",
          params: { sessionId: "native-agy", update: { sessionUpdate: "agent_message_chunk", messageId: "w400", content: { type: "text", text: invalidArgText } } },
        }, wire);
        return { stopReason: "end_turn" };
      },
    });
    f400.runtime.instructions = "Static workflow instructions";

    await f400.runtime.send(f400.row.id, "Check status", "req-400", [], { userSend: {} });
    await vi.advanceTimersByTimeAsync(0);

    expect(f400.runtime.state(f400.row.id)).toMatchObject({ status: "error", stopped: false, retrying: false });
    expect(f400.runtime.snapshot(f400.row.id, 0)).toMatchObject({
      activeTurnId: null,
      turnStatus: "failed",
      stopped: false,
      retryStopped: false,
      retryAt: null,
      retrying: false,
      retryExhausted: false,
      error: `${invalidArgText.trim()} Refresh this session or switch models before retrying.`,
      modelRecovery: {
        layer: "model",
        phase: "action_required",
        code: "invalid_argument",
        message: invalidArgText.trim(),
        additionalDetails: "Refresh this session or switch models before retrying.",
        source: "acp-warning",
        willRetry: false,
        attempt: null,
        maxAttempts: null,
        nextRetryAt: null,
      },
    });
    // Prompt hashes must NOT be committed on a 400 warning turn
    expect(JSON.parse(readFileSync(f400.persistedPath, "utf8"))).toMatchObject({
      instructionsHash: null,
      contextHash: null,
      questionHash: null,
    });
    // Must NOT auto-retry
    await vi.advanceTimersByTimeAsync(60000);
    expect(f400.prompts).toHaveLength(1);

    // Runtime end-to-end 2: transient 503 UNAVAILABLE -> failed + bounded 15s x 3 auto-retry -> recovers on retry
    let calls = 0;
    const f503 = setupRuntime({
      promptImpl: async (_params, runtime, wire) => {
        calls++;
        if (calls === 1) {
          runtime.frame({
            method: "session/update",
            params: { sessionId: "native-agy", update: { sessionUpdate: "agent_message_chunk", messageId: "w503", content: { type: "text", text: "\n⚠ UNAVAILABLE (code 503): Service temporarily unavailable.\n" } } },
          }, wire);
          return { stopReason: "end_turn" };
        }
        return { stopReason: "end_turn" };
      },
    });
    await f503.runtime.send(f503.row.id, "Run task", "req-503", [], { userSend: {} });
    await vi.advanceTimersByTimeAsync(0);

    expect(f503.runtime.state(f503.row.id)).toMatchObject({ status: "running", stopped: false, retrying: true });
    expect(f503.runtime.snapshot(f503.row.id, 0)).toMatchObject({
      turnStatus: "failed",
      retryAttempt: 1,
      retryMaxAttempts: 3,
      modelRecovery: {
        layer: "model",
        phase: "failed",
        code: "unavailable",
        message: "⚠ UNAVAILABLE (code 503): Service temporarily unavailable.",
        willRetry: false,
      },
    });
    await vi.advanceTimersByTimeAsync(15000);
    expect(f503.prompts).toHaveLength(2);
    expect((f503.prompts[1].prompt as Array<{ text: string }>)[0].text).toContain("Continue where you left off.");
    expect(f503.runtime.snapshot(f503.row.id, 0)).toMatchObject({ turnStatus: "completed", error: null, modelRecovery: null, retryAttempt: 0 });
    expect(f503.runtime.state(f503.row.id)).toMatchObject({ status: "idle", retrying: false });
  });
});
