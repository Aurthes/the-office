// @vitest-environment node
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { coldCodexHistory } = require("../../server/codex-cold-history");
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), "office-cold-history-")); roots.push(home);
  mkdirSync(path.join(home, "sessions"));
  function rollout(id: string, turns: string[], open = false, suffix = "", cliVersion = "0.173.0") {
    const rows = [{ type: "session_meta", payload: { id, cli_version: cliVersion } }];
    for (const turn of turns) {
      rows.push({ type: "event_msg", payload: { type: "task_started", turn_id: turn } } as never);
      rows.push({ type: "event_msg", payload: { type: "item_completed", turn_id: turn, item: {
        type: "UserMessage", id: turn, client_id: "request-" + turn, content: [{ type: "text", text: turn }],
      } } } as never);
      if (!open) rows.push({ type: "event_msg", payload: { type: "task_complete", turn_id: turn } } as never);
    }
    rows.splice(1, 0, { type: "compacted", payload: { message: "PRIVATE COMPACTION SUMMARY" } } as never);
    writeFileSync(path.join(home, "sessions", `rollout-${suffix ? "2026-12-02T00-00-00" : "2026-12-01T00-00-00"}-${id}${suffix}.jsonl`), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  }
  return { home, rollout };
}

it("retains verified context across refreshed conversations and omits reverted turns", async () => {
  const f = fixture(), old = randomUUID(), current = randomUUID();
  f.rollout(old, ["old-removed", "old"]); f.rollout(current, ["removed", "latest"]);
  const binding = { codexThreadId: current, conversationVersion: 2, hasTurns: true, lastTurnId: "latest",
    previousConversations: [{ version: 1, nativeThreadId: old, turnIds: ["old"] }], revertedTurnIds: ["removed"] };
  expect((await coldCodexHistory(f.home, binding)).map((item: { content: string }) => item.content)).toEqual(["old", "latest"]);
  expect(await coldCodexHistory(f.home, binding, 1)).toMatchObject([{ content: "latest", clientId: "request-latest" }]);
});

it("includes verified rollover segments and deduplicates public items", async () => {
  const f = fixture(), id = randomUUID();
  f.rollout(id, ["first"]);
  f.rollout(id, ["first", "latest"], false, "_" + randomUUID());
  const messages = await coldCodexHistory(f.home, { codexThreadId: id, hasTurns: true, lastTurnId: "latest" });
  expect(messages.map((item: { content: string }) => item.content)).toEqual(["first", "latest"]);
  expect(JSON.stringify(messages)).not.toContain("PRIVATE COMPACTION SUMMARY");
});

it("reads retained context when the refreshed current conversation has no turns", async () => {
  const f = fixture(), old = randomUUID(), current = randomUUID();
  f.rollout(old, ["old"]); f.rollout(current, []);
  expect(await coldCodexHistory(f.home, { codexThreadId: current, conversationVersion: 2,
    previousConversations: [{ version: 1, nativeThreadId: old, turnIds: ["old"] }], hasTurns: false })).toMatchObject([{ content: "old" }]);
});

it("refuses context from an unfinished source turn", async () => {
  const f = fixture(), id = randomUUID(); f.rollout(id, ["unfinished"], true);
  await expect(coldCodexHistory(f.home, { codexThreadId: id, hasTurns: true })).rejects.toThrow("cannot be verified");
});

it("accepts verified 0.177.3 rollouts and rejects unverified CLI versions", async () => {
  const f = fixture(), supportedId = randomUUID(), unsupportedId = randomUUID();
  f.rollout(supportedId, ["v177-turn"], false, "", "0.177.3");
  f.rollout(unsupportedId, ["v999-turn"], false, "", "0.999.0");
  expect(await coldCodexHistory(f.home, { codexThreadId: supportedId, hasTurns: true, lastTurnId: "v177-turn" }))
    .toMatchObject([{ content: "v177-turn", clientId: "request-v177-turn" }]);
  await expect(coldCodexHistory(f.home, { codexThreadId: unsupportedId, hasTurns: true, lastTurnId: "v999-turn" }))
    .rejects.toThrow("cannot be verified");
});
