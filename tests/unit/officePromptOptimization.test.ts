// @vitest-environment node
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { officeTaskSnapshots } from "../fixtures/officeTaskSnapshots";

const require = createRequire(import.meta.url);
const {
  OfficeCompany,
  compactCompanyContext,
  WORKFLOW,
  WORKER_WORKFLOW,
  TASK_WORKFLOW,
  HOT_MCP_SIGNATURES,
  MANAGER_MCP_SIGNATURES,
  buildWorkflowForRole,
} = require("../../server/office-company");
const { tools: MCP_TOOLS } = require("../../server/office-todo-mcp");
const { OfficeTodos, compactDelegatedTask } = require("../../server/office-todos");
const { ceo: CEO_ID } = require("../../src/lib/office/identities.json");
const { TASK_CARD_GUIDANCE, TASK_PROGRESS_GUIDANCE } = require("../../server/office-task-authoring");
const { CodexOfficeStore, diffContextSlices } = require("../../server/codex-office-store");
const { fixedInventory, packetParts } = require("../../server/office-management-measurements");
const {
  CODEX_SKILL_POINTER,
  nativeWorkerWorkflow,
  nativeWorkflow,
  buildCodexWorkflowForRole,
  codexManagerWorkflowDeltaForRole,
} = require("../../server/codex-office-gateway");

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
  it("keeps routine work concise and directs agents to the cheaper operations", () => {
    for (const title of ["Head", "Worker"]) {
      const body = buildCodexWorkflowForRole({ title });
      expect(Buffer.byteLength(body)).toBeLessThan(title === "Head" ? 4200 : 3400);
      expect(body).toContain("todo_get brief:true");
      expect(body).toContain("startFirst:true");
      expect(body).toContain("Start only if untimed");
      expect(body).toContain("Never wait, poll, ping or schedule checks for teammates");
      expect(body).toContain("Read full evidence for review");
    }
  });

  it("reduces WORKFLOW + TASK_WORKFLOW prose by >=50% to <=5,800 chars and keeps M1 signature additions within budget", () => {
    const proseWithoutSignatures =
      WORKFLOW.replace(` ${MANAGER_MCP_SIGNATURES}`, "").length +
      TASK_WORKFLOW.replace(`\n${HOT_MCP_SIGNATURES}`, "").length;
    expect(proseWithoutSignatures).toBeLessThanOrEqual(5800);
    expect(proseWithoutSignatures).toBeLessThanOrEqual(Math.floor(11699 * 0.5));
    const total = WORKFLOW.length + TASK_WORKFLOW.length;
    expect(total).toBeLessThanOrEqual(5742 + 800);

    // Core safety, Q auto-bind, refresh, and task invariants.
    expect(WORKFLOW).toContain("user instructions take priority");
    expect(WORKFLOW).toContain("Direct user instructions authorize the addressed agent");
    expect(WORKFLOW).toContain("no extra Head approval");
    expect(WORKFLOW).not.toMatch(/question_context|Office question workflow|parentQuestionId/);
    expect(WORKFLOW).toMatch(/^Office company workflow:/);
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
    expect(workerPrompt).not.toContain("todo_delegate(");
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

it("ignores legacy Q fields even with pending handoffs and history", () => {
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
    expect(JSON.stringify(packet)).not.toMatch(/q-1|Older Q|questionText|questionSlice/);
    expect(diffContextSlices({...packet, questionText:"legacy"}, {}, {rebound:true}).texts).not.toContain("legacy");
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

  it("clears paused fallback once on the same Codex thread and keeps incoming handoffs", async () => {
    const f = createStoreFixture();
    const { snapshots, incomingId } = officeTaskSnapshots(f.root, f.row.id);
    for (const snapshot of snapshots) {
      f.store.todoContext = () => snapshot;
      await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    }
    const messages = f.client.call.mock.calls.filter(([m]) => m === "thread/inject_items")
      .map(([,p]) => (p as any).items.map((item: any) => item.content[0].text).join(" "));
    expect(messages.join("")).not.toContain("T316");
    expect(messages).toHaveLength(4);
    expect(messages[0]).not.toContain("Current Office task context");
    expect(messages[1]).toContain("T890");
    expect(messages[2]).toContain('"tasks":null');
    expect(messages[3]).toContain(incomingId);
  });

  it.each([true, false])("retains decision pauses and explicit resumption without changing bindings (phased=%s)", phased => {
    const f = createStoreFixture(), actorId = f.row.id;
    const todos = new OfficeTodos(f.root, {
      agents: () => [{ id: actorId, name: "Worker", projectId: "p" }],
      projects: () => [{ id: "p", name: "Office" }],
    });
    const task = todos.create({ requestId: "decision", actorId, title: "Decision", assigneeId: actorId,
      phases: [{ title: "Work", ...(phased ? { assigneeId: actorId } : {}) }],
      ...(phased ? { executionMode: "phases" } : {}) }).todo;
    const phaseId = phased ? task.phases[0].id : undefined;
    const change = (action: string, extra = {}) => todos.change({
      id: task.id, revision: todos.raw(task.id).revision, actorId, phaseId, ...extra,
    }, action);
    const packet = () => f.store.contextPacket(f.row, { tasks: todos.context(actorId, { includePause: true }) });
    change("start");
    change("pause", { reason: "Choose scope", needsUserDecision: true });
    expect(packet().contextText).toContain('"needsUserDecision":true');
    change("start");
    change("pause");
    const before = structuredClone(todos.raw(task.id));
    expect(packet().contextText).not.toContain(task.id);
    expect(todos.context(actorId).todoId).toBe(task.id);
    expect(todos.raw(task.id)).toEqual(before);
    todos.startForAgent(actorId, task.id, phaseId, "explicit", true);
    expect(packet().contextText).toContain(task.id);
    expect(packet().contextText).toContain('"notice":{"revision":');
  });

  it("keeps review, decision and delivery signals with unambiguous parent IDs", () => {
    const f = createStoreFixture();
    const tasks = { todoId: "task", phaseId: "p", phaseStatus: "paused", handoffId: "h", reviewerId: "mgr",
      handoffState: "review", activityId: "private", priority: null, returnedForChanges: false,
      delegatedTasks: [{ id: "task", phaseId: "p", handoffId: "h", state: "review", reviewerId: "mgr" },
        { id: "task", phaseId: "other", handoffId: "other-h", state: "working" }],
      communication: { pending: 0, queued: 0, uncertain: 0, error: "offline", statusTool: "status" } };
    const packet = f.store.contextPacket(f.row, { tasks });
    expect(JSON.parse(packet.slices.at(-1).text.split("\n")[1]).tasks).toEqual({
      todoId: "task", phaseId: "p", phaseStatus: "paused", handoffId: "h", reviewerId: "mgr", handoffState: "review",
      delegatedTasks: [{ state: "review" }, { phaseId: "other", handoffId: "other-h", state: "working" }],
      communication: { error: "offline", statusTool: "status" },
    });
    const waits = { waits: [{ sourceUID: "uid", gate: "hold" }], statusTool: "status" };
    const waiting = f.store.contextPacket(f.row, { tasks: { todoId: "old", taskStatus: "paused", communication: waits } });
    expect(JSON.parse(waiting.slices.at(-1).text.split("\n")[1]).tasks).toEqual({ communication: waits });
  });

  it("retries a failed reset and never carries a receipt into another native conversation", async () => {
    const f = createStoreFixture();
    const send = () => f.store.call("turn/start", { threadId: f.row.id, input: [] });
    f.store.todoContext = () => ({ todoId: "previous" });
    await send();
    f.store.todoContext = () => ({ todoId: null });
    const idle = f.store.contextPacket(f.row, { tasks: f.store.todoContext() });
    expect(diffContextSlices(idle, { contextHash: "old" }).texts.join("")).toContain('"tasks":null');
    expect(diffContextSlices(idle, { sliceHashes: f.store.get(f.row.id).contextSliceHashes }, { rebound: true }).texts.join("")).not.toContain('"tasks":null');
    f.client.call.mockRejectedValueOnce(new Error("failed reset"));
    await expect(send()).rejects.toThrow("failed reset");
    await send();
    await send();
    const resets = f.client.call.mock.calls.filter(([m, p]) => m === "thread/inject_items" &&
      (p as any).items.some((item: any) => item.content[0].text.includes('"tasks":null')));
    expect(resets).toHaveLength(2);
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
    expect(d1).not.toHaveProperty("sendQuestion");

    const p2 = f.store.contextPacket(f.row, {
      company: { agentId: f.row.id, title: "Worker" },
      agentState: { status: "available", id: f.row.id, revision: 1, sections: { focus: "A", decisions: "", followUp: "", links: "" } },
      tasks: { todoId: "t1", communication: { pending: 2 } },
    });
    const d2 = diffContextSlices(p2, {
      sliceHashes: d1.nextSliceHashes,
      contextHash: d1.nextContextHash,
      contextSlicesHash: d1.nextContextHash,
    }, { rebound: false });
    expect(d2.changedSlices.map((s: any) => s.key)).toEqual(["tasks"]);
    expect(d2.texts).toHaveLength(1);
    expect(d2.texts[0]).toContain('"pending":2');
  });
});

describe("R2-D compact company & delegatedTasks payloads", () => {
  it("deduplicates company JSON by >=35% for Heads (5 reports) and >=40% for CEO (7 depts / 54 members) without losing org topology", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "office-r2d-company-"));
    roots.push(root);
    const workspace = path.join(root, "workspace");
    mkdirSync(workspace);
    const call = vi.fn(async () => ({}));
    const store = new CodexOfficeStore(path.join(root, "office"), { ready: true, call });
    store.ensureCeo();

    const workersPerDept = [5, 7, 7, 7, 7, 7, 7];
    const organization: Record<string, { title: string; reportsTo: string[] }> = { [CEO_ID]: { title: "CEO", reportsTo: [] } };
    const departmentDescriptions: Record<string, string> = {};
    let firstHeadId = "";
    const firstDeptWorkerIds: string[] = [];

    for (let d = 0; d < workersPerDept.length; d++) {
      const proj = (await store.createProject({ name: `dept-${d + 1}`, rootPaths: [workspace], requestId: `proj-${d}` })).project;
      departmentDescriptions[proj.id] = `Owns department ${d + 1} deliverables and execution.`;
      const headId = (await store.createSession({ name: `Dept${d + 1}-Head`, projectId: proj.id, workspace, requestId: `head-${d}` })).threadId;
      organization[headId] = { title: "Head", reportsTo: [CEO_ID] };
      if (d === 0) firstHeadId = headId;
      for (let w = 0; w < workersPerDept[d]; w++) {
        const wid = (await store.createSession({ name: `worker${w + 1}`, projectId: proj.id, workspace, requestId: `w-${d}-${w}` })).threadId;
        organization[wid] = { title: "Worker", reportsTo: [headId] };
        if (d === 0) firstDeptWorkerIds.push(wid);
      }
    }

    // Add 3 realistic company tools to mirror production Office overhead.
    const companyTools = {
      "default-build-test": { kind: "tool", name: "Default build test", summary: "Run build", instructions: "build", source: "inline", version: "7e45a857106d7a7bf128bb059beffe52f497d4c7", status: "active" },
      "disk-benchmark": { kind: "tool", name: "Disk benchmark", summary: "Run bench", instructions: "bench", source: "inline", version: "aa733a234fd90ff9e739f82886c00c6dfea99485", status: "active" },
      "ranking-report": { kind: "tool", name: "Ranking report", summary: "Run report", instructions: "rank", source: "inline", version: "4f7caa368292a728a06a1dc9a2a6ece25e1839b9", status: "active" },
    };

    const settingsFile = path.join(root, "settings.json");
    const fs = require("node:fs");
    fs.writeFileSync(settingsFile, JSON.stringify({
      office: { "ws://localhost:18790": { organization, departmentDescriptions, companyTools } },
    }));
    const company = new OfficeCompany(store, { settingsFile, gatewayUrl: "ws://127.0.0.1:18790" });

    // Legacy projection helper for exact before-vs-after measurement.
    const legacyForTurn = (id: string) => {
      const ctx = company.context(id);
      const person = ({ id: pid, name, title, reportsTo, departmentId }: any) => ({ id: pid, name, title, reportsTo, departmentId });
      return {
        ...ctx,
        managers: ctx.managers.map(person),
        directReports: ctx.directReports.map(person),
        departments: ctx.departments.map((d: any) => ({
          ...d,
          heads: d.heads.map(({ id: hid, name, title }: any) => ({ id: hid, name, title })),
          members: d.members.map(({ id: mid, name, title, reportsTo }: any) => ({ id: mid, name, title, reportsTo })),
        })),
      };
    };

    const headBefore = Buffer.byteLength(JSON.stringify(legacyForTurn(firstHeadId)));
    const headModel = company.forTurn(firstHeadId);
    const headAfter = Buffer.byteLength(JSON.stringify(headModel));
    expect(headAfter / headBefore).toBeLessThanOrEqual(0.65); // >=35% reduction

    const ceoBefore = Buffer.byteLength(JSON.stringify(legacyForTurn(CEO_ID)));
    const ceoModel = company.forTurn(CEO_ID);
    const ceoAfter = Buffer.byteLength(JSON.stringify(ceoModel));
    expect(ceoAfter / ceoBefore).toBeLessThanOrEqual(0.60); // >=40% reduction

    // Verify lossless invariants on Head and CEO payloads.
    expect(headModel.directReports).toHaveLength(5);
    expect(headModel.directReports.map((r: any) => r.id).sort()).toEqual([...firstDeptWorkerIds].sort());
    for (const r of headModel.directReports) {
      expect(Object.keys(r).sort()).toEqual(["id", "name"]);
    }
    expect(headModel.departments).toHaveLength(1);
    expect(headModel.departments[0].assets).toBeUndefined();
    expect(headModel.departments[0].members).toHaveLength(6);
    for (const m of headModel.departments[0].members) {
      expect(m).not.toHaveProperty("reportsTo"); // implied by sole head / CEO
    }
    expect(buildWorkflowForRole(headModel)).toBe(WORKFLOW);

    expect(ceoModel.departments).toHaveLength(8); // 7 projects + open-workspace
    const totalMembers = ceoModel.departments.reduce((sum: number, d: any) => sum + d.members.length, 0);
    expect(totalMembers).toBe(54); // 7 heads + 47 workers
    expect(ceoModel.directReports).toHaveLength(7);

    // Non-default reportsTo (dual manager) and cross-department direct reports are preserved verbatim.
    const crossCompact = compactCompanyContext({
      agentId: firstHeadId,
      companyTools: { tool: "office_tasks.todo_company_tools", total: 0, entries: [], more: 0 },
      title: "Head",
      canRecruit: true,
      delegationMode: "auto",
      managers: [{ id: CEO_ID, name: "CEO", title: "CEO", reportsTo: [], departmentId: null }],
      directReports: [
        { id: "w-in", name: "InDept", title: "Worker", reportsTo: [firstHeadId], departmentId: "d1" },
        { id: "w-cross", name: "CrossDept", title: "Quant", reportsTo: [firstHeadId], departmentId: "d2" },
      ],
      departmentScope: "own",
      departments: [{
        id: "d1",
        name: "dept-1",
        description: "desc",
        heads: [{ id: firstHeadId, name: "Head", title: "Head" }],
        members: [
          { id: firstHeadId, name: "Head", title: "Head", reportsTo: [CEO_ID] },
          { id: "w-in", name: "InDept", title: "Worker", reportsTo: [firstHeadId] },
          { id: "w-dual", name: "Dual", title: "Dev", reportsTo: [firstHeadId, CEO_ID] },
        ],
        assets: { tool: "office_tasks.todo_department_assets", departmentId: "d1", total: 0, counts: { guideline: 0, workflow: 0, tool: 0 }, entries: [], more: 0 },
      }],
    });
    expect(crossCompact).not.toHaveProperty("companyTools");
    expect(crossCompact.directReports).toEqual([
      { id: "w-in", name: "InDept" },
      { id: "w-cross", name: "CrossDept", title: "Quant", departmentId: "d2" },
    ]);
    expect(crossCompact.departments[0].members).toEqual([
      { id: firstHeadId, name: "Head", title: "Head" },
      { id: "w-in", name: "InDept", title: "Worker" },
      { id: "w-dual", name: "Dual", title: "Dev", reportsTo: [firstHeadId, CEO_ID] },
    ]);
  });

  it("compacts delegatedTasks UUIDs and stops emitting paused phases as runningPhaseId", () => {
    const root = mkdtempSync(path.join(tmpdir(), "office-r2d-todos-"));
    roots.push(root);
    const agents = [
      { id: "head-1", name: "Head", projectId: "p1", status: "idle" },
      { id: "worker-1", name: "Worker 1", projectId: "p1", status: "idle" },
    ];
    const todos = new OfficeTodos(root, {
      projects: () => [{ id: "p1", name: "office" }],
      agents: () => agents,
    });
    const created = todos.create({
      requestId: "r2d-task",
      title: "Compact tasks test",
      actorId: "head-1",
      executionMode: "phases",
      phases: [{ title: "Phase 1" }],
    }).todo;
    const phaseId = created.phases[0].id;

    // Delegate to worker-1.
    const delegated = todos.change({
      id: created.id,
      revision: created.revision,
      actorId: "head-1",
      phaseId,
      assigneeId: "worker-1",
      instructions: "Do the work",
      acceptanceCriteria: "Tests pass",
    }, "delegate").todo;

    const headRaw = todos.delegated("head-1");
    const headCtx = todos.context("head-1");
    const workerCtx = todos.context("worker-1");
    expect(Buffer.byteLength(JSON.stringify(headCtx.delegatedTasks))).toBeLessThan(Buffer.byteLength(JSON.stringify(headRaw)));

    // Manager view omits managerId (=== head-1), assigneeId/handlingAgentId (=== worker-1), null priority & reviewerId.
    expect(headCtx.delegatedTasks[0]).toEqual({
      id: created.id,
      phaseId,
      handoffId: delegated.phases[0].handoffId,
      workerId: "worker-1",
      state: "working",
      delivery: "pending",
    });
    // Worker view keeps managerId (differs from worker-1) and omits redundant assigneeId/handlingAgentId/nulls.
    expect(workerCtx.delegatedTasks[0]).toEqual({
      id: created.id,
      phaseId,
      handoffId: delegated.phases[0].handoffId,
      managerId: "head-1",
      workerId: "worker-1",
      state: "working",
      delivery: "pending",
    });

    // Start phase -> runningPhaseId IS emitted; pause phase -> runningPhaseId is NOT emitted!
    todos.startForAgent("worker-1", created.id, phaseId, "act-1");
    expect(todos.context("worker-1")).toMatchObject({ todoId: created.id, runningPhaseId: phaseId });

    const revAfterStart = todos.raw(created.id).revision;
    todos.change({ id: created.id, revision: revAfterStart, actorId: "worker-1", phaseId, reason: "Waiting on input" }, "pause");
    const pausedCtx = todos.context("worker-1");
    expect(pausedCtx.todoId).toBe(created.id);
    expect(pausedCtx.runningPhaseId).toBeUndefined();
    expect(pausedCtx).toMatchObject({ phaseId, phaseStatus: "paused" });

    // Submit -> review state keeps handlingAgentId and reviewerId because they differ from workerId!
    const revAfterPause = todos.raw(created.id).revision;
    todos.change({
      id: created.id,
      revision: revAfterPause,
      actorId: "worker-1",
      phaseId,
      handoffId: delegated.phases[0].handoffId,
      report: "Done with evidence",
    }, "submit");
    const reviewHeadCtx = todos.context("head-1");
    expect(reviewHeadCtx.delegatedTasks[0]).toMatchObject({
      id: created.id,
      phaseId,
      workerId: "worker-1",
      handlingAgentId: "head-1",
      reviewerId: "head-1",
      state: "review",
    });
    expect(reviewHeadCtx.delegatedTasks[0]).not.toHaveProperty("managerId");
    expect(reviewHeadCtx.delegatedTasks[0]).not.toHaveProperty("assigneeId");
    expect(reviewHeadCtx.delegatedTasks[0]).not.toHaveProperty("priority");

    // Non-null priority and distinct assigneeId are preserved by compactDelegatedTask.
    expect(compactDelegatedTask({
      id: "t-nested",
      priority: 1,
      phaseId: "p-1",
      handoffId: "h-1",
      assigneeId: "worker-2",
      handlingAgentId: "worker-2",
      reviewerId: null,
      managerId: "head-1",
      workerId: "worker-1",
      state: "working",
      delivery: "sent",
    }, "head-1")).toEqual({
      id: "t-nested",
      priority: 1,
      phaseId: "p-1",
      handoffId: "h-1",
      assigneeId: "worker-2",
      handlingAgentId: "worker-2",
      workerId: "worker-1",
      state: "working",
      delivery: "sent",
    });
  });
});

