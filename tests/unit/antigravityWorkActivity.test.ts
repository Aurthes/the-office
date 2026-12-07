// @vitest-environment node
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { workAction } = require("../../server/codex-work-activity");
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime");

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));

const workContext = {
  task: (id: string, phaseId?: string) =>
    id === "task-uuid" ? { code: "T387", title: "AGY work summaries", phaseTitle: phaseId === "phase-uuid" ? "Rolling summaries" : undefined, phaseKnown: !phaseId || phaseId === "phase-uuid" } : undefined,
  question: (id: string) => (id === "q-1" ? "Show rolling AGY status" : undefined),
  agent: (id: string) => (id === "head-uuid" ? "Office-Head" : undefined),
};

function runtimeFixture() {
  const workspace = mkdtempSync(path.join(tmpdir(), "t387-agy-work-"));
  dirs.push(workspace);
  const row = { id: "worker3", name: "worker3", workspace, settings: {} };
  let finishPrompt!: (value: unknown) => void;
  let promptStarted!: () => void;
  const started = new Promise<void>(resolve => { promptStarted = resolve; });
  const wire = {
    failure: null,
    answer: vi.fn(),
    notify: vi.fn(),
    reject: vi.fn(),
    call: vi.fn(async (method: string) => {
      if (method === "session/new") return { sessionId: "acp-session-1", configOptions: [] };
      if (method === "session/prompt") {
        promptStarted();
        return new Promise(resolve => { finishPrompt = resolve; });
      }
      return {};
    }),
  };
  const runtime = new AntigravitySessionRuntime({
    directory: workspace,
    store: { get: () => row, save: vi.fn(), contextPacket: () => ({ contextText: "", questionText: "" }) },
    replyContext: { record: vi.fn(), prepare: vi.fn(), decorate: (_id: string, items: unknown[]) => items },
    taskScope: () => ({}),
    publish: vi.fn(),
    mcpForSession: () => ({ server: { name: "office_tasks" } }),
    workContext,
  });
  Object.assign(runtime, {
    wire,
    agentCapabilities: { sessionCapabilities: { close: true } },
    ready: () => true,
    client: async () => ({ client: wire, capabilities: runtime.agentCapabilities }),
  });
  const emit = (update: Record<string, unknown>) =>
    runtime.frame({ method: "session/update", params: { sessionId: "acp-session-1", update } }, wire);
  return { runtime, row, wire, workspace, started, finishPrompt: (reason = "end_turn") => finishPrompt({ stopReason: reason }), emit };
}

describe("Antigravity ACP zero-token workAction mapping", () => {
  it("reuses Office, shell, file, search, web, and subagent classifiers without leaking secrets", () => {
    expect(workAction({
      type: "acpToolCall",
      name: "mcp_office_tasks_8f3da5ef_todo_edit",
      rawInput: { id: "task-uuid", phasePatch: { id: "phase-uuid", notes: "PRIVATE_NOTES" } },
    }, workContext)).toEqual({ key: "Updating phase notes", target: "T387 · Rolling summaries" });

    expect(workAction({
      type: "acpToolCall",
      name: "mcp_office_tasks_session_send",
      rawInput: { threadId: "head-uuid", message: "SECRET_BODY" },
    }, workContext)).toEqual({ key: "Contacting a colleague", target: "Office-Head" });

    expect(workAction({
      type: "acpToolCall",
      name: "default_api:run_command",
      kind: "execute",
      rawInput: { CommandLine: "./node_modules/.bin/vitest run tests/unit/sessionTranscript.test.ts", toolSummary: "Run tests" },
    })).toEqual({ key: "Running checks", target: "sessionTranscript.test.ts" });

    expect(workAction({
      type: "acpToolCall",
      name: "run_command",
      kind: "execute",
      rawInput: { CommandLine: "custom-cli --flag", toolSummary: "Check cluster health" },
    })).toEqual({ key: "Running a command", target: "Check cluster health" });

    expect(workAction({
      type: "acpToolCall",
      name: "run_command",
      kind: "execute",
      rawInput: { CommandLine: "curl -H 'Authorization: Bearer sk-secret'", toolSummary: "Bearer sk-secret" },
    })).toEqual({ key: "Running a command" });

    expect(workAction({
      type: "acpToolCall",
      name: "read_file",
      kind: "read",
      rawInput: { Path: "/Users/ys/workspace/claw3d/src/features/office/components/SessionTranscript.tsx" },
    })).toEqual({ key: "Reading files", target: "SessionTranscript.tsx" });

    expect(workAction({
      type: "acpToolCall",
      name: "read_file",
      kind: "read",
      rawInput: { Path: "/Users/ys/workspace/claw3d/docs/diagram.png" },
    })).toEqual({ key: "Viewing an image", target: "diagram.png" });

    expect(workAction({
      type: "acpToolCall",
      name: "edit_file",
      kind: "edit",
      rawInput: { Path: "/Users/ys/workspace/claw3d/server/codex-work-activity.js" },
    })).toEqual({ key: "Editing files", target: "codex-work-activity.js" });

    expect(workAction({
      type: "acpToolCall",
      name: "grep_search",
      kind: "search",
      rawInput: { Query: "workActivity", SearchPath: "/Users/ys/workspace/claw3d/server" },
    })).toEqual({ key: "Searching files", target: "workActivity · server" });

    expect(workAction({
      type: "acpToolCall",
      name: "search_web",
      rawInput: { query: "Agent Client Protocol tool_call" },
    })).toEqual({ key: "Searching the web", target: "Agent Client Protocol tool_call" });

    expect(workAction({
      type: "acpToolCall",
      name: "read_url_content",
      kind: "fetch",
      rawInput: { Url: "https://agentclientprotocol.com/protocol/v1/updates" },
    })).toEqual({ key: "Reading a web page", target: "agentclientprotocol.com" });

    expect(workAction({
      type: "acpToolCall",
      name: "invoke_subagent",
      rawInput: { Role: "Codebase Researcher", Prompt: "PRIVATE_PROMPT" },
    })).toEqual({ key: "Working with another agent", target: "Codebase Researcher" });

    expect(workAction({
      type: "acpToolCall",
      name: "unknown_tool",
      title: "Reading token=secret",
    })).toEqual({ key: "Using a tool" });
  });
});

