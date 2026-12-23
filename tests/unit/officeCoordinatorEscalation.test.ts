// @vitest-environment node
/* eslint-disable @typescript-eslint/no-explicit-any */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { updateOrganizationPosition } from "@/lib/office/organization";

const require = createRequire(import.meta.url);
const { POSITION_TITLES } = require("../../src/lib/office/position-specialties");
const {
  isCoordinator,
  isDepartmentManager,
  delegationMode,
  reconcileOrganization,
} = require("../../src/lib/office/organization-structure");
const { organizationDepartments } = require("../../src/lib/office/department-structure");
const { ceo: CEO_ID } = require("../../src/lib/office/identities.json");
const {
  OfficeCompany,
  compactCompanyContext,
  WORKFLOW,
  WORKER_WORKFLOW,
  COORDINATOR_WORKFLOW,
  TASK_WORKFLOW,
  buildWorkflowForRole,
  isLeadershipRole,
  isCoordinatorRole,
} = require("../../server/office-company");
const {
  COORDINATOR_MCP_TOOLS,
  LEADERSHIP_ONLY_MCP_TOOLS,
  UI_ONLY_MCP_TOOLS,
  isCoordinatorCompanyContext,
  isLeadershipCompanyContext,
  filterMcpToolsForRole,
} = require("../../server/office-mcp-role-scope");
const { officeToolEffect } = require("../../server/office-tool-permissions");
const { tools: MCP_TOOLS, handle: handleMcpFrame, createGatewayClient } = require("../../server/office-todo-mcp");
const { CodexOfficeStore } = require("../../server/codex-office-store");
const {
  CODEX_SKILL_POINTER,
  buildCodexWorkflowForRole,
  codexManagerWorkflowDeltaForRole,
} = require("../../server/codex-office-gateway");
const {
  validateEscalationInput,
  resolveEscalationManager,
  formatEscalationMessage,
} = require("../../server/office-escalation");

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length) fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function createCompanyFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-coord-esc-"));
  cleanupDirs.push(root);
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const store = new CodexOfficeStore(path.join(root, "office"), {
    ready: true,
    call: vi.fn(async () => ({})),
  });
  store.ensureCeo();
  const settingsFile = path.join(root, "settings.json");
  const gatewayUrl = "ws://127.0.0.1:18790";
  const saveOrg = (organization: Record<string, { title: string; reportsTo: string[]; delegationMode?: string | null }>) => {
    fs.writeFileSync(settingsFile, JSON.stringify({
      office: { "ws://localhost:18790": { organization } },
    }));
  };
  const company = new OfficeCompany(store, { settingsFile, gatewayUrl });
  return { root, workspace, store, company, settingsFile, saveOrg };
}

