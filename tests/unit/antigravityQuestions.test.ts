// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const {
  AntigravitySessionRuntime,
  parseElicitationRequest,
  buildElicitationContent,
} = require("../../server/antigravity-session-runtime");
const { OfficeSessionRuntime } = require("../../server/office-session-runtime");

const dirs: string[] = [];
const runtimes: Array<{ close: () => Promise<unknown> }> = [];

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()?.close();
  dirs.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true }));
  vi.restoreAllMocks();
});

function createRuntimeFixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agy-questions-"));
  dirs.push(directory);
  fs.mkdirSync(path.join(directory, "antigravity"), { recursive: true });
  const command = path.join(directory, "fake-agy");
  fs.writeFileSync(command, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const row: Record<string, unknown> = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Worker AGY",
    workspace: directory,
    runtimeProvider: "antigravity",
    agyBinding: "binding-v1",
  };
  const events: Array<{ type: string; [key: string]: unknown }> = [];
  const answers: Array<{ id: unknown; result: unknown }> = [];
  const notifications: Array<{ method: string; params: unknown }> = [];
  let resolvePrompt!: (value: unknown) => void;
  const wire = {
    failure: null as Error | null,
    call: vi.fn((method: string) => {
      if (method === "session/new") return Promise.resolve({ sessionId: "native-1", configOptions: [] });
      if (method === "session/prompt") return new Promise(resolve => { resolvePrompt = resolve; });
      return Promise.resolve({});
    }),
    notify: vi.fn((method: string, params: unknown) => { notifications.push({ method, params }); }),
    answer: vi.fn((id: unknown, result: unknown) => { answers.push({ id, result }); }),
    reject: vi.fn(),
    close: vi.fn(async () => {}),
  };
  const bridge = { server: { name: "office" }, close: vi.fn() };
  const runtime = new AntigravitySessionRuntime({
    command,
    directory,
    store: {
      get: (id: string) => {
        if (id !== row.id) throw new Error("not found");
        return row;
      },
      list: () => [row],
      save: () => {},
      contextPacket: () => ({}),
      data: { sessions: [row] },
    },
    publish: (event: { type: string; [key: string]: unknown }) => events.push(event),
    mcpForSession: () => bridge,
    replyContext: { decorate: (_id: string, items: unknown[]) => items, record: () => {} },
    taskScope: () => null,
    instructions: () => "",
    workContext: () => ({}),
  });
  runtimes.push(runtime);
  runtime.wire = wire;
  runtime.process = wire;
  runtime.agentCapabilities = { sessionCapabilities: { resume: true, close: true } };
  runtime.connection = Promise.resolve({ client: wire, capabilities: runtime.agentCapabilities });
  return { runtime, row, wire, answers, notifications, events, finishPrompt: (res: unknown) => resolvePrompt(res) };
}

const sampleElicitation = {
  sessionId: "native-1",
  toolCallId: "call_123",
  mode: "form",
  message: "The agent has 2 questions.",
  requestedSchema: {
    type: "object",
    properties: {
      q1: {
        type: "string",
        title: "Pick one color?",
        oneOf: [
          { const: "1", title: "Red" },
          { const: "2", title: "Blue" },
        ],
      },
      q1_other: {
        type: "string",
        title: "Other",
        description: "Optional free-form answer to: Pick one color?",
      },
      q2: {
        type: "array",
        title: "Pick toppings?",
        items: {
          anyOf: [
            { const: "1", title: "Cheese" },
            { const: "2", title: "Mushroom" },
            { const: "3", title: "Olive" },
          ],
        },
      },
      q2_other: {
        type: "string",
        title: "Other",
        description: "Optional free-form answer to: Pick toppings?",
      },
    },
  },
};

describe("Antigravity ACP elicitation parser & reply builder", () => {
  it("parses single-select, multi-select, and *_other companion fields", () => {
    const parsed = parseElicitationRequest(sampleElicitation, "req-1");
    expect(parsed).not.toBeNull();
    expect(parsed.ui).toEqual({
      requestId: "req-1",
      submitted: false,
      questions: [
        {
          id: "q1",
          question: "Pick one color?",
          isOther: true,
          options: [{ label: "Red" }, { label: "Blue" }],
        },
        {
          id: "q2",
          question: "Pick toppings?",
          isMultiSelect: true,
          isOther: true,
          options: [{ label: "Cheese" }, { label: "Mushroom" }, { label: "Olive" }],
        },
      ],
    });
    expect(buildElicitationContent(parsed.fields, { q1: "Blue", q2: ["Cheese", "Olive"] })).toEqual({
      q1: "2",
      q2: ["1", "3"],
    });
    expect(buildElicitationContent(parsed.fields, { q1: "Purple", q2: ["Cheese", "Jalapeno"] })).toEqual({
      q1_other: "Purple",
      q2: ["1"],
      q2_other: "Jalapeno",
    });
  });

  it("rejects unsupported elicitation modes and malformed schemas", () => {
    expect(parseElicitationRequest({ ...sampleElicitation, mode: "url" }, "req-1")).toBeNull();
    expect(parseElicitationRequest({ mode: "form", requestedSchema: { type: "object", properties: {} } }, "req-1")).toBeNull();
    expect(parseElicitationRequest({ mode: "form", requestedSchema: { type: "object", properties: { n: { type: "number" } } } }, "req-1")).toBeNull();
  });

  it("rejects missing, extra, empty, or disallowed answers", () => {
    const strict = parseElicitationRequest({
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { type: "string", title: "Pick?", oneOf: [{ const: "1", title: "Yes" }] },
        },
      },
    }, "req-strict");
    expect(() => buildElicitationContent(strict.fields, {})).toThrow();
    expect(() => buildElicitationContent(strict.fields, { q1: "No" })).toThrow();
    expect(() => buildElicitationContent(strict.fields, { q1: "   " })).toThrow();
    expect(() => buildElicitationContent(strict.fields, { q1: "Yes", extra: "1" })).toThrow();
  });
});

