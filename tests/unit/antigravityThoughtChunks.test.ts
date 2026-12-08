import React from "react";
import { createRequire } from "node:module";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionTranscript } from "../../src/features/office/components/SessionTranscript";

const require = createRequire(import.meta.url);
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime");
const { coldAntigravityHistory, coldAntigravityState } = require("../../server/antigravity-cold-history");

const dirs: string[] = [];
afterEach(() => {
  cleanup();
  dirs.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true }));
});

function createRuntimeFixture() {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-thought-chunks-")));
  dirs.push(directory);
  const agyBinding = "00000000-0000-4000-8000-000000000386";
  const row = { id: "worker4", workspace: directory, agyBinding, settings: {} };
  const publish = vi.fn();
  const record = vi.fn();
  const promptResolvers: Array<(result: { stopReason: string }) => void> = [];
  const promptStarted: Array<() => void> = [];
  const call = vi.fn((method: string) => {
    if (method === "session/new") return Promise.resolve({ sessionId: "native-1", configOptions: [] });
    if (method === "session/prompt") {
      promptStarted.shift()?.();
      return new Promise<{ stopReason: string }>(resolve => { promptResolvers.push(resolve); });
    }
    throw new Error(`Unexpected ACP method: ${method}`);
  });
  const wire = { call, notify: vi.fn(), answer: vi.fn(), reject: vi.fn(), failure: null };
  const capabilities = { sessionCapabilities: { close: true } };
  const runtime = new AntigravitySessionRuntime({
    directory,
    publish,
    store: { get: () => row, save: vi.fn(), contextPacket: () => ({ contextText: "", questionText: "" }) },
    replyContext: { record, prepare: vi.fn(), decorate: (_id: string, items: unknown[]) => items },
    taskScope: () => ({ todoId: null, runningPhaseId: null, activityId: null, handoffId: null, activityRole: null, activityTurnId: null }),
    instructions: "",
    mcpForSession: () => ({ server: { name: "fixture" }, close: vi.fn() }),
  });
  Object.assign(runtime, { wire, agentCapabilities: capabilities, ready: () => true, client: async () => ({ client: wire, capabilities }) });

  const waitForNextPrompt = () => new Promise<void>(resolve => { promptStarted.push(resolve); });
  const emitUpdate = (update: Record<string, unknown>) => {
    runtime.frame({ method: "session/update", params: { sessionId: "native-1", update } }, wire);
  };
  const finishPrompt = (stopReason = "end_turn") => {
    const resolve = promptResolvers.shift();
    if (!resolve) throw new Error("No pending session/prompt to resolve");
    resolve({ stopReason });
  };
  return { directory, row, runtime, publish, record, emitUpdate, waitForNextPrompt, finishPrompt };
}

