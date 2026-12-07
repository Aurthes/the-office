"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { createReadStream } = require("node:fs");
const { createInterface } = require("node:readline");
const { clipText } = require("./codex-session-items");
const { unavailableContext } = require("./office-runtime-handoff");

// Both versions were verified from real, closed Office app-server rollouts.
const supportedRolloutVersions = new Set(["0.166.0", "0.173.0"]);

// Read only the exact Office-owned rollout. The file's own CLI version, not
// today's installed binary, must match a known public-item record schema.
async function coldCodexHistory(home, binding) {
  const id = binding.codexThreadId;
  if (!id && !binding.attemptedTurn && !binding.previousConversations?.length) return [];
  if (!/^[a-f0-9-]{36}$/i.test(id ?? "") || binding.revertedTurnIds?.length || binding.previousConversations?.length) throw unavailableContext();
  const root = path.join(await fs.realpath(home), "sessions");
  if (await fs.realpath(root).catch(() => null) !== root) throw unavailableContext();
  const matches = [];
  for await (const entry of await fs.opendir(root, { recursive: true })) {
    if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(id + ".jsonl"))
      matches.push(path.join(entry.parentPath, entry.name));
  }
  if (matches.length !== 1 || await fs.realpath(matches[0]) !== matches[0]) throw unavailableContext();
  const messages = [];
  let identity, active = null, completed = null, items = [];
  const lines = createInterface({ input: createReadStream(matches[0]), crlfDelay: Infinity });
  for await (const line of lines) {
    const { type, payload, timestamp } = JSON.parse(line);
    if (type === "session_meta" && !identity) {
      identity = payload.id;
      if (identity !== id || !supportedRolloutVersions.has(payload.cli_version)) throw unavailableContext();
    }
    if (type === "compacted" || type === "event_msg" && ["thread_rolled_back", "context_compacted"].includes(payload.type)) throw unavailableContext();
    if (type !== "event_msg") continue;
    if (payload.type === "task_started") { active = payload.turn_id; items = []; }
    if (["task_complete", "turn_aborted"].includes(payload.type) && active === payload.turn_id) {
      completed = active; active = null; messages.push(...items);
    }
    const item = payload.item;
    if (!active || payload.type !== "item_completed" || payload.turn_id !== active ||
        !["UserMessage", "AgentMessage"].includes(item?.type) || item.phase === "commentary") continue;
    const content = (item.content || []).filter(part => ["text", "Text"].includes(part.type) &&
      typeof part.text === "string" && !part.text.startsWith("<office_message_identity>")).map(part => part.text).join("\n");
    if (content) items.push({ role: item.type === "UserMessage" ? "user" : "assistant", ...clipText(content, 8000),
      timestamp: Date.parse(timestamp), id: item.id, turnId: active, status: "completed" });
  }
  if (identity !== id || active || !completed || binding.lastTurnId && completed !== binding.lastTurnId) throw unavailableContext();
  if (binding.hasTurns && !messages.length) throw unavailableContext();
  return messages;
}
module.exports = { coldCodexHistory };
