"use strict";
const fs = require("node:fs/promises");
const { readFileSync, realpathSync } = require("node:fs");
const path = require("node:path");
const { unavailableContext } = require("./office-runtime-handoff");
const { sessionStatus } = require("./office-session-recovery");

async function coldAntigravityHistory(directory, id, binding) {
  const key = binding.agyBinding || id;
  if (!/^[a-f0-9-]{36}$/i.test(key)) throw unavailableContext();
  const file = path.join(directory, "antigravity", key + ".json");
  const resolved = await fs.realpath(file).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!resolved) {
    if (binding.attemptedTurn) throw unavailableContext();
    return [];
  }
  if (resolved !== file) throw unavailableContext();
  const state = JSON.parse(await fs.readFile(file, "utf8"));
  if (!Array.isArray(state.items) || state.items.some(item => item.status === "inProgress" || ["sending", "unknown"].includes(item.delivery))) throw unavailableContext();
  return state.items.filter(item => ["user", "assistant"].includes(item.role) && item.phase !== "commentary" && item.status === "completed");
}
function coldAntigravityState(directory, id, binding) {
  const key = binding.agyBinding || id;
  if (!/^[a-f0-9-]{36}$/i.test(key)) return {};
  const file = path.join(directory, "antigravity", key + ".json");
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
