"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { referenceForPath } = require("./codex-session-assets");

const FILE_BYTES = 256 * 1024;
const MAX_ASSET_BYTES = 20 * 1024 * 1024;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

class CodexSessionWorkspace {
  constructor(client, options = {}) {
    this.client = client;
    this.options = options;
  }
  ready() { if (!this.client?.ready) throw new Error("Codex workspace is disconnected"); }
  async target(row, relative = "", selectedRoot) {
    if (typeof relative !== "string" || relative.length > 4096 || /[\0\r\n]/.test(relative)) throw new Error("Invalid workspace path");
    const roots = this.options.roots ? this.options.roots(row) : [row.workspace];
    if (selectedRoot !== undefined && !roots.includes(selectedRoot)) throw new Error("Choose a folder attached to this project");
    const root = await fs.realpath(selectedRoot ?? row.workspace);
    const requested = path.resolve(root, relative);
    const resolved = await fs.realpath(requested);
    const inside = path.relative(root, resolved);
    if (inside === ".." || inside.startsWith(".." + path.sep) || path.isAbsolute(inside)) throw new Error("File is outside this workspace");
    return { root, resolved, relative: inside.split(path.sep).join("/") };
  }
  async files(row, relative, selectedRoot) {
    this.ready(); const target = await this.target(row, relative, selectedRoot);
    const result = await this.client.call("fs/readDirectory", { path: target.resolved });
    const entries = result.entries.filter(entry => typeof entry.fileName === "string" && entry.fileName && !/[\/\\\0]/.test(entry.fileName) && ![".", "..", ".git", "node_modules", ".next"].includes(entry.fileName))
      .sort((a, b) => Number(Boolean(b.isDirectory)) - Number(Boolean(a.isDirectory)) || a.fileName.localeCompare(b.fileName));
    return { path: target.relative, ...(this.options.roots ? { root: target.root, roots: this.options.roots(row) } : {}), entries: entries.slice(0, 300).map(entry => ({ name: entry.fileName, directory: Boolean(entry.isDirectory) })), truncated: entries.length > 300 };
  }
  async file(row, relative, selectedRoot) {
    this.ready(); const target = await this.target(row, relative, selectedRoot);
    const stat = await fs.stat(target.resolved);
    if (!stat.isFile()) throw new Error("Not a regular file");
    const asset = referenceForPath(target.resolved);
    if (asset) return { path: target.relative, asset };
    if (stat.size > MAX_ASSET_BYTES) throw new Error("File is too large (max 20 MB)");
    const rawAsset = () => referenceForPath(target.resolved, { allowAny: true });
    if (stat.size > FILE_BYTES || path.extname(target.resolved).toLowerCase() === ".pdf") {
      const binary = rawAsset();
      if (binary) return { path: target.relative, asset: binary };
      if (stat.size > FILE_BYTES) throw new Error("File is too large for inline preview (256 KB)");
    }
    const result = await this.client.call("fs/readFile", { path: target.resolved });
    const bytes = Buffer.from(result.dataBase64, "base64");
    if (bytes.length > FILE_BYTES || bytes.includes(0)) {
      const binary = rawAsset();
      if (binary) return { path: target.relative, asset: binary };
      throw new Error("This file cannot be shown as text");
    }
    try {
      return { path: target.relative, content: utf8Decoder.decode(bytes) };
    } catch {
      const binary = rawAsset();
      if (binary) return { path: target.relative, asset: binary };
      throw new Error("This file cannot be shown as text");
    }
  }
}
module.exports = { CodexSessionWorkspace };
