// @vitest-environment node
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime.js");
const { coldAntigravityHistory } = require("../../server/antigravity-cold-history.js");
const { readSessionAsset } = require("../../server/codex-session-assets.js");

const cleanups: (() => void)[] = [];

beforeEach(() => {
  vi.stubEnv("CLAW3D_GATEWAY_TOKEN", "test-preview-signing-token-123456");
});

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  vi.unstubAllEnvs();
});

describe("Antigravity Workspace Preview asset links", () => {
  it("attaches signed preview assets for Markdown file links in snapshot, history, messageContext, and cold history", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-preview-assets-")));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const workspace = path.join(dir, "repo");
    fs.mkdirSync(path.join(workspace, "docs"), { recursive: true });
    const reportPath = path.join(dir, "REPORT.md");
    const docPath = path.join(workspace, "docs", "arch.md");
    const htmlPath = path.join(dir, "chart.html");
    fs.writeFileSync(reportPath, "# Report\n\nAll good.\n");
    fs.writeFileSync(docPath, "# Architecture\n");
    fs.writeFileSync(htmlPath, "<h1>Chart</h1>");

    const reportUri = pathToFileURL(reportPath).href;
    const htmlUri = `${pathToFileURL(htmlPath).href}#L1-L2`;
    const binding = "33333333-3333-4333-8333-333333333333";
    const row = { id: "agy-agent", name: "Office-Head", workspace, agyBinding: binding, settings: {} };

    const agyDir = path.join(dir, "antigravity");
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyDir, `${binding}.json`),
      JSON.stringify({
        nativeId: "native-1",
        epoch: "epoch-1",
        lastTurnId: "turn-1",
        turnStatus: "completed",
        items: [
          {
            id: "turn-1:user",
            turnId: "turn-1",
            role: "user",
            content: `Check [REPORT.md](${reportUri})`,
            assets: [{ source: "upload-1", name: "existing.png", kind: "image", url: "/api/session-assets?ref=existing", inline: true }],
            status: "completed",
            version: 1,
          },
          {
            id: "turn-1:thought-0",
            turnId: "turn-1",
            role: "assistant",
            phase: "commentary",
            content: `Thinking about [REPORT.md](${reportUri})`,
            status: "completed",
            version: 2,
          },
          {
            id: "turn-1:msg-0",
            turnId: "turn-1",
            role: "assistant",
            content: `See [REPORT.md](${reportUri}), [arch.md](docs/arch.md), and [chart.html](${htmlUri}).`,
            status: "completed",
            version: 3,
          },
        ],
      }),
    );

    const store = {
      data: { sessions: [row] },
      get: (id: string) => {
        if (id !== row.id) throw new Error("missing");
        return row;
      },
    };
    const runtime = new AntigravitySessionRuntime({
      command: "agy",
      directory: dir,
      store,
      publish: vi.fn(),
      replyContext: { decorate: (_id: string, items: unknown[]) => items },
    });

    const snap = runtime.snapshot(row.id, 0);
    const snapReply = snap.items.find((item: { id: string }) => item.id === "turn-1:msg-0");
    expect(snapReply.assets).toHaveLength(3);
    expect(snapReply.assets.map((asset: { source: string; kind: string; name: string }) => ({
      source: asset.source,
      kind: asset.kind,
      name: asset.name,
    }))).toEqual([
      { source: reportUri, kind: "markdown", name: "REPORT.md" },
      { source: "docs/arch.md", kind: "markdown", name: "arch.md" },
      { source: htmlUri, kind: "html", name: "chart.html" },
    ]);

    // Verify signed URL resolves back through readSessionAsset.
    const ref = new URL(snapReply.assets[0].url, "http://localhost").searchParams.get("ref");
    const resolved = await readSessionAsset(ref, "test-preview-signing-token-123456");
    expect(resolved.bytes.toString("utf8")).toContain("# Report");

    // Commentary thoughts do not get preview assets; user attachments are preserved alongside Markdown links.
    const snapThought = snap.items.find((item: { id: string }) => item.id === "turn-1:thought-0");
    expect(snapThought.assets).toBeUndefined();
    const snapUser = snap.items.find((item: { id: string }) => item.id === "turn-1:user");
    expect(snapUser.assets).toHaveLength(2);
    expect(snapUser.assets[0]).toMatchObject({ source: "upload-1", inline: true });
    expect(snapUser.assets[1]).toMatchObject({ source: reportUri, kind: "markdown" });

    // history() and messageContext() also populate assets.
    const hist = runtime.history(row.id);
    expect(hist.messages.find((item: { id: string }) => item.id === "turn-1:msg-0").assets).toHaveLength(3);
    const ctx = runtime.messageContext({ threadId: row.id, turnId: "turn-1", itemId: "msg-0" });
    expect(ctx.messages[0].assets).toHaveLength(3);

    // coldAntigravityHistory() also populates assets.
    const cold = await coldAntigravityHistory(dir, row.id, { agyBinding: binding, workspace });
    const coldReply = cold.find((item: { id: string }) => item.id === "turn-1:msg-0");
    expect(coldReply.assets).toHaveLength(3);
  });
});