describe("AntigravitySessionRuntime question lifecycle", () => {
  it("exposes pending elicitation in snapshot/state/workActivity and answers via ACP", async () => {
    const { runtime, row, wire, answers, events, finishPrompt } = createRuntimeFixture();
    await runtime.send(row.id as string, "Ask me something", "req-turn-1", []);
    await vi.waitFor(() => expect(wire.call).toHaveBeenCalledWith("session/prompt", expect.anything(), 0));

    runtime.frame({ jsonrpc: "2.0", id: "42", method: "elicitation/create", params: sampleElicitation }, wire);

    const snap = runtime.snapshot(row.id as string, 0);
    expect(snap.questions).toHaveLength(1);
    expect(snap.questions[0].questions).toHaveLength(2);
    expect(snap.workActivity).toMatchObject({ key: "Waiting for your answer" });
    expect(runtime.state(row.id as string).waitingForInput).toBe(true);
    expect(runtime.hasUnsettledExecution(row.id as string)).toBe(true);
    expect(events.some(e => e.type === "rosterChanged")).toBe(true);

    // Steering while waiting for question answer is blocked
    expect(() => runtime.send(row.id as string, "steer", "req-turn-2", [])).toThrow(/waiting for your answer/i);

    const promptId = snap.questions[0].requestId;
    const reply = runtime.replyQuestions(row.id as string, promptId, { q1: "Blue", q2: ["Cheese", "Jalapeno"] });
    expect(reply).toEqual({ status: "submitted" });
    expect(answers).toEqual([
      { id: "42", result: { action: "accept", content: { q1: "2", q2: ["1"], q2_other: "Jalapeno" } } },
    ]);
    expect(runtime.snapshot(row.id as string, 0).questions).toEqual([]);
    expect(runtime.state(row.id as string).waitingForInput).toBe(false);

    // Duplicate reply is rejected
    expect(() => runtime.replyQuestions(row.id as string, promptId, { q1: "Red", q2: ["Olive"] })).toThrow();

    finishPrompt({ stopReason: "end_turn" });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(runtime.state(row.id as string).busy).toBe(false);
  });

  it("cancels pending elicitations on stop() and declines unsupported elicitations", async () => {
    const { runtime, row, wire, answers, finishPrompt } = createRuntimeFixture();
    await runtime.send(row.id as string, "Ask me something", "req-turn-1", []);
    await vi.waitFor(() => expect(wire.call).toHaveBeenCalledWith("session/prompt", expect.anything(), 0));

    // Unsupported URL elicitation is declined cleanly
    runtime.frame({ jsonrpc: "2.0", id: "7", method: "elicitation/create", params: { ...sampleElicitation, mode: "url" } }, wire);
    expect(answers).toContainEqual({ id: "7", result: { action: "decline" } });

    // Valid form elicitation is cancelled on stop()
    runtime.frame({ jsonrpc: "2.0", id: "8", method: "elicitation/create", params: sampleElicitation }, wire);
    expect(runtime.snapshot(row.id as string, 0).questions).toHaveLength(1);
    runtime.stop(row.id as string);
    expect(answers).toContainEqual({ id: "8", result: { action: "cancel" } });
    expect(runtime.snapshot(row.id as string, 0).questions).toEqual([]);
    expect(runtime.state(row.id as string).waitingForInput).toBe(false);

    // Late elicitation after turn.stopped is cancelled immediately
    runtime.frame({ jsonrpc: "2.0", id: "9", method: "elicitation/create", params: sampleElicitation }, wire);
    expect(answers).toContainEqual({ id: "9", result: { action: "cancel" } });

    finishPrompt({ stopReason: "cancelled" });
    await new Promise(resolve => setTimeout(resolve, 10));
  });

  it("delegates replyQuestions through OfficeSessionRuntime to the selected adapter", () => {
    const replyQuestions = vi.fn(() => ({ status: "submitted" }));
    const row = { id: "agent-1", runtimeProvider: "antigravity" };
    const store = {
      data: { runtimeSelection: { provider: "antigravity" } },
      get: () => row,
    };
    const router = new OfficeSessionRuntime(store, "antigravity", () => ({}));
    router.records.set("antigravity", {
      id: "antigravity",
      adapter: { id: "antigravity", ready: () => true, replyQuestions },
      closing: false,
    });
    expect(router.replyQuestions("agent-1", "p1", { q1: "Blue" })).toEqual({ status: "submitted" });
    expect(replyQuestions).toHaveBeenCalledWith("agent-1", "p1", { q1: "Blue" });
  });
});
