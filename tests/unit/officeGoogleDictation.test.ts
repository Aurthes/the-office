// @vitest-environment node
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { once } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { createOfficeGoogleDictation } = require("../../server/office-google-dictation.js");
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime.js");
const { OfficeTokenUsage } = require("../../server/office-token-usage.js");
const { createGatewayClient } = require("../../server/office-todo-mcp.js");

const gatewayScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../server/codex-office-gateway.js");
const cleanups: (() => void | Promise<void>)[] = [];

const geminiResponse = (
  parts: Array<Record<string, unknown>> = [{ text: "今天下午三点开会" }],
  usageMetadata: Record<string, unknown> | null = { promptTokenCount: 120, candidatesTokenCount: 18, totalTokenCount: 138 },
  headers: Record<string, string> = { "x-request-id": "gem-req-1" },
) =>
  Response.json(
    {
      candidates: [{ content: { parts } }],
      ...(usageMetadata !== null ? { usageMetadata } : {}),
    },
    { headers },
  );

function fixture(options: Record<string, unknown> = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "office-google-dictation-test-"));
  const keyFile = path.join(directory, "gemini-api-key");
  const writeKey = (value = "test-gemini-file-key") => fs.writeFileSync(keyFile, value, { mode: 0o600 });
  const onStatus = vi.fn();
  const thread = { id: "11111111-1111-4111-8111-111111111111", agyBinding: "22222222-2222-4222-8222-222222222222" };
  const handler = createOfficeGoogleDictation({
    token: "private",
    directory,
    findThread: vi.fn((id: string) => {
      if (id !== thread.id) throw new Error("missing");
      return thread;
    }),
    onStatus,
    ...options,
  });
  cleanups.push(async () => {
    await handler.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  function request(audio = Buffer.from("synthetic-wav-audio"), authorization = "Bearer private", threadId = thread.id) {
    const req = Object.assign(Readable.from([audio]), {
      headers: { authorization },
      url: `/dictation?threadId=${encodeURIComponent(threadId)}`,
    });
    const res = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      status: 0,
      body: "",
      writeHead(code: number) { this.status = code; },
      end(value: string) { this.body = value; this.writableEnded = true; },
    });
    return { res, run: () => handler(req, res) };
  }
  return { directory, keyFile, writeKey, handler, onStatus, thread, request };
}

