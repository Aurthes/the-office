// @vitest-environment node
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { OfficeCompany } = require("../../server/office-company");
const { CodexSessionControls } = require("../../server/codex-session-controls");
const { AntigravitySessionRuntime } = require("../../server/antigravity-session-runtime");
const { OfficeReplyContext } = require("../../server/office-reply-context");
const { createGatewayClient } = require("../../server/office-todo-mcp");
const { ceo: CEO_ID } = require("../../src/lib/office/identities.json");

const gatewayScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../server/codex-office-gateway.js");

const dirs: string[] = [];
const runtimes: Array<{ close: () => Promise<unknown> }> = [];

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()?.close();
  dirs.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true }));
  vi.restoreAllMocks();
});

const writeOrgSettings = (root: string, port: number, organization: Record<string, { title: string; reportsTo: string[] }>) => {
  const settingsFile = path.join(root, "studio/claw3d/settings.json");
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({
    office: {
      [`ws://127.0.0.1:${port}`]: { organization },
    },
  }));
  return settingsFile;
};

describe("OfficeCompany.shouldSteerDelivery", () => {
  it("steers between distinct active agents regardless of reporting lines or unavailable org settings", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "t623-company-"));
    dirs.push(root);
    const headA = "10000000-0000-4000-8000-000000000001";
    const workerA1 = "10000000-0000-4000-8000-000000000002";
    const workerA2 = "10000000-0000-4000-8000-000000000003";
    const headB = "10000000-0000-4000-8000-000000000004";
    const workerB1 = "10000000-0000-4000-8000-000000000005";
    const workerC = "10000000-0000-4000-8000-000000000006";
    const directCeoWorker = "10000000-0000-4000-8000-000000000007";
    const openHead = "10000000-0000-4000-8000-000000000008";
    const openWorker = "10000000-0000-4000-8000-000000000009";
    const crossEdgeWorker = "10000000-0000-4000-8000-00000000000a";

    const settingsFile = writeOrgSettings(root, 18790, {
      [CEO_ID]: { title: "CEO", reportsTo: [] },
      [headA]: { title: "Head", reportsTo: [CEO_ID] },
      [workerA1]: { title: "Worker", reportsTo: [headA] },
      [workerA2]: { title: "Worker", reportsTo: [headA] },
      [headB]: { title: "Head", reportsTo: [CEO_ID] },
      [workerB1]: { title: "Worker", reportsTo: [headB] },
      // Dept C has no internal Head; headA is derived as external Head via organizationDepartments.
      [workerC]: { title: "Worker", reportsTo: [headA] },
      [directCeoWorker]: { title: "Worker", reportsTo: [CEO_ID] },
      [openHead]: { title: "Head", reportsTo: [CEO_ID] },
      [openWorker]: { title: "Worker", reportsTo: [openHead] },
      // Cross-team non-head reporting edge: worker in Dept B (which has headB) also reports to workerA1 in Dept A.
      [crossEdgeWorker]: { title: "Worker", reportsTo: [headB, workerA1] },
    });

    const sessions = [
      { id: CEO_ID, name: "CEO", projectId: null, project: null },
      { id: headA, name: "Head A", projectId: "dept-a", project: "Dept A" },
      { id: workerA1, name: "Worker A1", projectId: "dept-a", project: "Dept A" },
      { id: workerA2, name: "Worker A2", projectId: "dept-a", project: "Dept A" },
      { id: headB, name: "Head B", projectId: "dept-b", project: "Dept B" },
      { id: workerB1, name: "Worker B1", projectId: "dept-b", project: "Dept B" },
      { id: workerC, name: "Worker C", projectId: "dept-c", project: "Dept C" },
      { id: directCeoWorker, name: "Direct CEO Worker", projectId: "dept-a", project: "Dept A" },
      { id: openHead, name: "Open Head", projectId: null, project: null },
      { id: openWorker, name: "Open Worker", projectId: null, project: null },
      { id: crossEdgeWorker, name: "Cross Edge Worker", projectId: "dept-b", project: "Dept B" },
    ];
    const store = {
      get(id: string) {
        const session = sessions.find(row => row.id === id);
        if (!session) throw new Error("Office session is missing or archived");
        return session;
      },
      list: () => sessions,
      projects: () => [
        { id: "dept-a", name: "Dept A" },
        { id: "dept-b", name: "Dept B" },
        { id: "dept-c", name: "Dept C" },
      ],
    };
    const company = new OfficeCompany(store, { settingsFile, gatewayUrl: "ws://127.0.0.1:18790" });
    const agent = (id: string) => ({ source: "agent", id });

    // True cases:
    expect(company.shouldSteerDelivery(agent(CEO_ID), headA)).toBe(true);
    expect(company.shouldSteerDelivery(agent(CEO_ID), directCeoWorker)).toBe(true);
    expect(company.shouldSteerDelivery(agent(headA), workerA1)).toBe(true);
    expect(company.shouldSteerDelivery(agent(openHead), openWorker)).toBe(true);
    expect(company.shouldSteerDelivery(agent(headA), workerC)).toBe(true); // external dept Head

    expect(company.shouldSteerDelivery(agent(CEO_ID), workerA1)).toBe(true); // skip-level
    expect(company.shouldSteerDelivery(agent(workerA1), headA)).toBe(true); // upward
    expect(company.shouldSteerDelivery(agent(headA), CEO_ID)).toBe(true); // upward to CEO
    expect(company.shouldSteerDelivery(agent(workerA1), workerA2)).toBe(true); // peer
    expect(company.shouldSteerDelivery(agent(headB), workerA1)).toBe(true); // cross-team
    expect(company.shouldSteerDelivery(agent(workerA1), crossEdgeWorker)).toBe(true); // cross-team non-head edge
    expect(company.shouldSteerDelivery(agent(headA), headA)).toBe(false); // self
    expect(company.shouldSteerDelivery({ source: "user", id: CEO_ID }, headA)).toBe(false); // human
    expect(company.shouldSteerDelivery({ source: "office", id: headA }, workerA1)).toBe(false); // non-agent
    expect(company.shouldSteerDelivery(null, workerA1)).toBe(false);
    expect(company.shouldSteerDelivery(agent(headA), "missing-id")).toBe(false);
    expect(company.shouldSteerDelivery(agent("missing-id"), workerA1)).toBe(false);

    // Org settings are not needed to steer between live agents.
    fs.writeFileSync(settingsFile, "{ invalid json");
    company.fingerprint = null;
    expect(company.shouldSteerDelivery(agent(headA), workerA1)).toBe(true);
  });
});

