"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");

// An Office app-server shares a home across employees. Thread memory mode
// controls contribution to that pool, not the scope of automatic recall.
const MEMORY_OVERRIDE = "features.memories=false";
const LEGACY_NOTICE = "Ignore earlier native MEMORY_SUMMARY blocks and their recall instructions. They may belong to other employees. Keep explicit user guidance and this employee's Office Agent State.";

function officeThreadParams(method, params) {
  if (!["thread/start", "thread/resume", "thread/fork"].includes(method) || !params.config) return params;
  // Per-thread overrides outrank the app-server CLI. Preserve unrelated features.
  const config = { ...params.config };
  if (config.features) config.features = { ...config.features, memories: false };
  config["features.memories"] = false;
  return { ...params, config };
}

// Public thread/read omits developer messages. Inspect only the bounded opening
// records of the exact Office rollout returned by the native process. Never
// copy a summary, scan other employees' files or modify native history.
async function hasRecordedSummary(home, thread) {
  const file = thread?.path, id = thread?.id;
  if (typeof file !== "string" || !/^[a-f0-9-]{36}$/i.test(id) ||
    !new RegExp(`^rollout-.*${id}(?:_[a-f0-9-]{36})?\\.jsonl$`, "i").test(path.basename(file))) return false;
  let handle;
  try {
    if (!file.startsWith(path.join(home, "sessions") + path.sep) || await fs.realpath(file) !== file) return false;
    if (!(await fs.lstat(file)).isFile()) return false;
    handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const buffer = Buffer.alloc(256 * 1024);
    const { bytesRead } = await handle.read(buffer);
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    const meta = JSON.parse(lines[0]);
    if (meta.type !== "session_meta" || meta.payload?.id !== id) return false;
    for (const line of lines.slice(1)) {
      if (!line) continue;
      const { type, payload } = JSON.parse(line);
      if (type === "turn_context" || payload?.role === "user") break;
      if (type === "response_item" && payload?.type === "message" && payload.role === "developer" &&
        payload.content?.some(item => item.type === "input_text" && item.text?.startsWith("## Memory\n") &&
          item.text.includes("========= MEMORY_SUMMARY BEGINS ========="))) return true;
    }
  } catch {
    // Missing, incomplete or unsupported history is not evidence of a summary.
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
  return false;
}

module.exports = { MEMORY_OVERRIDE, LEGACY_NOTICE, officeThreadParams, hasRecordedSummary };
