"use strict";
const fs = require("node:fs/promises");
const { readFileSync, realpathSync } = require("node:fs");
const path = require("node:path");
const { unavailableContext } = require("./office-runtime-handoff");
const { sessionStatus } = require("./office-session-recovery");
const { describeSessionAssets } = require("./codex-session-assets");
const { conversations } = require("./codex-conversations");

function withColdAssets(item, baseDir) {
  if (typeof item?.content !== "string" || (!item.content.includes("](") && !item.content.includes("# Files mentioned by the user:"))) {
    return item;
  }
  const described = describeSessionAssets(item.content, [], { baseDir });
  if (!described.length) return item;
  const existing = Array.isArray(item.assets) ? item.assets : [];
  if (!existing.length) return { ...item, assets: described };
  const seen = new Set(existing.map(asset => asset.source));
  return { ...item, assets: [...existing, ...described.filter(asset => !seen.has(asset.source))].slice(0, 40) };
}

function antigravityVersions(id, binding) {
  const list = conversations(binding);
  if (list.length) return list;
  const version = Number.isSafeInteger(binding?.conversationVersion) && binding.conversationVersion >= 1 ? binding.conversationVersion : 1;
  return [{ version, nativeThreadId: binding?.agyBinding || id, historyEpoch: binding?.historyEpoch || "0", current: true }];
}

async function readAntigravityJournal(directory, providerDir, key, { workspace, strictMissing = false, attemptedTurn = false } = {}) {
  if (!/^[a-f0-9-]{36}$/i.test(key ?? "")) throw unavailableContext();
  const file = path.join(directory, providerDir, key + ".json");
  const resolved = await fs.realpath(file).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!resolved) {
    if (strictMissing) throw Object.assign(unavailableContext(), { missingArchive: true });
    if (attemptedTurn) throw unavailableContext();
    return [];
  }
  if (resolved !== file) throw unavailableContext();
  const state = JSON.parse(await fs.readFile(file, "utf8"));
  if (!Array.isArray(state.items)) throw unavailableContext();
  for (const item of state.items) {
    if (item.status === "inProgress" || item.delivery === "sending") throw unavailableContext();
    if (item.delivery === "unknown" && !(item.role === "user" && ["failed", "interrupted"].includes(item.status))) throw unavailableContext();
  }
  return state.items
    .filter(item => ["user", "assistant"].includes(item.role) && item.phase !== "commentary" && (item.status === "completed" || item.delivery === "unknown"))
    .map(item => withColdAssets(item, workspace));
}

async function coldAntigravityHistory(directory, id, binding, limitOrOptions = Infinity) {
  const options = limitOrOptions && typeof limitOrOptions === "object" ? limitOrOptions : { limit: limitOrOptions };
  const limit = options.limit ?? Infinity;
  const providerDir = binding.runtimeProvider === "deepseek" ? "deepseek" : "antigravity";
  const versions = antigravityVersions(id, binding);
  if (options.conversationVersion != null) {
    const selected = versions.find(entry => entry.version === options.conversationVersion);
    if (!selected) throw unavailableContext();
    const current = selected.current;
    if (!current && !(selected.turnIds || []).length) return [];
    const items = await readAntigravityJournal(directory, providerDir, selected.nativeThreadId, {
      workspace: binding?.workspace,
      strictMissing: !current && (selected.turnIds || []).length > 0,
      attemptedTurn: current ? Boolean(binding.attemptedTurn) : false,
    });
    return items.map(item => ({ ...item, conversationVersion: selected.version }));
  }
  const messages = [];
  for (const version of [...versions].reverse()) {
    const current = version.current;
    if (!current && !(version.turnIds || []).length) continue;
    try {
      const items = await readAntigravityJournal(directory, providerDir, version.nativeThreadId, {
        workspace: binding?.workspace,
        strictMissing: !current && (version.turnIds || []).length > 0,
        attemptedTurn: current ? Boolean(binding.attemptedTurn) : false,
      });
      messages.unshift(...items.map(item => ({ ...item, conversationVersion: version.version })));
    } catch (error) {
      if (!current && error?.missingArchive) break;
      throw error;
    }
    if (messages.length >= limit) break;
  }
  return Number.isFinite(limit) ? messages.slice(-limit) : messages;
}
function coldAntigravityState(directory, id, binding) {
  const key = binding.agyBinding || id;
  if (!/^[a-f0-9-]{36}$/i.test(key)) return {};
  const file = path.join(directory, binding.runtimeProvider === "deepseek" ? "deepseek" : "antigravity", key + ".json");
  try {
    if (realpathSync(file) !== file) return {};
    const state = JSON.parse(readFileSync(file, "utf8"));
    const items = Array.isArray(state.items) ? state.items : [];
    const uncertain = items.some(item => item.status === "inProgress");
    const turnStatus = uncertain ? "interrupted" : state.turnStatus || null;
    const stopped = Boolean(state.recovery?.stopped ?? state.stopped);
    const lastTurnId = state.lastTurnId || items.at(-1)?.turnId || null;
    const completedResult = turnStatus === "completed" && lastTurnId ? { key: lastTurnId, unread: true } : null;
    return {
      stopped,
      status: sessionStatus({ active: false, retrying: false, turnStatus }),
      historyEpoch: state.epoch,
      turnStatus,
      completedResult,
    };
  } catch (error) {
    return error.code === "ENOENT" && !binding.attemptedTurn ? { stopped: false, status: "idle", turnStatus: null, completedResult: null } : {};
  }
}
module.exports = { coldAntigravityHistory, coldAntigravityState };
