// Read literal assignments only. Never source a shell profile or run Claude.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deepseekOverrides } from "../server/office-runtime-profiles.js";
import { officeDataPath, importDeepSeekKey } from "../server/deepseek-credentials.js";

function parseLauncher(source) {
  const blocks = [...source.matchAll(/^_claude_deepseek\(\)[ \t]*\{[ \t]*\n([\s\S]*?)^\}[ \t]*$/gm)];
  if (blocks.length !== 1) throw new Error("Expected exactly one _claude_deepseek function in ~/.zshrc.");
  const lines = blocks[0][1]
    .trim()
    .split("\n")
    .map((line) => line.trim());
  if (lines.pop() !== 'command claude "$@"') throw new Error("Unexpected DeepSeek CLI invocation.");
  const settings = new Map();
  for (const line of lines) {
    const match = /^([A-Z_0-9]+)=(['"])([^'"$\x60\\\s]+)\2[ \t]+\\$/.exec(line);
    if (!match || settings.has(match[1])) throw new Error("Expected unique literal DeepSeek assignments.");
    settings.set(match[1], match[3]);
  }
  for (const [name, expected] of Object.entries(deepseekOverrides)) {
    if (settings.get(name) !== expected) throw new Error("Launcher differs from Office for " + name + ". No key imported.");
  }
  const token = settings.get("ANTHROPIC_AUTH_TOKEN");
  if (!token || !/^[A-Za-z0-9._-]{1,4096}$/.test(token) || settings.size !== Object.keys(deepseekOverrides).length + 1)
    throw new Error("Missing or unsupported DeepSeek credential or extra launcher settings.");
  return token;
}

try {
  const key = parseLauncher(fs.readFileSync(path.join(os.homedir(), ".zshrc"), "utf8"));
  const changed = importDeepSeekKey(officeDataPath(), key);
  console.log("All eight DeepSeek overrides match. Office key " + (changed ? "imported." : "already matches."));
} catch (error) {
  console.error(
    error.code ? "DeepSeek import failed (" + error.code + "). Check file ownership and permissions." : error.message,
  );
  process.exitCode = 1;
}