it("captures agent_thought_chunk segments, splits on interleaving, skips replyContext.record, completes on finish, and excludes commentary from cold history", async () => {
  const f = createRuntimeFixture();
  const started = f.waitForNextPrompt();
  const sent = f.runtime.send(f.row.id, "Investigate timeout", "req-1");
  await started;

  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking " } });
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "the logs." } });

  let state = f.runtime.data(f.row);
  const firstThoughts = state.items.filter((item: { phase?: string }) => item.phase === "commentary");
  expect(firstThoughts).toHaveLength(1);
  expect(firstThoughts[0]).toMatchObject({
    id: `${sent.turnId}:thought-0`,
    turnId: sent.turnId,
    role: "assistant",
    phase: "commentary",
    content: "Checking the logs.",
    status: "inProgress",
  });
  // confirmSingle recorded the user input, never the thought chunk.
  expect(f.record.mock.calls.map(([, item]) => item.role)).toEqual(["user"]);

  f.emitUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "read_file app.log", status: "in_progress" });
  f.emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" });
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Found timeout. " } });
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Drafting summary." } });
  f.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Service timed out on port 3000." } });
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Post-answer note." } });
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", messageId: "th-id-2", content: { type: "text", text: "Scoped thought" } });
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", messageId: "th-id-2", content: { type: "text", text: " continued." } });

  // replyContext.record must only see user input and agent_message_chunk, never thought items.
  expect(f.record.mock.calls.map(([, item]) => item.id)).toEqual([state.items[0].id, `${sent.turnId}:msg-0`]);

  const versionsBeforeFinish = state.items
    .filter((item: { phase?: string }) => item.phase === "commentary")
    .map((item: { version: number }) => item.version);

  f.finishPrompt("end_turn");
  await new Promise(resolve => setTimeout(resolve, 10));

  state = f.runtime.data(f.row);
  expect(state.turn).toBeNull();
  expect(state.turnStatus).toBe("completed");
  expect(state.items.map((item: { id: string; role: string; phase?: string; content: string; status: string }) => ({
    id: item.id, role: item.role, phase: item.phase, content: item.content, status: item.status,
  }))).toEqual([
    { id: state.items[0].id, role: "user", phase: undefined, content: "Investigate timeout", status: "completed" },
    { id: `${sent.turnId}:thought-0`, role: "assistant", phase: "commentary", content: "Checking the logs.", status: "completed" },
    { id: `${sent.turnId}:tool-0`, role: "tool", phase: undefined, content: "read_file app.log", status: "completed" },
    { id: `${sent.turnId}:thought-1`, role: "assistant", phase: "commentary", content: "Found timeout. Drafting summary.", status: "completed" },
    { id: `${sent.turnId}:msg-0`, role: "assistant", phase: undefined, content: "Service timed out on port 3000.", status: "completed" },
    { id: `${sent.turnId}:thought-2`, role: "assistant", phase: "commentary", content: "Post-answer note.", status: "completed" },
    { id: `${sent.turnId}:thought-3`, role: "assistant", phase: "commentary", content: "Scoped thought continued.", status: "completed" },
  ]);

  const finishedThoughts = state.items.filter((item: { phase?: string }) => item.phase === "commentary");
  finishedThoughts.forEach((item: { version: number }, index: number) => {
    expect(item.version).toBeGreaterThan(versionsBeforeFinish[index]);
  });

  // Cold history skips commentary thoughts just like Codex cold history.
  const cold = await coldAntigravityHistory(f.directory, f.row.id, { agyBinding: f.row.agyBinding });
  expect(cold.map((item: { role: string; content: string }) => [item.role, item.content])).toEqual([
    ["user", "Investigate timeout"],
    ["assistant", "Service timed out on port 3000."],
  ]);
});

it("ignores empty or non-text thought updates, caps segments at 32000 chars, splits on steer, and preserves active thought across prior tool_call_update", async () => {
  const f = createRuntimeFixture();
  const started1 = f.waitForNextPrompt();
  const sent = f.runtime.send(f.row.id, "Check status", "req-1");
  await started1;

  // Empty / non-text updates should still confirmSingle but never create empty thought items.
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" } });
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "image", data: "abc" } });
  expect(f.record).toHaveBeenCalledTimes(1);
  expect(f.runtime.data(f.row).items.filter((item: { phase?: string }) => item.phase === "commentary")).toHaveLength(0);

  // Cap at 32,000 chars with truncated flag and avoid redundant version bumps once saturated.
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "a".repeat(31_995) } });
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "bcdefghij" } });
  const state = f.runtime.data(f.row);
  const capped = state.items.find((item: { id: string }) => item.id === `${sent.turnId}:thought-0`);
  expect(capped.content).toHaveLength(32_000);
  expect(capped.content.endsWith("bcdef")).toBe(true);
  expect(capped.truncated).toBe(true);

  const versionAfterCap = state.version;
  const publishCountAfterCap = f.publish.mock.calls.length;
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "extra overflow" } });
  expect(state.version).toBe(versionAfterCap);
  expect(f.publish.mock.calls.length).toBe(publishCountAfterCap);

  // A human steer starts a fresh thought segment below the steer message.
  const started2 = f.waitForNextPrompt();
  f.runtime.send(f.row.id, "Also check tests", "req-2");
  await started2;
  f.emitUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-steer", title: "run vitest", status: "in_progress" });
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Watching test run" } });
  f.emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-steer", status: "completed" });
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: " — all green." } });

  const afterSteer = state.items.map((item: { role: string; phase?: string; content: string }) => [item.role, item.phase || null, item.content.slice(0, 40)]);
  expect(afterSteer).toEqual([
    ["user", null, "Check status"],
    ["assistant", "commentary", "a".repeat(40)],
    ["user", null, "Also check tests"],
    ["tool", null, "run vitest"],
    ["assistant", "commentary", "Watching test run — all green."],
  ]);

  f.finishPrompt("end_turn");
  f.finishPrompt("end_turn");
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(state.items.every((item: { status: string }) => item.status === "completed")).toBe(true);
});

