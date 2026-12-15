"use strict";
const deepseek = Object.freeze({ model: "deepseek-flash[1m]", effort: "max", queueMode: "steer", accessMode: "default" });

const deepseekOverrides = Object.freeze({
  ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
  ANTHROPIC_MODEL: deepseek.model,
  ANTHROPIC_DEFAULT_OPUS_MODEL: deepseek.model,
  ANTHROPIC_DEFAULT_SONNET_MODEL: deepseek.model,
  ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek-flash",
  CLAUDE_CODE_SUBAGENT_MODEL: "deepseek-flash",
  CLAUDE_CODE_EFFORT_LEVEL: deepseek.effort,
  API_TIMEOUT_MS: "3000000",
});

// These backends share the Office-managed local conversation journal. The
// historical agyBinding field is the journal key, scoped to its provider.
function usesLocalJournal(provider) {
  return provider === "antigravity" || provider === "deepseek";
}

module.exports = { deepseek, deepseekOverrides, usesLocalJournal };
