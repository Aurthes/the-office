"use strict";

const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { antigravityEnvironment } = require("./antigravity-acp-client");

const run = promisify(execFile);
const text = value => typeof value === "string" && value.trim() ? value.trim().slice(0, 400) : null;
const time = value => typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) &&
  Number.isFinite(Date.parse(value)) ? value : null;
const remaining = value => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;

function classifyFailure(...outputs) {
  const value = outputs.filter(output => typeof output === "string").join("\n").slice(0, 16_384);
  if (/(?:not (?:logged|signed) in|please (?:log|sign) in|(?:login|authentication) required)/i.test(value)) return "sign_in_required";
  if (/(?:unknown|unrecognized|invalid) command\s*[: ]\s*["'\x60]?usage\b|unknown flag:\s*--output-format\b/i.test(value)) return "unavailable";
  return "failed";
}

function projectQuota(stdout) {
  let payload;
  try { payload = JSON.parse(stdout); }
  catch { return { status: classifyFailure(stdout) }; }
  if (payload?.status !== "SUCCESS") return { status: classifyFailure(payload?.response, payload?.error?.message) };
  if (payload.conversation_id !== "" || payload.num_turns !== 0 ||
      !["usage", "/usage", "quota", "/quota"].includes(payload.command?.name) ||
      !Array.isArray(payload.command.data?.groups)) return { status: "unavailable" };
  const groups = payload.command.data.groups.slice(0, 48).filter(row => row && typeof row === "object").map(group => ({
    name: text(group.name),
    description: text(group.description),
    buckets: Array.isArray(group.buckets) ? group.buckets.slice(0, 48).filter(row => row && typeof row === "object").map(bucket => ({
      id: text(bucket.id), name: text(bucket.name), description: text(bucket.description), window: text(bucket.window),
      remainingFraction: remaining(bucket.remaining_fraction), resetTime: time(bucket.reset_time),
    })) : null,
  }));
  return { status: groups.length ? "available" : "unavailable", groups, fetchedAt: new Date().toISOString() };
}

async function readAntigravityQuota(command, exec = run) {
  let cwd;
  try {
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), "office-agy-quota-"));
    const { stdout } = await exec(command, ["usage", "--output-format", "json"], {
      cwd, env: antigravityEnvironment(), timeout: 12_000, maxBuffer: 128 * 1024, killSignal: "SIGKILL",
    });
    return projectQuota(stdout);
  } catch (error) {
    return { status: error.killed || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "failed" : classifyFailure(error.stdout, error.stderr) };
  } finally {
    if (cwd) await fs.rm(cwd, { recursive: true, force: true });
  }
}

module.exports = { readAntigravityQuota, projectQuota };