describe("Codex role-scoped workflow instructions and zero duplication", () => {
  it("scopes Codex Worker vs Head instructions, trims legacy skill pointer, and keeps fixedInventory exact", () => {
    const legacyPointer = "\nUse the native office-collaboration skill for current collaboration and department Head guidance. It supersedes earlier Office collaboration and department Head text in conversation history.";
    // Freeze the pre-trim global baseline so shorter Head guidance does not penalize Worker savings.
    const previousGlobal = 6517 + CODEX_SKILL_POINTER.length + 1;
    const legacyTotal = 6517 + legacyPointer.length + 1;

    const workerInstructions = buildCodexWorkflowForRole({ title: "Worker", directReports: [] });
    const headInstructions = buildCodexWorkflowForRole({ title: "Head", canRecruit: true });
    const ceoInstructions = buildCodexWorkflowForRole({ title: "CEO" });

    expect(CODEX_SKILL_POINTER).toContain("office-collaboration");
    expect(CODEX_SKILL_POINTER.length).toBeLessThan(legacyPointer.length);

    expect(workerInstructions).toBe(`${nativeWorkerWorkflow}\n${TASK_WORKFLOW}`);
    expect(headInstructions).toBe(`${nativeWorkflow}\n${TASK_WORKFLOW}`);
    expect(ceoInstructions).toBe(headInstructions);
    for (const title of ["Worker", "Head", "CEO"]) {
      const shared = buildWorkflowForRole({ title }, { includeTaskWorkflow: true });
      expect(buildCodexWorkflowForRole({ title }).replace(CODEX_SKILL_POINTER, "")).toBe(shared);
      expect(shared.match(/session_progress/g)).toHaveLength(1);
      expect(shared).toContain("Only for requested progress, read the card and session_progress once");
      expect(shared).toMatch(/Steer or raise blockers.*essential questions.*unresolved trade-offs via session_send/);
      expect(shared).not.toMatch(/auto-refresh|fresh conversation|manual refresh/i);
      expect(shared).toContain("Read full evidence for review");
      expect(shared).toMatch(/authorized Office employee delegation use todo_delegate once per handoff.*Never duplicate it via subagents or session_send/);
      expect(shared).toMatch(/Reports arrive automatically.*End the turn unless doing independent work/);
      expect(shared).toContain("Submit to the assigned manager once via todo_submit");
      expect(shared).toContain("Never bypass limits via colleagues");
      expect(shared).toContain("Skip routine updates unless requested");
      expect(shared).not.toMatch(/wait_agent|spawn_agent|every minute|60 seconds|now\+D\/2/);
    }

    // Worker saves >=1,500 chars vs previous Head and >=1,650 chars vs legacy global instructions.
    expect(previousGlobal - workerInstructions.length).toBeGreaterThanOrEqual(1500);
    expect(headInstructions.length).toBeLessThan(previousGlobal);
    expect(legacyTotal - workerInstructions.length).toBeGreaterThanOrEqual(1650);

    // Worker omits CEO/Head delegation, review, recall, and recruitment rules.
    expect(workerInstructions).toContain("office-collaboration");
    expect(workerInstructions).toContain("Office task workflow:");
    expect(workerInstructions).not.toContain("todo_delegate(");
    expect(workerInstructions).not.toContain("todo_review");
    expect(workerInstructions).not.toContain("todo_recall");
    expect(workerInstructions).not.toContain("todo_recruit");
    expect(workerInstructions).not.toContain("delegationMode is a default");

    // Head/CEO keeps full manager guidance with zero duplicated workflow sections.
    expect(headInstructions).toContain("todo_delegate");
    expect(headInstructions).toContain("todo_review");
    expect(headInstructions.split("Office company workflow:").length - 1).toBe(1);
    expect(headInstructions.split("Office task workflow:").length - 1).toBe(1);
    expect(headInstructions.split("office-collaboration").length - 1).toBe(1);

    // User-authored developer_instructions is preserved cleanly when present.
    const withUser = buildCodexWorkflowForRole({ title: "Worker" }, { userDeveloperInstructions: "Custom user rule." });
    expect(withUser).toBe(`Custom user rule.\n${workerInstructions}`);

    // Management measurements fixedInventory reconciles exact UTF-8 bytes for both Worker and Head.
    for (const wf of [nativeWorkerWorkflow, nativeWorkflow]) {
      const inv = fixedInventory(wf, TASK_WORKFLOW);
      expect(inv.reduce((sum: number, item: { bytes: number }) => sum + item.bytes, 0))
        .toBe(Buffer.byteLength(`${wf}\n${TASK_WORKFLOW}`, "utf8"));
      expect(inv.find((item: { component: string }) => item.component === "shared").bytes).toBeGreaterThan(0);
    }

    // Manager delta is empty for Workers and non-empty for Heads/CEO.
    expect(codexManagerWorkflowDeltaForRole({ title: "Worker", directReports: [] })).toBe("");
    const delta = codexManagerWorkflowDeltaForRole({ title: "Head" });
    expect(delta).toBe(WORKFLOW.slice(WORKER_WORKFLOW.length).trim());
    expect(delta).toContain("todo_delegate");
    expect(delta).not.toContain("Office company workflow:");
  });

  it.each(["Worker", "Head"])("shares risk and handoff rules across providers for %s", title => {
    const common = buildWorkflowForRole(title, { includeTaskWorkflow: true });
    expect(buildCodexWorkflowForRole(title).replace(CODEX_SKILL_POINTER, "")).toBe(common);
    expect(common).toContain("verify routine work directly");
    expect(common).toContain("independent verification of the critical assumption and failure path");
    expect(common).toContain("Reading a report alone is insufficient");
    expect(common).toContain("Submission and acceptance are separate");
    expect(common).toContain("Stop holds delivery");
    expect(common).toContain("exact handoffId");
    const skill = readFileSync(new URL("../../server/codex-skills/office-collaboration/SKILL.md", import.meta.url), "utf8");
    expect(common + skill).not.toMatch(/get 1 quick peer review|after 2 rework rounds|invoke quorum/i);
  });

  it("keeps detailed job and test rules available without loading them for every handoff", () => {
    const root = new URL("../../server/codex-skills/office-collaboration/", import.meta.url);
    const skill = readFileSync(new URL("SKILL.md", root), "utf8");
    expect(CODEX_SKILL_POINTER).toContain("only for unresolved");
    expect(skill).not.toMatch(/Heads\/Managers: read|now\+D\/2|unit<=10ms/);
    expect(skill).not.toMatch(/session_progress|Reports arrive automatically/);
    for (const [name, rules] of [
      ["test-budgets", ["unit<=10ms", "perf<=100ms", "stress<=1s"]],
      ["background-work", ["completion notices", "schedule_list", "healthy jobs", "user-requested recurring schedules"]],
      ["department-head", ["critical assumption", "failure path"]],
      ["worker-replies", ["todo_submit", "delivery_status", "todo_review"]],
    ] as const) {
      const ref = "references/" + name + ".md";
      expect(skill).toContain(ref);
      const guide = readFileSync(new URL(ref, root), "utf8");
      expect(guide.trim().length).toBeGreaterThan(0);
      for (const rule of rules) expect(guide).toContain(rule);
    }
  });

  it.each(["Worker", "Head"])("preserves an already bound %s conversation without replaying static guidance", async title => {
    const f = createStoreFixture();
    Object.assign(f.row, { contextThreadId: "native-1", developerInstructionsThreadId: "native-1",
      developerInstructionsHash: createHash("sha256").update(buildCodexWorkflowForRole({ title })).digest("hex") });
    f.store.companyContext = () => ({ title });
    f.store.developerInstructions = (_row: unknown, company: unknown) => buildCodexWorkflowForRole(company);
    f.store.managerWorkflowDelta = (_row: unknown, company: unknown) => codexManagerWorkflowDeltaForRole(company);
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    expect(f.client.call.mock.calls.map(([method]) => method)).not.toContain("thread/start");
    expect(f.row.codexThreadId).toBe("native-1");
    expect(JSON.stringify(f.client.call.mock.calls)).not.toMatch(/Office company workflow:|Delegation: delegationMode/);
  });

  it.each(["Worker", "Head"])("upgrades a legacy %s once on the same conversation, including after restart", async title => {
    const f = createStoreFixture();
    const configure = (store: any) => {
      store.companyContext = () => ({ title });
      store.developerInstructions = (_row: unknown, company: unknown) => buildCodexWorkflowForRole(company);
      store.managerWorkflowDelta = (_row: unknown, company: unknown) => codexManagerWorkflowDeltaForRole(company);
    };
    Object.assign(f.row, { contextThreadId: "native-1", developerInstructionsThreadId: "native-1", hasTurns: true });
    configure(f.store);
    const params = { threadId: f.row.id, input: [{ type: "text", text: "original" }] };
    await f.store.call("turn/start", params);
    const restored = new CodexOfficeStore(path.join(f.root, "office"), f.client);
    configure(restored);
    await restored.call("turn/start", params);
    const methods = f.client.call.mock.calls.map(([method]) => method);
    expect(methods).not.toContain("thread/start");
    expect(methods.indexOf("thread/inject_items")).toBeLessThan(methods.indexOf("turn/start"));
    const deliveries = f.client.call.mock.calls.filter(([method]) => method === "thread/inject_items");
    expect(deliveries).toHaveLength(1);
    const packet = deliveries[0][1] as any;
    expect(packet.threadId).toBe("native-1");
    expect(packet.items[0].role).toBe("developer");
    const text = packet.items[0].content[0].text;
    expect(text).toContain(buildCodexWorkflowForRole({ title }));
    expect(text.includes("Manager MCP signatures")).toBe(title === "Head");
    expect(restored.get(f.row.id).codexThreadId).toBe("native-1");
    expect(f.client.call.mock.calls.filter(([m]) => m === "turn/start")).toHaveLength(2);
  });

  it("retries unacknowledged workflow updates without sending the user input on failure", async () => {
    const f = createStoreFixture();
    let instructions = "first revision";
    f.store.developerInstructions = () => instructions;
    const send = () => f.store.call("turn/start", { threadId: f.row.id, input: [] });
    await send();
    f.client.call.mockClear();
    instructions = "changed revision";
    f.client.call.mockRejectedValueOnce(new Error("no receipt"));
    await expect(send()).rejects.toThrow("no receipt");
    expect(f.client.call.mock.calls.map(([m]) => m)).toEqual(["thread/inject_items"]);
    await send();
    await send();
    expect(f.client.call.mock.calls.map(([m]) => m)).toEqual(["thread/inject_items", "thread/inject_items", "turn/start", "turn/start"]);
    expect(JSON.stringify(f.client.call.mock.calls[1])).toContain("changed revision");
    f.store.reverted(f.row.id);
    await send();
    expect(JSON.stringify(f.client.call.mock.calls.at(-2))).toContain("changed revision");
  });

  it("does not reuse a receipt on another native thread or inject while steering", async () => {
    const f = createStoreFixture();
    f.store.developerInstructions = () => "current revision";
    const params = { threadId: f.row.id, input: [] };
    await f.store.call("turn/start", params);
    f.row.codexThreadId = "new-native";
    f.client.call.mockClear();
    await f.store.call("turn/steer", { ...params, expectedTurnId: "active" });
    expect(f.client.call.mock.calls.map(([m]) => m)).toEqual(["turn/steer"]);
    await f.store.call("turn/start", params);
    expect(f.client.call).toHaveBeenCalledWith("thread/inject_items", expect.objectContaining({ threadId: "new-native" }));
    expect(JSON.stringify(f.client.call.mock.calls[1])).toContain("current revision");
  });

  it("passes role-scoped developerInstructions on thread/start without duplicating workflow in thread/inject_items", async () => {
    const f = createStoreFixture();
    f.row.codexThreadId = undefined as any;
    const headRow = {
      id: "head-1",
      name: "Office-Head",
      projectId: null,
      workspace: f.workspace,
      settings: { accessMode: ":workspace", model: null, effort: null },
      status: "idle",
    };
    f.store.data.sessions = [f.row, headRow];
    let nextThread = 0;
    f.client.call = vi.fn(async (method: string) => {
      if (method === "thread/start") return { thread: { id: `native-${++nextThread}` }, model: "model-a" };
      if (method === "turn/start") return { turn: { id: "turn-1" } };
      return {};
    });

    f.store.companyContext = (id: string) =>
      id === "head-1"
        ? { agentId: id, title: "Head", canRecruit: true, directReports: [{ id: f.row.id }] }
        : { agentId: id, title: "Worker", canRecruit: false, directReports: [] };
    f.store.developerInstructions = (_row: unknown, company: unknown) => buildCodexWorkflowForRole(company);
    f.store.managerWorkflowDelta = (_row: unknown, company: unknown) => codexManagerWorkflowDeltaForRole(company);

    // Worker turn/start -> thread/start gets WORKER_WORKFLOW + skill pointer + TASK_WORKFLOW.
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    // Head turn/start -> thread/start gets full WORKFLOW + skill pointer + TASK_WORKFLOW.
    await f.store.call("turn/start", { threadId: headRow.id, input: [] });

    const starts = f.client.call.mock.calls.filter(([method]) => method === "thread/start");
    expect(starts).toHaveLength(2);

    const workerParams = starts[0][1] as any;
    const headParams = starts[1][1] as any;
    expect(workerParams).not.toHaveProperty("company");
    expect(headParams).not.toHaveProperty("company");
    expect(workerParams.developerInstructions).toBe(`${nativeWorkerWorkflow}\n${TASK_WORKFLOW}`);
    expect(headParams.developerInstructions).toBe(`${nativeWorkflow}\n${TASK_WORKFLOW}`);
    expect(headParams.developerInstructions.length).toBeGreaterThan(workerParams.developerInstructions.length);

    // Neither Worker nor Head injects duplicate manager workflow delta into thread/inject_items.
    const injections = f.client.call.mock.calls.filter(([method]) => method === "thread/inject_items");
    expect(injections).toHaveLength(2);
    for (const [, params] of injections) {
      const injectedText = (params as any).items.map((i: any) => i.content[0].text).join("\n");
      expect(injectedText).not.toContain("delegationMode is a default");
      expect(injectedText).not.toContain("Office company workflow:");
    }
  });

  it("injects manager workflow delta once for a refreshed Head thread created outside ensureThread, and never for a refreshed Worker", async () => {
    const f = createStoreFixture();
    // Refresh starts both threads with the current Worker baseline.
    f.row.codexThreadId = "refreshed-worker-thread";
    const headRow: any = {
      id: "head-1",
      name: "Office-Head",
      projectId: null,
      workspace: f.workspace,
      codexThreadId: "refreshed-head-thread",
      settings: { accessMode: ":workspace", model: null, effort: null },
      status: "idle",
    };
    for (const row of [f.row, headRow]) Object.assign(row, {
      developerInstructionsThreadId: row.codexThreadId,
      developerInstructionsHash: createHash("sha256").update(buildCodexWorkflowForRole({ title: "Worker" })).digest("hex"),
    });
    f.store.data.sessions = [f.row, headRow];
    f.store.companyContext = (id: string) =>
      id === "head-1"
        ? { agentId: id, title: "Head", canRecruit: true, directReports: [{ id: f.row.id }] }
        : { agentId: id, title: "Worker", canRecruit: false, directReports: [] };
    f.store.developerInstructions = (_row: unknown, company: unknown) => buildCodexWorkflowForRole(company);
    f.store.managerWorkflowDelta = (_row: unknown, company: unknown) => codexManagerWorkflowDeltaForRole(company);

    // Refreshed Worker turn 1: no manager delta injected.
    await f.store.call("turn/start", { threadId: f.row.id, input: [] });
    // Refreshed Head turn 1: injects manager delta once alongside project context.
    await f.store.call("turn/start", { threadId: headRow.id, input: [] });
    // Refreshed Head turn 2: no re-injection.
    await f.store.call("turn/start", { threadId: headRow.id, input: [] });

    const injections = f.client.call.mock.calls.filter(([method]) => method === "thread/inject_items");
    expect(injections).toHaveLength(2);

    const workerInjected = (injections[0][1] as any).items.map((i: any) => i.content[0].text).join("\n");
    expect(workerInjected).not.toContain("delegationMode is a default");

    const headInjected = (injections[1][1] as any).items.map((i: any) => i.content[0].text).join("\n");
    expect(headInjected).toContain("delegationMode is a default");
    expect(headInjected).not.toContain("Office company workflow:");
    expect(headRow.developerInstructionsThreadId).toBe("refreshed-head-thread");
  });
});