beforeEach(() => {
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("CLAW3D_GEMINI_TRANSCRIPTION_MODEL", "");
  vi.stubEnv("OPENAI_API_KEY", "");
});

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Office pure-Google Gemini dictation handler", () => {
  it("reports missing GEMINI_API_KEY cleanly and discovers a newly created private key file without restart", async () => {
    const fetcher = vi.fn(async () => geminiResponse([{ thought: true, text: "internal" }, { text: "Hello " }, { text: "世界" }]));
    const f = fixture({ fetchImpl: fetcher });

    expect(f.handler.status()).toEqual({
      dictation: false,
      dictationReason: "Configure GEMINI_API_KEY on the Office server to use Google dictation.",
      dictationRetryAt: null,
    });
    const missing = f.request();
    await missing.run();
    expect(missing.res.status).toBe(503);
    expect(JSON.parse(missing.res.body)).toMatchObject({
      error: "Configure GEMINI_API_KEY on the Office server to use Google dictation. Recording kept.",
      dictation: { dictation: false },
    });
    expect(fetcher).not.toHaveBeenCalled();

    // Add private key file without restarting handler -> status() discovers it immediately without restart.
    f.writeKey("  file-gemini-key-123  \n");
    expect(f.handler.status()).toEqual({ dictation: true, dictationReason: null, dictationRetryAt: null });
    const audio = Buffer.from("RIFF-wave-bytes");
    const ok = f.request(audio);
    await ok.run();
    expect(ok.res.status).toBe(200);
    expect(JSON.parse(ok.res.body)).toEqual({ text: "Hello 世界" });
    expect(f.handler.status()).toEqual({ dictation: true, dictationReason: null, dictationRetryAt: null });

    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      "x-goog-api-key": "file-gemini-key-123",
    });
    const payload = JSON.parse(String(init.body));
    expect(payload.generationConfig).toEqual({ temperature: 0 });
    expect(payload.contents[0].parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ inlineData: { mimeType: "audio/wav", data: audio.toString("base64") } }),
      ]),
    );
  });

  it("uses GEMINI_API_KEY env over key file, honors CLAW3D_GEMINI_TRANSCRIPTION_MODEL, and rejects symlink/oversize/multiline key files", async () => {
    const fetcher = vi.fn(async () => geminiResponse([{ text: "env transcript" }]));
    const f = fixture({ fetchImpl: fetcher });

    // Symlink key file is rejected.
    const realSecret = path.join(f.directory, "other-secret");
    fs.writeFileSync(realSecret, "symlink-key");
    fs.symlinkSync(realSecret, f.keyFile);
    f.handler.refresh();
    expect(f.handler.status().dictation).toBe(false);
    fs.unlinkSync(f.keyFile);

    // Oversize (> 4 KiB) and multiline key files are rejected.
    f.writeKey("k".repeat(4097));
    f.handler.refresh();
    expect(f.handler.status().dictation).toBe(false);

    f.writeKey("line-one\nline-two");
    f.handler.refresh();
    expect(f.handler.status().dictation).toBe(false);

    // Valid env key + custom model override.
    vi.stubEnv("GEMINI_API_KEY", "env-gemini-key");
    vi.stubEnv("CLAW3D_GEMINI_TRANSCRIPTION_MODEL", "gemini-2.5-flash-lite");
    const r = f.request();
    await r.run();
    expect(r.res.status).toBe(200);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent");
    expect(init.headers).toMatchObject({ "x-goog-api-key": "env-gemini-key" });
  });

  it.each([401, 403])("disables dictation with cooldown on HTTP %s auth failure and lifts cooldown when key is replaced", async status => {
    vi.useFakeTimers();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response("secret-api-key rejected detail", { status }))
      .mockResolvedValueOnce(geminiResponse([{ text: "recovered after key fix" }]));
    const f = fixture({ fetchImpl: fetcher });
    f.writeKey("bad-key");

    const failed = f.request();
    await failed.run();
    expect(failed.res.status).toBe(503);
    expect(failed.res.body).toContain("Check the Gemini dictation API key on the Office server. Recording kept.");
    expect(failed.res.body).not.toContain("secret-api-key");
    expect(f.handler.status()).toMatchObject({
      dictation: false,
      dictationReason: "Check the Gemini dictation API key on the Office server.",
      dictationRetryAt: Date.now() + 60000,
    });

    // Same bad key stays blocked during cooldown.
    const blocked = f.request();
    await blocked.run();
    expect(blocked.res.status).toBe(503);
    expect(fetcher).toHaveBeenCalledOnce();

    // Replacing key lifts cooldown immediately without restart.
    f.writeKey("good-key");
    const fixed = f.request();
    await fixed.run();
    expect(fixed.res.status).toBe(200);
    expect(JSON.parse(fixed.res.body)).toEqual({ text: "recovered after key fix" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("respects 429 Retry-After cooldown without disabling dictation and recovers after cooldown", async () => {
    vi.useFakeTimers();
    vi.stubEnv("GEMINI_API_KEY", "rate-limited-key");
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response("quota detail", { status: 429, headers: { "retry-after": "120" } }))
      .mockResolvedValueOnce(geminiResponse([{ text: "after cooldown" }]));
    const f = fixture({ fetchImpl: fetcher });

    const r1 = f.request();
    await r1.run();
    expect(r1.res.status).toBe(503);
    expect(r1.res.body).toContain("Dictation is rate limited.");
    expect(r1.res.body).not.toContain("quota detail");
    expect(f.handler.status()).toMatchObject({ dictation: true, dictationRetryAt: Date.now() + 120000 });

    const early = f.request();
    await early.run();
    expect(early.res.status).toBe(503);
    expect(fetcher).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(120000);
    const r2 = f.request();
    await r2.run();
    expect(r2.res.status).toBe(200);
    expect(JSON.parse(r2.res.body)).toEqual({ text: "after cooldown" });
  });

  it.each([400, 413, 422, 200])("returns 422 without disabling dictation for unreadable audio or empty transcript (HTTP %s)", async status => {
    vi.stubEnv("GEMINI_API_KEY", "ok-key");
    const fetcher = vi.fn(async () => status === 200 ? geminiResponse([{ text: "   " }]) : new Response("bad payload", { status }));
    const f = fixture({ fetchImpl: fetcher });
    const r = f.request();
    await r.run();
    expect(r.res.status).toBe(422);
    expect(f.handler.status().dictation).toBe(true);
    if (status === 200) expect(r.res.body).toContain("No text recognized.");
    else expect(r.res.body).toContain("could not read this recording");
  });

  it("enforces local guardrails (auth, thread, allowed, empty, >20MB, concurrency >=2) and client abort cleanly", async () => {
    vi.stubEnv("GEMINI_API_KEY", "ok-key");
    const resolvers: Array<(r: Response) => void> = [];
    const fetcher = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      resolvers.push(resolve);
    }));
    const onUsage = vi.fn();
    const f = fixture({ fetchImpl: fetcher, onUsage });

    const badAuth = f.request(undefined, "Bearer wrong");
    await badAuth.run();
    expect(badAuth.res.status).toBe(401);

    const missingThread = f.request(undefined, "Bearer private", "99999999-9999-4999-8999-999999999999");
    await missingThread.run();
    expect(missingThread.res.status).toBe(404);

    const empty = f.request(Buffer.alloc(0));
    await empty.run();
    expect(empty.res.status).toBe(400);

    const large = f.request(Buffer.alloc(20 * 1024 * 1024 + 1));
    await large.run();
    expect(large.res.status).toBe(413);
    expect(fetcher).not.toHaveBeenCalled();

    // Concurrency cap = 2.
    const a = f.request(), b = f.request();
    const pA = a.run(), pB = b.run();
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    const busy = f.request();
    await busy.run();
    expect(busy.res.status).toBe(429);

    // Client abort cancels request A and records interrupted usage; B completes.
    a.res.destroyed = true;
    a.res.emit("close");
    await pA;
    expect(a.res.body).toBe("");
    resolvers[1](geminiResponse([{ text: "second ok" }]));
    await pB;
    expect(b.res.status).toBe(200);
    expect(onUsage.mock.calls.map(([entry]) => entry.status).sort()).toEqual(["completed", "interrupted"]);
  });

  it("records geminiApi token usage and unknown usage cleanly in OfficeTokenUsage and reloads from shard", async () => {
    vi.stubEnv("GEMINI_API_KEY", "meter-key");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-gemini-usage-"));
    const home = path.join(root, "codex");
    fs.mkdirSync(home, { recursive: true });
    const session = { id: "11111111-1111-4111-8111-111111111111", name: "AGY Agent", agyBinding: "22222222-2222-4222-8222-222222222222" };
    const collector = new OfficeTokenUsage({ directory: root, home, sessions: () => [session] });
    cleanups.push(async () => {
      await collector.close();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const fetcher = vi.fn()
      .mockResolvedValueOnce(geminiResponse([{ text: "counted" }], { promptTokenCount: 200, candidatesTokenCount: 25 }, { "x-request-id": "gem-req-200" }))
      .mockResolvedValueOnce(geminiResponse([{ text: "no metadata" }], null, { "x-request-id": "gem-req-unknown" }));
    const f = fixture({
      fetchImpl: fetcher,
      onUsage: (entry: Record<string, unknown>) => collector.recordDictation(entry),
    });

    const r1 = f.request();
    await r1.run();
    expect(r1.res.status).toBe(200);
    const r2 = f.request();
    await r2.run();
    expect(r2.res.status).toBe(200);
    await collector.running;

    const rows = [...collector.rows.values()];
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        providerKind: "geminiApi",
        configuredModel: "gemini-2.5-flash",
        providerRequestId: "gem-req-200",
        officeAgentId: session.id,
        contextNativeThreadId: session.agyBinding,
        unit: "tokens",
        usage: expect.objectContaining({ input: 200, output: 25, total: 225 }),
      }),
      expect.objectContaining({
        providerKind: "geminiApi",
        providerRequestId: "gem-req-unknown",
        unit: "unknown",
        usageReason: "usageUnavailable",
        usage: expect.objectContaining({ input: null, output: null, total: null }),
      }),
    ]));
    expect(collector.gaps.invalidDictationUsage).toBeUndefined();

    // Reload from persisted JSONL shard to verify loadShard accepts providerKind: "geminiApi".
    const reloaded = new OfficeTokenUsage({ directory: root, home, sessions: () => [session] });
    cleanups.push(() => reloaded.close());
    await reloaded.init();
    expect(reloaded.rows.size).toBe(2);
    expect(reloaded.gaps.invalidIndexRow).toBeUndefined();
  });
});

