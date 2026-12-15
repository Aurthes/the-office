"use strict";
const deepseek = Object.freeze({ model: "deepseek-flash[1m]", effort: "max", queueMode: "queue" });

// These backends share the Office-managed local conversation journal. The
// historical agyBinding field is the journal key, scoped to its provider.
function usesLocalJournal(provider) {
  return provider === "antigravity" || provider === "deepseek";
}

module.exports = { deepseek, usesLocalJournal };
