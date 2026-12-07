import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { CodexSessionWorkspace } = require("../../server/codex-session-workspace.js");
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const setup = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claw-workspace-")); roots.push(root);
  const client = { ready: true, call: vi.fn<(method: string, params: unknown, timeout?: number) => Promise<unknown>>(async method => method === "fs/readDirectory" ? { entries: [{ fileName: "a.ts", isFile: true }, { fileName: "src", isDirectory: true }, { fileName: "../bad", isFile: true }] } : method === "fs/readFile" ? { dataBase64: Buffer.from("const answer = 42;").toString("base64") } : {}) };
  return { root, row: { id: "original", workspace: root }, client, workspace: new CodexSessionWorkspace(client) };
};
describe("native Codex workspace", () => {
  it("lists and reads through Codex, and rejects parent traversal, symlinks and oversized files", async () => {
    const { root, row, client, workspace } = setup(); fs.writeFileSync(path.join(root, "a.ts"), "const answer = 42;");
    expect((await workspace.files(row)).entries).toEqual([{ name: "src", directory: true }, { name: "a.ts", directory: false }]);
    expect(await workspace.file(row, "a.ts")).toMatchObject({ content: "const answer = 42;" });
    expect(client.call).toHaveBeenCalledWith("fs/readFile", { path: fs.realpathSync(path.join(root, "a.ts")) });
    await expect(workspace.files(row, "..")).rejects.toThrow("outside");
    fs.symlinkSync(os.tmpdir(), path.join(root, "outside")); await expect(workspace.files(row, "outside")).rejects.toThrow("outside");
    fs.writeFileSync(path.join(root, "large.txt"), Buffer.alloc(300000, 65)); await expect(workspace.file(row, "large.txt")).rejects.toThrow("too large");
  });
  it("reuses the protected preview reference for supported files", async () => {
    const { root, row, workspace } = setup(); const prior = process.env.CLAW3D_GATEWAY_TOKEN; process.env.CLAW3D_GATEWAY_TOKEN = "test-only";
    try { fs.writeFileSync(path.join(root, "sample.html"), "<p>Preview</p>"); expect(await workspace.file(row, "sample.html")).toMatchObject({ asset: { kind: "html", url: expect.stringContaining("/api/session-assets?ref=") } }); }
    finally { if (prior === undefined) delete process.env.CLAW3D_GATEWAY_TOKEN; else process.env.CLAW3D_GATEWAY_TOKEN = prior; }
  });
  it("switches between attached roots while rejecting unattached roots and escaping symlinks", async () => {
    const f = setup(), b = path.join(f.root, "repo-b"); fs.mkdirSync(b); fs.writeFileSync(path.join(b, "a.ts"), "hello");
    const workspace = new CodexSessionWorkspace(f.client, { roots: () => [f.root, b] });
    expect(await workspace.files(f.row, "", b)).toMatchObject({ root: fs.realpathSync(b), roots: [f.root, b] });
    expect(await workspace.file(f.row, "a.ts", b)).toMatchObject({ content: "const answer = 42;" });
    await expect(workspace.files(f.row, "", os.homedir())).rejects.toThrow("attached");
    fs.symlinkSync(os.homedir(), path.join(b, "escape"));
    await expect(workspace.files(f.row, "escape", b)).rejects.toThrow("outside");
  });

});