describe("AntigravitySessionRuntime dictation features and capabilities", () => {
  it("reflects live Google dictation status in snapshot().features and capabilities().dictation", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dictation-rt-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const row = { id: "agy-agent", workspace: dir, agyBinding: "33333333-3333-4333-8333-333333333333", settings: {} };
    let currentStatus: { dictation: boolean; dictationReason: string | null; dictationRetryAt: number | null } = {
      dictation: false,
      dictationReason: "Configure GEMINI_API_KEY on the Office server to use Google dictation.",
      dictationRetryAt: null,
    };
    const runtime = new AntigravitySessionRuntime({
      directory: dir,
      store: { get: () => row },
      publish: vi.fn(),
      replyContext: { decorate: (_id: string, items: unknown[]) => items },
      dictationStatus: () => currentStatus,
    });
    runtime.ready = () => true;

    const s1 = runtime.snapshot(row.id, 0);
    expect(s1.features).toMatchObject({
      dictationHTTP: true,
      dictation: false,
      dictationReason: "Configure GEMINI_API_KEY on the Office server to use Google dictation.",
      dictationRetryAt: null,
    });
    expect(runtime.capabilities().dictation).toBe(false);

    currentStatus = { dictation: true, dictationReason: null, dictationRetryAt: null };
    runtime.refreshFeatures();
    const s2 = runtime.snapshot(row.id, 0);
    expect(s2.version).toBeGreaterThan(s1.version);
    expect(s2.features).toMatchObject({
      dictationHTTP: true,
      dictation: true,
      dictationReason: null,
      dictationRetryAt: null,
    });
    expect(runtime.capabilities().dictation).toBe(true);
  });
});

