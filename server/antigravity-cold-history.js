"use strict";
const fs = require("node:fs/promises");
const { readFileSync, realpathSync } = require("node:fs");
const path = require("node:path");
const { unavailableContext } = require("./office-runtime-handoff");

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
    return { stopped: Boolean(state.stopped || state.items.some(item => ["unknown", "sending"].includes(item.delivery))),
      historyEpoch: state.epoch, turnStatus: state.turnStatus };
  } catch (error) {
    return error.code === "ENOENT" && !binding.attemptedTurn ? { stopped: false } : {};
  }
}
module.exports = { coldAntigravityHistory, coldAntigravityState };