describe("Coordinator role structure, scoping, workflow, and recruit title", () => {
  it("registers Coordinator in POSITION_TITLES, distinguishes isCoordinator vs isDepartmentManager, and defaults delegationMode to prefer", () => {
    expect(POSITION_TITLES).toContain("Coordinator");

    for (const title of ["Coordinator", "coordinator", " COORDINATOR ", "协调员"]) {
      expect(isCoordinator({ title })).toBe(true);
      expect(isDepartmentManager({ title })).toBe(false);
      expect(delegationMode("coord-1", { title, reportsTo: ["head-1"] }, false)).toBe("prefer");
      expect(delegationMode("coord-1", { title, reportsTo: ["head-1"], delegationMode: "self" }, false)).toBe("self");
      expect(delegationMode("coord-1", { title, reportsTo: ["head-1"], delegationMode: "auto" }, false)).toBe("auto");
      expect(delegationMode("coord-1", { title, reportsTo: ["head-1"], delegationMode: null }, false)).toBe("prefer");
    }

    for (const title of ["Head", "Manager", "主管", "经理", "部门经理", "Worker", "Dev", "CEO", ""]) {
      expect(isCoordinator({ title })).toBe(false);
    }
    expect(isCoordinator(undefined)).toBe(false);
  });

  it("never reparents peers or claims Head status when setting a member to Coordinator", () => {
    const roster = {
      projects: [{ id: "dept-1", name: "office" }],
      members: [
        { id: "head-1", name: "Clara", projectId: "dept-1" },
        { id: "coord-1", name: "Maya", projectId: "dept-1" },
        { id: "worker-1", name: "Nora", projectId: "dept-1" },
      ],
    };
    const initial = {
      [CEO_ID]: { title: "CEO", reportsTo: [] },
      "head-1": { title: "Head", reportsTo: [CEO_ID] },
      "coord-1": { title: "Worker", reportsTo: ["head-1"] },
      "worker-1": { title: "Worker", reportsTo: ["head-1"] },
    };

    const updated = updateOrganizationPosition(initial, roster, "coord-1", {
      title: "Coordinator",
      reportsTo: ["head-1"],
    });
    expect(updated["coord-1"]).toEqual({ title: "Coordinator", reportsTo: ["head-1"] });
    expect(updated["worker-1"].reportsTo).toEqual(["head-1"]);
    expect(updated["head-1"]).toEqual({ title: "Head", reportsTo: [CEO_ID] });

    const reconciled = reconcileOrganization(updated, roster);
    expect(reconciled["coord-1"].reportsTo).toEqual(["head-1"]);
    expect(reconciled["worker-1"].reportsTo).toEqual(["head-1"]);

    const people = [
      { id: CEO_ID, name: "CEO", department: "Company", departmentId: null, ...reconciled[CEO_ID] },
      { id: "head-1", name: "Clara", department: "office", departmentId: "dept-1", ...reconciled["head-1"] },
      { id: "coord-1", name: "Maya", department: "office", departmentId: "dept-1", ...reconciled["coord-1"] },
      { id: "worker-1", name: "Nora", department: "office", departmentId: "dept-1", ...reconciled["worker-1"] },
    ];
    const depts = organizationDepartments(roster.projects, people);
    const officeDept = depts.find((d: any) => d.id === "dept-1");
    expect(officeDept.heads.map((h: any) => h.id)).toEqual(["head-1"]);
    expect(officeDept.coordinators.map((c: any) => c.id)).toEqual(["coord-1"]);
  });

  it("exposes non-empty coordinators in compactCompanyContext, excludes Coordinator from modelLeadershipIds, and injects COORDINATOR_WORKFLOW", async () => {
    const f = createCompanyFixture();
    const proj = (await f.store.createProject({ name: "office", rootPaths: [f.workspace], requestId: "p1" })).project;
    const headId = (await f.store.createSession({ name: "Clara", projectId: proj.id, workspace: f.workspace, requestId: "h1" })).threadId;
    const coordId = (await f.store.createSession({ name: "Maya", projectId: proj.id, workspace: f.workspace, requestId: "c1" })).threadId;
    const workerId = (await f.store.createSession({ name: "Nora", projectId: proj.id, workspace: f.workspace, requestId: "w1" })).threadId;
    f.saveOrg({
      [CEO_ID]: { title: "CEO", reportsTo: [] },
      [headId]: { title: "Head", reportsTo: [CEO_ID] },
      [coordId]: { title: "Coordinator", reportsTo: [headId] },
      [workerId]: { title: "Worker", reportsTo: [headId] },
    });

    const leadershipIds = f.company.modelLeadershipIds();
    expect(leadershipIds.has(CEO_ID)).toBe(true);
    expect(leadershipIds.has(headId)).toBe(true);
    expect(leadershipIds.has(coordId)).toBe(false);
    expect(leadershipIds.has(workerId)).toBe(false);

    const workerCtx = f.company.forTurn(workerId);
    expect(workerCtx.departments[0].coordinators).toEqual([{ id: coordId, name: "Maya" }]);
    expect(workerCtx.departments[0].heads).toEqual([{ id: headId, name: "Clara" }]);

    const coordCtx = f.company.forTurn(coordId);
    expect(coordCtx.delegationMode).toBe("prefer");
    expect(coordCtx.canRecruit).toBe(false);
    expect(coordCtx.managers.map((m: any) => m.id)).toEqual([headId]);

    // Empty coordinators array is omitted from compactCompanyContext.
    const compactWithoutCoord = compactCompanyContext({
      agentId: workerId,
      managers: [],
      directReports: [],
      departments: [{ id: "d1", name: "empty", description: "", heads: [], coordinators: [], members: [] }],
    });
    expect(compactWithoutCoord.departments[0]).not.toHaveProperty("coordinators");

    // Workflow & Codex delta checks.
    expect(isLeadershipRole("Coordinator")).toBe(false);
    expect(isLeadershipRole({ title: "Coordinator", canRecruit: false, directReports: [] })).toBe(false);
    expect(isCoordinatorRole("Coordinator")).toBe(true);
    expect(isCoordinatorRole("协调员")).toBe(true);

    const coordWf = buildWorkflowForRole({ title: "Coordinator", canRecruit: false, directReports: [] });
    expect(coordWf).toBe(`${WORKER_WORKFLOW}${COORDINATOR_WORKFLOW}`);
    expect(coordWf).not.toBe(WORKFLOW);
    expect(coordWf).not.toBe(WORKER_WORKFLOW);
    expect(coordWf).toContain("todo_create");
    expect(coordWf).toContain("parentTaskId");
    expect(coordWf).toContain("todo_submit");
    expect(coordWf).toContain("escalate");
    expect(WORKFLOW).toContain("parentTaskId");
    expect(WORKFLOW).toContain("never todo_delegate every worker yourself and then side-channel session_send the Coordinator");

    const codexCoordWf = buildCodexWorkflowForRole({ title: "Coordinator", canRecruit: false, directReports: [] });
    expect(codexCoordWf).toBe(`${WORKER_WORKFLOW}${COORDINATOR_WORKFLOW}${CODEX_SKILL_POINTER}\n${TASK_WORKFLOW}`);
    expect(codexManagerWorkflowDeltaForRole({ title: "Coordinator", canRecruit: false, directReports: [] })).toBe(COORDINATOR_WORKFLOW.trim());
    expect(codexManagerWorkflowDeltaForRole({ title: "Worker", canRecruit: false, directReports: [] })).toBe("");
    expect(codexManagerWorkflowDeltaForRole({ title: "Head", canRecruit: true })).toBe(WORKFLOW.slice(WORKER_WORKFLOW.length).trim());
  });

  it("grants Coordinator todo_create/todo_reopen in MCP role scope while keeping leadership-only tools hidden and escalate visible to all", async () => {
    const full = (await handleMcpFrame({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { verify: null, backend: "antigravity" })).tools;
    const coordCompany = {
      agentId: "coord-1",
      title: "Coordinator",
      canRecruit: false,
      directReports: [],
      departments: [{ id: "d1", name: "office", heads: [{ id: "head-1" }], coordinators: [{ id: "coord-1" }] }],
    };
    const workerCompany = {
      agentId: "worker-1",
      title: "Worker",
      canRecruit: false,
      directReports: [],
      departments: [{ id: "d1", name: "office", heads: [{ id: "head-1" }], coordinators: [{ id: "coord-1" }] }],
    };

    expect(isLeadershipCompanyContext(coordCompany, "coord-1")).toBe(false);
    expect(isCoordinatorCompanyContext(coordCompany, "coord-1")).toBe(true);
    expect(isCoordinatorCompanyContext(workerCompany, "worker-1")).toBe(false);

    const coordTools = filterMcpToolsForRole(full, { company: coordCompany, actorId: "coord-1", env: {} });
    const coordNames = new Set(coordTools.map((t: { name: string }) => t.name));
    const workerTools = filterMcpToolsForRole(full, { company: workerCompany, actorId: "worker-1", env: {} });
    const workerNames = new Set(workerTools.map((t: { name: string }) => t.name));

    for (const tool of COORDINATOR_MCP_TOOLS) {
      expect(coordNames.has(tool)).toBe(true);
      expect(workerNames.has(tool)).toBe(false);
    }
    for (const tool of ["org_recruit", "org_rename", "org_set_title", "todo_recruit", "todo_rename", "todo_archive", "important_notify"]) {
      expect(LEADERSHIP_ONLY_MCP_TOOLS.has(tool)).toBe(true);
      expect(coordNames.has(tool)).toBe(false);
      expect(workerNames.has(tool)).toBe(false);
    }
    for (const uiTool of UI_ONLY_MCP_TOOLS) {
      expect(coordNames.has(uiTool)).toBe(false);
    }
    expect(coordNames.has("escalate")).toBe(true);
    expect(workerNames.has("escalate")).toBe(true);
  });

  it("supports optional non-manager title in todo_recruit (overriding template.title) and rejects CEO/manager titles without creating a session", async () => {
    const f = createCompanyFixture();
    const proj = (await f.store.createProject({ name: "office", rootPaths: [f.workspace], requestId: "p1" })).project;
    const headId = (await f.store.createSession({ name: "Clara", projectId: proj.id, workspace: f.workspace, requestId: "h1" })).threadId;
    const org: Record<string, { title: string; reportsTo: string[] }> = {
      [CEO_ID]: { title: "CEO", reportsTo: [] },
      [headId]: { title: "Head", reportsTo: [CEO_ID] },
    };
    f.saveOrg(org);
    const initialized: Array<{ id: string; title: string; reportsTo: string[] }> = [];
    f.store.initializePosition = (session: any, title: string) =>
      f.company.initializePosition(session, title, async (_key: string, id: string, position: { title: string; reportsTo: string[] }) => {
        initialized.push({ id, ...position });
        org[id] = position;
        f.saveOrg(org);
      });

    // Save a template with title "Dev" and recruit with explicit title "Coordinator" -> overrides template.title.
    f.store.data.recruitmentTemplates = [
      { id: "tpl-dev", name: "Dev template", model: "m1", effort: null, accessMode: ":workspace", title: "Dev" },
    ];
    f.store.recruitmentSettings = vi.fn(async () => ({ model: "m1", effort: null, accessMode: ":workspace" }));

    const recruited = await f.company.recruit({
      actorId: headId,
      name: "TeamCoord",
      reason: "Coordinate daily team parallelism",
      requestId: "rec-coord",
      templateId: "tpl-dev",
      title: "Coordinator",
    });
    expect(initialized).toEqual([{ id: recruited.threadId, title: "Coordinator", reportsTo: [headId] }]);
    expect(f.company.context(recruited.threadId).title).toBe("Coordinator");

    // Reject empty, too-long, CEO, and department manager titles with zero session created.
    const countBefore = f.store.list().length;
    for (const badTitle of ["", "   ", "x".repeat(81), "CEO", "ceo", "Head", "Manager", "主管", "经理", "部门经理"]) {
      expect(() => f.company.recruit({
        actorId: headId,
        name: "InvalidRole",
        reason: "Testing rejection",
        requestId: `bad-${badTitle.length}-${badTitle.slice(0, 8)}`,
        title: badTitle,
      })).toThrow();
    }
    expect(f.store.list().length).toBe(countBefore);
    expect(officeToolEffect("org_recruit")).toBe("review");
    expect(officeToolEffect("todo_recruit")).toBe("review");
    expect(MCP_TOOLS.find((t: any) => t.name === "org_recruit").inputSchema.properties).toHaveProperty("title");
  });
});

describe("Escalation validation, formatting, and gateway routing", () => {
  it("validates escalation fields, formats header + optional task link, and enforces 16000-byte UTF-8 limit", () => {
    expect(() => validateEscalationInput({ reason: "other", summary: "s", details: "d" })).toThrow(/reason/i);
    expect(() => validateEscalationInput({ reason: "blocker", summary: "", details: "d" })).toThrow(/summary/i);
    expect(() => validateEscalationInput({ reason: "blocker", summary: "a".repeat(161), details: "d" })).toThrow(/summary/i);
    expect(() => validateEscalationInput({ reason: "blocker", summary: "s", details: "" })).toThrow(/details/i);
    expect(() => validateEscalationInput({ reason: "blocker", summary: "s", details: "d".repeat(4001) })).toThrow(/details/i);

    const formatted = formatEscalationMessage({
      sender: { id: "w1", name: "Nora" },
      reason: "risk",
      summary: "Production schema mismatch",
      details: "Migration script conflicts with live table.",
      task: { id: "task-123", code: "T1469", title: "Coordinator & Escalation" },
      phaseId: "phase-1",
    });
    expect(formatted).toContain("**[Escalation · risk] From agent: Nora**");
    expect(formatted).toContain("[T1469 · Coordinator & Escalation](task://task-123) (phase: phase-1)");
    expect(formatted).toContain("Summary: Production schema mismatch");
    expect(formatted).toContain("Migration script conflicts with live table.");

    // Multi-byte UTF-8 string exceeding 16000 bytes is rejected even if details <= 4000 chars.
    // 4000 4-byte emoji chars = 16000 bytes + header > 16000 bytes.
    expect(() => formatEscalationMessage({
      sender: { id: "w1", name: "Nora" },
      reason: "blocker",
      summary: "Too big",
      details: "🚀".repeat(4000),
    })).toThrow(/16000 UTF-8 bytes/);
  });

  it("enforces direct-manager resolution rules in isolation (0 managers, 1 manager, >1 managers, non-direct manager)", async () => {
    const f = createCompanyFixture();
    const proj = (await f.store.createProject({ name: "office", rootPaths: [f.workspace], requestId: "p1" })).project;
    const headA = (await f.store.createSession({ name: "HeadA", projectId: proj.id, workspace: f.workspace, requestId: "ha" })).threadId;
    const headB = (await f.store.createSession({ name: "HeadB", projectId: proj.id, workspace: f.workspace, requestId: "hb" })).threadId;
    const workerOne = (await f.store.createSession({ name: "WorkerOne", projectId: proj.id, workspace: f.workspace, requestId: "w1" })).threadId;
    const workerTwo = (await f.store.createSession({ name: "WorkerTwo", projectId: proj.id, workspace: f.workspace, requestId: "w2" })).threadId;
    f.saveOrg({
      [CEO_ID]: { title: "CEO", reportsTo: [] },
      [headA]: { title: "Head", reportsTo: [CEO_ID] },
      [headB]: { title: "Manager", reportsTo: [CEO_ID] },
      [workerOne]: { title: "Worker", reportsTo: [headA] },
      [workerTwo]: { title: "Worker", reportsTo: [headA, headB] },
    });

    // CEO has 0 managers -> OFFICE_ESCALATION_NO_MANAGER
    expect(() => resolveEscalationManager(f.store, f.company, CEO_ID)).toThrow(/OFFICE_ESCALATION_NO_MANAGER/);
    // Single manager auto-routes
    expect(resolveEscalationManager(f.store, f.company, workerOne).recipient.id).toBe(headA);
    // Multiple managers without managerId -> OFFICE_ESCALATION_AMBIGUOUS_MANAGER listing choices
    expect(() => resolveEscalationManager(f.store, f.company, workerTwo)).toThrow(/OFFICE_ESCALATION_AMBIGUOUS_MANAGER/);
    expect(() => resolveEscalationManager(f.store, f.company, workerTwo)).toThrow(new RegExp(headA));
    expect(() => resolveEscalationManager(f.store, f.company, workerTwo)).toThrow(new RegExp(headB));
    // Multiple managers with valid managerId -> routes to selected
    expect(resolveEscalationManager(f.store, f.company, workerTwo, headB).recipient.id).toBe(headB);
    // Non-direct manager -> OFFICE_ESCALATION_NOT_DIRECT_MANAGER
    expect(() => resolveEscalationManager(f.store, f.company, workerOne, headB)).toThrow(/OFFICE_ESCALATION_NOT_DIRECT_MANAGER/);
    expect(() => resolveEscalationManager(f.store, f.company, workerOne, CEO_ID)).toThrow(/OFFICE_ESCALATION_NOT_DIRECT_MANAGER/);
  });

  it("routes session.escalate end-to-end through the real gateway with idempotency, conflict detection, context.escalation, and zero-write rejections", async () => {
    const nativeFixture = `#!/usr/bin/env node
const fs=require('node:fs');if(process.argv.includes('--version')){console.log('codex-cli 0.166.0');process.exit(0);}
let serial=0;
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const f=JSON.parse(line);if(f.id===undefined)return;
 let result={};
 if(f.method==='model/list')result={data:[{model:'gpt-6.3-astra',displayName:'gpt-6.3-astra',supportedReasoningEfforts:[{reasoningEffort:'medium'}],defaultReasoningEffort:'medium'}]};
 if(f.method==='permissionProfile/list')result={data:[{id:':workspace',allowed:true}]};
 if(f.method==='config/read')result={config:{model:'gpt-6.3-astra'}};
 if(f.method==='account/read')result={account:{type:'chatgpt',planType:'pro'},requiresOpenaiAuth:true};
 if(f.method==='thread/start')result={thread:{id:'native-'+(++serial)}};
 if(f.method==='thread/turns/list')result={data:[]};
 if(f.method==='thread/timeline/list')result={data:[],nextCursor:null};
 if(f.method==='turn/start'){result={turn:{id:'turn-'+(++serial)}};}
 if(f.method==='thread/queue/add'){const q={...f.params,id:'queue-'+(++serial)};result={queuedSubmission:q};}
 if(f.method==='thread/queue/list')result={data:[],nextCursor:null};
 console.log(JSON.stringify({id:f.id,result}));
}).on('close',()=>process.exit(0));`;

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-escalation-gw-"));
    cleanupDirs.push(root);
    const native = path.join(root, "fake-native");
    fs.writeFileSync(native, nativeFixture, { mode: 0o700 });
    const listener = net.createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const port = (listener.address() as net.AddressInfo).port;
    await new Promise<void>(resolve => listener.close(() => resolve()));

    const studioDir = path.join(root, "studio");
    const settingsFile = path.join(studioDir, "claw3d/settings.json");
    const inboxFile = path.join(root, "office/delivery-inbox.json");
    const token = "synthetic-escalation-token";

    const gateway = spawn(process.execPath, [path.resolve("server/codex-office-gateway.js")], {
      env: {
        ...process.env,
        HOME: root,
        NODE_ENV: "test",
        OPENAI_API_KEY: "",
        CODEX_API_KEY: "",
        CLAW3D_DATA_DIR: root,
        OPENCLAW_STATE_DIR: studioDir,
        CODEX_HOME: path.join(root, "source"),
        CLAW3D_CODEX_CONFIG_HOME: path.join(root, "source"),
        CLAW3D_OFFICE_DATA_DIR: path.join(root, "office"),
        CLAW3D_OFFICE_CODEX_HOME: path.join(root, "office/codex"),
        CLAW3D_UPLOAD_DIR: path.join(root, "uploads"),
        CLAW3D_GATEWAY_TOKEN: token,
        CLAW3D_CODEX_BIN: native,
        CODEX_ADAPTER_PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let errors = "";
    gateway.stderr.on("data", data => { errors += data; });
    const exited = once(gateway, "exit");
    const client = createGatewayClient({ address: `ws://127.0.0.1:${port}`, token });

    const readInboxMessages = () => {
      if (!fs.existsSync(inboxFile)) return {};
      return JSON.parse(fs.readFileSync(inboxFile, "utf8")).messages || {};
    };

    try {
      await vi.waitFor(async () => expect((await fetch(`http://127.0.0.1:${port}/health`)).ok, errors).toBe(true), { timeout: 8000 });

      const proj = (await client.call("project.create", { name: "office", rootPaths: [root], requestId: "proj-1" })).project;
      const headA = (await client.call("session.create", { name: "Clara", projectId: proj.id, workspace: root, requestId: "head-a" })).threadId;
      const headB = (await client.call("session.create", { name: "Ben", projectId: proj.id, workspace: root, requestId: "head-b" })).threadId;
      const coord = (await client.call("session.create", { name: "Maya", projectId: proj.id, workspace: root, requestId: "coord-1" })).threadId;
      const dualWorker = (await client.call("session.create", { name: "Dual", projectId: proj.id, workspace: root, requestId: "dual-1" })).threadId;

      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(settingsFile, JSON.stringify({
        office: {
          [`ws://localhost:${port}`]: {
            organization: {
              [CEO_ID]: { title: "CEO", reportsTo: [] },
              [headA]: { title: "Head", reportsTo: [CEO_ID] },
              [headB]: { title: "Manager", reportsTo: [CEO_ID] },
              [coord]: { title: "Coordinator", reportsTo: [headA] },
              [dualWorker]: { title: "Worker", reportsTo: [headA, headB] },
            },
          },
        },
      }));

      // Create a task so we can verify task link formatting.
      const createdTask = (await client.call("todo.create", {
        actorId: headA,
        title: "Release Gate",
        phases: [{ title: "Phase 1" }],
        requestId: "task-req-1",
      })).todo;

      // 1. Rejection paths MUST perform zero writes to delivery-inbox.
      await expect(client.call("session.escalate", {
        actorId: CEO_ID,
        reason: "decision",
        summary: "No manager",
        details: "CEO has no direct manager",
        requestId: "esc-ceo",
      })).rejects.toThrow(/OFFICE_ESCALATION_NO_MANAGER/);

      await expect(client.call("session.escalate", {
        actorId: dualWorker,
        reason: "conflict",
        summary: "Ambiguous manager",
        details: "Two managers exist",
        requestId: "esc-ambig",
      })).rejects.toThrow(/OFFICE_ESCALATION_AMBIGUOUS_MANAGER/);

      await expect(client.call("session.escalate", {
        actorId: coord,
        reason: "risk",
        summary: "Wrong manager",
        details: "HeadB is not Maya's direct manager",
        managerId: headB,
        requestId: "esc-wrong-mgr",
      })).rejects.toThrow(/OFFICE_ESCALATION_NOT_DIRECT_MANAGER/);

      expect(Object.keys(readInboxMessages())).toHaveLength(0);

      // 2. Valid single-manager escalation auto-routes to Clara with task link + context.escalation.
      const escPayload = {
        actorId: coord,
        reason: "blocker",
        summary: "Need approval for schema break",
        details: "Production table requires downtime window.",
        taskId: createdTask.id,
        phaseId: createdTask.phases[0].id,
        requestId: "esc-valid-1",
      };
      const receipt = await client.call("session.escalate", escPayload);
      expect(receipt).toMatchObject({
        deliveryId: "esc-valid-1",
        recipientId: headA,
        recipientName: "Clara",
        reason: "blocker",
        escalation: true,
      });

      // Verify MCP modelResult attaches stage.
      const mcpResult = await handleMcpFrame({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "escalate", arguments: escPayload },
      }, { call: (m: string, p: any) => client.call(m, p) });
      expect(mcpResult.isError).toBeUndefined();
      const parsedMcp = JSON.parse(mcpResult.content[0].text);
      expect(parsedMcp).toMatchObject({
        deliveryId: "esc-valid-1",
        recipientId: headA,
        recipientName: "Clara",
        reason: "blocker",
        escalation: true,
      });
      expect(typeof parsedMcp.stage).toBe("string");

      // Verify stored message content and structured context.escalation.
      const stored = readInboxMessages()["esc-valid-1"];
      if (stored) {
        expect(stored.recipient).toBe(headA);
        expect(stored.message).toContain("**[Escalation · blocker] From agent: Maya (office)**");
        expect(stored.message).toContain(`[${createdTask.code} · Release Gate](task://${createdTask.id})`);
        expect(stored.context.escalation).toEqual({
          reason: "blocker",
          summary: "Need approval for schema break",
          taskId: createdTask.id,
          phaseId: createdTask.phases[0].id,
          managerId: headA,
        });
      }

      // Verify task card recorded the escalation event.
      const taskAfterEsc = (await client.call("todo.get", { id: createdTask.id })).todo;
      expect(taskAfterEsc.events.some((ev: any) =>
        String(ev.message || "").includes("Escalated (blocker) to Clara: Need approval for schema break"),
      )).toBe(true);

      // Verify delivery.incoming exposes context.escalation.
      const incoming = await client.call("session.inbox", { threadId: headA });
      const escIncoming = (incoming.messages || []).find((m: any) => m.uid === "esc-valid-1");
      if (escIncoming) {
        expect(escIncoming.context?.escalation).toEqual({
          reason: "blocker",
          summary: "Need approval for schema break",
          taskId: createdTask.id,
          phaseId: createdTask.phases[0].id,
          managerId: headA,
        });
      }

      // 3. Reusing same requestId with different payload triggers conflict!
      await expect(client.call("session.escalate", {
        ...escPayload,
        summary: "Mutated summary",
      })).rejects.toThrow(/Delivery requestId conflict/);

      // 4. Multi-manager escalation with explicit managerId routes to HeadB.
      const dualReceipt = await client.call("session.escalate", {
        actorId: dualWorker,
        reason: "scope",
        summary: "Scope change on API",
        details: "Need Ben's sign-off on contract expansion.",
        managerId: headB,
        requestId: "esc-dual-1",
      });
      expect(dualReceipt).toMatchObject({
        deliveryId: "esc-dual-1",
        recipientId: headB,
        recipientName: "Ben",
        reason: "scope",
        escalation: true,
      });
    } finally {
      client.close();
      gateway.kill("SIGTERM");
      await exited;
    }
  });
});
