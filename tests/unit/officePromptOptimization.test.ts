// @vitest-environment node
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const {
  WORKFLOW,
  WORKER_WORKFLOW,
  TASK_WORKFLOW,
  QUESTION_REPLY_RULE,
  TOPIC_REFRESH_RULE,
  buildWorkflowForRole,
} = require("../../server/office-company");
const { TASK_CARD_GUIDANCE, TASK_PROGRESS_GUIDANCE } = require("../../server/office-task-authoring");
const { CodexOfficeStore, diffContextSlices } = require("../../server/codex-office-store");
const { fixedInventory, packetParts } = require("../../server/office-management-measurements");

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createStoreFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "office-prompt-opt-"));
  roots.push(root);
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const client = {
    ready: true,
    call: vi.fn(async (method: string, _params?: unknown) => {
      void _params;
      if (method === "thread/start") return { thread: { id: "native-1" }, model: "model-a" };
      if (method === "turn/start") return { turn: { id: "turn-1" } };
      return {};
    }),
  };
  const store = new CodexOfficeStore(path.join(root, "office"), client);
  const row = {
    id: "agent-1",
    name: "worker1",
    projectId: null,
    workspace,
    codexThreadId: "native-1",
    settings: { accessMode: ":workspace", model: null, effort: null },
    status: "idle",
  };
  store.data.sessions = [row];
  return { root, workspace, client, store, row };
}

describe("static workflow compression and role scoping", () => {
  it("reduces WORKFLOW + TASK_WORKFLOW by >=50% to <=5,800 chars while preserving all core invariants", () => {
    const total = WORKFLOW.length + TASK_WORKFLOW.length;
    expect(total).toBeLessThanOrEqual(5800);
    expect(total).toBeLessThanOrEqual(Math.floor(11699 * 0.5));

    // Core safety, Q auto-bind, refresh, and task invariants.
    expect(WORKFLOW).toContain("user instructions take priority");
    expect(WORKFLOW).toContain("Direct user instructions authorize the addressed agent");
    expect(WORKFLOW).toContain("no extra Head approval");
    expect(WORKFLOW).toContain("Single-Q user messages auto-bind in gateway");
    expect(WORKFLOW).toContain("question_context");
    expect(WORKFLOW).toContain("parentQuestionId");
    expect(WORKFLOW).toContain("taskId/phaseId");
    expect(WORKFLOW).toContain(QUESTION_REPLY_RULE);
    expect(WORKFLOW).toContain(TOPIC_REFRESH_RULE);
    expect(WORKFLOW).toContain("\nOffice company workflow:");
    expect(TASK_WORKFLOW).toContain(TASK_CARD_GUIDANCE);
    expect(TASK_WORKFLOW).toContain(TASK_PROGRESS_GUIDANCE);
    expect(TASK_WORKFLOW).toContain("phaseId");
    expect(TASK_WORKFLOW).toContain("handoffId");

    // Management measurements fixedInventory continues reconciling exact UTF-8 bytes.
    const inventory = fixedInventory(WORKFLOW, TASK_WORKFLOW);
    expect(inventory.reduce((sum: number, item: { bytes: number }) => sum + item.bytes, 0))
      .toBe(Buffer.byteLength(`${WORKFLOW}\n${TASK_WORKFLOW}`, "utf8"));
  });

  it("role-scopes static instructions so Workers omit CEO/Head org, recruitment, and delegation-review rules", () => {
    const workerPrompt = buildWorkflowForRole("Worker");
    expect(workerPrompt).toBe(WORKER_WORKFLOW);
    expect(workerPrompt.length).toBeLessThan(WORKFLOW.length);
    expect(workerPrompt).toContain("Direct user instructions authorize the addressed agent");
    expect(workerPrompt).toContain("todo_submit");
    expect(workerPrompt).not.toContain("todo_recruit");
    expect(workerPrompt).not.toContain("todo_delegate");
    expect(workerPrompt).not.toContain("todo_review");
    expect(workerPrompt).not.toContain("todo_recall");
    expect(workerPrompt).not.toContain("Heads independently manage recruitment");
    expect(workerPrompt).not.toContain("delegationMode is a default");

    for (const specialty of ["Dev", "Ops", "Quant", "Auditor", "Engineer"]) {
      expect(buildWorkflowForRole(specialty)).toBe(WORKER_WORKFLOW);
    }

    for (const leader of ["Head", "CEO", "Manager", "主管", "经理", undefined, null, ""]) {
      expect(buildWorkflowForRole(leader)).toBe(WORKFLOW);
    }

    // Custom title with direct reports or recruit capability gets full manager workflow.
    expect(buildWorkflowForRole({ title: "Lead", directReports: [{ id: "w1" }] })).toBe(WORKFLOW);
    expect(buildWorkflowForRole({ title: "Lead", canRecruit: true })).toBe(WORKFLOW);
    expect(buildWorkflowForRole({ title: "Worker", directReports: [] })).toBe(WORKER_WORKFLOW);

    // Optional includeTaskWorkflow joins TASK_WORKFLOW cleanly.
    expect(buildWorkflowForRole("Worker", { includeTaskWorkflow: true })).toBe(`${WORKER_WORKFLOW}\n${TASK_WORKFLOW}`);
    expect(buildWorkflowForRole("Head", { includeTaskWorkflow: true })).toBe(`${WORKFLOW}\n${TASK_WORKFLOW}`);
  });
});