describe("CodexSessionControls agent steer", () => {
  const createControls = ({ queueMode = "queue", activeTurnId = "turn-active" as string | null, stopped = false, refreshBlocked = false, editCommit = null as string | null } = {}) => {
    const calls: Array<{ method: string; params: Record<string, unknown>; usage: unknown; dispatchGuard: unknown; runtimeDispatch: unknown }> = [];
    const enqueueCalls: unknown[][] = [];
    const replyPrepare = vi.fn();
    const journalRemember = vi.fn();
    const journalAck = vi.fn();
    const client = {
      ready: true,
      call: vi.fn(async (method: string, params: Record<string, unknown>, usage?: unknown, dispatchGuard?: unknown, runtimeDispatch?: unknown) => {
        calls.push({ method, params, usage, dispatchGuard, runtimeDispatch });
        if (method === "thread/resume") {
          return {
            turns: activeTurnId ? [{ id: activeTurnId, status: "inProgress", items: [] }] : [],
          };
        }
        if (method === "thread/turns/list") {
          return { data: activeTurnId ? [{ id: activeTurnId, status: "inProgress" }] : [] };
        }
        if (method === "turn/steer") return { turnId: activeTurnId };
        if (method === "turn/start") return { turn: { id: "turn-started-1" } };
        return {};
      }),
      enqueue: vi.fn(async (...args: unknown[]) => {
        enqueueCalls.push(args);
        return { status: "queued", queueId: "q-1" };
      }),
    };
    const controls = new CodexSessionControls(client, () => [], {
      queueMode: () => queueMode,
      usageMetadata: true,
      replyContext: { prepare: replyPrepare, current: () => null },
      userJournal: { remember: journalRemember, acknowledgeInput: journalAck, gap: vi.fn(), blocked: () => false },
      nativeThread: () => "native-thread-1",
      refreshBlocked: () => (refreshBlocked ? "Refresh is preparing" : false),
    });
    const state = controls.state("worker-1");
    state.turnStateKnown = true;
    state.activeTurnId = activeTurnId;
    state.recovery.stopped = stopped;
    state.editCommit = editCommit;
    return { controls, client, calls, enqueueCalls, replyPrepare, journalRemember, journalAck };
  };

  const rejected = () => Object.assign(new Error("no active turn to steer"), { code: -32600 });
  it("keeps a queued human original unsent if Codex cannot resolve its attachment", async () => {
    const { controls, enqueueCalls } = createControls({ activeTurnId: null });
    const originals = [{ uid: "queued-user", sourceKind: "human", payload: { message: "read this", attachments: ["invalid"] } }];
    await expect(controls.enqueue("worker-1", "read this", "delivery-user", null, originals))
      .rejects.toMatchObject({ nativeDispatchPrevented: true });
    expect(enqueueCalls).toHaveLength(0);
  });

  const deliver = (controls: InstanceType<typeof CodexSessionControls>) => controls.enqueue(
    "worker-1", "Report", "delivery-race", null,
    [{ uid: "original", sourceKind: "agent", senderId: "peer" }], () => {}, { steer: true },
  );

  it.each([null, "successor"])("recovers a rejected agent steer once with the same original, successor %s", async successor => {
    const { controls, client, journalRemember, journalAck, replyPrepare } = createControls();
    await controls.attach("worker-1");
    client.call.mockClear().mockRejectedValueOnce(rejected())
      .mockResolvedValueOnce({ data: successor ? [{ id: successor, status: "inProgress" }] : [] });
    if (successor) client.call.mockResolvedValueOnce({ turnId: successor });
    await expect(deliver(controls)).resolves.toMatchObject({ turnId: successor ?? "turn-started-1" });
    expect(client.call.mock.calls.map(([method]) => method)).toEqual(["turn/steer", "thread/turns/list", successor ? "turn/steer" : "turn/start"]);
    const first = client.call.mock.calls[0][1], last = client.call.mock.calls[2][1];
    expect(last.input).toEqual(first.input);
    expect(last.clientUserMessageId).toBe("delivery-race");
    expect(last.expectedTurnId).toBe(successor ?? undefined);
    expect(journalRemember).toHaveBeenCalledTimes(1);
    expect(journalAck).toHaveBeenCalledTimes(1);
    expect(replyPrepare).toHaveBeenCalledTimes(1);
  });

  it("keeps an explicitly rejected original pending if Stop arrives during the native read", async () => {
    const { controls, client } = createControls();
    await controls.attach("worker-1");
    client.call.mockClear().mockRejectedValueOnce(rejected()).mockImplementationOnce(async () => {
      controls.state("worker-1").recovery.stopped = true;
      return { data: [] };
    });
    await expect(deliver(controls)).rejects.toMatchObject({ nativeDispatchPrevented: true });
    expect(client.call.mock.calls.map(([method]) => method)).toEqual(["turn/steer", "thread/turns/list"]);
    expect(controls.sends.has("delivery-race")).toBe(false);
  });

  it("retains deduplication if the recovery start loses its response", async () => {
    const { controls, client } = createControls();
    await controls.attach("worker-1");
    const lost = new Error("connection closed");
    client.call.mockClear().mockRejectedValueOnce(rejected())
      .mockResolvedValueOnce({ data: [] }).mockRejectedValueOnce(lost);
    await expect(deliver(controls)).rejects.toBe(lost);
    expect(lost).not.toHaveProperty("nativeDispatchPrevented");
    await expect(deliver(controls)).rejects.toThrow();
    expect(client.call).toHaveBeenCalledTimes(3);
  });

  it("leaves human steer behavior unchanged on the same native rejection", async () => {
    const { controls, client } = createControls({ queueMode: "steer" });
    await controls.attach("worker-1");
    const error = rejected();
    client.call.mockClear().mockRejectedValueOnce(error);
    await expect(controls.send("worker-1", "Human", "human-race")).rejects.toBe(error);
    expect(client.call).toHaveBeenCalledTimes(1);
  });

  it("does not loop when a successor also ends", async () => {
    const { controls, client } = createControls();
    await controls.attach("worker-1");
    client.call.mockClear().mockRejectedValueOnce(rejected())
      .mockResolvedValueOnce({ data: [{ id: "next", status: "inProgress" }] }).mockRejectedValueOnce(rejected());
    await expect(deliver(controls)).rejects.toMatchObject({ nativeDispatchPrevented: true });
    expect(client.call).toHaveBeenCalledTimes(3);
  });

  it.each([new Error("timeout"), new Error("no active turn to steer"), Object.assign(new Error("other"), { code: -32600 })])("never retries ambiguous steer failure %s", async error => {
    const { controls, client } = createControls();
    await controls.attach("worker-1");
    client.call.mockClear().mockRejectedValueOnce(error);
    await expect(deliver(controls)).rejects.toBe(error);
    expect(error).not.toHaveProperty("nativeDispatchPrevented");
    expect(client.call).toHaveBeenCalledTimes(1);
  });

  it("steers busy Codex thread via turn/steer even when queueMode is queue, preserving handoff context, identity, usage, and null 4th arg", async () => {
    const { controls, calls, enqueueCalls, replyPrepare, journalRemember, journalAck } = createControls({ queueMode: "queue", activeTurnId: "turn-1" });
    const context = { questions: [], deliveries: [{ deliveryId: "msg-1", sender: { id: "head-1", source: "agent" } }] };
    const originals = [{ uid: "msg-1", sourceKind: "agent", senderId: "head-1", origin: "inbox", payload: { message: "Adjust plan", attachments: [], references: [] } }];
    const onDispatch = vi.fn();
    const onAccepted = vi.fn();

    const result = await controls.enqueue("worker-1", "Adjust plan", "delivery-1", context, originals, () => {}, { steer: true, onDispatch, onAccepted });

    expect(result).toEqual({ status: "steered", turnId: "turn-1" });
    expect(enqueueCalls).toHaveLength(0);
    const steerCall = calls.find(c => c.method === "turn/steer");
    expect(steerCall).toBeTruthy();
    expect(steerCall?.params.expectedTurnId).toBe("turn-1");
    expect(steerCall?.params.clientUserMessageId).toBe("delivery-1");
    expect(JSON.stringify(steerCall?.params.input)).toContain("<office_message_identity>");
    expect(steerCall?.usage).toMatchObject({
      purpose: "collaboration_mixed",
      trigger: "agentMessage",
      deliveryId: "delivery-1",
      senderId: "head-1",
    });
    // CRITICAL: 4th arg dispatchGuard must stay null (not refresh-continuation); guard lives on runtimeDispatch.dispatchGuard.
    expect(steerCall?.dispatchGuard).toBeNull();
    expect(typeof (steerCall?.runtimeDispatch as { dispatchGuard?: unknown })?.dispatchGuard).toBe("function");
    expect(replyPrepare).toHaveBeenCalledWith("worker-1", "delivery-1", context, "handoff");
    expect(journalRemember).toHaveBeenCalledTimes(1);
    expect(journalAck).toHaveBeenCalledWith("worker-1", "delivery-1", "turn-1", "native-thread-1");
  });

  it("starts idle Codex thread via turn/start when steer is true", async () => {
    const { controls, calls, enqueueCalls } = createControls({ queueMode: "queue", activeTurnId: null });
    const originals = [{ uid: "msg-2", sourceKind: "agent", senderId: "head-1", origin: "inbox", payload: { message: "Start now", attachments: [], references: [] } }];
    const result = await controls.enqueue("worker-1", "Start now", "delivery-2", { questions: [], deliveries: [] }, originals, () => {}, { steer: true });

    expect(result).toEqual({ status: "started", turnId: "turn-started-1" });
    expect(enqueueCalls).toHaveLength(0);
    expect(calls.some(c => c.method === "turn/start")).toBe(true);
  });

  it("holds steer when explicitly stopped without clearing recovery.stopped, and marks refresh/edit blocks as nativeDispatchPrevented", async () => {
    const stoppedFixture = createControls({ activeTurnId: null, stopped: true });
    const originals = [{ uid: "msg-3", sourceKind: "agent", senderId: "head-1", origin: "inbox", payload: { message: "Steer while stopped", attachments: [], references: [] } }];
    await expect(stoppedFixture.controls.enqueue("worker-1", "Steer while stopped", "delivery-3", { questions: [], deliveries: [] }, originals, () => {}, { steer: true }))
      .rejects.toMatchObject({ nativeDispatchPrevented: true });
    expect(stoppedFixture.controls.state("worker-1").recovery.stopped).toBe(true);
    expect(stoppedFixture.calls.filter(c => c.method === "turn/start" || c.method === "turn/steer")).toHaveLength(0);

    const refreshFixture = createControls({ activeTurnId: "turn-1", refreshBlocked: true });
    await expect(refreshFixture.controls.enqueue("worker-1", "Steer while refreshing", "delivery-4", { questions: [], deliveries: [] }, originals, () => {}, { steer: true }))
      .rejects.toMatchObject({ nativeDispatchPrevented: true });

    const editFixture = createControls({ activeTurnId: "turn-1", editCommit: "edit-1" });
    await expect(editFixture.controls.enqueue("worker-1", "Steer while editing", "delivery-5", { questions: [], deliveries: [] }, originals, () => {}, { steer: true }))
      .rejects.toMatchObject({ nativeDispatchPrevented: true });

    // Non-steer continues to use client.enqueue
    const queueFixture = createControls({ activeTurnId: "turn-1" });
    const queued = await queueFixture.controls.enqueue("worker-1", "Peer mail", "delivery-6", { questions: [], deliveries: [] }, originals, () => {}, {});
    expect(queued).toEqual({ status: "queued", queueId: "q-1" });
    expect(queueFixture.enqueueCalls).toHaveLength(1);
  });
});

