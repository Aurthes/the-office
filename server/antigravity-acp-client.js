"use strict";

const os = require("node:os");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const OFFICE_CLOSED_REQUEST = "Office disconnected before the previous request was confirmed. It was not resent.";

const AUTO_COMPACT_OVERRIDE_ERROR =
  "Auto-compact threshold must be empty, a positive token count (e.g. 200K, 250000, 0.3M), or a percentage from 1% to 100%.";

function normalizeAutoCompactOverride(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new Error(AUTO_COMPACT_OVERRIDE_ERROR);
  if (value.length > 32 || /[\s\x00-\x1f\x7f]/.test(value)) throw new Error(AUTO_COMPACT_OVERRIDE_ERROR);
  const percentMatch = /^(\d+(?:\.\d+)?)%$/.exec(value);
  if (percentMatch) {
    const pct = Number(percentMatch[1]);
    if (!Number.isFinite(pct) || pct < 1 || pct > 100) throw new Error(AUTO_COMPACT_OVERRIDE_ERROR);
    return value;
  }
  const tokenMatch = /^(\d+(?:\.\d+)?)([kKmM])?$/.exec(value);
  if (tokenMatch) {
    const amount = Number(tokenMatch[1]);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error(AUTO_COMPACT_OVERRIDE_ERROR);
    return tokenMatch[2] ? `${tokenMatch[1]}${tokenMatch[2].toUpperCase()}` : tokenMatch[1];
  }
  throw new Error(AUTO_COMPACT_OVERRIDE_ERROR);
}

function normalizeStoredAutoCompactOverride(value) {
  try { return normalizeAutoCompactOverride(value); }
  catch { return null; }
}

// Use agy's normal login store, not Office credentials or ambient API keys.
function antigravityEnvironment(options = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "LANG"].includes(key) || key.startsWith("LC_")));
  const explicit = normalizeAutoCompactOverride(options?.autoCompactOverride);
  if (explicit !== null) {
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE = explicit;
  } else if (typeof process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE === "string" && process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE !== "") {
    const ambient = normalizeStoredAutoCompactOverride(process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE);
    if (ambient !== null) env.AGY_CLI_AUTO_COMPACT_OVERRIDE = ambient;
  }
  return env;
}

const DEFAULT_KILL_GRACE_MS = 5_000;

class AntigravityAcpClient {
  constructor(command, onMessage, onClose, options = {}) {
    this.pending = new Map();
    this.next = 0;
    this.failure = null;
    this.killTimer = null;
    this.killGraceMs = Number.isFinite(options?.killGraceMs) && options.killGraceMs >= 0
      ? options.killGraceMs
      : DEFAULT_KILL_GRACE_MS;
    const env = antigravityEnvironment({ autoCompactOverride: options?.autoCompactOverride });
    const cwd = typeof options?.cwd === "string" && options.cwd ? options.cwd : os.homedir();
    const child = this.child = spawn(command, ["acp", "--dangerously-skip-permissions"], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
    this.exited = new Promise(resolve => {
      child.once("close", (...args) => {
        if (this.killTimer) {
          clearTimeout(this.killTimer);
          this.killTimer = null;
        }
        resolve(...args);
      });
    });
    child.on("error", error => this.disconnect(error));
    child.on("close", () => this.disconnect(new Error("Antigravity runtime disconnected")));
    child.stdin.on("error", error => this.disconnect(error));
    this.lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.lines.on("line", line => {
      let frame;
      try { frame = JSON.parse(line); } catch { return; }
      if (!frame || typeof frame !== "object") return;
      if (frame.method) {
        try { onMessage(frame, this); }
        catch (error) { this.disconnect(error); }
        return;
      }
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      if (frame.error) pending.reject(Object.assign(new Error(String(frame.error.message || "Antigravity request failed").slice(0, 1200)), { code: frame.error.code }));
      else pending.resolve(frame.result || {});
    });
    this.onClose = onClose;
  }
  get pid() {
    return this.child?.pid ?? null;
  }
  disconnect(error) {
    if (this.failure) return;
    this.failure = error;
    for (const { reject } of this.pending.values()) reject(error);
    this.lines.close();
    try { this.child.kill("SIGTERM"); } catch {}
    if (this.killGraceMs > 0 && this.child.exitCode === null && this.child.signalCode === null) {
      this.killTimer = setTimeout(() => {
        this.killTimer = null;
        if (this.child.exitCode === null && this.child.signalCode === null) {
          try { this.child.kill("SIGKILL"); } catch {}
        }
      }, this.killGraceMs);
      this.killTimer.unref?.();
    }
    this.onClose(this);
  }
  write(frame) {
    if (this.failure) throw this.failure;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  }
  call(method, params, timeoutMs = 15_000) {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      let timeout;
      const finish = fn => value => { clearTimeout(timeout); this.pending.delete(id); fn(value); };
      const request = { resolve: finish(resolve), reject: finish(reject) };
      this.pending.set(id, request);
      if (timeoutMs) timeout = setTimeout(() => request.reject(new Error(`Antigravity ${method} timed out`)), timeoutMs);
      try { this.write({ id, method, params }); } catch (error) { request.reject(error); }
    });
  }
  notify(method, params) { this.write({ method, params }); }
  answer(id, result) { this.write({ id, result }); }
  reject(id) { this.write({ id, error: { code: -32601, message: "Not supported by Office" } }); }
  async close() { this.disconnect(new Error(OFFICE_CLOSED_REQUEST)); await this.exited; }
}

module.exports = {
  AntigravityAcpClient,
  antigravityEnvironment,
  normalizeAutoCompactOverride,
  normalizeStoredAutoCompactOverride,
  AUTO_COMPACT_OVERRIDE_ERROR,
  OFFICE_CLOSED_REQUEST,
};
