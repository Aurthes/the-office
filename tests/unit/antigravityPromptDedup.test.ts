// @vitest-environment node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

import { officeTaskSnapshots } from "../fixtures/officeTaskSnapshots";

const require = createRequire(import.meta.url);
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime");

const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

const STATIC_INSTRUCTIONS = [
  "Office company workflow: " + "Rule block. ".repeat(650),
  "Office task workflow: " + "Task guidance. ".repeat(260),
].join("\n"); // ~11.6 KB realistic static workflow instructions

const BASE_CONTEXT = "Current Office project context.\n" + JSON.stringify({
  project: "office",
  workingDirectory: "/Users/ys/workspace/claw3d",
  folders: ["/Users/ys/workspace/claw3d"],
  company: { members: Array.from({ length: 12 }, (_, i) => ({ id: `agent-${i}`, name: `worker${i}`, role: "Worker", padding: "x".repeat(250) })) },
}); // ~4.2 KB realistic project context

const BASE_QUESTION = "Current Office question reply rules.\n" + JSON.stringify({
  questions: {
    answering: ["q-1"],
    context: { questions: [{ id: "q-1", summary: "Initial question summary" }] },
    knownQuestions: Array.from({ length: 12 }, (_, i) => ({ id: `q-known-${i}`, summary: `Known question summary #${i} ` + "detail ".repeat(20) })),
  },
}); // ~2.5 KB realistic question context

const dirs: string[] = [];
const runtimes: Array<{ close: () => Promise<unknown> }> = [];

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()?.close();
  dirs.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true }));
  vi.restoreAllMocks();
});

function createFixture(options: {
  directory?: string;
  agyBinding?: string;
  instructions?: string;
  contextText?: string;
  questionText?: string;
  includePacketHashes?: boolean;
  nativeIdFactory?: () => string;
  onPrompt?: (params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }, runtime: InstanceType<typeof AntigravitySessionRuntime>) => Promise<{ stopReason: string }>;
} = {}) {
  const directory = options.directory || fs.mkdtempSync(path.join(os.tmpdir(), "t396-agy-dedup-"));
  if (!options.directory) dirs.push(directory);
  const row: Record<string, unknown> = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Worker AGY",
    workspace: directory,
    agyBinding: options.agyBinding || "binding-1",
    runtimeProvider: "antigravity",
    settings: { model: "codex", effort: "medium", accessMode: ":workspace" },
  };
  let contextText = options.contextText ?? BASE_CONTEXT;
  let questionText = options.questionText ?? BASE_QUESTION;
  let nativeCounter = 0;
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const methods: string[] = [];
  const ref: { runtime?: InstanceType<typeof AntigravitySessionRuntime> } = {};

  const wire = {
    failure: null as Error | null,
    call: vi.fn(async (method: string, params: Record<string, unknown>) => {
      methods.push(method);
      if (method === "session/new") {
        const sessionId = options.nativeIdFactory ? options.nativeIdFactory() : `native-agy-${++nativeCounter}`;
        return { sessionId, configOptions: [] };
      }
      if (method === "session/resume") {
        return { sessionId: params.sessionId, configOptions: [] };
      }
      if (method === "session/close") return {};
      if (method === "session/prompt") {
        const prompt = (params.prompt || []) as Array<{ type: string; text?: string }>;
        const text = prompt[0]?.text ?? "";
        prompts.push({ sessionId: String(params.sessionId), text });
        if (options.onPrompt) return options.onPrompt({ sessionId: String(params.sessionId), prompt }, ref.runtime!);
        return { stopReason: "end_turn" };
      }
      throw new Error("Unexpected ACP method: " + method);
    }),
    notify: vi.fn(),
    answer: vi.fn(),
    reject: vi.fn(),
    close: vi.fn(async () => {}),
  };

  const capabilities = { sessionCapabilities: { resume: true, close: true }, promptCapabilities: {} };
  const runtime = new AntigravitySessionRuntime({
    directory,
    agyConversationsDir: path.join(directory, "agy-conversations"),
    store: {
      get: () => row,
      list: () => [row],
      save: vi.fn(),
      contextPacket: () => ({
        contextText,
        questionText,
        ...(options.includePacketHashes === false ? {} : {
          contextHash: contextText ? sha256(contextText) : undefined,
          questionHash: questionText ? sha256(questionText) : undefined,
        }),
      }),
      data: { sessions: [row] },
    },
    publish: vi.fn(),
    mcpForSession: () => ({ server: { name: "office" }, close: () => {} }),
    replyContext: { decorate: (_id: string, items: unknown[]) => items, prepare: vi.fn(), record: vi.fn() },
    taskScope: () => ({}),
    instructions: options.instructions ?? STATIC_INSTRUCTIONS,
  });
  ref.runtime = runtime;
  Object.assign(runtime, {
    wire,
    agentCapabilities: capabilities,
    ready: () => !wire.failure,
    client: async () => ({ client: wire, capabilities }),
  });
  runtimes.push(runtime);

  const persistedPath = () => path.join(directory, "antigravity", `${String(row.agyBinding || row.id)}.json`);
  const readPersisted = () => JSON.parse(fs.readFileSync(persistedPath(), "utf8"));

  async function sendAndWait(message: string, requestId: string, sendOptions: Record<string, unknown> = {}) {
    await runtime.send(String(row.id), message, requestId, [], sendOptions);
    await vi.waitFor(() => expect(runtime.state(String(row.id)).busy).toBe(false), { interval: 5 });
  }

  return {
    directory,
    row,
    wire,
    runtime,
    prompts,
    methods,
    persistedPath,
    readPersisted,
    sendAndWait,
    setContextText: (next: string) => { contextText = next; },
    setQuestionText: (next: string) => { questionText = next; },
  };
}

