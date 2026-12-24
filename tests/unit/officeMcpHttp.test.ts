// @vitest-environment node
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const {
  createOfficeMcpHttpHandler,
  isLoopbackAddress,
  parseBearerToken,
} = require("../../server/office-mcp-http");
const { createGatewayClient, handle, tools: standaloneTools } = require("../../server/office-todo-mcp");
const { deriveSessionMcpCredential } = require("../../server/codex-office-gateway");
const gatewayScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../server/codex-office-gateway.js");

const cleanupDirs: string[] = [];
const cleanupServers: http.Server[] = [];

afterEach(async () => {
  while (cleanupServers.length) {
    const srv = cleanupServers.pop()!;
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
  while (cleanupDirs.length) {
    fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

function invokeMockHandler(
  handler: (req: unknown, res: unknown) => Promise<void>,
  {
    method = "POST",
    remoteAddress = "127.0.0.1",
    headers = {} as Record<string, string>,
    body = "",
  } = {},
) {
  const req = Object.assign(new EventEmitter(), {
    method,
    url: "/mcp",
    headers,
    socket: { remoteAddress },
    resume: vi.fn(),
  });
  let status = 0;
  let responseHeaders: Record<string, string> = {};
  let responseBody = "";
  const res = {
    writableEnded: false,
    writeHead(code: number, hdrs: Record<string, string> = {}) {
      status = code;
      responseHeaders = hdrs;
      return res;
    },
    end(chunk = "") {
      responseBody += chunk;
      res.writableEnded = true;
    },
  };
  const promise = handler(req, res);
  if (body) req.emit("data", Buffer.from(body, "utf8"));
  req.emit("end");
  return promise.then(() => ({ status, headers: responseHeaders, body: responseBody }));
}

describe("office-mcp-http unit contract", () => {
  it("validates loopback addresses and Bearer headers strictly", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("10.0.0.2")).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);

    expect(parseBearerToken("Bearer abc_123-xyz")).toBe("abc_123-xyz");
    expect(parseBearerToken("bearer token-1")).toBe("token-1");
    expect(parseBearerToken("Basic dXNlcjpwYXNz")).toBeNull();
    expect(parseBearerToken("Bearer a b")).toBeNull();
    expect(parseBearerToken("")).toBeNull();
    expect(parseBearerToken(undefined)).toBeNull();
  });

  it("rejects non-loopback sockets and cross-origin browser requests with 403", async () => {
    const resolveActor = vi.fn(() => "actor-1");
    const handler = createOfficeMcpHttpHandler({ resolveActor, dispatch: vi.fn() });

    const nonLoopback = await invokeMockHandler(handler, {
      remoteAddress: "192.168.1.50",
      headers: { authorization: "Bearer valid-tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(nonLoopback.status).toBe(403);
    expect(resolveActor).not.toHaveBeenCalled();

    const withOrigin = await invokeMockHandler(handler, {
      remoteAddress: "127.0.0.1",
      headers: { authorization: "Bearer valid-tok", origin: "http://evil.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(withOrigin.status).toBe(403);
    expect(resolveActor).not.toHaveBeenCalled();
  });

  it("rejects missing, malformed, unknown, or revoked tokens with 401 before dispatching", async () => {
    const actors = new Map([["good-token", "actor-1"]]);
    const handleFrame = vi.fn();
    const handler = createOfficeMcpHttpHandler({
      resolveActor: (token: string) => actors.get(token),
      dispatch: vi.fn(),
      handleFrame,
    });

    const badHeaders: Array<Record<string, string>> = [
      {},
      { authorization: "Basic Zm9v" },
      { authorization: "Bearer stale-token" },
    ];
    for (const headers of badHeaders) {
      const res = await invokeMockHandler(handler, {
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      });
      expect(res.status).toBe(401);
    }

    actors.delete("good-token");
    const revoked = await invokeMockHandler(handler, {
      headers: { authorization: "Bearer good-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(revoked.status).toBe(401);
    expect(handleFrame).not.toHaveBeenCalled();
  });

  it("handles GET (405), DELETE (204), notifications (202), malformed JSON (400), and oversize body (413)", async () => {
    const handler = createOfficeMcpHttpHandler({
      resolveActor: (token: string) => (token === "tok" ? "actor-1" : null),
      dispatch: vi.fn(),
      maxBodyBytes: 128,
    });
    const auth = { authorization: "Bearer tok" };

    const getRes = await invokeMockHandler(handler, { method: "GET", headers: auth });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.Allow).toBe("POST, DELETE");

    const delRes = await invokeMockHandler(handler, { method: "DELETE", headers: auth });
    expect(delRes.status).toBe(204);
    expect(delRes.body).toBe("");

    const notifRes = await invokeMockHandler(handler, {
      headers: auth,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
    });
    expect(notifRes.status).toBe(202);
    expect(notifRes.body).toBe("");

    const badJson = await invokeMockHandler(handler, { headers: auth, body: "{bad" });
    expect(badJson.status).toBe(400);
    expect(JSON.parse(badJson.body).error.code).toBe(-32700);

    const badFrame = await invokeMockHandler(handler, { headers: auth, body: JSON.stringify([1, 2]) });
    expect(badFrame.status).toBe(400);
    expect(JSON.parse(badFrame.body).error.code).toBe(-32600);

    const tooLarge = await invokeMockHandler(handler, { headers: auth, body: "x".repeat(256) });
    expect(tooLarge.status).toBe(413);
  });

  it("passes backend: 'antigravity' and verify: null to office-todo-mcp handle and returns -32601 on unknown methods", async () => {
    const observedOptions: unknown[] = [];
    const dispatch = vi.fn(async (_actor: string, _cred: string, method: string) => {
      if (method === "todo.list") return { todos: [], counts: {} };
      throw new Error("unexpected method " + method);
    });
    const { handle } = require("../../server/office-todo-mcp");
    const spyHandle = vi.fn((frame: unknown, opts: unknown) => {
      observedOptions.push(opts);
      return handle(frame, opts);
    });
    const handler = createOfficeMcpHttpHandler({
      resolveActor: (token: string) => (token === "tok" ? "actor-1" : null),
      dispatch,
      handleFrame: spyHandle,
    });
    const auth = { authorization: "Bearer tok" };

    // server/discover is probed by agy acp before initialize and expects JSON-RPC -32601 fallback
    const discover = await invokeMockHandler(handler, {
      headers: auth,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }),
    });
    expect(discover.status).toBe(200);
    expect(JSON.parse(discover.body)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32601, message: "Method not found" },
    });

    const init = await invokeMockHandler(handler, {
      headers: auth,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
    });
    expect(init.status).toBe(200);
    expect(JSON.parse(init.body).result.serverInfo).toEqual({ name: "office_tasks", version: "1" });

    const callRes = await invokeMockHandler(handler, {
      headers: auth,
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "todo_list", arguments: {} } }),
    });
    expect(callRes.status).toBe(200);
    const parsedCall = JSON.parse(callRes.body);
    expect(parsedCall.result.isError).toBeUndefined();
    expect(JSON.parse(parsedCall.result.content[0].text)).toEqual({ todos: [], counts: {} });
    expect(dispatch).toHaveBeenCalledWith("actor-1", "tok", "todo.list", {});
    expect(observedOptions.every(opt => (opt as { verify: unknown; backend: string }).verify === null && (opt as { backend: string }).backend === "antigravity")).toBe(true);
  });
});

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
    server.on("error", reject);
  });
}