const fakeAgyScript = `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", line => {
  const frame = JSON.parse(line);
  if (frame.id === undefined) return;
  if (frame.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { close: true, resume: true }, promptCapabilities: { image: true } },
    } }));
    return;
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }));
});
`;

const fakeCodexScript = `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("codex-cli 0.166.0"); process.exit(0); }
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", line => {
  const frame = JSON.parse(line);
  if (frame.id === undefined) return;
  if (frame.method === "initialize") { console.log(JSON.stringify({ id: frame.id, result: { userAgent: "codex/0.166.0" } })); return; }
  if (frame.method === "account/read") { console.log(JSON.stringify({ id: frame.id, result: { account: null, requiresOpenaiAuth: true } })); return; }
  console.log(JSON.stringify({ id: frame.id, result: {} }));
});
`;

async function freePort() {
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = (listener.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  return port;
}

function spawnGatewayWithInterceptedFetch({
  root,
  port,
  token,
  backend,
  env,
  fetchLog,
}: {
  root: string;
  port: number;
  token: string;
  backend: "antigravity" | "codex";
  env: Record<string, string>;
  fetchLog: string;
}) {
  const agyBin = path.join(root, "fake-agy");
  const codexBin = path.join(root, "fake-codex");
  fs.writeFileSync(agyBin, fakeAgyScript, { mode: 0o700 });
  fs.writeFileSync(codexBin, fakeCodexScript, { mode: 0o700 });

  const runner = `
    const fs = require("node:fs");
    const fetchLog = process.env.TEST_FETCH_LOG;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const target = String(url);
      if (target.startsWith("https://generativelanguage.googleapis.com/")) {
        fs.appendFileSync(fetchLog, JSON.stringify({ provider: "google", url: target, key: init.headers?.["x-goog-api-key"] || null }) + "\\n");
        return Response.json({
          candidates: [{ content: { parts: [{ text: "Gemini transcript" }] } }],
          usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
        }, { headers: { "x-request-id": "gem-gw-1" } });
      }
      if (target.startsWith("https://api.openai.com/") || target.startsWith("https://chatgpt.com/")) {
        fs.appendFileSync(fetchLog, JSON.stringify({ provider: "openai", url: target, auth: init.headers?.Authorization || null }) + "\\n");
        return Response.json({ text: "OpenAI transcript" }, { headers: { "x-request-id": "oai-gw-1" } });
      }
      return origFetch(url, init);
    };
    require(${JSON.stringify(gatewayScript)}).startOfficeGateway();
  `;

  return spawn(process.execPath, ["-e", runner], {
    env: {
      ...process.env,
      HOME: root,
      NODE_ENV: "test",
      CLAW3D_OFFICE_RUNTIME: backend,
      CLAW3D_OFFICE_AGY_BIN: agyBin,
      CLAW3D_CODEX_BIN: codexBin,
      CLAW3D_DATA_DIR: root,
      OPENCLAW_STATE_DIR: path.join(root, "studio"),
      CLAW3D_OFFICE_DATA_DIR: path.join(root, "office"),
      CLAW3D_OFFICE_CODEX_HOME: path.join(root, "office/codex"),
      CLAW3D_UPLOAD_DIR: path.join(root, "uploads"),
      CLAW3D_GATEWAY_TOKEN: token,
      CODEX_ADAPTER_PORT: String(port),
      TEST_FETCH_LOG: fetchLog,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("Gateway-level dictation provider-suite isolation", () => {
  it("routes Antigravity threads exclusively to Google Gemini API and never falls back to OpenAI/ChatGPT", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "t406-gw-agy-"));
    const fetchLog = path.join(root, "fetch.jsonl");
    const codexHome = path.join(root, "office/codex");
    const officeDir = path.join(root, "office");
    fs.mkdirSync(codexHome, { recursive: true });
    // Seed OpenAI/ChatGPT credentials AND a legacy Codex thread to prove Antigravity never mixes providers.
    fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "oai-tok", account_id: "oai-acct" } }));
    const legacyCodexId = "44444444-4444-4444-8444-444444444444";
    fs.writeFileSync(
      path.join(officeDir, "office.json"),
      JSON.stringify({
        projects: [],
        requests: {},
        sessions: [{
          id: legacyCodexId,
          name: "Legacy Codex",
          workspace: root,
          runtimeProvider: "codex",
          settings: { model: "gpt-5.4", effort: "medium", accessMode: ":workspace" },
          updatedAt: Date.now(),
        }],
      }),
    );

    const port = await freePort();
    const token = "t406-agy-token";
    const gateway = spawnGatewayWithInterceptedFetch({
      root,
      port,
      token,
      backend: "antigravity",
      env: { OPENAI_API_KEY: "sk-openai-present", GEMINI_API_KEY: "" },
      fetchLog,
    });
    let stderr = "";
    gateway.stderr.on("data", chunk => { stderr += chunk; });
    const exited = once(gateway, "exit");
    const client = createGatewayClient({ address: `ws://127.0.0.1:${port}`, token });
    const readFetches = () => fs.existsSync(fetchLog)
      ? fs.readFileSync(fetchLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
      : [];

    try {
      await vi.waitFor(async () => expect((await fetch(`http://127.0.0.1:${port}/`)).ok, stderr).toBe(true), { timeout: 8000 });
      const created = await client.call("session.create", { name: "AGY Voice", workspace: root, requestId: "agy-voice-1" });
      const agyId = created.threadId;

      // GET / and snapshot reflect Google dictation=false (never Codex's true despite OPENAI_API_KEY + auth.json).
      const summaryBefore = await (await fetch(`http://127.0.0.1:${port}/`)).json();
      expect(summaryBefore.features).toMatchObject({
        dictationHTTP: true,
        dictation: false,
        dictationReason: "Configure GEMINI_API_KEY on the Office server to use Google dictation.",
      });
      const snapBefore = await client.call("session.attach", { threadId: agyId });
      expect(snapBefore.features).toMatchObject({
        dictationHTTP: true,
        dictation: false,
        dictationReason: "Configure GEMINI_API_KEY on the Office server to use Google dictation.",
      });

      // POST /dictation without Gemini key fails 503 with zero OpenAI calls.
      const missingRes = await fetch(`http://127.0.0.1:${port}/dictation?threadId=${agyId}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "audio/wav" },
        body: Buffer.from("audio-bytes"),
      });
      expect(missingRes.status).toBe(503);
      expect((await missingRes.json()).error).toContain("Configure GEMINI_API_KEY");
      expect(readFetches()).toEqual([]);

      // Add private key file without restarting Gateway -> succeeds via Google Gemini only.
      fs.writeFileSync(path.join(officeDir, "gemini-api-key"), "live-file-gemini-key", { mode: 0o600 });
      const okRes = await fetch(`http://127.0.0.1:${port}/dictation?threadId=${agyId}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "audio/wav" },
        body: Buffer.from("audio-bytes"),
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ text: "Gemini transcript" });
      expect(readFetches()).toEqual([
        {
          provider: "google",
          url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
          key: "live-file-gemini-key",
        },
      ]);

      const summaryAfter = await (await fetch(`http://127.0.0.1:${port}/`)).json();
      expect(summaryAfter.features).toMatchObject({ dictationHTTP: true, dictation: true, dictationReason: null });
      const snapAfter = await client.call("session.attach", { threadId: agyId });
      expect(snapAfter.features).toMatchObject({ dictationHTTP: true, dictation: true, dictationReason: null });

      // Cross-provider check: legacy Codex thread must be rejected with 409 while Antigravity is active.
      const cross = await fetch(`http://127.0.0.1:${port}/dictation?threadId=${legacyCodexId}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "audio/wav" },
        body: Buffer.from("audio-bytes"),
      });
      expect(cross.status).toBe(409);
      expect(readFetches()).toHaveLength(1);
    } finally {
      client.close();
      gateway.kill("SIGTERM");
      await exited;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 15000);

  it("routes Codex threads exclusively to OpenAI/ChatGPT and never falls back to Gemini even when GEMINI_API_KEY is set", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "t406-gw-codex-"));
    const fetchLog = path.join(root, "fetch.jsonl");
    const port = await freePort();
    const token = "t406-codex-token";
    const gateway = spawnGatewayWithInterceptedFetch({
      root,
      port,
      token,
      backend: "codex",
      env: { OPENAI_API_KEY: "", GEMINI_API_KEY: "gemini-key-present" },
      fetchLog,
    });
    let stderr = "";
    gateway.stderr.on("data", chunk => { stderr += chunk; });
    const exited = once(gateway, "exit");
    const client = createGatewayClient({ address: `ws://127.0.0.1:${port}`, token });
    const readFetches = () => fs.existsSync(fetchLog)
      ? fs.readFileSync(fetchLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
      : [];

    try {
      await vi.waitFor(async () => expect((await fetch(`http://127.0.0.1:${port}/`)).ok, stderr).toBe(true), { timeout: 8000 });
      const created = await client.call("session.create", { name: "Codex Voice", workspace: root, requestId: "codex-voice-1" });
      const codexId = created.threadId;

      // Without OpenAI/ChatGPT auth, Codex reports Sign in with ChatGPT and never falls back to Gemini.
      const summary = await (await fetch(`http://127.0.0.1:${port}/`)).json();
      expect(summary.features).toMatchObject({
        dictationHTTP: true,
        dictation: false,
        dictationReason: "Sign in with ChatGPT to use dictation.",
      });
      const res = await fetch(`http://127.0.0.1:${port}/dictation?threadId=${codexId}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "audio/wav" },
        body: Buffer.from("audio-bytes"),
      });
      expect(res.status).toBe(503);
      expect((await res.json()).error).toContain("Sign in with ChatGPT");
      expect(readFetches()).toEqual([]);
    } finally {
      client.close();
      gateway.kill("SIGTERM");
      await exited;
      fs.rmSync(root, { recursive: true, force: true });
    }

    // With OPENAI_API_KEY + GEMINI_API_KEY both present, Codex routes strictly to OpenAI.
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), "t406-gw-codex-oai-"));
    const fetchLog2 = path.join(root2, "fetch.jsonl");
    const port2 = await freePort();
    const gateway2 = spawnGatewayWithInterceptedFetch({
      root: root2,
      port: port2,
      token,
      backend: "codex",
      env: { OPENAI_API_KEY: "sk-openai-codex", GEMINI_API_KEY: "gemini-key-present" },
      fetchLog: fetchLog2,
    });
    let stderr2 = "";
    gateway2.stderr.on("data", chunk => { stderr2 += chunk; });
    const exited2 = once(gateway2, "exit");
    const client2 = createGatewayClient({ address: `ws://127.0.0.1:${port2}`, token });
    const readFetches2 = () => fs.existsSync(fetchLog2)
      ? fs.readFileSync(fetchLog2, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
      : [];

    try {
      await vi.waitFor(async () => expect((await fetch(`http://127.0.0.1:${port2}/`)).ok, stderr2).toBe(true), { timeout: 8000 });
      const created = await client2.call("session.create", { name: "Codex API Voice", workspace: root2, requestId: "codex-voice-2" });
      const codexId = created.threadId;

      const res = await fetch(`http://127.0.0.1:${port2}/dictation?threadId=${codexId}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "audio/wav" },
        body: Buffer.from("audio-bytes"),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ text: "OpenAI transcript" });
      expect(readFetches2()).toEqual([
        {
          provider: "openai",
          url: "https://api.openai.com/v1/audio/transcriptions",
          auth: "Bearer sk-openai-codex",
        },
      ]);
    } finally {
      client2.close();
      gateway2.kill("SIGTERM");
      await exited2;
      fs.rmSync(root2, { recursive: true, force: true });
    }
  }, 15000);
});
