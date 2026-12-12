// @vitest-environment node
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { OfficeSessionRuntime } = require("../../server/office-session-runtime");
const { CodexSessionRuntime } = require("../../server/codex-session-runtime");
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime");
const { handle, gatewayMethods } = require("../../server/office-todo-mcp");

function fixture(backend: string) {
  const target = { id: "worker", name: "Peer", status: "running", runtimeProvider: backend, conversationVersion: 7, codexThreadId: "native" };
  const store = { data: {}, isBusy: () => true, starting: new Set(), get(id: string) {
    if (id === "lead") return { id };
    if (id !== target.id) throw Error("missing or archived");
    return target;
  }};
  const runtime = new OfficeSessionRuntime(store, backend);
  const publicText = ["old", "one", "two", "🎵".repeat(300)];
  const call = vi.fn(async () => ({ data: [
    ...publicText.map((text, i) => ({ type: "item", item: { type: "agentMessage", text, completedAtMs: i } })),
    ...["userMessage", "reasoning", "commandExecution"].map(type => ({ type: "item", item: { type, text: "private" } })),
  ] }));
  const controls = { state: () => ({ recovery: {} }), approvalCount: () => 0, questions: () => [] };
  const adapter = backend === "codex"
    ? new CodexSessionRuntime({ store, controls, native: { ready: true, call } })
    : new AntigravitySessionRuntime({ store, directory: "/unused", publish: vi.fn() });
  if (backend === "antigravity") {
    adapter.ready = () => true;
    target.status = "idle"; // Only the AGY adapter knows about the active turn.
    adapter.sessions.set(target.id, { key: target.id, turn: { id: "active" }, recovery: {}, approvals: new Map(), questions: new Map(), items: [
      ...publicText.map((content, timestamp) => ({ role: "assistant", content, timestamp, metadata: "private" })),
      { role: "assistant", phase: "commentary", content: "private" },
      { role: "tool", content: "private" }, { role: "user", content: "private" },
      { role: "assistant", inboxPending: true, content: "private" },
    ] });
  }
  runtime.records.set(backend, { adapter });
  return { runtime, target, call };
}

it.each(["codex","antigravity"])("reads only bounded public progress on %s without sending or starting a turn", async backend => {
  const { runtime, call } = fixture(backend);
  const catalog = await handle({ method: "tools/list" }, { backend, verify: null });
  const tool = catalog.tools.find((t: { name: string }) => t.name === "session_progress");
  expect(tool).toMatchObject({ annotations: { readOnlyHint: true }, _meta: { "office/permission": { effect: "read" } } });
  expect(gatewayMethods.has("session.progress")).toBe(true);
  expect(gatewayMethods.has("session.history")).toBe(false);
  const gateway = vi.fn((method: string, p: { actorId: string; threadId: string }) => {
    expect(method).toBe("session.progress");
    return runtime.progress(p.actorId, p.threadId);
  });
  const response = await handle({ method: "tools/call", params: { name: tool.name,
    arguments: { actorId: "lead", threadId: "worker" } } }, { backend, call: gateway });
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(JSON.parse(response.content[0].text)).toEqual({ threadId: "worker", name: "Peer", status: "running", updates: [
    { content: "one", timestamp: 1, truncated: false }, { content: "two", timestamp: 2, truncated: false },
    { content: "🎵".repeat(200), timestamp: 3, truncated: true },
  ] });
  expect(call.mock.calls).toEqual(backend === "codex" ? [["thread/timeline/list", { threadId: "native", limit: expect.any(Number) }]] : []);
});

it("does not report another conversation's updates after a refresh or read missing employees", async () => {
  const { runtime, target, call } = fixture("codex");
  await expect(runtime.progress("missing", target.id)).rejects.toThrow(/missing/);
  await expect(runtime.progress("lead", "archived")).rejects.toThrow(/archived/);
  expect(call).not.toHaveBeenCalled();
  const read = runtime.progress("lead", target.id);
  target.conversationVersion++;
  await expect(read).rejects.toThrow(/changed/);
});
