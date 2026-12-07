// @vitest-environment node
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

const { AntigravitySessionRuntime } = createRequire(import.meta.url)("../../server/antigravity-session-runtime");

it("projects only structured parent delegation facts and keeps one activity after the parent turn", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "office-delegation-"));
  try {
    const publish = vi.fn(), parent = { id: "parent" }, other = { id: "other" };
    const options = { directory, publish, store: { get: (id: string) => id === "parent" ? parent : other } };
    const runtime = new AntigravitySessionRuntime(options), state = runtime.data(parent);
    const tool = { id: "parent-turn:tool-0" };
    runtime.observeDelegation(parent, state, { id: "unrelated" }, { sessionUpdate: "tool_call",
      name: "other_tool", title: "Run invoke_subagent", status: "completed" });
    runtime.observeDelegation(parent, state, tool, { sessionUpdate: "tool_call", name: "invoke_subagent",
      rawInput: { Role: "Research" }, status: "in_progress" });
    runtime.observeDelegation(parent, state, tool, { sessionUpdate: "tool_call_update", status: "completed" });
    runtime.observeDelegation(parent, state, tool, { sessionUpdate: "tool_call_update", status: "in_progress" });
    const activities = [{ id: tool.id, title: "Research", phase: "callFinished" }];
    expect(runtime.listSubagents({ threadId: "parent" })).toEqual({ threadId: "parent", agents: [], activities });
    expect(runtime.listSubagents({ threadId: "other" })).toEqual({ threadId: "other", agents: [], activities: [] });
    expect(publish.mock.calls.map(([fact]) => [fact.threadId, fact.activity.id, fact.activity.phase])).toEqual([
      ["parent", tool.id, "requested"], ["parent", tool.id, "callFinished"],
    ]);
    runtime.save(state);
    expect(new AntigravitySessionRuntime(options).listSubagents({ threadId: "parent" }).activities).toEqual(activities);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
