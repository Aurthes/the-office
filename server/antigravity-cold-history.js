"use strict";
const fs = require("node:fs/promises");
const { readFileSync, realpathSync } = require("node:fs");
const path = require("node:path");
const { unavailableContext } = require("./office-runtime-handoff");
const { sessionStatus } = require("./office-session-recovery");
const { describeSessionAssets } = require("./codex-session-assets");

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

async function coldAntigravityHistory(directory, id, binding) {
  const key = binding.agyBinding || id;
  if (!/^[a-f0-9-]{36}$/i.test(key)) throw unavailableContext();
  const file = path.join(directory, binding.runtimeProvider === "deepseek" ? "deepseek" : "antigravity", key + ".json");
  const resolved = await fs.realpath(file).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!resolved) {
    if (binding.attemptedTurn) throw unavailableContext();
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
    .map(item => withColdAssets(item, binding?.workspace));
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