describe("AntigravitySessionRuntime agent steer", () => {
  function createAgyRuntime() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "t623-agy-unit-"));
    dirs.push(root);
    const row = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Worker AGY",
      workspace: root,
      runtimeProvider: "antigravity",
      settings: { model: "codex", effort: "medium", accessMode: ":workspace" },
    };
    const prompts: Array<{ params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }; resolve: (r: { stopReason: string }) => void }> = [];
    const events: Array<{ type: string; [k: string]: unknown }> = [];
    const wire = {
      failure: null as Error | null,
      call: vi.fn((method: string) => {
        if (method === "session/new") return Promise.resolve({ sessionId: "native-agy-1", configOptions: [] });
        if (method === "session/prompt") return new Promise(resolve => { prompts.push({ params: {} as never, resolve }); });
        return Promise.resolve({});
      }),
      notify: vi.fn(),
      answer: vi.fn(),
      reject: vi.fn(),
    };
    const capabilities = { sessionCapabilities: { close: true, resume: true }, promptCapabilities: {} };
    const runtime = new AntigravitySessionRuntime({
      directory: root,
      store: {
        get: (id: string) => { if (id !== row.id) throw new Error("Missing"); return row; },
        list: () => [row],
        save: () => {},
        contextPacket: () => ({ contextText: "", questionText: "" }),
        data: { sessions: [row] },
      },
      mcpForSession: () => ({ server: { name: "fixture" } }),
      replyContext: new OfficeReplyContext(root),
      taskScope: () => ({}),
      instructions: "",
      publish: (event: { type: string; [k: string]: unknown }) => events.push(event),
    });
    Object.assign(runtime, {
      wire,
      agentCapabilities: capabilities,
      ready: () => Boolean(runtime.wire && !runtime.wire.failure),
      client: async () => ({ client: wire, capabilities }),
    });
    runtimes.push(runtime);
    return { runtime, row, prompts, events };
  }

  it("steers an active ACP turn with inbox confirmation when steer=true, and blocks on explicit queue, approval, or explicit Stop", async () => {
    const { runtime, row, prompts, events } = createAgyRuntime();

    // Start an initial turn so the session is busy.
    await runtime.send(row.id, "Initial work", "human-1", [], {});
    await vi.waitFor(() => expect(prompts).toHaveLength(1));

    // Explicit queue (steer=false) stays blocked with nativeDispatchPrevented.
    const peerOrig = [{ uid: "peer-1", sourceKind: "agent", senderId: "peer-id", origin: "inbox", payload: { message: "Peer ping", attachments: [], references: [] } }];
    expect(() => runtime.enqueue(row.id, "Peer ping", "del-peer", { questions: [], deliveries: [] }, peerOrig, () => {}, {})).toThrow(/eligible/);
    try {
      runtime.enqueue(row.id, "Peer ping", "del-peer", { questions: [], deliveries: [] }, peerOrig, () => {}, {});
    } catch (error) {
      expect((error as { nativeDispatchPrevented?: boolean }).nativeDispatchPrevented).toBe(true);
    }

    // Approval pending blocks even steer=true with nativeDispatchPrevented.
    const state = runtime.data(row);
    state.approvals.set("req-1", { id: "req-1" });
    const headOrig = [{ uid: "head-1", sourceKind: "agent", senderId: "head-id", origin: "inbox", payload: { message: "Head steer", attachments: [], references: [] } }];
    try {
      runtime.enqueue(row.id, "Head steer", "del-head-blocked", { questions: [], deliveries: [] }, headOrig, () => {}, { steer: true });
      expect.unreachable("Should have thrown while approval is pending");
    } catch (error) {
      expect((error as { nativeDispatchPrevented?: boolean }).nativeDispatchPrevented).toBe(true);
    }
    state.approvals.clear();

    // Now steer=true dispatches immediately over ACP on the active turn.
    const steerPromise = runtime.enqueue(row.id, "Head steer", "del-head", { questions: [], deliveries: [] }, headOrig, () => {}, { steer: true });
    await vi.waitFor(() => expect(prompts).toHaveLength(2));

    // Resolve both prompts; steer settles with turnId and emits deliveryObserved.
    prompts[0].resolve({ stopReason: "end_turn" });
    prompts[1].resolve({ stopReason: "end_turn" });
    const receipt = await steerPromise;
    expect(receipt).toMatchObject({ status: "accepted", turnId: expect.any(String) });
    expect(events.some(e => e.type === "deliveryObserved" && e.requestId === "del-head")).toBe(true);
    expect(state.items.some((item: { clientId?: string; inboxPending?: boolean }) => item.clientId === "del-head" && !item.inboxPending)).toBe(true);

    // Explicit Stop blocks steer=true and never clears recovery.stopped.
    state.recovery.stopped = true;
    try {
      runtime.enqueue(row.id, "Head after stop", "del-stopped", { questions: [], deliveries: [] }, headOrig, () => {}, { steer: true });
      expect.unreachable("Should have thrown while stopped");
    } catch (error) {
      expect((error as { nativeDispatchPrevented?: boolean }).nativeDispatchPrevented).toBe(true);
    }
    expect(state.recovery.stopped).toBe(true);
  });
});

