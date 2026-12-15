// Separate SDK home for each employee. Move only the SDK-created branch,
// never the parent's settings, tool permissions or login.
import { forkSession } from "@anthropic-ai/claude-agent-sdk";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";

const home = process.env.CLAUDE_CONFIG_DIR;
const parent = process.argv[2];
const { sessionId } = await forkSession(parent);
if (!/^[0-9a-f-]{36}$/i.test(sessionId) || sessionId === parent) throw Error("Invalid fork");
const projects = path.join(home, "projects");
const target = path.join(path.dirname(home), sessionId);
const file = sessionId + ".jsonl";
const entries = await readdir(projects, { withFileTypes: true });
for (const entry of entries) {
  if (!entry.isDirectory()) continue;
  const source = path.join(projects, entry.name, file);
  if (!(await readdir(path.dirname(source))).includes(file)) continue;
  await mkdir(target, { mode: 0o700 });
  try {
    const dest = path.join(target, "projects", entry.name);
    await mkdir(dest, { recursive: true, mode: 0o700 });
    await rename(source, path.join(dest, file));
    process.stdout.write(sessionId);
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
  break;
}
