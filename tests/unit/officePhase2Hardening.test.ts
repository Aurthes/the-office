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

const require = createRequire(import.meta.url);
const { createTaskHandoffRefresh } = require("../../server/codex-task-handoff-refresh");
const { OfficeDelivery } = require("../../server/office-delivery");
const { CodexOfficeStore } = require("../../server/codex-office-store");
const { OfficeCompany, isLeadershipRole } = require("../../server/office-company");
const { organizationDepartments } = require("../../src/lib/office/department-structure");
const { formatEscalationMessage } = require("../../server/office-escalation");
const { createGatewayClient } = require("../../server/office-todo-mcp");
const { ceo: CEO_ID } = require("../../src/lib/office/identities.json");

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length) fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function mkRoot(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

describe("Phase 2 hardening: Codex delivery retry, escalation metadata, role boundaries, and store fixes", () => {
  it("schedules bounded retries when task-admission encounters transient blockers", async () => {
    let calls = 0;
    const notify = vi.fn();
    const task = {
      id: "task-1",
      phases: [{ id: "phase-1", title: "P1" }],
      delegations: [{ id: "handoff-1", phaseId: "phase-1", managerId: "head-1", workerId: "worker-1", state: "working", delivery: { state: "pending", requestId: "req-1" } }],
    };
    const store = { get: () => ({ id: "worker-1", lastTaskAdmission: null, refreshOperations: {} }) };
    const todos = { raw: () => task, rows: new Map([["task-1", task]]) };
    const refresh = {
      inputBoundary: () => "b1",
      assertInputBoundary: () => {},
      blockers: async () => {
        calls++;
        return ["Current execution is active or unconfirmed"];
      },
      contextUsage: () => ({ highContext: false }),
      now: () => Date.now(),
    };
    const delivery = { notify, refreshPreparing: new Map(), pending: () => [] };
    const handoff = createTaskHandoffRefresh({
      store,
      todos,
      refresh,
      delivery,
      maxTransientRetries: 2,
      retryDelayMs: 5,
    });
    const source = { id: "req-1", hash: "h1", taskId: "task-1", phaseId: "phase-1", handoffId: "handoff-1", state: "pending", context: { role: "worker" } };

    // Attempt 1 & 2 schedule retries; attempt 3 stops scheduling (bounded).
    expect(await handoff.delivery("worker-1", source, "msg", () => source)).toBe(false);
    await new Promise(r => setTimeout(r, 20));
    expect(notify).toHaveBeenCalledTimes(1);

    expect(await handoff.delivery("worker-1", source, "msg", () => source)).toBe(false);
    await new Promise(r => setTimeout(r, 20));
    expect(notify).toHaveBeenCalledTimes(2);

    expect(await handoff.delivery("worker-1", source, "msg", () => source)).toBe(false);
    await new Promise(r => setTimeout(r, 20));
    expect(notify).toHaveBeenCalledTimes(2);
    expect(calls).toBe(3);
    handoff.close();
  });

  it("exposes context.escalation in OfficeDelivery.incoming() and formats senderDepartment in escalation header", () => {
    const dir = mkRoot("office-deliv-esc-");
    const delivery = new OfficeDelivery({
      directory: dir,
      sources: () => [],
      update: () => {},
      send: async () => ({ status: "busy" }),
      receipt: () => null,
      onWorkTurn: () => {},
    });
    delivery.enqueue({
      requestId: "esc-1",
      recipient: "head-1",
      sender: { source: "agent", id: "worker-1", name: "Tessa" },
      message: formatEscalationMessage({
        sender: { id: "worker-1", name: "Tessa" },
        senderDepartment: "research",
        reason: "risk",
        summary: "Model drift",
        details: "Observed +3 sigma drift",
      }),
      context: { escalation: { reason: "risk", summary: "Model drift", managerId: "head-1" } },
    });
    const incoming = delivery.incoming("head-1");
    expect(incoming.messages).toHaveLength(1);
    expect(incoming.messages[0].message).toContain("**[Escalation · risk] From agent: Tessa (research)**");
    expect(incoming.messages[0].context).toEqual({
      escalation: { reason: "risk", summary: "Model drift", managerId: "head-1" },
    });
    delivery.close();
  });

  it("excludes Coordinator from department heads, leadership roles, canRecruit, modelLeadershipIds, and guards rename against other Heads", async () => {
    const root = mkRoot("office-coord-bound-");
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace);
    const store = new CodexOfficeStore(path.join(root, "office"), { ready: true, call: vi.fn(async () => ({})) });
    store.ensureCeo();
    const projA = (await store.createProject({ name: "deptA", rootPaths: [workspace], requestId: "pa" })).project;
    const projB = (await store.createProject({ name: "deptB", rootPaths: [workspace], requestId: "pb" })).project;
    const headA = (await store.createSession({ name: "HeadA", projectId: projA.id, workspace, requestId: "ha" })).threadId;
    const coordA = (await store.createSession({ name: "CoordA", projectId: projA.id, workspace, requestId: "ca" })).threadId;
    const workerA = (await store.createSession({ name: "WorkerA", projectId: projA.id, workspace, requestId: "wa" })).threadId;
    const headB = (await store.createSession({ name: "HeadB", projectId: projB.id, workspace, requestId: "hb" })).threadId;

    const settingsFile = path.join(root, "settings.json");
    fs.writeFileSync(settingsFile, JSON.stringify({
      office: {
        "ws://localhost:18790": {
          organization: {
            [CEO_ID]: { title: "CEO", reportsTo: [] },
            [headA]: { title: "Head", reportsTo: [CEO_ID] },
            [coordA]: { title: "Coordinator", reportsTo: [headA] },
            [workerA]: { title: "Worker", reportsTo: [coordA] }, // edge case: worker reports to coordinator
            [headB]: { title: "Head", reportsTo: [headA] }, // edge case: HeadB reports to HeadA
          },
        },
      },
    }));
    const company = new OfficeCompany(store, { settingsFile, gatewayUrl: "ws://127.0.0.1:18790" });
    const people = company.organization();
    const depts = organizationDepartments(store.projects(), people);
    const deptA = depts.find((d: any) => d.id === projA.id);

    expect(deptA.heads.map((h: any) => h.id)).toEqual([headA]);
    expect(deptA.coordinators.map((c: any) => c.id)).toEqual([coordA]);
    expect(company.modelLeadershipIds().has(coordA)).toBe(false);
    expect(company.context(coordA).canRecruit).toBe(false);
    expect(isLeadershipRole({ title: "Coordinator", canRecruit: true, directReports: [{ id: workerA }] })).toBe(false);
    expect(isLeadershipRole({ title: "协调员", hasDirectReports: true })).toBe(false);

    // HeadA cannot rename HeadB even though HeadB reports to HeadA.
    expect(() => company.rename({ actorId: headA, agentId: headB, name: "Renamed", requestId: "rn-1" }))
      .toThrow(/Department Heads can only rename themselves or non-Head agents/);
    // Coordinator cannot rename anyone.
    expect(() => company.rename({ actorId: coordA, agentId: workerA, name: "Renamed", requestId: "rn-2" }))
      .toThrow(/Only the CEO or a department Head can rename agents/);
    // HeadA CAN rename self.
    await expect(company.rename({ actorId: headA, agentId: headA, name: "HeadA-New", requestId: "rn-3" }))
      .resolves.toEqual({ agentId: headA, name: "HeadA-New" });
  });

  it("persists unsaved default Head before target in initializePosition and setTitle so Head is never demoted to Worker", async () => {
    const root = mkRoot("office-head-persist-");
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace);
    const store = new CodexOfficeStore(path.join(root, "office"), { ready: true, call: vi.fn(async () => ({})) });
    store.ensureCeo();
    const proj = (await store.createProject({ name: "ops", rootPaths: [workspace], requestId: "p1" })).project;
    const headId = (await store.createSession({ name: "DefaultHead", projectId: proj.id, workspace, requestId: "h1" })).threadId;
    const workerId = (await store.createSession({ name: "Worker1", projectId: proj.id, workspace, requestId: "w1" })).threadId;

    const settingsFile = path.join(root, "settings.json");
    const persisted: Record<string, any> = {};
    const persist = vi.fn(async (_key: string, id: string, position: any) => {
      persisted[id] = position;
      fs.writeFileSync(settingsFile, JSON.stringify({
        office: { "ws://localhost:18790": { organization: persisted } },
      }));
    });
    const company = new OfficeCompany(store, { settingsFile, gatewayUrl: "ws://127.0.0.1:18790" });

    // Before anything is saved, DefaultHead is reconciled as Head.
    expect(company.context(headId).title).toBe("Head");

    // Calling setTitle on Worker1 must persist DefaultHead as Head first.
    await company.setTitle({ actorId: headId, agentId: workerId, title: "Ops", requestId: "st-1" }, persist);
    expect(persisted[headId]).toEqual({ title: "Head", reportsTo: [CEO_ID] });
    expect(persisted[workerId]).toEqual({ title: "Ops", reportsTo: [headId] });
    expect(company.context(headId).title).toBe("Head");

    // Also verify initializePosition with a fresh unsaved department.
    const proj2 = (await store.createProject({ name: "lab", rootPaths: [workspace], requestId: "p2" })).project;
    const head2 = (await store.createSession({ name: "LabHead", projectId: proj2.id, workspace, requestId: "h2" })).threadId;
    await company.initializePosition({ id: "new-worker", projectId: proj2.id, recruitment: { managerId: head2 } }, "Dev", persist);
    expect(persisted[head2]).toEqual({ title: "Head", reportsTo: [CEO_ID] });
    expect(persisted["new-worker"]).toEqual({ title: "Dev", reportsTo: [head2] });
  });

  it("cleans up incomplete store.once() requestId on error and normalizes symlinks in updateProject and overrides", async () => {
    const root = mkRoot("office-store-fix-");
    const realWs = path.join(root, "real-ws");
    const realWs2 = path.join(root, "real-ws-2");
    fs.mkdirSync(realWs);
    fs.mkdirSync(realWs2);
    const linkWs = path.join(root, "link-ws");
    const linkWs2 = path.join(root, "link-ws-2");
    fs.symlinkSync(realWs, linkWs);
    fs.symlinkSync(realWs2, linkWs2);

    const store = new CodexOfficeStore(path.join(root, "office"), { ready: true, call: vi.fn(async () => ({})) });

    // 1. once() cleans up requestId on failure so retry with same requestId succeeds.
    await expect(store.once({ requestId: "op-1", v: 1 }, () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(store.data.requests["op-1"]).toBeUndefined();
    await expect(store.once({ requestId: "op-1", v: 1 }, () => ({ ok: true }))).resolves.toEqual({ ok: true });

    // 2. updateProject & overrides normalize symlinked workspaces.
    const proj = (await store.createProject({ name: "p", rootPaths: [linkWs], requestId: "cp-1" })).project;
    const sid = (await store.createSession({ name: "s", projectId: proj.id, workspace: linkWs, requestId: "cs-1" })).threadId;
    // Simulate legacy un-normalized symlink in session row.
    store.get(sid).workspace = linkWs;
    expect(store.overrides(sid).cwd).toBe(fs.realpathSync(realWs));

    // Replacing project root via symlink succeeds without failing replacement lookup.
    await store.updateProject({
      projectId: proj.id,
      name: "p-moved",
      rootPaths: [linkWs2],
      workspaces: { [sid]: linkWs2 },
      requestId: "up-1",
    });
    expect(store.get(sid).workspace).toBe(fs.realpathSync(realWs2));
  });

  it("allows cross-department escalation to task owner/acceptanceManager, sends Coordinator FYI, and enforces schedule_* ACL in gateway", async () => {
    const nativeFixture = `#!/usr/bin/env node
if(process.argv.includes('--version')){console.log('codex-cli 0.166.0');process.exit(0);}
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
 if(f.method==='turn/start')result={turn:{id:'turn-'+(++serial)}};
 if(f.method==='thread/queue/add')result={queuedSubmission:{...f.params,id:'queue-'+(++serial)}};
 if(f.method==='thread/queue/list')result={data:[],nextCursor:null};
 console.log(JSON.stringify({id:f.id,result}));
}).on('close',()=>process.exit(0));`;

    const root = mkRoot("office-p2-gw-");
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
    const token = "synthetic-p2-token";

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

    try {
      await vi.waitFor(async () => expect((await fetch(`http://127.0.0.1:${port}/health`)).ok, errors).toBe(true), { timeout: 8000 });

      const deptA = (await client.call("project.create", { name: "alpha", rootPaths: [root], requestId: "pa" })).project;
      const deptB = (await client.call("project.create", { name: "beta", rootPaths: [root], requestId: "pb" })).project;
      const headA = (await client.call("session.create", { name: "Clara", projectId: deptA.id, workspace: root, requestId: "ha" })).threadId;
      const coordA = (await client.call("session.create", { name: "Quinn", projectId: deptA.id, workspace: root, requestId: "ca" })).threadId;
      const workerA = (await client.call("session.create", { name: "Leo", projectId: deptA.id, workspace: root, requestId: "wa" })).threadId;
      const headB = (await client.call("session.create", { name: "Victor", projectId: deptB.id, workspace: root, requestId: "hb" })).threadId;

      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(settingsFile, JSON.stringify({
        office: {
          [`ws://localhost:${port}`]: {
            organization: {
              [CEO_ID]: { title: "CEO", reportsTo: [] },
              [headA]: { title: "Head", reportsTo: [CEO_ID] },
              [coordA]: { title: "Coordinator", reportsTo: [headA] },
              [workerA]: { title: "Worker", reportsTo: [headA] },
              [headB]: { title: "Head", reportsTo: [CEO_ID] },
            },
          },
        },
      }));

      // 1. Schedule ACL checks.
      const baseSched = { name: "Check", prompt: "Do check", intervalMinutes: 60, firstRunAt: Date.now() + 600_000, enabled: false };
      // Worker cannot schedule for CEO or HeadB.
      await expect(client.call("schedule.create", { ...baseSched, actorId: workerA, threadId: CEO_ID, requestId: "sc-w-ceo" }))
        .rejects.toThrow(/CEO|scheduled tasks/i);
      await expect(client.call("schedule.create", { ...baseSched, actorId: workerA, threadId: headB, requestId: "sc-w-hb" }))
        .rejects.toThrow(/own scheduled tasks/i);
      // Worker CAN schedule for self.
      const selfSched = await client.call("schedule.create", { ...baseSched, actorId: workerA, threadId: workerA, requestId: "sc-w-self" });
      expect(selfSched.id).toBeTruthy();
      // HeadA CAN schedule for own department WorkerA, CANNOT for HeadB or CEO.
      const deptSched = await client.call("schedule.create", { ...baseSched, actorId: headA, threadId: workerA, requestId: "sc-ha-wa" });
      expect(deptSched.id).toBeTruthy();
      await expect(client.call("schedule.create", { ...baseSched, actorId: headA, threadId: headB, requestId: "sc-ha-hb" }))
        .rejects.toThrow(/own department/i);
      await expect(client.call("schedule.create", { ...baseSched, actorId: headA, threadId: CEO_ID, requestId: "sc-ha-ceo" }))
        .rejects.toThrow(/CEO/i);
      // CEO CAN schedule for anyone.
      const ceoSched = await client.call("schedule.create", { ...baseSched, actorId: CEO_ID, threadId: headB, requestId: "sc-ceo-hb" });
      expect(ceoSched.id).toBeTruthy();
      // Worker cannot delete HeadA's schedule on HeadB (or CEO's schedule).
      await expect(client.call("schedule.delete", { actorId: workerA, id: ceoSched.id, requestId: "sd-w-ceo" }))
        .rejects.toThrow(/own scheduled tasks/i);
      // UI call without actorId still works.
      await expect(client.call("schedule.delete", { id: ceoSched.id, requestId: "sd-ui" }))
        .resolves.toEqual({ deleted: true });

      // 2. Cross-department escalation to task ownerId + Coordinator FYI.
      const createdTask = (await client.call("todo.create", {
        actorId: headB,
        executionMode: "phases",
        title: "Cross-Dept Audit",
        phases: [{ title: "Audit", assigneeId: headB }],
        requestId: "t-cross-1",
      })).todo;
      // HeadB delegates to CoordA, then CoordA delegates to WorkerA.
      const d1 = (await client.call("todo.delegate", {
        id: createdTask.id,
        revision: createdTask.revision,
        actorId: headB,
        assigneeId: coordA,
        phaseId: createdTask.phases[0].id,
        instructions: "Coordinate audit",
        requestId: "del-1",
      })).todo;
      await client.call("todo.delegate", {
        id: createdTask.id,
        revision: d1.revision,
        actorId: coordA,
        assigneeId: workerA,
        phaseId: createdTask.phases[0].id,
        instructions: "Run audit",
        requestId: "del-2",
      });

      // WorkerA (in deptA, reports to headA) escalates to headB (task ownerId in deptB).
      const escReceipt = await client.call("session.escalate", {
        actorId: workerA,
        reason: "decision",
        summary: "Cross-dept schema decision",
        details: "Need task owner Victor to approve.",
        taskId: createdTask.id,
        phaseId: createdTask.phases[0].id,
        managerId: headB,
        requestId: "esc-cross-1",
      });
      expect(escReceipt).toMatchObject({ recipientId: headB, recipientName: "Victor", escalation: true });

      // Verify Coordinator Quinn received best-effort FYI with requestId esc-cross-1:coord-fyi.
      const messages = fs.existsSync(inboxFile) ? JSON.parse(fs.readFileSync(inboxFile, "utf8")).messages || {} : {};
      expect(messages["esc-cross-1:coord-fyi"]).toBeDefined();
      expect(messages["esc-cross-1:coord-fyi"].recipient).toBe(coordA);
      expect(messages["esc-cross-1:coord-fyi"].message).toContain("Escalation FYI");
    } finally {
      client.close();
      gateway.kill("SIGTERM");
      await exited;
    }
  });
});
