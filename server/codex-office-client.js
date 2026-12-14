"use strict";
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const { supportedNativeRetryVersion } = require("./codex-native-retry");
const { runtimeIdentity } = require("./codex-backend-state");
const { SCOPE_LOG_FILTER, nativeScopeLogReader } = require("./codex-scope-metadata");
const { MEMORY_OVERRIDE, officeThreadParams, hasRecordedSummary } = require("./codex-office-memory");
const { prepareOfficeProfile, sourceHome } = require("./codex-office-profile");

function canonical(value) {
  const absolute = path.resolve(value);
  if (fs.existsSync(absolute)) return fs.realpathSync(absolute);
  return path.join(canonical(path.dirname(absolute)), path.basename(absolute));
}
function officeEnvironment(home, environment = process.env) {
  const resolved = canonical(home), native = canonical(path.join(os.homedir(), ".codex"));
  if (resolved === path.parse(resolved).root) throw new Error("Office cannot use the filesystem root as its data directory");
  const inherited = environment.CODEX_HOME ? canonical(environment.CODEX_HOME) : native;
  for (const root of new Set([native, inherited, canonical(sourceHome(environment))])) {
    if (resolved === root || resolved.startsWith(root + path.sep) || root.startsWith(resolved + path.sep))
      throw new Error("Office requires a separate Codex data directory outside the native App home");
  }
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  // Optional voice/suggestion API credentials belong to the Office service;
  // they must not silently switch Codex away from its own account login.
  const env = Object.fromEntries(Object.entries(environment).filter(([key]) => !key.startsWith("CODEX_") && !key.startsWith("BROWSER_USE_") && !["CLAW3D_CODEX_CONTROL_SOCKET", "NODE_REPL_TRUSTED_BROWSER_CLIENT_SHA256S", "OPENAI_API_KEY", "OPENAI_ADMIN_KEY"].includes(key)));
  return { home: resolved, env: { ...env, CODEX_HOME: resolved, CODEX_SQLITE_HOME: resolved } };
}

