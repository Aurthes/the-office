"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { createReadStream } = require("node:fs");
const { createInterface } = require("node:readline");
const { clipText } = require("./codex-session-items");
const { unavailableContext } = require("./office-runtime-handoff");
const { conversations } = require("./codex-conversations");

// All listed versions were verified from real, closed Office app-server rollouts.
const supportedRolloutVersions = new Set(["0.166.0", "0.173.0", "0.177.3"]);

// Read only the exact Office-owned rollout. The file's own CLI version, not
// today's installed binary, must match a known public-item record schema.
async function coldCodexHistory(home, binding, limit = Infinity) {
  const versions = conversations(binding);
  if (!versions.length) {
    if (binding.attemptedTurn) throw unavailableContext();
    return [];
  }
  const messages = [];
  for (const version of versions.reverse()) {
    const current = version.current;
    if (!current && !version.turnIds.length) continue;
    messages.unshift(...await readRollout(home, {
      codexThreadId: version.nativeThreadId,
      lastTurnId: current ? binding.lastTurnId : undefined,
      hasTurns: current ? binding.hasTurns : version.turnIds.length > 0,
      revertedTurnIds: current ? binding.revertedTurnIds : [],
      retainedTurnIds: current ? null : version.turnIds,
    }));
    if (messages.length >= limit) break;
  }
  return Number.isFinite(limit) ? messages.slice(-limit) : messages;
}
async function readRollout(home, binding) {
  const id = binding.codexThreadId;
  if (!/^[a-f0-9-]{36}$/i.test(id ?? "")) throw unavailableContext();
  const root = path.join(await fs.realpath(home), "sessions");
  if (await fs.realpath(root).catch(() => null) !== root) throw unavailableContext();
  const matches = [];
  const filename = new RegExp(`${id}(?:_[a-f0-9-]{36})?\\.jsonl$`, "i");
  for await (const entry of await fs.opendir(root, { recursive: true })) {
    if (entry.isFile() && entry.name.startsWith("rollout-") && filename.test(entry.name))
      matches.push(path.join(entry.parentPath, entry.name));
  }
  if (!matches.length) throw unavailableContext();
  matches.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  const messages = [];
  let identity, active = null, completed = null, items = [];
  for (const file of matches) {
    if (await fs.realpath(file) !== file) throw unavailableContext();
    identity = null;
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      const { type, payload, timestamp } = JSON.parse(line);
      if (type === "session_meta" && !identity) {
        identity = payload.id;
        if (identity !== id || !supportedRolloutVersions.has(payload.cli_version)) throw unavailableContext();
      }
      // Compaction replaces model context, not the completed public chat records.
      // Its summary/replacement prompt is never imported into the excerpt.
      if (type === "event_msg" && payload.type === "thread_rolled_back") throw unavailableContext();
      if (type !== "event_msg") continue;
      if (payload.type === "task_started") { active = payload.turn_id; items = []; }
      if (["task_complete", "turn_aborted"].includes(payload.type) && active === payload.turn_id) {
        completed = active; active = null;
        if (!binding.revertedTurnIds?.includes(completed) && (!binding.retainedTurnIds || binding.retainedTurnIds.includes(completed))) messages.push(...items);
      }
      const item = payload.item;
      if (!active || payload.type !== "item_completed" || payload.turn_id !== active ||
          !["UserMessage", "AgentMessage"].includes(item?.type) || item.phase === "commentary") continue;
      const content = (item.content || []).filter(part => ["text", "Text"].includes(part.type) &&
        typeof part.text === "string" && !part.text.startsWith("<office_message_identity>")).map(part => part.text).join("\n");
      if (content) items.push({ role: item.type === "UserMessage" ? "user" : "assistant", ...clipText(content, 8000),
        timestamp: Date.parse(timestamp), id: item.id, clientId: item.client_id, turnId: active, status: "completed" });
    }
    if (identity !== id) throw unavailableContext();
  }
  if (identity !== id || active || binding.hasTurns && !completed || binding.lastTurnId && completed !== binding.lastTurnId) throw unavailableContext();
  if (binding.hasTurns && !messages.length) throw unavailableContext();
  return [...new Map(messages.map(item => [JSON.stringify([item.turnId, item.id]), item])).values()];
}
module.exports = { coldCodexHistory };