async function waitFor<T>(fn: () => Promise<T | null | false | undefined> | T | null | false | undefined, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw lastError instanceof Error ? lastError : new Error("Timed out waiting for condition");
}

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
  { id: "thought_level", type: "select", currentValue: "high", options: [{ value: "high", name: "High" }] },
  { id: "mode", type: "select", currentValue: "auto", options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] },
];
fs.writeFileSync(pidFile, String(process.pid));
process.on("SIGUSR1", () => {
  const next = pending.shift();
  if (next) console.log(JSON.stringify({ jsonrpc: "2.0", id: next.id, result: { stopReason: "end_turn" } }));
});
rl.on("line", line => {
  const frame = JSON.parse(line);
  log({ method: frame.method, id: frame.id, params: frame.params });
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
  if (frame.method === "session/prompt") {
    pending.push({ id: frame.id });
    return;
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }));
});
`;

describe("codex-office-gateway Streamable HTTP /mcp integration", () => {
  it("exposes HTTP mcpServers to Antigravity sessions, enforces auth/actor/active-turn checks, and drops stale tokens with 401", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-mcp-http-gw-"));
    cleanupDirs.push(root);
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });

    const fakeAgy = path.join(root, "fake-agy");
    fs.writeFileSync(fakeAgy, fakeAgyScript, { mode: 0o755 });
    const port = await freePort();
    const token = "gw-http-mcp-token";
    const child = spawn(process.execPath, [gatewayScript], {
      env: {
        ...process.env,
        HOME: home,
        NODE_ENV: "test",
        CLAW3D_DATA_DIR: dataDir,
        OPENCLAW_STATE_DIR: path.join(root, "studio"),
        CLAW3D_OFFICE_DATA_DIR: path.join(dataDir, "office-runtime"),
        CLAW3D_OFFICE_CODEX_HOME: path.join(dataDir, "office-runtime/codex"),
        CLAW3D_UPLOAD_DIR: path.join(root, "uploads"),
        CLAW3D_OFFICE_RUNTIME: "antigravity",
        CLAW3D_OFFICE_AGY_BIN: fakeAgy,
        CLAW3D_GATEWAY_TOKEN: token,
        CODEX_ADAPTER_PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const client = createGatewayClient({ address: `ws://127.0.0.1:${port}`, token, timeoutMs: 8000 });
    const acpLog = path.join(home, "acp.jsonl");
    const readAcp = () => fs.existsSync(acpLog)
      ? fs.readFileSync(acpLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
      : [];

    try {
      await waitFor(async () => {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        return res.ok ? await res.json() : null;
      });

      const created = await client.call("session.create", { name: "MCP Worker", workspace, requestId: "create-mcp-worker" });
      const threadId = created.threadId;

      // Start a turn so session/new runs and activeTurnId is live
      await client.call("session.send", { threadId, message: "hello", requestId: "req-mcp-1" });

      const sessionNew = await waitFor(() =>
        readAcp().find(entry => entry.method === "session/new" && (entry.params?.mcpServers?.length || 0) > 0),
      );
      expect(sessionNew.params.mcpServers).toHaveLength(1);
      const mcpConfig = sessionNew.params.mcpServers[0];
      expect(mcpConfig.type).toBe("http");
      expect(mcpConfig.name).toBe("office_tasks");
      expect(mcpConfig.url).toBe(`http://127.0.0.1:${port}/mcp`);
      expect(mcpConfig.command).toBeUndefined();
      expect(mcpConfig.headers).toEqual([{ name: "Authorization", value: expect.stringMatching(/^Bearer \S+$/) }]);

      const authHeader = mcpConfig.headers[0].value as string;
      const mcpPost = (body: unknown, auth = authHeader) => fetch(mcpConfig.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(auth ? { Authorization: auth } : {}),
        },
        body: JSON.stringify(body),
      });

      // 1. Stale/invalid token immediately gets HTTP 401
      const staleRes = await mcpPost({ jsonrpc: "2.0", id: 1, method: "initialize" }, "Bearer stale-invalid-token");
      expect(staleRes.status).toBe(401);

      // 2. OAuth protected resource probes get 404 (not Gateway health JSON)
      const wellKnown = await fetch(`http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp`);
      expect(wellKnown.status).toBe(404);

      // 3. Valid MCP lifecycle: initialize -> notifications/initialized -> tools/list -> tools/call
      const initRes = await mcpPost({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25" } });
      expect(initRes.status).toBe(200);
      const initJson = await initRes.json();
      expect(initJson.result.serverInfo).toEqual({ name: "office_tasks", version: "1" });

      const notifRes = await mcpPost({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
      expect(notifRes.status).toBe(202);

      const listRes = await mcpPost({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
      expect(listRes.status).toBe(200);
      const listJson = await listRes.json();
      // First employee in a new department is initialized as Head (29 tools: UI-only refresh/restore omitted, leadership kept)
      expect(listJson.result.tools).toHaveLength(29);
      expect(listJson.result.tools.some((t: { name: string }) => t.name === "todo_list")).toBe(true);
      expect(listJson.result.tools.some((t: { name: string }) => t.name === "todo_create")).toBe(true);
      expect(listJson.result.tools.some((t: { name: string }) => t.name === "org_rename")).toBe(true);
      expect(listJson.result.tools.some((t: { name: string }) => t.name === "org_set_title")).toBe(true);
      expect(listJson.result.tools.some((t: { name: string }) => t.name === "todo_rename")).toBe(false);
      expect(listJson.result.tools.some((t: { name: string }) => t.name === "session_refresh")).toBe(false);
      expect(listJson.result.tools.some((t: { name: string }) => t.name === "session_refresh_status")).toBe(false);
      expect(listJson.result.tools.some((t: { name: string }) => t.name === "session_refresh_checkpoint")).toBe(false);
      expect(listJson.result.tools.some((t: { name: string }) => t.name === "session_refresh_from")).toBe(false);
      expect(listJson.result.tools.some((t: { name: string }) => t.name === "todo_restore")).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(listJson.result), "utf8")).toBeLessThanOrEqual(18_000);

      // 4. In-process tools/call works while turn is active
      for (const name of ["agent_state_get", "agent_state_save"]) {
        const staleTool = await mcpPost({
          jsonrpc: "2.0", id: 40, method: "tools/call", params: { name, arguments: { actorId: threadId } },
        });
        expect((await staleTool.json()).error).toMatchObject({ code: -32601, message: "Unknown Office task tool" });
      }
      const todoListRes = await mcpPost({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "todo_list", arguments: {} },
      });
      expect(todoListRes.status).toBe(200);
      const todoListJson = await todoListRes.json();
      expect(todoListJson.result.isError).toBeUndefined();
      expect(Array.isArray(JSON.parse(todoListJson.result.content[0].text).todos)).toBe(true);

      const renameRes = await mcpPost({
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: { name: "org_rename", arguments: { actorId: threadId, agentId: threadId, name: "Renamed Head", requestId: "http-rename-1" } },
      });
      expect(renameRes.status).toBe(200);
      const renameJson = await renameRes.json();
      expect(renameJson.result.isError).toBeUndefined();
      expect(JSON.parse(renameJson.result.content[0].text)).toEqual({ agentId: threadId, name: "Renamed Head" });
      const renamedSnapshot = await client.call("office.snapshot", {}) as { agents: Array<{ id: string; name: string }> };
      expect(renamedSnapshot.agents.find(agent => agent.id === threadId)?.name).toBe("Renamed Head");

      const taskCall = async (name: string, args: Record<string, unknown>) => {
        const res = await mcpPost({ jsonrpc: "2.0", id: 46, method: "tools/call", params: { name, arguments: args } });
        const { result } = await res.json();
        expect(result.isError).toBeUndefined();
        return JSON.parse(result.content[0].text).todo;
      };
      const own = await taskCall("todo_create", { actorId: threadId, title: "Self-owned work", startFirst: true,
        requestId: "own-first", phases: [{ title: "Verify" }] });
      const phaseId = own.phases[0].id;
      // Both in-process HTTP and the Codex WebSocket transport preserve the
      // same rejection, without calling todo.get or retrying the mutation.
      const conflict = async (name: string, args: Record<string, unknown>) => {
        const params = { name, arguments: { ...args, actorId: threadId, revision: 0 } };
        const response = await mcpPost({ jsonrpc: "2.0", id: 47, method: "tools/call", params });
        const httpError = (await response.json()).result;
        const call = vi.fn((method: string, input: object) => client.call(method, input));
        const wsError = await handle({ method: "tools/call", params }, { call, verify: null });
        expect(call).toHaveBeenCalledTimes(1);
        expect(wsError).toEqual(httpError);
        expect(wsError.isError).toBe(true);
        const detail = JSON.parse(wsError.content[0].text);
        expect(detail).toMatchObject({ code: "TODO_REVISION_CONFLICT", attempt: "rejected_before_write" });
        return detail.current;
      };
      expect(await conflict("todo_start", { id: own.id, phaseId })).toMatchObject({
        id: own.id, revision: own.revision, phaseId, phaseStatus: "running", timing: true,
      });
      const short = await taskCall("todo_get", { id: own.id, phaseId, brief: true });
      expect(short).toMatchObject({ revision: own.revision, brief: true, phases: [{ timing: true, status: "running" }] });
      const live = await client.call("todo.get", { id: own.id });
      expect(live.todo.phases[0].activity.turnId).toBeTruthy();
      const finished = await taskCall("todo_complete", { actorId: threadId, id: own.id, phaseId,
        revision: short.revision, notes: "Result verified" });
      expect(finished.status).toBe("done");
      expect((await client.call("todo.get", { id: own.id })).todo.phases[0].notes).toBe("Result verified");

      const peer = await client.call("session.create", { name: "Idle peer", workspace, requestId: "idle-peer" });
      const assigned = (await client.call("todo.create", {
        title: "Direct assignment", actorId: peer.threadId, requestId: "direct-assignment", executionMode: "phases",
        phases: [{ title: "Private notes", assigneeId: threadId, acceptanceManagerId: peer.threadId }],
      })).todo;
      const report = { id: assigned.id, phaseId: assigned.phases[0].id, requestId: "stale-report", report: "test" };
      expect(await conflict("todo_submit", report)).toMatchObject({
        id: assigned.id, phaseId: report.phaseId, revision: assigned.revision, acceptanceManagerId: peer.threadId,
      });
      const outside = await mcpPost({ jsonrpc: "2.0", id: 48, method: "tools/call",
        params: { name: "todo_start", arguments: { ...report, actorId: peer.threadId, revision: 0 } } });
      const rejected = (await outside.json()).result;
      expect(rejected.isError).toBe(true);
      expect(rejected.content[0].text).toMatch(/outside the active Office tool scope/);
      expect(rejected.content[0].text).toContain(`actorId mismatch: got "${peer.threadId}", expected "${threadId}"`);
      expect(rejected.content[0].text).not.toContain(report.phaseId);

      // Omitting actorId on per-session HTTP /mcp auto-injects authenticated actorId
      const omittedActorOrg = await mcpPost({
        jsonrpc: "2.0",
        id: 481,
        method: "tools/call",
        params: { name: "org_get", arguments: {} },
      });
      const omittedActorOrgJson = await omittedActorOrg.json();
      expect(omittedActorOrgJson.result.isError).toBeUndefined();
      expect(JSON.parse(omittedActorOrgJson.result.content[0].text).agentId).toBe(threadId);

      // Mismatched actorId on session_send preserves actorError code + mismatch diagnostic
      const sendSpoof = await mcpPost({
        jsonrpc: "2.0",
        id: 482,
        method: "tools/call",
        params: { name: "session_send", arguments: { actorId: peer.threadId, threadId: peer.threadId, message: "spoof", requestId: "spoof-send-1" } },
      });
      const sendSpoofJson = await sendSpoof.json();
      expect(sendSpoofJson.result.isError).toBe(true);
      expect(sendSpoofJson.result.content[0].text).toMatch(/outside the active Office tool scope/);
      expect(sendSpoofJson.result.content[0].text).toContain(`actorId mismatch: got "${peer.threadId}", expected "${threadId}"`);
      expect(sendSpoofJson.result.content[0].text).toContain("OFFICE_ADDRESS_INVALID_ACTOR");

      // WS officeTaskCredential enforces same scope diagnostics (unsupported method + mismatch)
      const wsActorClient = createGatewayClient({ address: `ws://127.0.0.1:${port}`, token: authHeader.replace(/^Bearer\s+/, ""), timeoutMs: 8000 });
      try {
        await expect(wsActorClient.call("office.snapshot", {})).rejects.toThrow(
          /outside the active Office tool scope \(unsupported tool method\)/,
        );
        await expect(wsActorClient.call("todo.organization", { actorId: peer.threadId })).rejects.toThrow(
          new RegExp(`outside the active Office tool scope \\(actorId mismatch: got "${peer.threadId}", expected "${threadId}"\\)`),
        );
      } finally {
        wsActorClient.close();
      }
      const receipts = () => client.call("session.delivery", { actorId: threadId });
      const beforeInvalid = await receipts();
      for (const name of ["session_progress", "session_send"]) {
        const invalid = await mcpPost({ jsonrpc: "2.0", id: 49, method: "tools/call",
          params: { name, arguments: { actorId: threadId, threadId: assigned.id,
            ...(name === "session_send" ? { message: "invalid address", requestId: "invalid-address" } : {}) } } });
        expect((await invalid.json()).result).toMatchObject({ isError: true,
          content: [{ text: expect.stringMatching(/Office session is missing or archived.*OFFICE_ADDRESS_IS_TASK/) }] });
      }
      expect(await receipts()).toEqual(beforeInvalid);
      const callsBeforeRead = readAcp().length;
      const progress = await mcpPost({ jsonrpc: "2.0", id: 45, method: "tools/call",
        params: { name: "session_progress", arguments: { actorId: threadId, threadId: peer.threadId } } });
      const progressJson = await progress.json();
      expect(JSON.parse(progressJson.result.content[0].text)).toMatchObject({ threadId: peer.threadId, updates: [] });
      expect(readAcp().slice(callsBeforeRead).filter(f => ["session/new", "session/prompt"].includes(f.method))).toEqual([]);

      // 5. library_access succeeds via in-process { localAgent: true } context
      const libRes = await mcpPost({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "library_access", arguments: { actorId: threadId, scope: "company", action: "list" } },
      });
      expect(libRes.status).toBe(200);
      const libJson = await libRes.json();
      expect(libJson.result.isError).toBeUndefined();
      expect(JSON.parse(libJson.result.content[0].text).method).toBe("GET");

      // 6. Actor spoofing is rejected by active Office tool scope enforcement (both canonical and legacy aliases)
      const spoofRes = await mcpPost({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "org_get", arguments: { actorId: "some-other-agent" } },
      });
      expect(spoofRes.status).toBe(200);
      const spoofJson = await spoofRes.json();
      expect(spoofJson.result.isError).toBe(true);
      expect(spoofJson.result.content[0].text).toMatch(/outside the active Office tool scope/);
      expect(spoofJson.result.content[0].text).toContain(`actorId mismatch: got "some-other-agent", expected "${threadId}"`);

      // 7. Finish the active turn -> subsequent tool calls must be rejected (no activeTurnId)
      const acpPid = Number(fs.readFileSync(path.join(home, "acp.pid"), "utf8").trim());
      process.kill(acpPid, "SIGUSR1");
      await waitFor(async () => {
        const snap = await client.call("session.attach", { threadId });
        return !snap.activeTurnId ? snap : null;
      });

      const idleCallRes = await mcpPost({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "todo_list", arguments: {} },
      });
      expect(idleCallRes.status).toBe(200);
      const idleCallJson = await idleCallRes.json();
      expect(idleCallJson.result.isError).toBe(true);
      expect(idleCallJson.result.content[0].text).toMatch(/outside the active Office tool scope \(no active turn for this session\)/);

      // 8. Stop session -> subsequent tool calls report (session is stopped)
      await client.call("session.stop", { threadId });
      const stoppedCallRes = await mcpPost({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "todo_list", arguments: {} },
      });
      expect(stoppedCallRes.status).toBe(200);
      const stoppedCallJson = await stoppedCallRes.json();
      expect(stoppedCallJson.result.isError).toBe(true);
      expect(stoppedCallJson.result.content[0].text).toMatch(/outside the active Office tool scope \(session is stopped\)/);
    } finally {
      client.close();
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
  }, 15000);

  it("omits actorId from required in /mcp tools/list, auto-injects when absent, preserves explicit mismatch, and keeps stdio required", async () => {
    const dispatch = vi.fn(async (actor: string, _cred: string, method: string, params: Record<string, unknown>) => {
      if (params.actorId !== undefined && params.actorId !== actor) {
        throw new Error(`This request is outside the active Office tool scope (actorId mismatch: got "${params.actorId}", expected "${actor}")`);
      }
      if (method === "schedule.list") return { tasks: [] };
      return { ok: true, method, params };
    });
    const handler = createOfficeMcpHttpHandler({
      resolveActor: (tok: string) => (tok === "tok-1" ? "actor-1" : null),
      dispatch,
    });

    // tools/list on /mcp removes actorId from required while keeping it in properties
    const listRes = await invokeMockHandler(handler, {
      headers: { authorization: "Bearer tok-1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(listRes.status).toBe(200);
    const httpTools = JSON.parse(listRes.body).result.tools as Array<{
      name: string;
      inputSchema: { properties?: Record<string, unknown>; required?: string[] };
    }>;
    const httpSubmit = httpTools.find(t => t.name === "todo_submit");
    const httpOrg = httpTools.find(t => t.name === "org_get");
    expect(httpSubmit?.inputSchema.properties?.actorId).toBeDefined();
    expect(httpSubmit?.inputSchema.required).not.toContain("actorId");
    expect(httpOrg?.inputSchema.properties?.actorId).toBeDefined();
    expect(httpOrg?.inputSchema.required).not.toContain("actorId");

    // Standalone stdio office-todo-mcp.js keeps actorId required (unmutated)
    const stdioSubmit = (standaloneTools as Array<{ name: string; inputSchema: { required?: string[] } }>)
      .find(t => t.name === "todo_submit");
    expect(stdioSubmit?.inputSchema.required).toContain("actorId");

    // tools/call with omitted actorId auto-injects authenticated actor before validation/dispatch
    const scheduleRes = await invokeMockHandler(handler, {
      headers: { authorization: "Bearer tok-1" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "schedule_list", arguments: {} },
      }),
    });
    expect(JSON.parse(scheduleRes.body).result.isError).toBeUndefined();
    expect(dispatch).toHaveBeenCalledWith("actor-1", "tok-1", "schedule.list", {
      actorId: "actor-1",
      threadId: "actor-1",
    });

    // tools/call on a tool that does not accept actorId (todo_list) does not inject actorId
    dispatch.mockClear();
    const listCallRes = await invokeMockHandler(handler, {
      headers: { authorization: "Bearer tok-1" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "todo_list", arguments: {} },
      }),
    });
    expect(JSON.parse(listCallRes.body).result.isError).toBeUndefined();
    expect(dispatch).toHaveBeenCalledWith("actor-1", "tok-1", "todo.list", {});

    // tools/call with explicit mismatched actorId is NOT overwritten and rejects with mismatch
    const spoofRes = await invokeMockHandler(handler, {
      headers: { authorization: "Bearer tok-1" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "org_get", arguments: { actorId: "actor-2" } },
      }),
    });
    const spoofResult = JSON.parse(spoofRes.body).result;
    expect(spoofResult.isError).toBe(true);
    expect(spoofResult.content[0].text).toContain('actorId mismatch: got "actor-2", expected "actor-1"');
  });

  it("derives deterministic per-session MCP credentials stable across gateway restarts while preserving isolation and close revocation", async () => {
    const credA1 = deriveSessionMcpCredential("gateway-secret-1", "session-a");
    const credA2 = deriveSessionMcpCredential("gateway-secret-1", "session-a");
    const credB = deriveSessionMcpCredential("gateway-secret-1", "session-b");
    const credOtherToken = deriveSessionMcpCredential("gateway-secret-2", "session-a");
    expect(credA1).toBe(credA2);
    expect(credA1).not.toBe(credB);
    expect(credA1).not.toBe(credOtherToken);
    expect(credA1).not.toContain("gateway-secret-1");

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-mcp-http-restart-"));
    cleanupDirs.push(root);
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });

    const fakeAgy = path.join(root, "fake-agy");
    fs.writeFileSync(fakeAgy, fakeAgyScript, { mode: 0o755 });
    const port = await freePort();
    const token = "gw-stable-mcp-token";
    const acpLog = path.join(home, "acp.jsonl");
    const readAcp = () => fs.existsSync(acpLog)
      ? fs.readFileSync(acpLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
      : [];

    const spawnGateway = () => spawn(process.execPath, [gatewayScript], {
      env: {
        ...process.env,
        HOME: home,
        NODE_ENV: "test",
        CLAW3D_DATA_DIR: dataDir,
        OPENCLAW_STATE_DIR: path.join(root, "studio"),
        CLAW3D_OFFICE_DATA_DIR: path.join(dataDir, "office-runtime"),
        CLAW3D_OFFICE_CODEX_HOME: path.join(dataDir, "office-runtime/codex"),
        CLAW3D_UPLOAD_DIR: path.join(root, "uploads"),
        CLAW3D_OFFICE_RUNTIME: "antigravity",
        CLAW3D_OFFICE_AGY_BIN: fakeAgy,
        CLAW3D_GATEWAY_TOKEN: token,
        CODEX_ADAPTER_PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let threadId = "";
    let firstMcpServer: Record<string, unknown> | null = null;

    // First gateway boot
    let child = spawnGateway();
    let client = createGatewayClient({ address: `ws://127.0.0.1:${port}`, token, timeoutMs: 8000 });
    try {
      await waitFor(async () => {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        return res.ok ? await res.json() : null;
      });
      const created = await client.call("session.create", { name: "Stable Worker", workspace, requestId: "stable-worker" });
      threadId = created.threadId;
      await client.call("session.send", { threadId, message: "hello", requestId: "req-stable-1" });
      const sessionNew = await waitFor(() =>
        readAcp().find(entry => entry.method === "session/new" && (entry.params?.mcpServers?.length || 0) > 0),
      );
      firstMcpServer = sessionNew.params.mcpServers[0];
      expect(firstMcpServer).toEqual({
        type: "http",
        name: "office_tasks",
        url: `http://127.0.0.1:${port}/mcp`,
        headers: [{ name: "Authorization", value: `Bearer ${deriveSessionMcpCredential(token, threadId)}` }],
      });
      const acpPid = Number(fs.readFileSync(path.join(home, "acp.pid"), "utf8").trim());
      process.kill(acpPid, "SIGUSR1");
      await waitFor(async () => {
        const snap = await client.call("session.attach", { threadId });
        return !snap.activeTurnId ? snap : null;
      });
    } finally {
      client.close();
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }

    // Second gateway boot with the same token & port
    const callsBeforeRestart = readAcp().length;
    child = spawnGateway();
    client = createGatewayClient({ address: `ws://127.0.0.1:${port}`, token, timeoutMs: 8000 });
    try {
      await waitFor(async () => {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        return res.ok ? await res.json() : null;
      });
      await client.call("session.send", { threadId, message: "after restart", requestId: "req-stable-2" });
      const sessionResume = await waitFor(() =>
        readAcp().slice(callsBeforeRestart).find(entry => ["session/resume", "session/new"].includes(entry.method) && (entry.params?.mcpServers?.length || 0) > 0),
      );
      expect(sessionResume.params.mcpServers[0]).toEqual(firstMcpServer);

      // Finish turn and archive session -> credential must be revoked with 401
      const acpPid = Number(fs.readFileSync(path.join(home, "acp.pid"), "utf8").trim());
      process.kill(acpPid, "SIGUSR1");
      await waitFor(async () => {
        const snap = await client.call("session.attach", { threadId });
        return !snap.activeTurnId ? snap : null;
      });
      await client.call("session.archive", { threadId, requestId: "archive-stable-worker" });
      const revoked = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${deriveSessionMcpCredential(token, threadId)}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      });
      expect(revoked.status).toBe(401);
    } finally {
      client.close();
      child.kill("SIGTERM");
      await new Promise(resolve => child.once("close", resolve));
    }
  }, 20000);
});