describe("Antigravity per-turn prompt deduplication", () => {
  it("sends full instructions + context on turn 1, omits both on unchanged turn 2 with exact byte reduction, and preserves handoffContext and originalInputs", async () => {
    const f = createFixture();
    expect(Buffer.byteLength(STATIC_INSTRUCTIONS)).toBeGreaterThan(10_000);
    expect(Buffer.byteLength(BASE_CONTEXT)).toBeGreaterThan(3_000);
    expect(Buffer.byteLength(BASE_QUESTION)).toBeGreaterThan(2_000);

    await f.sendAndWait("Turn 1 hello", "req-1");
    expect(f.prompts).toHaveLength(1);
    const turn1Text = f.prompts[0].text;
    expect(turn1Text).toContain("Turn 1 hello");
    expect(turn1Text).toContain(STATIC_INSTRUCTIONS);
    expect(turn1Text).toContain(BASE_CONTEXT);
    expect(turn1Text).not.toContain(BASE_QUESTION);

    const persistedAfterTurn1 = f.readPersisted();
    expect(persistedAfterTurn1).toMatchObject({
      nativeId: "native-agy-1",
      instructionsHash: sha256(STATIC_INSTRUCTIONS),
      instructionsNativeId: "native-agy-1",
      contextHash: sha256(BASE_CONTEXT),
      contextNativeId: "native-agy-1",
    });

    await f.sendAndWait("Turn 2 follow-up", "req-2");
    expect(f.prompts).toHaveLength(2);
    const turn2Text = f.prompts[1].text;
    expect(turn2Text).toBe("Turn 2 follow-up");
    expect(turn2Text).not.toContain(STATIC_INSTRUCTIONS);
    expect(turn2Text).not.toContain(BASE_CONTEXT);
    expect(turn2Text).not.toContain(BASE_QUESTION);

    const turn1Bytes = Buffer.byteLength(turn1Text);
    const turn2Bytes = Buffer.byteLength(turn2Text);
    const expectedDroppedBytes = Buffer.byteLength(STATIC_INSTRUCTIONS) + Buffer.byteLength(BASE_CONTEXT) + 4;
    expect(turn1Bytes - turn2Bytes - (Buffer.byteLength("Turn 1 hello") - Buffer.byteLength("Turn 2 follow-up"))).toBe(expectedDroppedBytes);
    expect(expectedDroppedBytes + Buffer.byteLength(BASE_QUESTION)).toBeGreaterThan(17_000);

    // Unchanged turn 3 with handoffContext and originalInputs must keep both intact while still omitting static/context/question blocks.
    await f.sendAndWait("Turn 3 handoff", "req-3", {
      handoffContext: "Runtime handoff note: preserve exact provenance.",
      originalInputs: [{ uid: "msg-uid-3", sourceKind: "agent", senderId: "office-head" }],
    });
    expect(f.prompts).toHaveLength(3);
    expect(f.prompts[2].text).toBe([
      "Turn 3 handoff",
      "Runtime handoff note: preserve exact provenance.",
      'Original Office message identities: [{"uid":"msg-uid-3","sourceKind":"agent","senderId":"office-head"}]',
    ].join("\n\n"));
  });

  it("re-injects only the changed context and ignores legacy question fields, and omits both on unchanged Continue", async () => {
    const f = createFixture({ includePacketHashes: false });
    await f.sendAndWait("Turn 1", "req-1");
    expect(f.prompts[0].text).toContain(STATIC_INSTRUCTIONS);
    expect(f.prompts[0].text).toContain(BASE_CONTEXT);
    expect(f.prompts[0].text).not.toContain(BASE_QUESTION);

    const updatedContext = BASE_CONTEXT + "\nUpdated task revision: 9";
    f.setContextText(updatedContext);
    await f.sendAndWait("Turn 2 context changed", "req-2");
    expect(f.prompts[1].text).toBe(["Turn 2 context changed", updatedContext].join("\n\n"));
    expect(f.prompts[1].text).not.toContain(STATIC_INSTRUCTIONS);
    expect(f.prompts[1].text).not.toContain(BASE_QUESTION);

    const updatedQuestion = "Current Office question reply rules.\n" + JSON.stringify({
      questions: { answering: [], context: null, knownQuestions: [{ id: "q-1", summary: "Previous" }] },
    });
    f.setQuestionText(updatedQuestion);
    await f.sendAndWait("Turn 3 new human question", "req-3");
    expect(f.prompts[2].text).toBe("Turn 3 new human question");
    expect(f.prompts[2].text).not.toContain(STATIC_INSTRUCTIONS);
    expect(f.prompts[2].text).not.toContain(updatedContext);

    // Continue preserves questionContext (identical hash) -> sends only the user prompt.
    await f.sendAndWait("Continue where you left off.", "req-4", { resumeInterrupted: true });
    expect(f.prompts[3].text).toBe("Continue where you left off.");

    expect(f.readPersisted()).toMatchObject({
      contextHash: sha256(updatedContext),
      contextNativeId: "native-agy-1",
    });
  });

  it("re-injects instructions when instructions change or when nativeId changes, and preserves dedup across runtime restart", async () => {
    const f = createFixture();
    await f.sendAndWait("Turn 1", "req-1");
    expect(f.prompts[0].text).toContain(STATIC_INSTRUCTIONS);

    // Changing instructions on the same native session re-injects ONLY instructions.
    const updatedInstructions = STATIC_INSTRUCTIONS + "\nUpdated policy v2.";
    f.runtime.instructions = updatedInstructions;
    await f.sendAndWait("Turn 2 updated policy", "req-2");
    expect(f.prompts[1].text).toBe(["Turn 2 updated policy", updatedInstructions].join("\n\n"));
    expect(f.prompts[1].text).not.toContain(BASE_CONTEXT);
    expect(f.prompts[1].text).not.toContain(BASE_QUESTION);
    expect(f.readPersisted().instructionsHash).toBe(sha256(updatedInstructions));

    // Restart runtime against the same persisted state file -> session/resume reuses persisted hashes.
    const restarted = createFixture({ directory: f.directory, agyBinding: "binding-1", instructions: updatedInstructions });
    await restarted.sendAndWait("Turn 3 after restart", "req-3");
    expect(restarted.methods).toContain("session/resume");
    expect(restarted.prompts[0].text).toBe("Turn 3 after restart");

    // Switching nativeId on the same state invalidates all hashes bound to the old nativeId.
    const state = restarted.runtime.data(restarted.row);
    state.nativeId = "native-agy-2";
    restarted.runtime.joined.set(state.key, restarted.wire);
    await restarted.sendAndWait("Turn 1 on new nativeId", "req-4");
    expect(restarted.prompts[1].sessionId).toBe("native-agy-2");
    expect(restarted.prompts[1].text).toContain(updatedInstructions);
    expect(restarted.prompts[1].text).toContain(BASE_CONTEXT);
    expect(restarted.prompts[1].text).not.toContain(BASE_QUESTION);
    expect(restarted.readPersisted()).toMatchObject({
      nativeId: "native-agy-2",
      instructionsNativeId: "native-agy-2",
      contextNativeId: "native-agy-2",
    });

    // Switching row.agyBinding starts a fresh native session with full injection on Turn 1.
    restarted.row.agyBinding = "binding-2";
    await restarted.sendAndWait("Fresh binding turn 1", "req-5");
    expect(restarted.prompts[2].sessionId).toBe("native-agy-1");
    expect(restarted.prompts[2].text).toContain(updatedInstructions);
    expect(restarted.prompts[2].text).toContain(BASE_CONTEXT);
    expect(restarted.prompts[2].text).not.toContain(BASE_QUESTION);
  });

  it("does not commit hashes when session/prompt fails, cancels, or hits a quota warning", async () => {
    let attempt = 0;
    const f = createFixture({
      onPrompt: async (_params, rt) => {
        attempt++;
        if (attempt === 1) throw new Error("ACP transport failed");
        if (attempt === 2) return { stopReason: "cancelled" };
        if (attempt === 3) {
          rt.frame({
            method: "session/update",
            params: {
              sessionId: "native-agy-1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota limit reached." },
              },
            },
          }, rt.wire);
          return { stopReason: "end_turn" };
        }
        if (attempt === 5) throw new Error("Transient failure on context update");
        return { stopReason: "end_turn" };
      },
    });

    // Attempt 1: RPC error -> hashes remain null.
    await f.sendAndWait("Attempt 1", "req-1");
    expect(f.readPersisted()).toMatchObject({
      instructionsHash: null,
      contextHash: null,
    });

    // Attempt 2: cancelled -> must still send full context and keep hashes null.
    await f.sendAndWait("Attempt 2", "req-2");
    expect(f.prompts[1].text).toContain(STATIC_INSTRUCTIONS);
    expect(f.prompts[1].text).toContain(BASE_CONTEXT);
    expect(f.prompts[1].text).not.toContain(BASE_QUESTION);
    expect(f.readPersisted()).toMatchObject({
      instructionsHash: null,
      contextHash: null,
    });

    // Attempt 3: quota warning -> must still send full context and keep hashes null.
    await f.sendAndWait("Attempt 3", "req-3");
    expect(f.prompts[2].text).toContain(STATIC_INSTRUCTIONS);
    expect(f.prompts[2].text).toContain(BASE_CONTEXT);
    expect(f.prompts[2].text).not.toContain(BASE_QUESTION);
    expect(f.readPersisted()).toMatchObject({
      instructionsHash: null,
      contextHash: null,
    });

    // Attempt 4: succeeds -> commits all three hashes.
    await f.sendAndWait("Attempt 4", "req-4");
    expect(f.prompts[3].text).toContain(STATIC_INSTRUCTIONS);
    expect(f.prompts[3].text).toContain(BASE_CONTEXT);
    expect(f.prompts[3].text).not.toContain(BASE_QUESTION);
    expect(f.readPersisted()).toMatchObject({
      instructionsHash: sha256(STATIC_INSTRUCTIONS),
      contextHash: sha256(BASE_CONTEXT),
    });

    // Attempt 5: updated context fails -> failed contextHash must NOT be committed.
    const nextContext = BASE_CONTEXT + "\nRevision 2";
    f.setContextText(nextContext);
    await f.sendAndWait("Attempt 5", "req-5");
    expect(f.prompts[4].text).toBe(["Attempt 5", nextContext].join("\n\n"));
    expect(f.readPersisted().contextHash).toBe(sha256(BASE_CONTEXT));

    // Attempt 6: retry succeeds -> re-sends updated context (still omitting instructions & question).
    await f.sendAndWait("Attempt 6", "req-6");
    expect(f.prompts[5].text).toBe(["Attempt 6", nextContext].join("\n\n"));
    expect(f.readPersisted().contextHash).toBe(sha256(nextContext));
  });

  it.each(["Worker", "Head"])("uses split context slices, suppresses answering self-echo, and evaluates %s guidance", async title => {
    const { CodexOfficeStore } = require("../../server/codex-office-store");
    const { buildWorkflowForRole } = require("../../server/office-company");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "t518-agy-slices-"));
    dirs.push(directory);
    const store = new CodexOfficeStore(path.join(directory, "office"), { call: async () => ({}) });
    const row = {
      id: "22222222-2222-4222-8222-222222222222",
      name: "Worker Slice",
      projectId: null,
      workspace: directory,
      runtimeProvider: "antigravity",
      agyBinding: "binding-slices",
      settings: { model: "codex", effort: "medium", accessMode: ":workspace" },
      status: "idle",
    };
    store.data.sessions = [row];
    const company = { title, canRecruit: false, directReports: [] };
    let tasks = { protocol: 6, agentId: row.id, todoId: "t1", taskCode: "T1", communication: { pending: 0 } };
    const agentState = { status: "available", id: row.id, revision: 1, sections: { focus: "Working" }, updatedAt: "2026-12-09T00:00:00Z" };
    let qContext: Record<string, unknown> = {
      answering: ["q-1"],
      context: { questions: [{ id: "q-1", summary: "Initial Q" }] },
    };
    store.companyContext = () => company;
    store.todoContext = () => tasks;
    store.agentStateContext = () => agentState;
    store.questionContext = () => qContext;

    const prompts: string[] = [];
    const runtime = new AntigravitySessionRuntime({
      command: "fake-agy",
      directory,
      store,
      publish: () => {},
      disconnected: () => {},
      replyContext: { prepare: () => {}, record: () => {}, decorate: (_id: string, items: unknown[]) => items },
      taskScope: () => null,
      workContext: () => ({}),
      instructions: (_row: unknown, comp: unknown) => buildWorkflowForRole(comp, { includeTaskWorkflow: true }),
      mcpForSession: () => ({ server: { type: "http", name: "office_tasks", url: "http://127.0.0.1:1/mcp" }, close: () => {} }),
    });
    runtimes.push(runtime);
    const client = {
      failure: null,
      call: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "session/new") return { sessionId: "agy-slice-1", configOptions: [] };
        if (method === "session/prompt") {
          prompts.push(((params?.prompt as Array<{ text?: string }>) || [])[0]?.text || "");
          return { stopReason: "end_turn" };
        }
        return {};
      }),
      close: vi.fn(async () => {}),
    };
    const capabilities = { sessionCapabilities: { resume: true, close: true }, promptCapabilities: {} };
    Object.assign(runtime, {
      wire: client,
      agentCapabilities: capabilities,
      ready: () => true,
      client: async () => ({ client, capabilities }),
    });

    const { snapshots, incomingId } = officeTaskSnapshots(directory, row.id);
    for (const [i, snapshot] of snapshots.entries()) {
      store.todoContext = () => snapshot;
      await runtime.send(row.id, "Probe " + i, "probe-" + i, []);
      await vi.waitFor(() => expect(runtime.state(row.id).busy).toBe(false), { interval: 5 });
    }
    expect(prompts.join("")).not.toContain("T316");
    expect(prompts[0]).not.toContain("Current Office task context");
    expect(prompts[1]).toContain("T890");
    expect(prompts[2]).toContain('"tasks":null');
    expect(prompts[3]).not.toContain("Current Office task context");
    expect(prompts[4]).toContain(incomingId);
    expect(prompts[0]).toContain("Office company workflow:");
    expect(prompts[0].includes("Delegation: delegationMode")).toBe(title === "Head");
    expect(prompts[0]).toContain("verify routine work directly");
    expect(prompts[0]).toContain("Current Office project context.");
    expect(prompts[0].match(/session_progress/g)).toHaveLength(1);
    expect(prompts[0]).toContain("File access follows the active permission policy.");
    expect(prompts[0]).not.toContain("fresh conversation");
    expect(prompts[0]).not.toContain("Current Office Agent State");
    store.todoContext = () => tasks;
    await runtime.send(row.id, "Turn 1", "r-1", []);
    await vi.waitFor(() => expect(runtime.state(row.id).busy).toBe(false), { interval: 5 });
    expect(prompts.at(-1)).toContain("Current Office task context");

    // Turn 2: only tasks ticks + answering self-echo -> ONLY tasks slice re-sent!
    tasks = { protocol: 6, agentId: row.id, todoId: "t1", taskCode: "T1", communication: { pending: 1 } };
    qContext = { answering: ["q-2"], context: { questions: [{ id: "q-2", summary: "Echo Q" }] } };
    await runtime.send(row.id, "Turn 2", "r-2", []);
    await vi.waitFor(() => expect(runtime.state(row.id).busy).toBe(false), { interval: 5 });
    expect(prompts.at(-1)).toContain("Current Office task context");
    expect(prompts.at(-1)).not.toContain("Current Office project context.");
    expect(prompts.at(-1)).not.toContain("Current Office Agent State");
    expect(prompts.at(-1)).not.toContain("Current Office question context");
    expect(prompts.at(-1)).not.toContain("Office company workflow:");
  });
});
