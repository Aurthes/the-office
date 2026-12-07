// macOS integration. Real Gateway, Studio, Chromium and local PTY. No model turn
// or model API requests. An explicit Chrome path and actual agy are optional args.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import { WebSocket } from "ws";

assert.equal(process.platform, "darwin");
const repo = process.cwd();
const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-mac-terminal-"));
const token = crypto.randomBytes(32).toString("hex");
const access = crypto.randomBytes(32).toString("hex");
const agy = process.env.CLAW3D_OFFICE_AGY_BIN || path.join(os.homedir(), ".local/bin/agy");
const chrome = process.env.OFFICE_CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const actualCodex = path.join(repo, "node_modules/.bin/codex");
const cleanup = [];
const checks = [];

async function waitFor(label, condition, budget = 5000) {
  const end = Date.now() + budget;
  while (Date.now() < end) {
    const value = await condition();
    if (value) return value;
    await pause(25);
  }
  throw Error(label);
}
const report = (mode, detail) => { checks.push(detail); console.log(JSON.stringify({ mode, ...detail })); };
async function port() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const result = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return result;
}
function processIn(script, args, env, label) {
  const child = spawn(process.execPath, [script, ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  let diagnostic = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => { diagnostic = (diagnostic + bytes).slice(-15000); });
  const exited = once(child, "exit");
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    const fallback = setTimeout(() => child.kill("SIGKILL"), 2500);
    try { await exited; } finally { clearTimeout(fallback); }
  };
  cleanup.push(stop);
  return { child, stop, diagnostic: () => label + ":\n" + diagnostic };
}
function tracer(filename, real, methods, scopedCredential) {
  fs.writeFileSync(filename, `#!/usr/bin/env node
const fs = require("node:fs"), { spawn } = require("node:child_process"), { createInterface } = require("node:readline");
if (${JSON.stringify(Boolean(scopedCredential))}) {
  if (process.env.CLAW3D_GATEWAY_TOKEN || process.env.STUDIO_ACCESS_TOKEN || process.env.CLAW3D_PROXY_TOKEN) process.exit(91);
  fs.writeFileSync(${JSON.stringify(scopedCredential || "")}, process.env.OFFICE_TASK_GATEWAY_TOKEN, {mode:0o600});
}
const live = spawn(${JSON.stringify(real)}, process.argv.slice(2), {stdio:["pipe","inherit","inherit"]});
live.on("error", error => { console.error(error.message); process.exit(1); });
live.on("exit", code => process.exit(code ?? 1));
for (const signal of ["SIGTERM","SIGINT"]) process.on(signal, () => live.kill(signal));
const lines = createInterface({input:process.stdin});
lines.on("line", line => {
  try { const { method } = JSON.parse(line); if (method) fs.appendFileSync(${JSON.stringify(methods)}, method + "\\n"); } catch {}
  live.stdin.write(line + "\\n");
});
lines.on("close", () => live.stdin.end());
`, { mode: 0o700 });
}
async function connect(address, authentication, options) {
  const ws = new WebSocket(address, options);
  const pending = new Map();
  let serial = 0;
  ws.on("error", () => {});
  ws.on("message", bytes => {
    const frame = JSON.parse(String(bytes));
    if (frame.type === "res") pending.get(frame.id)?.(frame);
  });
  cleanup.push(async () => { ws.terminate(); });
  await once(ws, "open");
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = String(++serial);
    const deadline = setTimeout(() => { pending.delete(id); reject(Error(method + " timed out")); }, 5000);
    pending.set(id, response => {
      clearTimeout(deadline); pending.delete(id);
      if (response.ok) resolve(response.payload);
      else reject(Error(response.error?.message || String(response.error)));
    });
    ws.send(JSON.stringify({ type: "req", id, method, params }));
  });
  await call("connect", { minProtocol: 3, maxProtocol: 3, client: { id: "webchat", version: "1", platform: "macOS", mode: "webchat" }, auth: authentication });
  return { ws, call };
}
const terminalName = "Terminal verification";
const stamp = crypto.randomBytes(5).toString("hex");
const sendCmd = async (page, command) => {
  const input = page.getByLabel("Terminal input");
  await input.focus();
  await input.evaluate((element, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, command);
  await input.press("Enter");
};
async function browserTerminal(context, base) {
  const page = await context.newPage(), requests = [], responses = new Map();
  page.on("pageerror", error => console.error("Browser page error:", error.message));
  page.on("requestfailed", request => console.error("Browser request failed:", new URL(request.url()).pathname, request.failure()?.errorText));
  page.on("response", response => { if (response.status() >= 400) console.error("Browser HTTP:", response.status(), new URL(response.url()).pathname); });
  page.on("websocket", ws => {
    ws.on("framesent", ({ payload }) => {
      try { requests.push(JSON.parse(String(payload))); } catch {}
    });
    ws.on("framereceived", ({ payload }) => {
      try { const frame = JSON.parse(String(payload)); if (frame.type === "res") responses.set(frame.id, frame); } catch {}
    });
  });
  await page.goto(base + "/office", { waitUntil: "domcontentloaded", timeout: 90000 });
  const open = page.getByRole("button", { name: "Open session: " + terminalName, exact: true });
  const explore = page.getByRole("button", { name: "Explore first", exact: true });
  const chat = page.getByRole("button", { name: "CHAT", exact: true });
  const connectButton = page.getByRole("button", { name: "Connect", exact: true });
  try {
    await Promise.any([open, explore, chat, connectButton].map(button => button.waitFor({ timeout: 50000 })));
    if (await connectButton.isVisible()) await connectButton.click();
    if (await explore.isVisible()) await explore.click();
    if (!await open.isVisible() && await chat.isVisible()) await chat.click();
    await open.click({ timeout: 35000 });
    await page.getByRole("button", { name: "Workspace", exact: true }).click();
    await page.getByRole("menuitem", { name: "Terminal", exact: true }).click();
    await page.getByLabel("Terminal input").waitFor({ state: "attached" });
    return { page, requests, responses };
  } catch (error) {
    console.error("Browser visible text:", (await page.locator("body").innerText()).slice(-3800));
    throw error;
  }
}
const gatewayPort = await port(), studioPort = await port();
const gatewayUrl = `ws://127.0.0.1:${gatewayPort}`;
const studioUrl = `http://127.0.0.1:${studioPort}`;
const studioData = path.join(root, "studio"); fs.mkdirSync(path.join(studioData, "claw3d"), { recursive: true });
fs.writeFileSync(path.join(studioData, "claw3d/settings.json"), JSON.stringify({ version: 1, gateway: { url: gatewayUrl, token, adapterType: "openclaw", lastKnownGood: { url: gatewayUrl, token, adapterType: "openclaw" } } }), { mode: 0o600 });
const fixtureEnvironment = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => ["PATH", "USER", "LOGNAME", "TMPDIR", "LANG"].includes(name) || name.startsWith("LC_"))),
  HOME: root, HOST: "127.0.0.1", NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
  CLAW3D_GATEWAY_TOKEN: token, CLAW3D_GATEWAY_URL: gatewayUrl,
  CLAW3D_CODEX_GATEWAY: "1", CLAW3D_OFFICE_DESKTOP: "1", NEXT_PUBLIC_CLAW3D_SESSION_VIEW: "1", NEXT_PUBLIC_CLAW3D_WEB_ACCESS: "0",
  CLAW3D_PROXY_TOKEN: "", CLAW3D_PUBLIC_ORIGINS: "", STUDIO_ACCESS_TOKEN: access, UPSTREAM_ALLOWLIST: "127.0.0.1",
  CLAW3D_DATA_DIR: root, OPENCLAW_STATE_DIR: studioData, PORT: String(studioPort),
  CLAW3D_CODEX_CONFIG_HOME: path.join(root, "foreign"), CODEX_HOME: path.join(root, "foreign"),
  CODEX_ADAPTER_PORT: String(gatewayPort), OPENAI_API_KEY: "", CODEX_API_KEY: "",
};
const studio = processIn("server/index.js", [], fixtureEnvironment, "Studio");
let gateway, browser;
try {
  browser = await chromium.launch({ executablePath: chrome, headless: true });
  cleanup.push(() => browser.close());
  // Ignore 401 on this readiness request. The actual browser uses the cookie.
  await waitFor("Studio did not start", () => fetch(studioUrl).then(() => true, () => false), 60000);
  for (const mode of ["antigravity", "codex"]) {
    const data = path.join(root, mode), codexHome = path.join(data, "codex");
    const methods = path.join(data, "methods"), credential = path.join(data, "credential"), binary = path.join(data, "runtime");
    fs.mkdirSync(codexHome, { recursive: true });
    if (mode === "codex") {
      tracer(binary, actualCodex, methods, credential);
      fs.writeFileSync(path.join(codexHome, "config.toml"), 'model_provider = "office_check"\n[model_providers.office_check]\nname = "No model calls"\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n');
    } else tracer(binary, agy, methods);
    gateway = processIn("server/codex-office-gateway.js", [], {
      ...fixtureEnvironment, CLAW3D_OFFICE_RUNTIME: mode, CLAW3D_OFFICE_DATA_DIR: data, CLAW3D_OFFICE_CODEX_HOME: codexHome,
      CLAW3D_CODEX_BIN: mode === "codex" ? binary : path.join(data, "no-codex"),
      CLAW3D_OFFICE_AGY_BIN: mode === "antigravity" ? binary : "",
    }, mode);
    const health = await waitFor("Gateway did not start", async () => {
      const response = await fetch(gatewayUrl.replace("ws:", "http:")).catch(() => null);
      if (response?.ok) return response.json();
    }, 15000);
    assert.deepEqual(health.runtimeProviders.map(provider => provider.id), [mode]);
    if (mode === "antigravity") assert.equal(health.backendVersion, null);
    const operator = await connect(gatewayUrl, { token });
    const session = await operator.call("session.create", { workspace: data, name: terminalName, requestId: "terminal", runtimeProvider: mode });
    const other = await operator.call("session.create", { workspace: data, name: "Other terminal", requestId: "other", runtimeProvider: mode });
    const threadId = session.threadId;
    await assert.rejects(operator.call("session.terminal.subscribe", { threadId }), /authenticated Office browser/);

    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.addCookies([{ name: "studio_access", value: access, url: studioUrl }]);
    const viaStudio = await connect(studioUrl.replace("http:", "ws:") + "/api/gateway/ws", {}, {
      origin: studioUrl, headers: { Cookie: "studio_access=" + access },
    });
    assert.equal((await viaStudio.call("session.inspect", { threadId, includeHistory: false })).terminalAvailable, true);
    const subscribe = () => viaStudio.call("session.terminal.subscribe", { threadId });
    const text = snapshot => Buffer.from(snapshot?.dataBase64 || "", "base64").toString();
    const helpers = () => execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).split("\n")
      .map(row => row.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)).filter(row => row && Number(row[2]) === gateway.child.pid && row[3].includes("server-terminal-pty.py"));

    const first = await browserTerminal(context, studioUrl);
    const start = first.page.getByRole("button", { name: "Start terminal", exact: true });
    await expect(start).toBeEnabled();
    assert.equal(await subscribe(), null);
    await assert.rejects(viaStudio.call("session.terminal.start", { threadId }), /Confirm/);
    first.page.once("dialog", dialog => dialog.dismiss());
    await start.click();
    assert.equal(await subscribe(), null);
    first.page.once("dialog", dialog => dialog.accept());
    await start.click();
    await expect(first.page.getByRole("button", { name: "Close terminal", exact: true })).toBeEnabled();
    await sendCmd(first.page, `stty -echo; OFFICE_LOCAL_CANARY=${stamp}; echo "$OFFICE_LOCAL_CANARY" >> .t367-executions; printf "\\nT367_BEGIN:%s:%s\\n" "$$" "$OFFICE_LOCAL_CANARY"`);
    const before = await waitFor("first shell marker", async () => {
      const snapshot = await subscribe();
      const marker = text(snapshot).match(/^T367_BEGIN:(\d+):([a-f0-9]+)/m);
      return marker && { snapshot, pid: marker[1], value: marker[2] };
    });
    assert.equal(before.value, stamp);
    assert.equal(helpers().length, 1);
    const helperPid = helpers()[0][1];
    assert.equal((await viaStudio.call("session.terminal.start", { threadId, confirmLocalShell: true })).handle, before.snapshot.handle);
    const typed = Buffer.from("Unauthorized canary\r").toString("base64");
    await assert.rejects(viaStudio.call("session.terminal.write", { threadId: other.threadId, handle: before.snapshot.handle, dataBase64: typed }), /Subscribe/);
    await viaStudio.call("session.terminal.subscribe", { threadId: other.threadId });
    await assert.rejects(viaStudio.call("session.terminal.write", { threadId: other.threadId, handle: before.snapshot.handle, dataBase64: typed }), /ended/);
    await subscribe();
    await assert.rejects(operator.call("session.terminal.write", { threadId, handle: before.snapshot.handle, dataBase64: typed }), /authenticated Office browser/);
    if (mode === "codex") {
      const tool = await connect(gatewayUrl, { token: fs.readFileSync(credential, "utf8") });
      await tool.call("todo.list");
      await assert.rejects(tool.call("session.terminal.write", { threadId, handle: before.snapshot.handle, dataBase64: typed }), /authenticated Office browser/);
      tool.ws.terminate();
    }
    await sendCmd(first.page, '(sleep 1; printf "\\nT367_OFFLINE:%s\\n" "$OFFICE_LOCAL_CANARY") &');
    assert.equal(first.requests.filter(request => request.method === "session.terminal.start").length, 1);
    await first.page.close();
    await viaStudio.call("session.terminal.unsubscribe", { threadId });
    await pause(1200);
    const reopen = await browserTerminal(context, studioUrl);
    await expect(reopen.page.getByRole("button", { name: "Close terminal", exact: true })).toBeEnabled();
    const after = await subscribe();
    assert.equal(after.handle, before.snapshot.handle);
    assert(text(after).includes("T367_OFFLINE:" + stamp));
    assert(after.offset > before.snapshot.offset);
    assert.deepEqual(helpers().map(row => row[1]), [helperPid]);
    assert.equal(reopen.requests.filter(request => request.method === "session.terminal.start").length, 0);
    const previousResize = await waitFor("initial browser resize", () => reopen.requests.findLast(
      request => request.method === "session.terminal.resize" && reopen.responses.get(request.id)?.ok));
    const beforeResizeCount = reopen.requests.length;
    await reopen.page.setViewportSize({ width: 1100, height: 810 });
    const resize = await waitFor("browser did not resize PTY", () => reopen.requests.slice(beforeResizeCount).findLast(
      request => request.method === "session.terminal.resize" && reopen.responses.get(request.id)?.ok &&
        (request.params.rows !== previousResize.params.rows || request.params.cols !== previousResize.params.cols)));
    assert.equal(resize.params.handle, after.handle);
    const size = `${resize.params.rows} ${resize.params.cols}`;
    await sendCmd(reopen.page, 'printf "\\nT367_END:%s:%s:%s\\n" "$$" "$OFFICE_LOCAL_CANARY" "$(stty size)"');
    const final = await waitFor("second shell marker", async () => {
      const snapshot = await subscribe();
      const marker = text(snapshot).match(/^T367_END:(\d+):([a-f0-9]+):([^\r\n]+)/m);
      return marker && { seen: [marker[1], marker[2], marker[3]], text: text(snapshot) };
    });
    assert.deepEqual(final.seen, [before.pid, stamp, size]);
    const firstMarkerWrites = requests => requests.filter(request => request.method === "session.terminal.write" &&
      Buffer.from(request.params.dataBase64, "base64").toString().includes("T367_BEGIN:"));
    assert.equal(firstMarkerWrites(first.requests).length, 1);
    assert.equal(firstMarkerWrites(reopen.requests).length, 0);
    assert.equal(fs.readFileSync(path.join(data, ".t367-executions"), "utf8"), stamp + "\n");
    await reopen.page.getByRole("button", { name: "Close terminal", exact: true }).click();
    await waitFor("shell did not close", async () => !(await subscribe())?.running && helpers().length === 0);
    if (mode === "codex") {
      await operator.call("session.settings.update", { threadId, settings: { accessMode: ":read-only" } });
      assert.equal((await viaStudio.call("session.inspect", { threadId, includeHistory: false })).terminalAvailable, false);
      await assert.rejects(viaStudio.call("session.terminal.start", { threadId, confirmLocalShell: true }), /unavailable/);
    }
    const trace = fs.readFileSync(methods, "utf8").trim().split("\n");
    for (const method of trace) assert(!/^(?:command\/exec|process\/|turn\/(?:start|steer)|session\/prompt)/.test(method), method);
    report(mode, { realBrowser: true, shellPid: before.pid, helperPid, oneShell: true, sameHandle: true, retainedVariable: true,
      bufferedOutput: true, noReplay: true, resize: size, closed: true, foreignSessionDenied: true,
      plainOperatorDenied: true, ...(mode === "codex" ? { codexToolDenied: true, readOnlyDenied: true } : { codexMissing: true }), nativeMethods: [...new Set(trace)] });
    await context.close();
    operator.ws.terminate(); viaStudio.ws.terminate();
    await gateway.stop();
  }
} catch (error) {
  console.error(error.stack);
  console.error(studio.diagnostic()); if (gateway) console.error(gateway.diagnostic());
  throw error;
} finally {
  for (const stop of cleanup.reverse()) await stop().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
}