const codexNativeFixture = `#!/usr/bin/env node
const fs=require('node:fs');if(process.argv.includes('--version')){console.log('codex-cli 0.166.0');process.exit(0);}
let serial=0;const active=new Map(),queue=[];
function event(method,params){console.log(JSON.stringify({method,params}));}
function input(threadId,turnId,p){event('item/completed',{threadId,turnId,item:{id:'user-'+p.clientUserMessageId,type:'userMessage',clientId:p.clientUserMessageId,content:p.input}});}
function start(p){const id='turn-'+(++serial);active.set(p.threadId,id);event('turn/started',{threadId:p.threadId,turn:{id}});input(p.threadId,id,p);return id;}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const f=JSON.parse(line);if(f.id===undefined)return;fs.appendFileSync(process.env.FIXTURE_CALLS,JSON.stringify({method:f.method,params:f.params})+'\\n');let result={};
 if(f.method==='account/read')result={account:{type:'chatgpt',planType:'pro'},requiresOpenaiAuth:true};
 if(f.method==='config/read')result={config:{followUpQueueMode:'steer'}};
 if(f.method==='thread/start')result={thread:{id:'native-'+(++serial)}};
 if(f.method==='thread/turns/list'){const id=active.get(f.params.threadId);result={data:id?[{id,status:'inProgress'}]:[]};}
 if(f.method==='turn/start'){const id=start(f.params);result={turn:{id}};}
 if(f.method==='turn/steer'&&JSON.stringify(f.params.input).includes("finished-before-steer")){
   active.delete(f.params.threadId);console.log(JSON.stringify({id:f.id,error:{code:-32600,message:"no active turn to steer"}}));return;
 }
 if(f.method==='turn/steer'){const id=active.get(f.params.threadId);result={turnId:id};input(f.params.threadId,id,f.params);}
 if(f.method==='turn/interrupt'){const id=active.get(f.params.threadId);if(id){event('turn/completed',{threadId:f.params.threadId,turn:{id,status:'interrupted'}});active.delete(f.params.threadId);}}
 if(f.method==='thread/queue/add'){const q={...f.params,id:'queue-'+(++serial)};queue.push(q);result={queuedSubmission:q};}
 if(f.method==='thread/queue/list')result={data:queue.filter(q=>q.threadId===f.params.threadId),nextCursor:null};
 if(f.method==='thread/settings/update')event('thread/settings/updated',{threadId:f.params.threadId,threadSettings:f.params});
 console.log(JSON.stringify({id:f.id,result}));
}).on('close',()=>process.exit(0));`;