it.each([
  ["cancelled", "interrupted"],
  ["max_tokens", "failed"],
])("transitions inProgress thought items when stopReason is %s to %s on finish()", async (stopReason, expectedStatus) => {
  const f = createRuntimeFixture();
  const started = f.waitForNextPrompt();
  const sent = f.runtime.send(f.row.id, "Work on task", "req-1");
  await started;

  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Working through steps..." } });
  const thought = f.runtime.data(f.row).items.find((item: { id: string }) => item.id === `${sent.turnId}:thought-0`);
  expect(thought.status).toBe("inProgress");

  f.finishPrompt(stopReason);
  await new Promise(resolve => setTimeout(resolve, 10));

  expect(thought.status).toBe(expectedStatus);
  expect(f.runtime.data(f.row).turnStatus).toBe(expectedStatus);
});

it("renders captured Antigravity thought segments inside Work process without polluting final answers or forkPoints", async () => {
  const f = createRuntimeFixture();
  const started = f.waitForNextPrompt();
  const sent = f.runtime.send(f.row.id, "Diagnose outage", "req-1");
  await started;

  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Step 1: inspect gateway logs." } });
  f.emitUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "tail -n 20 gateway.log", status: "in_progress" });
  f.emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" });
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Step 2: confirmed upstream timeout." } });
  f.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Root cause: upstream timeout." } });
  f.finishPrompt("end_turn");
  await new Promise(resolve => setTimeout(resolve, 10));

  const messages = f.runtime.history(f.row.id).messages;
  const onForkFrom = vi.fn();
  const view = render(React.createElement(SessionTranscript, { messages, runtimeLabel: "Antigravity", onForkFrom }));

  // Thought segments stay folded inside Work process; final answer is the sole assistant article and fork point.
  const work = screen.getByLabelText("Work process") as HTMLDetailsElement;
  expect(work.open).toBe(false);
  expect(screen.getByText("Work process · 3 items")).toBeTruthy();
  expect(screen.queryByText("Step 1: inspect gateway logs.")).toBeNull();
  expect(screen.queryByText("Step 2: confirmed upstream timeout.")).toBeNull();

  const assistantArticles = screen.getAllByRole("article", { name: "Antigravity" });
  expect(assistantArticles).toHaveLength(1);
  expect(assistantArticles[0]).toHaveTextContent("Root cause: upstream timeout.");

  const forkButtons = screen.getAllByRole("button", { name: "Fork from here" });
  expect(forkButtons).toHaveLength(1);
  expect(forkButtons[0].closest("article")).toBe(assistantArticles[0]);
  fireEvent.click(forkButtons[0]);
  expect(onForkFrom).toHaveBeenCalledExactlyOnceWith(sent.turnId);

  // Expanding Work process reveals both thought segments interleaved around Tool calls.
  fireEvent.click(screen.getByText("Work process · 3 items"));
  expect(await within(work).findByText("Step 1: inspect gateway logs.")).toBeVisible();
  expect(within(work).getByText("Step 2: confirmed upstream timeout.")).toBeVisible();
  expect(within(work).getByText("Tool calls · 1 items")).toBeVisible();

  // A turn with only thoughts and tools (no final answer) must not create an assistant article or fork point.
  const thoughtsOnly = messages.filter((item: { id: string }) => item.id !== `${sent.turnId}:msg-0`);
  view.rerender(React.createElement(SessionTranscript, { messages: thoughtsOnly, runtimeLabel: "Antigravity", onForkFrom }));
  expect(screen.queryAllByRole("article", { name: "Antigravity" })).toHaveLength(0);
  expect(screen.queryAllByRole("button", { name: "Fork from here" })).toHaveLength(0);
});

