"use strict";
const { accessSync, constants } = require("node:fs");
const { realpath } = require("node:fs/promises");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { createInterface } = require("node:readline");
const os = require("node:os");
const path = require("node:path");

const OUTPUT_BYTES = 64 * 1024;
const PYTHON = "/usr/bin/python3";
const HELPER = path.join(__dirname, "server-terminal-pty.py");

function localPtyAvailable() {
  if (process.platform !== "darwin") return false;
  try { accessSync(PYTHON, constants.X_OK); return true; }
  catch { return false; }
}

function localShellEnvironment() {
  const inherited = Object.entries(process.env).filter(([key]) =>
    ["PATH", "HOME", "USER", "LOGNAME", "LANG", "TMPDIR"].includes(key) || key.startsWith("LC_"));
  return { ...Object.fromEntries(inherited), TERM: "xterm-256color" };
}

// A browser subscription owns output routing, never the terminal process.
class OfficeLocalTerminal {
  constructor({ getSession, checkStart, ended }) {
    Object.assign(this, { getSession, checkStart, ended });
    this.enabled = localPtyAvailable();
    this.terminals = new Map();
    this.starts = new Map();
    this.listeners = new Map();
    this.closed = false;
  }
  available(row) {
    return this.enabled && !this.closed && [":workspace", ":danger-full-access"].includes(row.settings?.accessMode);
  }
  session(id) {
    const row = this.getSession(id);
    if (!this.available(row)) throw new Error("Mac terminal is unavailable for this conversation");
    return row;
  }
  snapshot(id) {
    const entry = this.terminals.get(id);
    return entry ? { handle: entry.handle, running: entry.running, exitCode: entry.exitCode, offset: entry.offset, dataBase64: entry.output.toString("base64") } : null;
  }
  subscribe(ws, id) {
    this.session(id);
    this.listeners.set(ws, id);
    return this.snapshot(id);
  }
  disconnected(ws, id) {
    if (id === undefined || this.listeners.get(ws) === id) this.listeners.delete(ws);
  }
  requireSubscription(ws, id) {
    if (this.listeners.get(ws) !== id) throw new Error("Subscribe to this conversation's terminal first");
  }
  async start(ws, id, confirmLocalShell) {
    const row = this.session(id);
    this.requireSubscription(ws, id);
    if (confirmLocalShell !== true) throw new Error("Confirm opening a shell as the Office Mac user");
    this.checkStart(row);
    if (this.starts.has(id)) return this.starts.get(id);
    if (this.terminals.get(id)?.running) return this.snapshot(id);
    const pending = this.launch(row, ws).finally(() => this.starts.delete(id));
    this.starts.set(id, pending);
    return pending;
  }
  async launch(row, ws) {
    const cwd = await realpath(row.workspace);
    const current = this.session(row.id);
    this.requireSubscription(ws, row.id);
    if (current.workspace !== row.workspace) throw new Error("Workspace changed before opening terminal");
    this.checkStart(current);
    const shell = os.userInfo().shell || "/bin/sh";
    const child = spawn(PYTHON, [HELPER, shell, "-l"], {
      cwd, env: localShellEnvironment(), stdio: ["pipe", "pipe", "pipe"],
    });
    const entry = { id: row.id, child, handle: randomUUID(), running: true, exitCode: null,
      offset: 0, output: Buffer.alloc(0), pending: Buffer.alloc(0), reset: false, timer: null, stopping: false };
    this.terminals.set(row.id, entry);
    entry.done = new Promise(resolve => {
      child.once("close", code => {
        entry.running = false;
        entry.exitCode ??= code ?? -1;
        if (entry.timer) clearTimeout(entry.timer);
        this.flush(entry);
        this.ended?.(entry.id);
        resolve();
      });
    });
    child.stdin.on("error", () => {});
    child.stderr.on("data", bytes => this.output(entry, bytes));
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", line => {
      try {
        const frame = JSON.parse(line);
        if (typeof frame.dataBase64 === "string") this.output(entry, Buffer.from(frame.dataBase64, "base64"));
        else if (Number.isInteger(frame.exitCode)) entry.exitCode = frame.exitCode;
      } catch {
        this.output(entry, Buffer.from("Terminal output could not be read.\r\n"));
        void this.stopProcess(entry);
      }
    });
    await once(child, "spawn");
    return this.snapshot(row.id);
  }
  active(ws, id, handle) {
    this.session(id);
    this.requireSubscription(ws, id);
    const entry = this.terminals.get(id);
    if (!entry?.running || entry.stopping || entry.handle !== handle) throw new Error("This terminal has ended. Open a new terminal.");
    return entry;
  }
  async input(entry, frame) {
    const line = JSON.stringify(frame) + "\n";
    if (entry.child.stdin.writableLength + Buffer.byteLength(line) > OUTPUT_BYTES) throw new Error("Terminal input is busy. Wait and retry.");
    // This is an enqueue acknowledgement. The PTY pipe orders input; Office never replays it.
    await new Promise((resolve, reject) => entry.child.stdin.write(line, error => error ? reject(error) : resolve()));
  }
  async write(ws, id, handle, dataBase64) {
    const entry = this.active(ws, id, handle);
    if (typeof dataBase64 !== "string" || !dataBase64 || dataBase64.length > 24 * 1024 ||
      !/^[A-Za-z\d+/]+={0,2}$/.test(dataBase64) || Buffer.from(dataBase64, "base64").toString("base64") !== dataBase64) {
      throw new Error("Terminal input is too large or invalid");
    }
    await this.input(entry, { type: "write", dataBase64 });
    return {};
  }
  async resize(ws, id, handle, cols, rows) {
    const entry = this.active(ws, id, handle);
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || cols > 500 || rows < 1 || rows > 200) throw new Error("Invalid terminal size");
    await this.input(entry, { type: "resize", cols, rows });
    return {};
  }
  async stop(ws, id, handle) {
    await this.stopProcess(this.active(ws, id, handle));
    return {};
  }
  async stopProcess(entry) {
    if (!entry.stopping) {
      entry.stopping = true;
      // Close the helper's input so it can clean up its own shell process group.
      entry.child.stdin.end();
      const deadline = setTimeout(() => entry.child.kill("SIGTERM"), 1500);
      deadline.unref();
      void entry.done.then(() => clearTimeout(deadline));
    }
    await entry.done;
  }
  output(entry, bytes) {
    entry.offset += bytes.length;
    entry.output = Buffer.concat([entry.output, bytes]).subarray(-OUTPUT_BYTES);
    while (entry.output.length && (entry.output[0] & 0xc0) === 0x80) entry.output = entry.output.subarray(1);
    if (![...this.listeners.values()].includes(entry.id)) {
      entry.pending = Buffer.alloc(0); entry.reset = false;
      return;
    }
    entry.pending = Buffer.concat([entry.pending, bytes]);
    if (entry.pending.length > OUTPUT_BYTES) { entry.pending = entry.output; entry.reset = true; }
    if (!entry.timer) entry.timer = setTimeout(() => { entry.timer = null; this.flush(entry); }, 30);
  }
  flush(entry) {
    const payload = { threadId: entry.id, handle: entry.handle, running: entry.running, exitCode: entry.exitCode,
      offset: entry.offset, reset: entry.reset, dataBase64: entry.pending.toString("base64") };
    const frame = JSON.stringify({ type: "event", event: "session.terminal", payload });
    entry.pending = Buffer.alloc(0); entry.reset = false;
    for (const [ws, id] of this.listeners) {
      if (id !== entry.id || ws.readyState !== 1) continue;
      if (ws.bufferedAmount + Buffer.byteLength(frame) > 1024 * 1024) {
        this.disconnected(ws); ws.close(1013, "Terminal backpressure; reconnect to resync");
      } else ws.send(frame);
    }
    if (!entry.running) {
      const ended = [...this.terminals].filter(([, terminal]) => !terminal.running);
      for (const [id] of ended.slice(0, Math.max(0, ended.length - 16))) this.terminals.delete(id);
    }
  }
  async stopSession(id) {
    await this.starts.get(id)?.catch(() => {});
    const terminal = this.terminals.get(id);
    if (terminal?.running) await this.stopProcess(terminal);
  }
  async close() {
    this.closed = true;
    this.listeners.clear();
    await Promise.allSettled(this.starts.values());
    await Promise.allSettled([...this.terminals.values()].filter(entry => entry.running).map(entry => this.stopProcess(entry)));
  }
}

module.exports = { OfficeLocalTerminal };
