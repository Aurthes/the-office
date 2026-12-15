"use strict";
const { usesLocalJournal } = require("./office-runtime-profiles");
// Office owns identity and a metadata-only native history directory. Content
// remains in Codex and can only be read through its public APIs.
function version(row) { const value = row.conversationVersion ?? 1; if (!Number.isSafeInteger(value) || value < 1) throw new Error("Invalid Office conversation version"); return value; }
function currentConversationId(row) {
  if (usesLocalJournal(row?.runtimeProvider)) return row.agyBinding || null;
  return row?.codexThreadId || null;
}
function conversations(row) {
  const previous = row.previousConversations || [];
  const currentId = currentConversationId(row);
  if (!Array.isArray(previous) || previous.length !== version(row) - 1 || previous.some(entry => !Number.isSafeInteger(entry.version) || entry.version < 1 || entry.version >= version(row)
    || typeof entry.nativeThreadId !== "string" || !entry.nativeThreadId || !Array.isArray(entry.turnIds) || entry.turnIds.some(id => typeof id !== "string" || !id))
    || new Set(previous.map(entry => entry.version)).size !== previous.length || new Set(previous.map(entry => entry.nativeThreadId)).size !== previous.length
    || (currentId && previous.some(entry => entry.nativeThreadId === currentId))) throw new Error("This employee's retained conversation directory is invalid; refresh is disabled");
  return [...(row.previousConversations || []).map(entry => ({ ...entry, current: false })),
    ...(currentId ? [{ version: version(row), nativeThreadId: currentId, historyEpoch: row.historyEpoch || "0", current: true, ...(usesLocalJournal(row.runtimeProvider) ? { provider: row.runtimeProvider } : {}) }] : [])];
}
function conversation(row, selected) {
  const result = conversations(row).find(entry => entry.version === (selected ?? version(row)));
  if (!result) throw new Error("This employee's conversation version is unavailable");
  return result;
}
function forTurn(row, turnId) {
  conversations(row);
  const found = (row.previousConversations || []).filter(entry => entry.turnIds.includes(turnId));
  if (found.length > 1) throw new Error("Historical turn identity is ambiguous");
  return found[0] || conversation(row);
}
const fail = message => Object.assign(new Error(message), { code: "SESSION_VERSION_CHANGED" });
module.exports = { version, currentConversationId, conversations, conversation, forTurn, versionChanged: fail };