describe("AntigravitySessionRuntime rolling workActivity", () => {
  it("tracks active, parallel, completed, approval, and finished states without leaking internal classifier state", async () => {
    const f = runtimeFixture();
    const sent = f.runtime.send("worker3", "Check rolling status", "req-1");
    expect(sent.status).toBe("submitted");
    const turnId = sent.turnId;
    await f.started;

    expect(f.runtime.snapshot("worker3").workActivity).toEqual({
      turnId,
      key: "Working on the response",
      parallel: 0,
    });

    f.emit({
      sessionUpdate: "tool_call",
      toolCallId: "call-read",
      name: "read_file",
      kind: "read",
      title: "Read /Users/ys/workspace/claw3d/src/SessionTranscript.tsx\nline 1-50",
      rawInput: { Path: "/Users/ys/workspace/claw3d/src/SessionTranscript.tsx" },
      status: "in_progress",
    });
    expect(f.runtime.snapshot("worker3").workActivity).toEqual({
      turnId,
      key: "Reading files",
      target: "SessionTranscript.tsx",
      parallel: 1,
    });

    // Second parallel tool starts with minimal metadata, then refines on tool_call_update.
    f.emit({
      sessionUpdate: "tool_call",
      toolCallId: "call-cmd",
      name: "run_command",
      kind: "execute",
      title: "Run checks",
      status: "in_progress",
    });
    expect(f.runtime.snapshot("worker3").workActivity).toEqual({
      turnId,
      key: "Running a command",
      parallel: 2,
    });

    f.emit({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-cmd",
      rawInput: { CommandLine: "./node_modules/.bin/vitest run tests/unit/workActivityTranscript.test.ts" },
      status: "in_progress",
    });
    expect(f.runtime.snapshot("worker3").workActivity).toEqual({
      turnId,
      key: "Running checks",
      target: "workActivityTranscript.test.ts",
      parallel: 2,
    });

    // Complete second tool -> falls back to still-running first tool.
    f.emit({ sessionUpdate: "tool_call_update", toolCallId: "call-cmd", status: "completed" });
    expect(f.runtime.snapshot("worker3").workActivity).toEqual({
      turnId,
      key: "Reading files",
      target: "SessionTranscript.tsx",
      parallel: 1,
    });

    // Complete first tool -> reports single latest completed action as lastAction.
    f.emit({ sessionUpdate: "tool_call_update", toolCallId: "call-read", status: "completed" });
    expect(f.runtime.snapshot("worker3").workActivity).toEqual({
      turnId,
      key: "Working on the response",
      parallel: 0,
      lastAction: { key: "Reading files", target: "SessionTranscript.tsx" },
    });

    // Permission request takes priority over generic working state.
    f.runtime.frame({
      id: 42,
      method: "session/request_permission",
      params: {
        sessionId: "acp-session-1",
        toolCall: { name: "run_command", title: "Run deploy" },
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
      },
    }, f.wire);
    expect(f.runtime.snapshot("worker3").workActivity).toEqual({ turnId, key: "Waiting for approval" });

    // Internal classifier metadata must not leak into snapshot items.
    const snapItems = f.runtime.snapshot("worker3").items;
    const readItem = snapItems.find((item: { id: string }) => item.id.endsWith(":tool-0"));
    expect(readItem.workSummary).toEqual({ key: "Reading files", target: "SessionTranscript.tsx" });
    expect(readItem).not.toHaveProperty("workAction");
    expect(readItem).not.toHaveProperty("workStartedVersion");
    expect(readItem).not.toHaveProperty("rawTool");

    // Finish turn -> workActivity clears and persisted JSON keeps only workSummary.
    f.finishPrompt("end_turn");
    await vi.waitFor(() => expect(f.runtime.snapshot("worker3").activeTurnId).toBeNull());
    expect(f.runtime.snapshot("worker3").workActivity).toBeNull();

    const saved = JSON.parse(readFileSync(path.join(f.workspace, "antigravity", "worker3.json"), "utf8"));
    const savedTool = saved.items.find((item: { id: string }) => item.id.endsWith(":tool-0"));
    expect(savedTool.workSummary).toEqual({ key: "Reading files", target: "SessionTranscript.tsx" });
    expect(savedTool).not.toHaveProperty("workAction");
    expect(savedTool).not.toHaveProperty("rawTool");
  });
});
