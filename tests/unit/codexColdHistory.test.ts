// @vitest-environment node
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { coldCodexHistory, reconcileColdCodexQueues } = require("../../server/codex-cold-history");
const { CodexOfficeStore } = require("../../server/codex-office-store");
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

it("accepts newer Codex CLI versions when rollout structure is valid and still fails closed on incompatible schema", async () => {
  const f = fixture(), futureId = randomUUID(), incompatibleId = randomUUID();
  f.rollout(futureId, ["future-turn"], false, "", "0.999.0");
  expect(await coldCodexHistory(f.home, { codexThreadId: futureId, hasTurns: true, lastTurnId: "future-turn" }))
    .toMatchObject([{ content: "future-turn", clientId: "request-future-turn" }]);

  writeFileSync(
    path.join(f.home, "sessions", `rollout-2026-12-01T00-00-00-${incompatibleId}.jsonl`),
    [
      { type: "session_meta", payload: { id: incompatibleId, cli_version: "0.999.0" } },
      { type: "event_msg", payload: { type: "unknown_turn_event", turn_id: "t1" } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n",
  );
  await expect(coldCodexHistory(f.home, { codexThreadId: incompatibleId, hasTurns: true, lastTurnId: "t1" }))
    .rejects.toThrow("cannot be verified");
});

it("reconciles terminal queued Codex turns from closed rollouts while keeping unfinished or unseen entries", async () => {
  const f = fixture(), oldThread = randomUUID(), currentThread = randomUUID();
  writeFileSync(
    path.join(f.home, "sessions", `rollout-2026-12-11T00-00-00-${oldThread}.jsonl`),
    [
      { type: "session_meta", payload: { id: oldThread, cli_version: "0.177.3" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "done-turn" } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "done-turn" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "aborted-turn" } },
      { type: "event_msg", payload: { type: "turn_aborted", turn_id: "aborted-turn" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "still-open" } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n",
  );
  const row = {
    id: "office-head",
    codexThreadId: currentThread,
    queuedInputs: {
      done: { turnId: "done-turn", binding: { nativeThreadId: oldThread } },
      aborted: { turnId: "aborted-turn", binding: { nativeThreadId: oldThread } },
      open: { turnId: "still-open", binding: { nativeThreadId: oldThread } },
      unseen: { turnId: "missing-turn", binding: { nativeThreadId: oldThread } },
    },
  };
  let saved = 0;
  const store = {
    data: { sessions: [row] },
    nativeQueueOutstanding: CodexOfficeStore.prototype.nativeQueueOutstanding,
    settleQueuedTurn: CodexOfficeStore.prototype.settleQueuedTurn,
    save: () => { saved++; },
  };
  expect(await reconcileColdCodexQueues(f.home, store)).toBe(true);
  expect(Object.keys(row.queuedInputs)).toEqual(["open", "unseen"]);
  expect(saved).toBe(1);
});

it("stops retired previousConversations backfill when an older archived rollout was pruned, while still failing closed on missing current or corrupt retired rollouts", async () => {
  const f = fixture(), prunedOld = randomUUID(), keptPrev = randomUUID(), current = randomUUID();
  f.rollout(keptPrev, ["kept-prev"]);
  f.rollout(current, ["latest"]);
  const binding = {
    codexThreadId: current,
    conversationVersion: 3,
    hasTurns: true,
    lastTurnId: "latest",
    previousConversations: [
      { version: 1, nativeThreadId: prunedOld, turnIds: ["pruned-turn"] },
      { version: 2, nativeThreadId: keptPrev, turnIds: ["kept-prev"] },
    ],
  };
  expect((await coldCodexHistory(f.home, binding, 24)).map((item: { content: string }) => item.content))
    .toEqual(["kept-prev", "latest"]);

  // Current active thread missing must still fail closed.
  const missingCurrent = randomUUID();
  await expect(coldCodexHistory(f.home, { codexThreadId: missingCurrent, hasTurns: true, lastTurnId: "t1" }, 24))
    .rejects.toThrow("cannot be verified");

  // Retired rollout present on disk but unfinished/corrupt must still fail closed.
  const corruptPrev = randomUUID();
  f.rollout(corruptPrev, ["unfinished"], true);
  await expect(coldCodexHistory(f.home, {
    codexThreadId: current,
    conversationVersion: 2,
    hasTurns: true,
    lastTurnId: "latest",
    previousConversations: [{ version: 1, nativeThreadId: corruptPrev, turnIds: ["unfinished"] }],
  }, 24)).rejects.toThrow("cannot be verified");
});
