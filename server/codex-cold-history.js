"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { createReadStream } = require("node:fs");
const { createInterface } = require("node:readline");
const { clipText } = require("./codex-session-items");
const { unavailableContext } = require("./office-runtime-handoff");
const { conversations } = require("./codex-conversations");

// Read only the exact Office-owned rollout and verify its structural
// integrity (thread identity, closed turns, lastTurnId, and parsed messages)
// instead of gating on a hardcoded CLI version allowlist.
async function coldCodexHistory(home, binding, limitOrOptions = Infinity) {
  const options = limitOrOptions && typeof limitOrOptions === "object" ? limitOrOptions : { limit: limitOrOptions };
  const limit = options.limit ?? Infinity;
  const versions = conversations(binding);
  if (!versions.length) {
    if (binding.attemptedTurn) throw unavailableContext();
    return [];
  }
  if (options.conversationVersion != null) {
    const version = versions.find(entry => entry.version === options.conversationVersion);
    if (!version) throw unavailableContext();
    const current = version.current;
    if (!current && !version.turnIds.length) return [];
    const items = await readRollout(home, {
      codexThreadId: version.nativeThreadId,
      lastTurnId: current ? binding.lastTurnId : undefined,
      hasTurns: current ? binding.hasTurns : version.turnIds.length > 0,
      revertedTurnIds: current ? binding.revertedTurnIds : [],
      retainedTurnIds: current ? null : version.turnIds,
    });
    return items.map(item => ({ ...item, conversationVersion: version.version }));
  }
  const messages = [];
  for (const version of versions.reverse()) {
    const current = version.current;
    if (!current && !version.turnIds.length) continue;
    try {
      const items = await readRollout(home, {
        codexThreadId: version.nativeThreadId,
        lastTurnId: current ? binding.lastTurnId : undefined,
        hasTurns: current ? binding.hasTurns : version.turnIds.length > 0,
        revertedTurnIds: current ? binding.revertedTurnIds : [],
        retainedTurnIds: current ? null : version.turnIds,
      });
      messages.unshift(...items.map(item => ({ ...item, conversationVersion: version.version })));
    } catch (error) {
      // The current active thread must remain strictly verified; retired
      // previousConversations rollouts may have been pruned from disk.
      if (!current && error?.missingRollout) break;
      throw error;
    }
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
  if (!matches.length) throw Object.assign(unavailableContext(), { missingRollout: true });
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
        if (identity !== id) throw unavailableContext();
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
async function readTerminalTurns(home, threadIds) {
  const wanted = [...new Set([...threadIds].filter(id => /^[a-f0-9-]{36}$/i.test(id ?? "")))];
  const outcomes = new Map();
  if (!wanted.length) return outcomes;
  const realHome = await fs.realpath(home).catch(() => null);
  if (!realHome) return outcomes;
  const root = path.join(realHome, "sessions");
  if (await fs.realpath(root).catch(() => null) !== root) return outcomes;
  const byThread = new Map(wanted.map(id => [id.toLowerCase(), []]));
  const matcher = new RegExp(`(${wanted.join("|")})(?:_[a-f0-9-]{36})?\\.jsonl$`, "i");
  for await (const entry of await fs.opendir(root, { recursive: true })) {
    if (!entry.isFile() || !entry.name.startsWith("rollout-")) continue;
    const hit = matcher.exec(entry.name);
    if (hit) byThread.get(hit[1].toLowerCase())?.push(path.join(entry.parentPath, entry.name));
  }
  for (const id of wanted) {
    const matches = (byThread.get(id.toLowerCase()) || []).sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
    if (!matches.length) continue;
    const turns = new Map();
    let valid = true, active = null;
    for (const file of matches) {
      if (await fs.realpath(file).catch(() => null) !== file) { valid = false; break; }
      let identity = null;
      const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          const { type, payload } = JSON.parse(line);
          if (type === "session_meta" && !identity) {
            identity = payload.id;
            if (identity !== id) { valid = false; break; }
          }
          if (type !== "event_msg") continue;
          if (payload.type === "task_started" && payload.turn_id) { active = payload.turn_id; turns.delete(active); }
          if (["task_complete", "turn_aborted"].includes(payload.type) && payload.turn_id) {
            if (active === payload.turn_id) active = null;
            turns.set(payload.turn_id, payload.type === "task_complete" ? "completed" : "interrupted");
          }
        }
      } catch { valid = false; }
      if (!valid || identity !== id) { valid = false; break; }
    }
    if (valid && turns.size) outcomes.set(id, turns);
  }
  return outcomes;
}
async function reconcileColdCodexQueues(home, store) {
  if (!store?.nativeQueueOutstanding?.()) return false;
  const threadIds = [];
  for (const row of store.data?.sessions || []) {
    for (const queued of Object.values(row.queuedInputs || {})) {
      if (queued?.turnId && queued?.binding?.nativeThreadId) threadIds.push(queued.binding.nativeThreadId);
    }
  }
  if (!threadIds.length) return false;
  const outcomes = await readTerminalTurns(home, threadIds);
  let changed = false;
  for (const row of store.data?.sessions || []) {
    for (const queued of Object.values(row.queuedInputs || {})) {
      const nativeId = queued?.binding?.nativeThreadId;
      const status = nativeId && queued?.turnId ? outcomes.get(nativeId)?.get(queued.turnId) : null;
      if (status && store.settleQueuedTurn(row, queued.turnId, status, nativeId)) changed = true;
    }
  }
  if (changed) store.save({ durable: true });
  return changed;
}
module.exports = { coldCodexHistory, reconcileColdCodexQueues };
