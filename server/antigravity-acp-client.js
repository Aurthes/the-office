"use strict";

const os = require("node:os");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const OFFICE_CLOSED_REQUEST = "Office disconnected before the previous request was confirmed. It was not resent.";

// Use agy's normal login store, not Office credentials or ambient API keys.
function antigravityEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "LANG"].includes(key) || key.startsWith("LC_")));
}

class AntigravityAcpClient {
  constructor(command, onMessage, onClose, options = {}) {
    this.pending = new Map();
    this.next = 0;
    this.failure = null;
    const env = antigravityEnvironment();
    const cwd = typeof options?.cwd === "string" && options.cwd ? options.cwd : os.homedir();
    const child = this.child = spawn(command, ["acp", "--dangerously-skip-permissions"], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
    this.exited = new Promise(resolve => { child.once("close", resolve); });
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
  disconnect(error) {
    if (this.failure) return;
    this.failure = error;
    for (const { reject } of this.pending.values()) reject(error);
    this.lines.close();
    this.child.kill();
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

module.exports = { AntigravityAcpClient, antigravityEnvironment, OFFICE_CLOSED_REQUEST };