it("segments agent_message_chunk without messageId across intervening tools, thoughts, and steered inputs", async () => {
  const f = createRuntimeFixture();
  const started1 = f.waitForNextPrompt();
  const first = f.runtime.send(f.row.id, "First prompt", "req-seg-1");
  await started1;

  // Contiguous chunks merge into msg-0; empty chunks are ignored.
  f.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } });
  f.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First " } });
  f.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply." } });

  // Tool call + thought in between must open a new msg-1 bubble instead of appending back to msg-0.
  f.emitUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "run check", status: "in_progress" });
  f.emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" });
  f.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Evaluating follow-up." } });
  f.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Second reply after tool." } });

  // Steered user input into the same turn must also force a new msg-2 bubble at the bottom.
  const started2 = f.waitForNextPrompt();
  f.runtime.send(f.row.id, "Steered follow-up", "req-seg-2");
  await started2;
  f.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Third reply after steer." } });

  f.finishPrompt("end_turn");
  f.finishPrompt("end_turn");
  await new Promise(resolve => setTimeout(resolve, 10));

  const messages = f.runtime.history(f.row.id).messages;
  const assistantReplies = messages.filter((item: { role: string; phase?: string }) => item.role === "assistant" && item.phase !== "commentary");
  expect(assistantReplies.map((item: { id: string; content: string; status: string }) => ({ id: item.id, content: item.content, status: item.status }))).toEqual([
    { id: `${first.turnId}:msg-0`, content: "First reply.", status: "completed" },
    { id: `${first.turnId}:msg-1`, content: "Second reply after tool.", status: "completed" },
    { id: `${first.turnId}:msg-2`, content: "Third reply after steer.", status: "completed" },
  ]);
  expect(messages.at(-1)).toMatchObject({ id: `${first.turnId}:msg-2`, content: "Third reply after steer." });

  const recordedAssistantIds = f.record.mock.calls
    .map(args => args[1] as { id: string; role: string })
    .filter(item => item.role === "assistant")
    .map(item => item.id);
  expect(recordedAssistantIds).toEqual([`${first.turnId}:msg-0`, `${first.turnId}:msg-1`, `${first.turnId}:msg-2`]);
});

it("exposes completedResult and turnStatus on Antigravity live and cold states for unread completion badges", async () => {
  const f = createRuntimeFixture();
  expect(f.runtime.state(f.row.id)).toMatchObject({ status: "idle", turnStatus: null, completedResult: null });

  const started1 = f.waitForNextPrompt();
  const t1 = f.runtime.send(f.row.id, "Run task", "req-status-1");
  await started1;
  expect(f.runtime.state(f.row.id)).toMatchObject({ status: "running", turnStatus: "inProgress", completedResult: null });

  f.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
  f.finishPrompt("end_turn");
  await new Promise(resolve => setTimeout(resolve, 10));

  expect(f.runtime.state(f.row.id)).toMatchObject({
    status: "idle",
    turnStatus: "completed",
    completedResult: { key: t1.turnId, unread: true },
  });
  expect(coldAntigravityState(f.directory, f.row.id, f.row)).toMatchObject({
    status: "idle",
    turnStatus: "completed",
    completedResult: { key: t1.turnId, unread: true },
  });

  // Starting a second turn clears completedResult; failing keeps completedResult null.
  const started2 = f.waitForNextPrompt();
  f.runtime.send(f.row.id, "Fail next", "req-status-2");
  await started2;
  expect(f.runtime.state(f.row.id)).toMatchObject({ status: "running", turnStatus: "inProgress", completedResult: null });

  f.finishPrompt("max_tokens");
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(f.runtime.state(f.row.id)).toMatchObject({ turnStatus: "failed", completedResult: null });
  expect(coldAntigravityState(f.directory, f.row.id, f.row)).toMatchObject({ turnStatus: "failed", completedResult: null });
});