// One Office-owned child, with public stdio RPC and no App attachment or daemon.
class CodexOfficeClient {
  constructor({ home, binary, env = process.env, configOverrides = [], additionalInstructions = "", skillRoots = [], onFrame = () => {}, onScopeMetadata = () => {}, onNativeRetry, onScopeGap = () => {} }) {
    const isolated = officeEnvironment(home, env);
    this.scopeGeneration = randomUUID();
    this.home = isolated.home; this.ready = false; this.pending = new Map(); this.serial = 0;
    this.recordedSummaries = new Map();
    this.profile = prepareOfficeProfile(this.home, env, additionalInstructions);
    const devOverride = this.profile.overrides.find(value => value.startsWith("developer_instructions="));
    let mergedDev = "";
    if (devOverride) {
      try { mergedDev = JSON.parse(devOverride.slice("developer_instructions=".length)); } catch { mergedDev = ""; }
    }
    const instructionsSuffix = additionalInstructions ? `\n${additionalInstructions}` : "";
    this.userDeveloperInstructions = !additionalInstructions
      ? mergedDev
      : mergedDev === additionalInstructions
        ? ""
        : mergedDev.endsWith(instructionsSuffix)
          ? mergedDev.slice(0, -instructionsSuffix.length)
          : "";
    this.skillRoots = [...new Set([...this.profile.skillRoots, ...skillRoots])];
    const command = binary || env.CLAW3D_CODEX_BIN;
    this.command = command; this.identity = null; this.executionEnvironment = isolated.env;
    const launcher = command ? [] : [require.resolve("@openai/codex/bin/codex.js")];
    // Tool-scope INFO remains opt-in; an explicit retry observer needs WARN only.
    // Change only the Office child environment, never the parent or native policy.
    const scopeLogs = env.CLAW3D_CODEX_SCOPE_LOGS === "1";
    const jsonLogs = scopeLogs || typeof onNativeRetry === "function";
    if (jsonLogs) { isolated.env.RUST_LOG = scopeLogs ? SCOPE_LOG_FILTER : "warn"; isolated.env.LOG_FORMAT = "json"; }
    this.child = spawn(command || process.execPath, [...launcher, ...this.profile.overrides, ...configOverrides.flatMap(value => ["-c", value]),
      "-c", MEMORY_OVERRIDE, "-c", `sqlite_home=${JSON.stringify(this.home)}`, "-c", 'cli_auth_credentials_store="file"', "app-server", "--listen", "stdio://"], {
      cwd: this.home, env: isolated.env, stdio: ["pipe", "pipe", jsonLogs ? "pipe" : "inherit"],
    });
    if (jsonLogs) {
      const reader = nativeScopeLogReader({ generation: this.scopeGeneration, onMetadata: onScopeMetadata, onGap: onScopeGap, onRetry: value => { if (this.ready && supportedNativeRetryVersion(this.identity?.version)) onNativeRetry?.(value); }, writeError: text => {
        if (process.stderr.writableLength + Buffer.byteLength(text) <= 65536) process.stderr.write(text);
        else onScopeGap("scopeErrorRelayBackpressure");
      } });
      this.child.stderr.on("data", chunk => reader.feed(chunk));
      this.child.stderr.on("end", () => reader.end());
      this.child.stderr.on("error", () => onScopeGap("scopeStderrFailure"));
    }
    this.exited = new Promise(resolve => { this.resolveExit = resolve; });
    this.child.on("error", error => { this.fail(error); this.resolveExit(); });
    this.child.on("exit", () => { this.fail(new Error("Office Codex process exited; pending operations were not retried")); this.resolveExit(); if (!this.stopping) onFrame({ method: "connection/closed" }); });
    this.child.stdin.on("error", error => this.fail(error));
    readline.createInterface({ input: this.child.stdout }).on("line", line => {
      let frame; try { frame = JSON.parse(line); } catch { return; }
      if (frame.method) return onFrame(frame);
      const request = this.pending.get(frame.id); if (!request) return;
      clearTimeout(request.timer); this.pending.delete(frame.id);
      if (frame.error) request.reject(Object.assign(new Error(frame.error.message), { code: frame.error.code })); else request.resolve(frame.result);
    });
  }
  fail(error) { this.ready = false; for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); } this.pending.clear(); }
  async initialize() {
    const result = await this.call("initialize", { clientInfo: { name: "the_office", title: "The Office", version: "1" }, capabilities: { experimentalApi: true } });
    this.child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
    if (this.skillRoots.length) await this.call("skills/extraRoots/set", { extraRoots: this.skillRoots });
    try { this.identity = await runtimeIdentity(this.command, {env:this.executionEnvironment,cwd:this.home}); }
    catch { this.identity = { version:null, source:"unverified-runtime", startedAt:Date.now() }; }
    if (!this.child.pid || this.child.exitCode !== null || this.child.signalCode !== null || this.child.stdin.destroyed) throw new Error("Office Codex exited while initializing");
    this.ready = true;
    return result;
  }
  call(method, params = {}, timeoutMs = 15000) {
    try { this.reservation?.assertCall(method); } catch (error) { return Promise.reject(error); }
    if (this.stopping || this.child.stdin.destroyed) return Promise.reject(new Error("Office Codex is disconnected"));
    params = officeThreadParams(method, params);
    const response = new Promise((resolve, reject) => {
      const id = ++this.serial;
      const timer = timeoutMs ? setTimeout(() => { this.pending.delete(id); reject(new Error("Codex request timed out; check its outcome before retrying")); }, timeoutMs) : null;
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
    if (!["thread/resume", "thread/fork"].includes(method)) return response;
    return response.then(async result => {
      const thread = result.thread;
      if (thread?.path && !this.recordedSummaries.has(thread.id)) {
        this.recordedSummaries.set(thread.id, await hasRecordedSummary(this.home, thread));
      }
      return result;
    });
  }
  respond(id, result) { if (!this.ready) throw new Error("Office Codex is disconnected"); this.child.stdin.write(JSON.stringify({ id, result }) + "\n"); }
  async close() {
    this.stopping = true; this.ready = false; this.child.stdin.end();
    const terminate = setTimeout(() => this.child.kill("SIGTERM"), 3000);
    const kill = setTimeout(() => this.child.kill("SIGKILL"), 6000);
    await this.exited; clearTimeout(terminate); clearTimeout(kill);
  }
}
module.exports = { CodexOfficeClient, officeEnvironment };