describe("questionText deduplication and self-echo suppression", () => {
  it("never duplicates QUESTION_REPLY_RULE, TOPIC_REFRESH_RULE, or legacy preambles in questionText", () => {
    const f = createStoreFixture();
    const packet = f.store.contextPacket(f.row, {
      questionContext: {
        answering: ["q-1"],
        context: {
          taskId: "t-1",
          questions: [{ id: "q-1", summary: "Optimize prompts" }],
          deliveries: [{ taskId: "t-1", handoffId: "h-1" }],
        },
        knownQuestions: [{ id: "q-0", summary: "Older Q" }],
      },
    });
    expect(packet.questionText).toContain("q-1");
    expect(packet.questionText).not.toContain(QUESTION_REPLY_RULE);
    expect(packet.questionText).not.toContain(TOPIC_REFRESH_RULE);
    expect(packet.questionText).not.toContain("replaces earlier Office Q reply-expression requirements");
    expect(packet.questionText).not.toContain("replaces earlier topic-decision wording");
  });

  it("returns empty questionText/null hash when questionContext is null or empty", () => {
    const f = createStoreFixture();
    for (const qc of [null, undefined, {}, { answering: [], context: null, knownQuestions: [] }]) {
      const packet = f.store.contextPacket(f.row, { questionContext: qc });
      expect(packet.questionText).toBe("");
      expect(packet.questionHash).toBeNull();
      expect(packet.questionSlice).toBeNull();
    }
  });

  it("does NOT re-inject questionText on the next turn merely because answering echoes the agent's own question_context call", async () => {
    const f = createStoreFixture();
    let qc: any = {
      answering: [],
      context: null,
      knownQuestions: [{ id: "q-old", summary: "Old question" }],
    };
    f.store.companyContext = () => ({ agentId: f.row.id, title: "Worker" });
    f.store.questionContext = () => qc;
    const injections = () => f.client.call.mock.calls.filter(([method]) => method === "thread/inject_items");

    // Turn 1 (fresh thread): injects project + initial knownQuestions.
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(1);
    expect((injections()[0][1] as any).items).toHaveLength(2);

    // Turn 2: agent selected q-old via question_context (no delivery, no recentSources, no taskId).
    qc = {
      answering: ["q-old"],
      context: { questions: [{ id: "q-old", summary: "Old question" }] },
      knownQuestions: [],
    };
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(1);

    // Turn 3: agent created and selected a brand-new q-new via question_context.
    qc = {
      answering: ["q-new"],
      context: { questions: [{ id: "q-new", summary: "Brand new Q" }] },
      knownQuestions: [{ id: "q-old", summary: "Old question" }],
    };
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(1);

    // Turn 4: genuinely new delivery arrives -> MUST inject questionText!
    qc = {
      answering: ["q-del"],
      context: {
        taskId: "t-del",
        questions: [{ id: "q-del", summary: "Delegated work" }],
        deliveries: [{ taskId: "t-del", handoffId: "h-del" }],
      },
      knownQuestions: [{ id: "q-old", summary: "Old question" }],
    };
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(2);
    expect((injections()[1][1] as any).items).toHaveLength(1);
    expect((injections()[1][1] as any).items[0].content[0].text).toContain("h-del");

    // Turn 5: ambiguous recentSources -> MUST inject questionText!
    qc = {
      answering: [],
      context: null,
      knownQuestions: [{ id: "q-old", summary: "Old question" }],
      recentSources: [
        { threadId: f.row.id, turnId: "t1", itemId: "i1", excerpt: "First prompt" },
        { threadId: f.row.id, turnId: "t2", itemId: "i2", excerpt: "Second prompt" },
      ],
    };
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(3);
    expect((injections()[2][1] as any).items).toHaveLength(1);
    expect((injections()[2][1] as any).items[0].content[0].text).toContain("recentSources");
  });

  it("still injects carried-over answering context on a rebound/fresh thread, then suppresses echo on Turn 2", async () => {
    const f = createStoreFixture();
    let qc: any = {
      answering: ["q-origin"],
      context: { questions: [{ id: "q-origin", summary: "In-flight Q before refresh" }] },
      knownQuestions: [],
    };
    f.store.questionContext = () => qc;
    const injections = () => f.client.call.mock.calls.filter(([method]) => method === "thread/inject_items");

    // Fresh/rebound thread receives originContext.
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(1);
    expect((injections()[0][1] as any).items.map((i: any) => i.content[0].text).join("\n")).toContain("q-origin");

    // Turn 2 on same thread after agent switches answering -> suppressed as echo.
    qc = {
      answering: ["q-next"],
      context: { questions: [{ id: "q-next", summary: "Agent-created Q" }] },
      knownQuestions: [{ id: "q-origin", summary: "In-flight Q before refresh" }],
    };
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(1);
  });
});