describe("inline hot MCP tool signatures (M1)", () => {
  function parseInlineSignatures(line: string) {
    const matches = [...line.matchAll(/([a-z][a-z0-9_]*)\(([^)]*)\)/g)];
    return matches.map(([, toolName, rawParams]) => {
      const params = rawParams
        .split(",")
        .map(p => p.trim())
        .filter(Boolean)
        .map(p => ({ name: p.replace(/\?$/, ""), optional: p.endsWith("?") }));
      return { toolName, params };
    });
  }

  it("matches every inline tool name, parameter name, and required field verbatim against server/office-todo-mcp.js", () => {
    expect(TASK_WORKFLOW).toContain(HOT_MCP_SIGNATURES);
    expect(HOT_MCP_SIGNATURES).toContain("?=optional");
    expect(WORKFLOW).toContain(MANAGER_MCP_SIGNATURES);

    const common = parseInlineSignatures(HOT_MCP_SIGNATURES);
    const manager = parseInlineSignatures(MANAGER_MCP_SIGNATURES);

    expect(common.map(s => s.toolName)).toEqual([
      "todo_start",
      "todo_submit",
      "todo_get",
      "agent_state_save",
      "session_send",
    ]);
    expect(manager.map(s => s.toolName)).toEqual([
      "todo_create",
      "todo_delegate",
      "todo_review",
      "todo_recall",
    ]);

    const toolByName = new Map<string, any>(MCP_TOOLS.map((t: any) => [t.name, t]));
    for (const sig of [...common, ...manager]) {
      const schema = toolByName.get(sig.toolName);
      expect(schema, `MCP tool ${sig.toolName} must exist`).toBeDefined();
      const props = new Set(Object.keys(schema.inputSchema?.properties || {}));
      const required = new Set<string>(schema.inputSchema?.required || []);

      const inlineRequired = new Set(sig.params.filter(p => !p.optional).map(p => p.name));
      const inlineOptional = sig.params.filter(p => p.optional).map(p => p.name);

      for (const p of sig.params) {
        expect(props.has(p.name), `${sig.toolName}.${p.name} must exist in inputSchema.properties`).toBe(true);
      }
      expect([...inlineRequired].sort()).toEqual([...required].sort());
      for (const optName of inlineOptional) {
        expect(required.has(optName), `${sig.toolName}.${optName} marked optional must not be required`).toBe(false);
      }
    }
  });

  it("omits manager tool signatures from WORKER_WORKFLOW while including them in Head WORKFLOW", () => {
    const workerTotalText = buildWorkflowForRole("Worker", { includeTaskWorkflow: true });
    const headTotalText = buildWorkflowForRole("Head", { includeTaskWorkflow: true });

    expect(workerTotalText).toContain(HOT_MCP_SIGNATURES);
    expect(workerTotalText).not.toContain(MANAGER_MCP_SIGNATURES);
    for (const mgrTool of ["todo_create(", "todo_delegate(", "todo_review(", "todo_recall("]) {
      expect(WORKER_WORKFLOW).not.toContain(mgrTool);
      expect(workerTotalText).not.toContain(mgrTool);
      expect(WORKFLOW).toContain(mgrTool);
      expect(headTotalText).toContain(mgrTool);
    }
  });

  it("keeps net char additions within M1 budgets (<=500 Worker, <=800 Head)", () => {
    const workerBefore = 4159; // WORKER_WORKFLOW (2678) + TASK_WORKFLOW (1481)
    const headBefore = 5742; // WORKFLOW (4261) + TASK_WORKFLOW (1481)
    const workerAfter = WORKER_WORKFLOW.length + TASK_WORKFLOW.length;
    const headAfter = WORKFLOW.length + TASK_WORKFLOW.length;

    expect(workerAfter).toBeLessThan(4646); // Previous Worker prompt including signatures.
    expect(workerAfter - workerBefore).toBeLessThanOrEqual(500);
    expect(headAfter).toBeLessThan(headBefore);
    expect(headAfter - headBefore).toBeLessThanOrEqual(800);
  });
});