const agyNativeFixture = `#!/usr/bin/env node
const fs=require('node:fs');const path=require('node:path');
const rl=require('node:readline').createInterface({input:process.stdin});
const logFile=path.join(process.env.HOME,'acp.jsonl');
const pidFile=path.join(process.env.HOME,'acp.pid');
const log=entry=>fs.appendFileSync(logFile,JSON.stringify(entry)+'\\n');
let serial=0;const pending=[];
const configOptions=[
  {id:'model',type:'select',currentValue:'gemini-4-neon',options:[{value:'gemini-4-neon',name:'Neon'}]},
  {id:'thought_level',type:'select',currentValue:'medium',options:[{value:'medium',name:'Medium'},{value:'high',name:'High'}]},
  {id:'mode',type:'select',currentValue:'default',options:[{value:'default',name:'Default'}]},
];
fs.writeFileSync(pidFile,String(process.pid));
process.on('SIGUSR1',()=>{while(pending.length){const next=pending.shift();console.log(JSON.stringify({jsonrpc:'2.0',id:next.id,result:{stopReason:'end_turn'}}));}});
rl.on('line',line=>{
 const f=JSON.parse(line);log({method:f.method,id:f.id,params:f.params});
 if(f.method==='session/cancel'){while(pending.length){const item=pending.shift();console.log(JSON.stringify({jsonrpc:'2.0',id:item.id,result:{stopReason:'cancelled'}}));}return;}
 if(f.id===undefined)return;
 if(f.method==='initialize'){console.log(JSON.stringify({jsonrpc:'2.0',id:f.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:true,resume:true},promptCapabilities:{}}}}));return;}
 if(f.method==='session/new'){console.log(JSON.stringify({jsonrpc:'2.0',id:f.id,result:{sessionId:'agy-'+(++serial),configOptions}}));return;}
 if(f.method==='session/prompt'){pending.push({id:f.id});return;}
 console.log(JSON.stringify({jsonrpc:'2.0',id:f.id,result:{}}));
});`;