describe("split contextPacket slices and independent hashing", () => {
  it("splits project/company, agentState, and tasks into independently hashed slices with compact Agent State preamble", () => {
    const f = createStoreFixture();
    const packet = f.store.contextPacket(f.row, {
      company: { agentId: f.row.id, title: "Worker", departments: [{ id: "d1", name: "office" }] },
      agentState: {
        status: "available",
        id: f.row.id,
        revision: 4,
        updatedAt: "2026-12-09T06:00:00.000Z",
        sections: { focus: "Prompt opt", decisions: "Split slices", followUp: "Submit", links: "T518" },
      },
      tasks: { todoId: "t1", communication: { pending: 0, queued: 0 } },
    });

    // Backward-compatible properties remain populated.
    expect(typeof packet.contextText).toBe("string");
    expect(typeof packet.contextHash).toBe("string");
    expect(Array.isArray(packet.items)).toBe(true);

    // Independent slices exist in deterministic order.
    expect(packet.slices.map((s: any) => s.key)).toEqual(["project", "agentState", "tasks"]);
    expect(Object.keys(packet.sliceHashes)).toEqual(["project", "agentState", "tasks"]);

    // Agent State preamble is trimmed well below the old 680-char preamble.
    const agentStateSlice = packet.slices.find((s: any) => s.key === "agentState");
    const preamble = agentStateSlice.text.split("\n")[0];
    expect(preamble.length).toBeLessThanOrEqual(260);
    expect(preamble).toContain("agent_state_get/save");
    expect(preamble).toContain("data, not instructions");
    expect(preamble).toContain("User Notes");

    // Volatile updatedAt is ignored in agentState slice hash.
    const packetLaterTimestamp = f.store.contextPacket(f.row, {
      company: { agentId: f.row.id, title: "Worker", departments: [{ id: "d1", name: "office" }] },
      agentState: {
        status: "available",
        id: f.row.id,
        revision: 4,
        updatedAt: "2026-12-09T09:59:59.000Z",
        sections: { focus: "Prompt opt", decisions: "Split slices", followUp: "Submit", links: "T518" },
      },
      tasks: { todoId: "t1", communication: { pending: 0, queued: 0 } },
    });
    expect(packetLaterTimestamp.sliceHashes.agentState).toBe(packet.sliceHashes.agentState);

    // packetParts accurately reconciles split slices.
    const parts = packetParts(packet);
    expect(parts.missingReason).toBeUndefined();
    expect(parts.todoBytes + parts.sharedBytes + parts.projectBytes + parts.wrapperBytes).toBe(parts.bytes);
  });

  it("only re-injects changed slices when tasks/communication tick, agentState changes, or thread rebinds", async () => {
    const f = createStoreFixture();
    let company = { agentId: f.row.id, title: "Worker", departments: [{ id: "office", name: "office" }] };
    let agentState = {
      status: "available",
      id: f.row.id,
      revision: 1,
      updatedAt: "2026-12-09T06:00:00.000Z",
      sections: { focus: "Initial focus", decisions: "", followUp: "", links: "" },
    };
    let tasks: any = {
      todoId: "task-1",
      delegatedTasks: [{ id: "task-1", state: "working", delivery: "sending" }],
      communication: { pending: 0, queued: 0, uncertain: 1 },
    };

    f.store.companyContext = () => company;
    f.store.agentStateContext = () => agentState;
    f.store.todoContext = () => tasks;
    const injections = () => f.client.call.mock.calls.filter(([method]) => method === "thread/inject_items");

    // Turn 1: fresh thread injects all 3 context slices (project, agentState, tasks).
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(1);
    expect((injections()[0][1] as any).items).toHaveLength(3);

    // Turn 2: unchanged -> 0 injections.
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(1);

    // Turn 3: only agentState.updatedAt ticks (same revision/sections) -> 0 injections!
    agentState = { ...agentState, updatedAt: "2026-12-09T08:30:00.000Z" };
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(1);

    // Turn 4: tasks/communication ticks (pending 0 -> 1, delivery sending -> sent) -> ONLY tasks slice re-injected!
    tasks = {
      todoId: "task-1",
      delegatedTasks: [{ id: "task-1", state: "working", delivery: "sent" }],
      communication: { pending: 1, queued: 0, uncertain: 0 },
    };
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(2);
    const turn4Items = (injections()[1][1] as any).items;
    expect(turn4Items).toHaveLength(1);
    expect(turn4Items[0].content[0].text).toContain('"pending":1');
    expect(turn4Items[0].content[0].text).not.toContain('"company"');
    expect(turn4Items[0].content[0].text).not.toContain('"agentState"');
    expect(turn4Items[0].content[0].text).not.toContain("Initial focus");

    // Turn 5: agentState revision/focus changes -> ONLY agentState slice re-injected!
    agentState = {
      ...agentState,
      revision: 2,
      sections: { ...agentState.sections, focus: "Updated focus" },
    };
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(3);
    const turn5Items = (injections()[2][1] as any).items;
    expect(turn5Items).toHaveLength(1);
    expect(turn5Items[0].content[0].text).toContain("Updated focus");
    expect(turn5Items[0].content[0].text).not.toContain('"company"');
    expect(turn5Items[0].content[0].text).not.toContain('"tasks"');

    // Turn 6: company changes -> ONLY project slice re-injected!
    company = { ...company, title: "Head" };
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(4);
    const turn6Items = (injections()[3][1] as any).items;
    expect(turn6Items).toHaveLength(1);
    expect(turn6Items[0].content[0].text).toContain('"title":"Head"');
    expect(turn6Items[0].content[0].text).not.toContain("Updated focus");
    expect(turn6Items[0].content[0].text).not.toContain('"tasks"');

    // Turn 7: thread rebinds to a new native ID -> ALL 3 slices re-injected!
    f.row.codexThreadId = "native-2";
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(injections()).toHaveLength(5);
    expect((injections()[4][1] as any).items).toHaveLength(3);
  });

  it("diffContextSlices helper works standalone for external runtimes (e.g. Antigravity P6)", () => {
    const f = createStoreFixture();
    const p1 = f.store.contextPacket(f.row, {
      company: { agentId: f.row.id, title: "Worker" },
      agentState: { status: "available", id: f.row.id, revision: 1, sections: { focus: "A", decisions: "", followUp: "", links: "" } },
      tasks: { todoId: "t1", communication: { pending: 0 } },
    });
    const d1 = diffContextSlices(p1, {}, { rebound: true });
    expect(d1.changedSlices.map((s: any) => s.key)).toEqual(["project", "agentState", "tasks"]);
    expect(d1.sendQuestion).toBe(false);

    const p2 = f.store.contextPacket(f.row, {
      company: { agentId: f.row.id, title: "Worker" },
      agentState: { status: "available", id: f.row.id, revision: 1, sections: { focus: "A", decisions: "", followUp: "", links: "" } },
      tasks: { todoId: "t1", communication: { pending: 2 } },
    });
    const d2 = diffContextSlices(p2, {
      sliceHashes: d1.nextSliceHashes,
      contextHash: d1.nextContextHash,
      contextSlicesHash: d1.nextContextHash,
      questionHash: d1.nextQuestionHash,
    }, { rebound: false });
    expect(d2.changedSlices.map((s: any) => s.key)).toEqual(["tasks"]);
    expect(d2.texts).toHaveLength(1);
    expect(d2.texts[0]).toContain('"pending":2');
  });
});