describe("Gateway agent steer vs queue integration", () => {
  it("steers all Codex agent senders during a busy turn even in Queue mode, starts idle sessions and honors Stop", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "t623-codex-gw-"));
    dirs.push(root);
    const native = path.join(root, "fake-codex"), calls = path.join(root, "calls.jsonl");
    fs.writeFileSync(native, codexNativeFixture, { mode: 0o700 });
    const listener = net.createServer(); listener.listen(0, "127.0.0.1"); await once(listener, "listening");
    const port = (listener.address() as net.AddressInfo).port; await new Promise<void>(r => listener.close(() => r()));
    const token = "t623-codex-token";
    const gateway = spawn(process.execPath, [gatewayScript], {
      env: {
        ...process.env, HOME: root, NODE_ENV: "test", OPENAI_API_KEY: "", CODEX_API_KEY: "", CLAW3D_DATA_DIR: root,
        OPENCLAW_STATE_DIR: path.join(root, "studio"), CODEX_HOME: path.join(root, "source"), CLAW3D_CODEX_CONFIG_HOME: path.join(root, "source"),
        CLAW3D_OFFICE_DATA_DIR: path.join(root, "office"), CLAW3D_OFFICE_CODEX_HOME: path.join(root, "office/codex"), CLAW3D_UPLOAD_DIR: path.join(root, "uploads"),
        CLAW3D_GATEWAY_TOKEN: token, CLAW3D_CODEX_BIN: native, CODEX_ADAPTER_PORT: String(port), FIXTURE_CALLS: calls,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = ""; gateway.stderr.on("data", d => { stderr += d; });
    const exited = once(gateway, "exit");
    const client = createGatewayClient({ address: `ws://127.0.0.1:${port}`, token });
    const rows = () => fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
    const textOf = (row: { params?: { input?: Array<{ text?: string }> } }) => (row.params?.input || []).map(i => i.text || "").join("\n");

    try {
      await vi.waitFor(async () => expect((await fetch(`http://127.0.0.1:${port}/health`)).ok, stderr).toBe(true), { timeout: 8000 });
      const deptA = (await client.call("project.create", { name: "Dept A", workspace: root, requestId: "proj-dept-a" })).project.id;
      const deptB = (await client.call("project.create", { name: "Dept B", workspace: root, requestId: "proj-dept-b" })).project.id;
      const create = async (name: string, projectId?: string) => (await client.call("session.create", { name, workspace: root, projectId, requestId: `create-${name}` })).threadId;
      const headA = await create("Head A", deptA);
      const workerA1 = await create("Worker A1", deptA);
      const workerA2 = await create("Worker A2", deptA);
      const headB = await create("Head B", deptB);

      writeOrgSettings(root, port, {
        [CEO_ID]: { title: "CEO", reportsTo: [] },
        [headA]: { title: "Head", reportsTo: [CEO_ID] },
        [workerA1]: { title: "Worker", reportsTo: [headA] },
        [workerA2]: { title: "Worker", reportsTo: [headA] },
        [headB]: { title: "Head", reportsTo: [CEO_ID] },
      });

      // Set Worker A1 queueMode to "queue" and start an active turn.
      await client.call("session.settings.update", { threadId: workerA1, settings: { queueMode: "queue" } });
      await client.call("session.send", { threadId: workerA1, message: "Human starts work", requestId: "human-w1" });
      await vi.waitFor(() => expect(rows().filter(r => r.method === "turn/start")).toHaveLength(1));

      // 1. Same-team Head -> busy Worker A1 steers via turn/steer (overriding queueMode=queue) and settles sent.
      await client.call("session.send", { actorId: headA, threadId: workerA1, message: "Head steer worker", requestId: "steer-w1" });
      await vi.waitFor(() => expect(rows().filter(r => r.method === "turn/steer" && textOf(r).includes("Head steer worker"))).toHaveLength(1));
      await vi.waitFor(async () => {
        const status = await client.call("session.delivery", { actorId: headA, threadId: workerA1 });
        expect(status.deliveries.find((item: { deliveryId: string }) => item.deliveryId === "steer-w1")?.status).toBe("sent");
      });

      // 2. Peer, skip-level CEO, and cross-team Head B -> busy Worker A1 all steer the same live turn.
      await client.call("session.send", { actorId: workerA2, threadId: workerA1, message: "Peer message", requestId: "peer-w1" });
      await client.call("session.send", { actorId: CEO_ID, threadId: workerA1, message: "CEO skip-level", requestId: "skip-w1" });
      await client.call("session.send", { actorId: headB, threadId: workerA1, message: "Cross-team head", requestId: "cross-w1" });
      await vi.waitFor(() => expect(rows().filter(r => r.method === "turn/steer")).toHaveLength(4));
      for (const message of ["Peer message", "CEO skip-level", "Cross-team head"]) {
        expect(rows().filter(r => r.method === "turn/steer" && textOf(r).includes(message))).toHaveLength(1);
      }

      // 3. Head A -> idle Worker A2 starts via turn/start (not thread/queue/add).
      await client.call("session.send", { actorId: headA, threadId: workerA2, message: "Head starts idle worker", requestId: "start-w2" });
      await vi.waitFor(() => expect(rows().filter(r => r.method === "turn/start" && textOf(r).includes("Head starts idle worker"))).toHaveLength(1));
      expect(rows().filter(r => r.method === "thread/queue/add")).toHaveLength(0);

      // 4. Busy Head A: Worker A1 -> Head A (upward) steers; CEO -> Head A (direct report) steers.
      await client.call("session.send", { threadId: headA, message: "Human starts Head A", requestId: "human-hA" });
      await vi.waitFor(() => expect(rows().filter(r => r.method === "turn/start")).toHaveLength(3));
      await client.call("session.send", { actorId: workerA1, threadId: headA, message: "Upward worker report", requestId: "upward-hA" });
      await vi.waitFor(() => expect(rows().filter(r => r.method === "turn/steer" && textOf(r).includes("Upward worker report"))).toHaveLength(1));
      await client.call("session.send", { actorId: CEO_ID, threadId: headA, message: "CEO steers Head A", requestId: "ceo-hA" });
      await vi.waitFor(() => expect(rows().filter(r => r.method === "turn/steer" && textOf(r).includes("CEO steers Head A"))).toHaveLength(1));

      // 5. Explicit Stop on Worker A1 holds Head A's steer as pending without clearing Stop.
      await client.call("session.stop", { threadId: workerA1 });
      await client.call("session.send", { actorId: headA, threadId: workerA1, message: "Head after stop", requestId: "stopped-w1" });
      await vi.waitFor(async () => expect((await client.call("session.delivery", { actorId: workerA1 })).inbox.pending).toBe(1));
      expect(rows().filter(r => r.method === "turn/steer")).toHaveLength(6);
      expect(rows().filter(r => r.method === "thread/queue/add")).toHaveLength(0);
      expect(rows().filter(r => r.method === "turn/start")).toHaveLength(3);

      // A real phase submission must reach the busy manager, not just plain chat.
      const { todo } = await client.call("todo.create", {
        actorId: headA, assigneeId: headA, title: "Check delivery", executionMode: "phases",
        phases: [{ title: "Review progress", assigneeId: headA }], requestId: "create-report",
      });
      const phase = { id: todo.id, phaseId: todo.phases[0].id };
      await client.call("todo.delegate", {
        ...phase, revision: todo.revision, actorId: headA, assigneeId: headB,
        instructions: "Send progress", requestId: "delegate-report",
      });
      const task = async () => (await client.call("todo.get", { id: todo.id })).todo;
      await vi.waitFor(async () => expect((await task()).delegations.at(-1).delivery.state).toBe("sent"));
      const current = await task();
      await client.call("todo.submit", {
        ...phase, revision: current.revision, actorId: headB, handoffId: current.delegations.at(-1).id,
        report: "Progress for busy manager", requestId: "submit-report",
      });
      await vi.waitFor(() => expect(rows().filter(r => r.method === "turn/steer" && textOf(r).includes("Progress for busy manager"))).toHaveLength(1));
      expect(rows().filter(r => r.method === "thread/queue/add")).toHaveLength(0);

      const report = { actorId: workerA1, threadId: headA, message: "finished-before-steer", requestId: "race-report" };
      await client.call("session.send", report);
      await vi.waitFor(async () => {
        const status = await client.call("session.delivery", { actorId: workerA1, threadId: headA });
        expect(status.deliveries.find((item: { deliveryId: string }) => item.deliveryId === report.requestId)?.status).toBe("sent");
      });
      await client.call("session.send", report);
      const attempts = rows().filter(r => ["turn/start", "turn/steer"].includes(r.method) && textOf(r).includes(report.message));
      expect(attempts.map(r => r.method)).toEqual(["turn/steer", "turn/start"]);
      expect(attempts[1].params.clientUserMessageId).toBe(attempts[0].params.clientUserMessageId);
    } finally {
      client.close(); gateway.kill("SIGTERM"); await exited;
    }
  }, 20000);

  it("steers consecutive peer and Head messages into the same busy ACP turn before either receipt and honors Stop", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "t623-agy-gw-"));
    dirs.push(root);
    const agyBin = path.join(root, "fake-agy"), logFile = path.join(root, "acp.jsonl"), pidFile = path.join(root, "acp.pid");
    fs.writeFileSync(agyBin, agyNativeFixture, { mode: 0o700 });
    const listener = net.createServer(); listener.listen(0, "127.0.0.1"); await once(listener, "listening");
    const port = (listener.address() as net.AddressInfo).port; await new Promise<void>(r => listener.close(() => r()));
    const token = "t623-agy-token";
    const gateway = spawn(process.execPath, [gatewayScript], {
      env: {
        ...process.env, HOME: root, NODE_ENV: "test", CLAW3D_OFFICE_RUNTIME: "antigravity", CLAW3D_OFFICE_AGY_BIN: agyBin,
        CLAW3D_DATA_DIR: root, OPENCLAW_STATE_DIR: path.join(root, "studio"), CLAW3D_OFFICE_DATA_DIR: path.join(root, "office"),
        CLAW3D_OFFICE_CODEX_HOME: path.join(root, "office/codex"), CLAW3D_UPLOAD_DIR: path.join(root, "uploads"),
        CLAW3D_GATEWAY_TOKEN: token, CODEX_ADAPTER_PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = ""; gateway.stderr.on("data", d => { stderr += d; });
    const exited = once(gateway, "exit");
    const client = createGatewayClient({ address: `ws://127.0.0.1:${port}`, token });
    const acpPrompts = () => fs.existsSync(logFile)
      ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(e => e.method === "session/prompt")
      : [];

    try {
      await vi.waitFor(async () => expect((await fetch(`http://127.0.0.1:${port}/health`)).ok, stderr).toBe(true), { timeout: 8000 });
      const deptA = (await client.call("project.create", { name: "Dept A", workspace: root, requestId: "proj-agy-a" })).project.id;
      const create = async (name: string) => (await client.call("session.create", { name, workspace: root, projectId: deptA, requestId: `create-${name}` })).threadId;
      const headA = await create("Head A");
      const workerA1 = await create("Worker A1");
      const workerA2 = await create("Worker A2");

      writeOrgSettings(root, port, {
        [CEO_ID]: { title: "CEO", reportsTo: [] },
        [headA]: { title: "Head", reportsTo: [CEO_ID] },
        [workerA1]: { title: "Worker", reportsTo: [headA] },
        [workerA2]: { title: "Worker", reportsTo: [headA] },
      });

      // Start an active turn on Worker A1.
      await client.call("session.send", { threadId: workerA1, message: "Human starts AGY turn", requestId: "agy-h1" });
      await vi.waitFor(() => expect(acpPrompts()).toHaveLength(1));

      // Neither the initial prompt nor any steer has returned yet.
      const sessionId = acpPrompts()[0].params.sessionId;
      const messages = [
        { actorId: workerA2, message: "Peer AGY mail", requestId: "agy-peer" },
        { actorId: headA, message: "Head AGY steer", requestId: "agy-steer" },
      ];
      for (const [index, input] of messages.entries()) {
        await client.call("session.send", { ...input, threadId: workerA1 });
        await vi.waitFor(() => expect(acpPrompts()).toHaveLength(index + 2));
        const prompt = acpPrompts()[index + 1];
        expect(prompt.params.sessionId).toBe(sessionId);
        expect(JSON.stringify(prompt.params)).toContain(input.message);
      }
      process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGUSR1");
      for (const {actorId, requestId} of messages) {
        await vi.waitFor(async () => {
          const status = await client.call("session.delivery", { actorId, threadId: workerA1 });
          expect(status.deliveries.find((item: { deliveryId: string }) => item.deliveryId === requestId)?.status).toBe("sent");
        });
      }
      await vi.waitFor(async () => expect((await client.call("session.attach", { threadId: workerA1 })).activeTurnId).toBeNull());

      // Explicit Stop on Worker A1 holds Head A's steer as pending.
      await client.call("session.stop", { threadId: workerA1 });
      await client.call("session.send", { actorId: headA, threadId: workerA1, message: "Head after AGY stop", requestId: "agy-stopped" });
      await vi.waitFor(async () => expect((await client.call("session.delivery", { actorId: workerA1 })).inbox.pending).toBe(1));
      expect(acpPrompts()).toHaveLength(3);
    } finally {
      client.close(); gateway.kill("SIGTERM"); await exited;
    }
  }, 20000);
});
