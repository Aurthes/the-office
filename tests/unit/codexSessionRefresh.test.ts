// @vitest-environment node
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { CodexSessionRefresh } = require("../../server/codex-session-refresh.js");
const { conversations, forTurn } = require("../../server/codex-conversations.js");
const { refreshIntent } = require("../../server/codex-refresh-intent.js");
const { tools: officeTools } = require("../../server/office-todo-mcp.js");
function fixture() {
  const row = { id: "employee", name: "Worker", codexThreadId: "old", settings: { model: null, effort: null, accessMode: ":workspace" }, workspace: "/work", projectId: "project", recovery: { stopped: true }, refreshOperations: {}, conversationVersion: 1 };
  const saved = { id: row.id, revision: 4, sections: { focus: "Current decision", decisions: "Reason", followUp: "", links: "task source" } };
  const state = { turnStateKnown: true, turnStatus: "completed", lastTurnId: "turn", turnVersion: 3, inputStopVersion: 0, pendingSends: 0 };
  const store = { data: { sessions: [row] }, get: (id: string) => { if (id !== row.id) throw new Error("missing"); return row; }, save: vi.fn(), companyContext: () => ({ role: "worker" }), todoContext: () => ({ tasks: [] }), sessionFolders: () => ["/work"], starting: new Set(), inflight: new Map(), mutableOperations: new Map() };
  const controls = { state: () => state, attach: vi.fn(async () => {}), refreshTurn: vi.fn(async () => {}), approvalCount: () => 0, questions: () => [] };
  Object.assign(store, { pendingQuestions: () => [] });
  const native = { ready: true, scopeGeneration: 1, call: vi.fn(async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (method === "thread/turns/list") return { data: params.threadId === "old" ? [{ id: "turn", status: "completed" }] : [], nextCursor: null };
    if (method === "thread/resume") return { model: "pinned", modelProvider: "openai", reasoningEffort: "high" };
    if (method === "thread/start") return { thread: { id: "new" }, model: "pinned", modelProvider: "openai", reasoningEffort: "high" };
    if (method === "thread/inject_items") return {};
    throw new Error("Unexpected model execution: " + method);
  }) };
  const facts = vi.fn<(id: string, trigger: unknown, mode: string) => string[]>((): string[] => []), committed = vi.fn(), context = { tools: [], packet: () => ({ items: [{ type: "developerMessage", content: [{ type: "text", text: "Identity + State only" }] }] }), taskIds: () => ["task"], taskRelated: () => false };
  const options = { store, controls, native, facts, committed, context, states: { read: () => saved, context: () => saved } };
  const refresh = new CodexSessionRefresh(options);
  const input = { threadId: row.id, requestId: "refresh-request", mode: "manual", expectedVersion: 1, noUntrackedWork: true, noPendingReports: true };
  return { row, saved, state, store, controls, native, facts, committed, context, options, refresh, input };
}
it("reports message eligibility separately from manual and formal task eligibility", async () => {
  const f = fixture(); f.facts.mockImplementation((_id, _trigger, mode) => mode === "message" ? ["Current task responsibility in T-active"] : []);
  const status = await f.refresh.status(f.row.id);
  expect(status.messageBlockers).toEqual(["Current task responsibility in T-active"]);
  expect(status.blockers).toEqual([]); expect(status.automaticBlockers).toEqual([]);
});
describe("identity-preserving session refresh", () => {
  it("records the exact inherited base on the committed replacement", async () => {
    const f = fixture();
    const packet = f.context.packet();
    Object.assign(f.context, { packet: () => ({ ...packet, contextHash: "full", sliceHashes: { tasks: "active" } }) });
    Object.assign(f.store, { developerInstructions: (_row: unknown, role: {title: string}) => role?.title === "Worker" ? "worker base" : "manager" });
    expect((await f.refresh.refresh(f.input)).status).toBe("completed");
    expect(f.native.call).toHaveBeenCalledWith("thread/start", expect.objectContaining({ developerInstructions: "worker base" }));
    expect(f.row).toMatchObject({ contextThreadId: null, contextSliceHashes: null, projectContext: null, developerInstructionsThreadId: "new",
      developerInstructionsHash: createHash("sha256").update("worker base").digest("hex") });
  });
  it.each(["empty", "wrong thread", "nonempty", "busy", "unrelated error", "list still unavailable", "late turn"])(
    "checks a new unmaterialized Codex thread before commit (%s)", async scenario => {
      const f = fixture(), call = f.native.call.getMockImplementation()!;
      let lists = 0, reads = 0;
      f.native.call.mockImplementation(async (method, params) => {
        if (method === "thread/turns/list" && params.threadId === "new") {
          if (++lists === 1 || scenario === "list still unavailable") {
            const id = scenario === "unrelated error" ? "other" : "new";
            throw Object.assign(new Error(`thread ${id} is not materialized yet; thread/turns/list is unavailable before first user message`), { code: -32600 });
          }
          if (scenario === "late turn") return { data: [{ id: "race" }] };
        }
        if (method === "thread/read") {
          reads++;
          expect(params).toEqual({ threadId: "new", includeTurns: true });
          return { thread: { id: scenario === "wrong thread" ? "other" : "new",
            status: { type: scenario === "busy" ? "active" : "idle" }, turns: scenario === "nonempty" ? [{ id: "unexpected" }] : [] } };
        }
        return call(method, params);
      });
      const ok = scenario === "empty";
      expect((await f.refresh.refresh(f.input)).status).toBe(ok ? "completed" : "failed");
      expect(reads).toBe(scenario === "unrelated error" ? 0 : 1);
      expect(f.row.codexThreadId).toBe(ok ? "new" : "old");
      if (ok) {
        expect(lists).toBe(2);
        expect(f.row).toMatchObject({ previousConversations: [{ nativeThreadId: "old", turnIds: ["turn"] }], hasTurns: false });
      } else expect(f.committed).not.toHaveBeenCalled();
      expect(f.native.call.mock.calls.some(([method]) => ["thread/inject_items", "turn/start"].includes(method))).toBe(false);
    });
  it.each(["success", "commit failure", "candidate failure"])("an older employee gets real composer routing only after atomic refresh commit (%s)", async outcome => {
    const f = fixture(), { CodexSessionComposer, OFFICE_CHAT_TOOLS } = require("../../server/codex-session-composer.js");
    const target = { ...f.row, id: "target", codexThreadId: "target-old" }; f.store.data.sessions.push(target);
    const get = f.store.get, call = f.native.call.getMockImplementation()!;
    Object.assign(f.store, { get: (id: string) => id === target.id ? target : get(id), call: (method: string, params: Record<string, unknown>) => f.native.call(method, { ...params, threadId: params.threadId === target.id ? target.codexThreadId : params.threadId }) });
    Object.assign(f.context, { tools: OFFICE_CHAT_TOOLS });
    f.native.call.mockImplementation(async (m, p) => {
      if (m === "thread/timeline/list" && p.threadId === "target-old") return { data: [{ type: "item", turnId: "target-turn", item: { id: "target-message", type: "userMessage", content: [{ type: "text", text: "Original retained source" }] } }], nextCursor: null };
      if (outcome === "candidate failure" && m === "thread/start") throw Object.assign(Error("creation failed"), {code:"REJECTED"});
      return call(m, p);
    });
    if (outcome === "commit failure") f.store.save.mockImplementation(() => { if (f.row.codexThreadId === "new") throw Error("atomic save failed"); });
    expect(f.row).not.toHaveProperty("composerToolsVersion");
    const result = await f.refresh.refresh(f.input), composer = new CodexSessionComposer(f.store, {});
    const request = { threadId: "new", namespace: "office", tool: "read_thread", arguments: { threadId: target.id } };
    if (outcome === "success") {
      expect(result.status).toBe("completed"); expect(f.row).toHaveProperty("composerToolsVersion", 1);
      expect(await composer.tool(request)).toMatchObject({ threadId: target.id, messages: [expect.objectContaining({ content: "Original retained source" })] });
      expect(f.native.call).toHaveBeenCalledWith("thread/start", expect.objectContaining({ dynamicTools: OFFICE_CHAT_TOOLS }));
    } else {
      expect(result.status).toBe("failed"); expect(f.row.codexThreadId).toBe("old"); expect(f.row).not.toHaveProperty("composerToolsVersion");
      await expect(composer.tool(request)).rejects.toThrow("registered Office conversation");
    }
  });
  it("separates manual runtime blockers from automatic work eligibility and needs no concluded-work declarations", async () => {
    const f = fixture(); f.facts.mockImplementation((_id, _trigger, mode) => mode === "automatic" ? ["Unfinished assigned phase in T251", "A worker report or independent acceptance is outstanding in T251"] : []);
    const status = await f.refresh.status(f.row.id);
    expect(status.blockers).toEqual([]); expect(status.automaticBlockers).toEqual([]);
    const cp = f.refresh.checkpoint({ ...f.input, requestId: "checkpoint", turnId: "turn", closedScope: { kind: "conversation" } });
    expect(await f.refresh.refresh({ ...f.input, requestId: "automatic", mode: "automatic", checkpointId: cp.id, independentNewTopic: true, triggerRequestId: "message" })).toMatchObject({ status: "blocked" });
    f.native.call.mockClear();
    expect(await f.refresh.refresh({ ...f.input, noUntrackedWork: undefined, noPendingReports: undefined, stateVerified: undefined })).toMatchObject({ status: "completed" });
    expect(f.row.codexThreadId).toBe("new"); expect(forTurn(f.row, "turn").nativeThreadId).toBe("old");
  });
  it.each(["manual", "automatic"])("task update during %s preparation only cancels automatic eligibility", async mode => {
    const f = fixture(), call = f.native.call.getMockImplementation()!;
    const cp = f.refresh.checkpoint({ ...f.input, requestId: "checkpoint", turnId: "turn", closedScope: { kind: "conversation" } });
    f.native.call.mockImplementation(async (m, p) => { const result = await call(m, p); if (m === "thread/start") f.refresh.workChanged("task", {}); return result; });
    expect(await f.refresh.refresh({ ...f.input, mode, ...(mode === "automatic" ? { checkpointId: cp.id, independentNewTopic: true, triggerRequestId: "message" } : {}) })).toMatchObject({ status: mode === "manual" ? "completed" : "failed" });
    expect(f.row.codexThreadId).toBe(mode === "manual" ? "new" : "old");
  });
  it("an actual report arriving during manual preparation still blocks commit without discarding pending delivery", async () => {
    const f = fixture(), call = f.native.call.getMockImplementation()!; let reportPending = false;
    f.facts.mockImplementation(() => reportPending ? ["An inbox message or task report is pending or unconfirmed"] : []);
    f.native.call.mockImplementation(async (m, p) => { const result = await call(m, p); if (m === "thread/start") reportPending = true; return result; });
    expect(await f.refresh.refresh({ ...f.input, noUntrackedWork: undefined, noPendingReports: undefined })).toMatchObject({ status: "failed", oldConversationUsable: true });
    expect(reportPending).toBe(true); expect(f.row.codexThreadId).toBe("old"); expect(f.committed).not.toHaveBeenCalled();
  });
  it.each([0, 5])("allows empty State revision %s for manual and explicit automatic refresh without State review", async revision => {
    for (const mode of ["manual", "automatic"]) {
      const f = fixture(); f.saved.revision = revision;
      f.saved.sections = { focus: "", decisions: "", followUp: "", links: "" };
      const input = { ...f.input, stateRevision: revision, stateVerified: undefined };
      expect((await f.refresh.status(f.row.id)).blockers).toEqual([]);
      const cp = mode === "automatic" ? f.refresh.checkpoint({ ...input, requestId: "checkpoint", turnId: "turn", closedScope: { kind: "conversation" } }) : null;
      expect(await f.refresh.refresh({ ...input, mode, ...(cp ? { checkpointId: cp.id, independentNewTopic: true, triggerRequestId: "one-message" } : {}) })).toMatchObject({ status: "completed" });
      expect(f.row.codexThreadId).toBe("new");
    }
  });
  it.each(["message", "voice", "terminal", "unknown execution"])("empty State still blocks %s", async reason => {
    const f = fixture(); f.saved.revision = 0; f.saved.sections = { focus: "", decisions: "", followUp: "", links: "" };
    const input = { ...f.input, stateRevision: 0, stateVerified: undefined };
    if (["message", "voice", "terminal"].includes(reason)) f.facts.mockReturnValue([reason]);
    if (reason === "unknown execution") f.state.turnStateKnown = false;

    expect(await f.refresh.refresh(input)).toMatchObject({ status: "blocked" });
    expect(f.native.call).not.toHaveBeenCalled();
  });

  it("atomically retains old history and identity, pins effective settings and does not preload any context", async () => {
    const f = fixture(), before = structuredClone(f.row);
    const result = await f.refresh.refresh(f.input);
    expect(result).toMatchObject({ status: "completed", conversationVersion: 2, oldHistoryReadable: true, oldConversationUsable: false });
    expect(f.row).toMatchObject({ id: before.id, name: before.name, projectId: before.projectId, settings: before.settings, workspace: before.workspace, codexThreadId: "new", conversationVersion: 2, recovery: { stopped: true }, previousConversations: [{ nativeThreadId: "old", version: 1, turnIds: ["turn"] }] });
    expect(f.native.call).toHaveBeenCalledWith("thread/start", expect.objectContaining({ model: "pinned", modelProvider: "openai", approvalPolicy: "on-request", sandbox: "workspace-write", config: { model_reasoning_effort: "high", sandbox_workspace_write: { writable_roots: ["/work"], network_access: false } } }));
    expect(f.native.call.mock.calls.map(([m]) => m)).not.toContain("turn/start");
    expect(f.native.call.mock.calls.map(([m]) => m)).not.toContain("thread/inject_items");
    expect(forTurn(f.row, "turn").nativeThreadId).toBe("old"); expect(forTurn(f.row, "new-turn").nativeThreadId).toBe("new");
    expect(f.committed).toHaveBeenCalledOnce(); expect(f.refresh.held(f.row.id)).toBe(false);
  });
  it("returns the original durable receipt after lost acknowledgement without another candidate", async () => {
    const f = fixture(), first = await f.refresh.refresh(f.input); f.native.call.mockClear();
    expect(await new CodexSessionRefresh(f.options).refresh(Object.fromEntries(Object.entries(f.input).reverse()))).toEqual(first); expect(f.native.call).not.toHaveBeenCalled();
    await expect(f.refresh.refresh({ ...f.input, expectedVersion: 2 })).rejects.toThrow("conflicts");
  });
  it("deduplicates concurrent identical operations and fences only their employee", async () => {
    const f = fixture(), one = f.refresh.refresh(f.input), two = f.refresh.refresh(f.input);
    expect(f.refresh.held(f.row.id)).toBe(true); expect(f.refresh.held("other")).toBe(false);
    expect(f.refresh.sendAllowed(f.row.id, "message")).toBe(false);
    expect(await f.refresh.refresh({ ...f.input, requestId: "other" })).toMatchObject({ status: "blocked" });
    expect(await one).toEqual(await two); expect(f.native.call.mock.calls.filter(([m]) => m === "thread/start")).toHaveLength(1);
  });
  it.each(["Stop", "model", "generation", "turn"])("rejects preparation when %s changes, retaining the old usable conversation", async change => {
    const f = fixture(), call = f.native.call.getMockImplementation()!;
    f.native.call.mockImplementation(async (m, p) => { const result = await call(m, p); if (m === "thread/start") {
      if (change === "Stop") f.refresh.cancel(f.row.id);

      if (change === "model") f.row.settings.model = "changed" as never;
      if (change === "generation") f.native.scopeGeneration++;
      if (change === "task") f.refresh.workChanged("task", {});
      if (change === "turn") f.state.turnVersion++;
    } return result; });
    expect(await f.refresh.refresh(f.input)).toMatchObject({ status: "failed", oldConversationUsable: true });
    expect(f.row.codexThreadId).toBe("old"); expect(f.committed).not.toHaveBeenCalled();
  });
  it.each(["active", "unknown", "send", "approval", "pending", "facts", "mutation"])("blocks %s before creating a native candidate", async blocker => {
    const f = fixture();
    if (blocker === "active") Object.assign(f.state, { activeTurnId: "active" });
    if (blocker === "unknown") f.state.turnStateKnown = false;
    if (blocker === "send") f.state.pendingSends++;
    if (blocker === "approval") f.controls.approvalCount = () => 1;
    if (blocker === "pending") f.store.starting.add(f.row.id);

    if (blocker === "facts") f.facts.mockReturnValue(["pending employee report"]);
    if (blocker === "mutation") f.store.mutableOperations.set(f.row.id, new Set(["settings"]));
    expect(await f.refresh.refresh(f.input)).toMatchObject({ status: "blocked" }); expect(f.native.call).not.toHaveBeenCalled();
  });
  it("rolls back the in-memory mapping after a failed atomic save; never deletes old history", async () => {
    const f = fixture(); f.store.save.mockImplementation(() => { if (f.row.codexThreadId === "new") throw new Error("disk full"); });
    expect(await f.refresh.refresh(f.input)).toMatchObject({ status: "failed", oldConversationUsable: true });
    expect(f.row.codexThreadId).toBe("old"); expect(f.row.conversationVersion).toBe(1); expect(f.committed).not.toHaveBeenCalled();
  });
  it("records unknown candidate-creation result and never replays it on restart", async () => {
    const f = fixture(), call = f.native.call.getMockImplementation()!;
    f.native.call.mockImplementation(async (m, p) => { if (m === "thread/start") throw new Error("transport lost"); return call(m, p); });
    const result = await f.refresh.refresh(f.input); expect(result).toMatchObject({ status: "uncertain" });
    f.native.call.mockClear(); expect(await new CodexSessionRefresh(f.options).refresh(f.input)).toEqual(result); expect(f.native.call).not.toHaveBeenCalled();
  });
  it("interrupted preparation stays old-current after restart, without starting or sending anything", () => {
    const f = fixture(); Object.assign(f.row.refreshOperations, { lost: { id: "lost", status: "preparing", oldNativeThreadId: "old" } });
    new CodexSessionRefresh(f.options); expect(f.row.refreshOperations).toMatchObject({ lost: { status: "uncertain", oldConversationUsable: true } }); expect(f.native.call).not.toHaveBeenCalled();
  });
  it("rejects Stop or a new conversation while a user's earlier authentication read is pending", () => {
    const f = fixture(), boundary = f.refresh.inputBoundary(f.row.id);
    f.state.inputStopVersion++; expect(() => f.refresh.assertInputBoundary(f.row.id, boundary)).toThrow("Stop cancelled");
    f.state.inputStopVersion--; f.row.conversationVersion++; expect(() => f.refresh.assertInputBoundary(f.row.id, boundary)).toThrow("Conversation changed");
  });
  it("retains Stop cancellation even when the fresh readiness read also finds a blocker", async () => {
    const f = fixture(); let release!: () => void;
    f.controls.attach.mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
    const result = f.refresh.refresh(f.input); f.refresh.cancel(f.row.id); f.state.pendingSends = 1; release();
    expect(await result).toMatchObject({ status: "failed", triggerCancelled: true, oldConversationUsable: true });
    expect(f.native.call).not.toHaveBeenCalled();
  });
  it("requires factual gates again after candidate creation", async () => {
    const f = fixture(), call = f.native.call.getMockImplementation()!;
    f.native.call.mockImplementation(async (m, p) => { const result = await call(m, p); if (m === "thread/start") f.facts.mockReturnValue(["new inbox input"]); return result; });
    expect(await f.refresh.refresh(f.input)).toMatchObject({ status: "failed" }); expect(f.row.codexThreadId).toBe("old");
  });
  it("requires an explicit current checkpoint and one exact next-topic request; reserves only that dispatch", async () => {
    const f = fixture(); const cp = f.refresh.checkpoint({ ...f.input, requestId: "checkpoint", turnId: "turn", closedScope: { kind: "conversation" } });
    const p = { ...f.input, mode: "automatic", checkpointId: cp.id, independentNewTopic: true, triggerRequestId: "one-message" };
    expect(await f.refresh.refresh(p)).toMatchObject({ status: "completed" });
    expect(f.refresh.sendAllowed(f.row.id, "another")).toBe(false); expect(f.refresh.sendAllowed(f.row.id, "one-message")).toBe(true);
    f.refresh.claimTrigger(f.row.id, "one-message", "batch");
    expect(f.refresh.sendAllowed(f.row.id, "one-message")).toBe(false); expect(f.refresh.sendAllowed(f.row.id, "batch")).toBe(true);
    expect(() => f.refresh.claimTrigger(f.row.id, "one-message", "second-batch")).toThrow("must not be replayed");
    const restart = new CodexSessionRefresh(f.options); expect(restart.sendAllowed(f.row.id, "another")).toBe(false);
    restart.settleTrigger(f.row.id, "batch"); expect(restart.sendAllowed(f.row.id, "another")).toBe(true);
  });
  it.each(["missing", "config", "turn", "failed", "not-independent"])("does not auto refresh with a %s checkpoint boundary", async boundary => {
    const f = fixture(); const cp = f.refresh.checkpoint({ ...f.input, requestId: "checkpoint", turnId: "turn", closedScope: { kind: "conversation" } });
    if (boundary === "revision") f.saved.sections.focus = "changed without same revision";
    if (boundary === "config") f.row.name = "Renamed";
    if (boundary === "turn") f.state.lastTurnId = "next-turn";
    if (boundary === "failed") f.state.turnStatus = "failed";
    expect(await f.refresh.refresh({ ...f.input, mode: "automatic", checkpointId: boundary === "missing" ? "absent" : cp.id, independentNewTopic: boundary !== "not-independent", triggerRequestId: "message" })).toMatchObject({ status: "blocked" });
    expect(f.native.call).not.toHaveBeenCalled();
  });
  it("Stop cancels the exact next-input reservation without rolling back a committed mapping", async () => {
    const f = fixture(), cp = f.refresh.checkpoint({ ...f.input, requestId: "checkpoint", turnId: "turn", closedScope: { kind: "conversation" } });
    await f.refresh.refresh({ ...f.input, mode: "automatic", checkpointId: cp.id, independentNewTopic: true, triggerRequestId: "message" });
    f.refresh.cancel(f.row.id); expect(f.refresh.sendAllowed(f.row.id, "another")).toBe(true); expect(f.row.codexThreadId).toBe("new");
    expect(f.row.refreshOperations).toMatchObject({ "refresh-request": { triggerCancelled: true } });
  });
  it("fails closed on malformed retained history instead of associating another employee's turn", () => {
    const f = fixture(); Object.assign(f.row, { conversationVersion: 2, previousConversations: [{ version: 1, nativeThreadId: "old", turnIds: "corrupt" }] });
    expect(() => conversations(f.row)).toThrow("invalid"); expect(() => forTurn(f.row, "turn")).toThrow("invalid");
  });
  it("does not infer topic intent from prose or accept additional metadata", () => {
    expect(refreshIntent(undefined)).toBeUndefined();
    expect(() => refreshIntent({ independentNewTopic: true })).toThrow();
    expect(() => refreshIntent({ checkpointId: "cp", independentNewTopic: true, prompt: "new task" })).toThrow();
    expect(refreshIntent({ checkpointId: "cp", independentNewTopic: true })).toEqual({ checkpointId: "cp", independentNewTopic: true });
  });
});

describe("version-bound reads and dispatch", () => {
  const { CodexOfficeStore } = require("../../server/codex-office-store.js");
  const { CodexSessionControls } = require("../../server/codex-session-controls.js");
  const { loadConversationHistoryPage } = require("../../server/codex-session-history.js");
  const deferred = () => { let resolve!: (v: unknown) => void, reject!: (e: Error) => void; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
  function reads() {
    const row = { id: "employee", codexThreadId: "new", conversationVersion: 2, historyEpoch: "new-epoch", status: "idle", hasTurns: false, settings: { accessMode: ":workspace" }, previousConversations: [{ version: 1, nativeThreadId: "old", historyEpoch: "old-epoch", turnIds: ["old-turn"] }] };
    const store = Object.assign(Object.create(CodexOfficeStore.prototype), { data: { sessions: [row], projects: [] }, client: { ready: true, call: vi.fn(async () => ({ data: [], nextCursor: "more" })) }, starting: new Set(), save: vi.fn() });
    const controls = { state: () => ({ historyEpoch: row.historyEpoch }) }, userSends = { observe: vi.fn() };
    return { row, store, controls, userSends, options: { store, controls, userSends } };
  }
  it("opens a verified empty timeline and still pages into the archive", async () => {
    const f = reads();
    const { loadContinuousHistoryPage } = require("../../server/codex-session-history.js");
    f.store.client.call.mockRejectedValueOnce(Object.assign(Error("thread/timeline/list is not supported yet"), {code:-32601}))
      .mockResolvedValueOnce({data:[],nextCursor:null});
    const page = await loadContinuousHistoryPage(f.options, f.row.id);
    expect(page.messages).toEqual([]);
    expect(page.nextCursor).toBeTruthy();
    expect(f.store.client.call).toHaveBeenLastCalledWith("thread/turns/list", expect.objectContaining({threadId:"new", limit:1}));
    await loadContinuousHistoryPage(f.options, f.row.id, page.nextCursor);
    expect(f.store.client.call).toHaveBeenLastCalledWith("thread/timeline/list", expect.objectContaining({threadId:"old"}));
  });
  it.each(["attempted","nonempty","archive","other error","changed version"])("does not mask timeline failures for %s", async scenario => {
    const f = reads();
    if (scenario === "attempted") Object.assign(f.row,{attemptedTurn:true});
    f.store.client.call.mockRejectedValueOnce(Object.assign(Error("thread/timeline/list is not supported yet"), {code:scenario === "other error" ? -32600 : -32601}))
      .mockImplementationOnce(async () => {
        if (scenario === "changed version") f.row.conversationVersion++;
        return {data:scenario === "nonempty" ? [{id:"race"}] : [],nextCursor:null};
      });
    await expect(f.store.call("thread/timeline/list",{threadId:f.row.id,conversationVersion:scenario === "archive" ? 1 : 2}))
      .rejects.toThrow(scenario === "changed version" ? /Conversation changed/ : /not supported/);
    expect(f.store.client.call).toHaveBeenCalledTimes(["nonempty","changed version"].includes(scenario) ? 2 : 1);
  });
  it("binds opaque history cursors to their version and never observes old history into the current user journal", async () => {
    const f = reads();
    const old = await loadConversationHistoryPage(f.options, f.row.id, undefined, undefined, 1);
    expect(old).toMatchObject({ readOnly: true, conversationVersion: 1 }); expect(f.userSends.observe).not.toHaveBeenCalled();
    await loadConversationHistoryPage(f.options, f.row.id, old.nextCursor, undefined, 1);
    expect(f.store.client.call).toHaveBeenLastCalledWith("thread/timeline/list", expect.objectContaining({ threadId: "old", cursor: "more" }));
    await expect(loadConversationHistoryPage(f.options, f.row.id, old.nextCursor)).rejects.toThrow("another conversation version");
    await expect(loadConversationHistoryPage(f.options, f.row.id, "legacy-native-cursor")).rejects.toThrow("another conversation version");
    await loadConversationHistoryPage(f.options, f.row.id); expect(f.userSends.observe).toHaveBeenCalledOnce();
  });
  it.each([false, true])("does not apply a stale native read or its missing-rollout failure (error=%s) to a refreshed employee", async failure => {
    const f = reads(), wait = deferred(); f.store.client.call.mockImplementation(() => wait.promise);
    const pending = f.store.call("thread/turns/list", { threadId: f.row.id, limit: 1 });
    f.row.codexThreadId = "newer"; f.row.conversationVersion++; f.row.historyEpoch = "next";
    if (failure) wait.reject(new Error("no rollout found")); else wait.resolve({ data: [{ id: "old-turn", status: "inProgress" }] });
    await expect(pending).rejects.toMatchObject({ code: "SESSION_VERSION_CHANGED" });
    expect(f.row.codexThreadId).toBe("newer"); expect(f.row.status).toBe("idle"); expect(f.store.save).not.toHaveBeenCalled();
  });
  it("rejects edits/mutations on retained versions and filters old-native events", async () => {
    const f = reads();
    await expect(f.store.call("turn/start", { threadId: f.row.id, conversationVersion: 1 })).rejects.toThrow("read-only");
    expect(f.store.handle({ method: "turn/started", params: { threadId: "old", turn: { id: "late" } } })).toBeNull();
    expect(f.row.status).toBe("idle"); expect(f.store.client.call).not.toHaveBeenCalled();
  });
  it("blocks direct user, urgent, Continue and automatic sends at their shared admission point", async () => {
    const client = { ready: true, call: vi.fn() }, controls = new CodexSessionControls(client, () => [], { refreshBlocked: () => true });
    await expect(controls.send("employee", "text", "id", [], { userSend: {} })).rejects.toMatchObject({ code: "SESSION_REFRESHING" });
    for (const options of [{}, { resumeInterrupted: true }, { onlyIfIdle: false }, { automaticRetry: {} }]) {
      expect(await controls.send("employee", "text", "id", [], options)).toMatchObject({ status: options.automaticRetry ? "cancelled" : "busy" });
    }
    expect(client.call).not.toHaveBeenCalled(); controls.close();
  });
  it("ignores late attachment/turn reads after a new native version and keeps original settings", async () => {
    let version = 1; const wait = deferred(); const client = { ready: true, call: vi.fn((m: string) => m === "thread/resume" ? wait.promise : Promise.resolve({ data: [] })) };
    const controls = new CodexSessionControls(client, () => [], { conversationVersion: () => version });
    const before = controls.state("employee"); before.settings = { model: "original" }; const attaching = controls.attach("employee");
    version++; controls.refreshed("employee", "new-epoch"); wait.resolve({ model: "stale", reasoningEffort: "low" }); await attaching;
    expect(controls.state("employee")).toMatchObject({ settings: { model: "original" }, historyEpoch: "new-epoch", activeTurnId: null });
    expect(controls.state("employee")).not.toBe(before); controls.close();
  });
  it("does not throw reading 'ready' when native is undefined on Antigravity gateway during blockers/delivery check for a legacy Codex row", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t470-refresh-ready-"));
    try {
      const { OfficeDelivery } = require("../../server/office-delivery");
      const { createTaskHandoffRefresh } = require("../../server/codex-task-handoff-refresh");
      const row = { id: "worker-legacy", name: "Legacy Worker", workspace: dir, codexThreadId: "old-codex-thread", conversationVersion: 1, settings: { accessMode: ":workspace" } };
      const store = {
        data: { sessions: [row], projects: [] },
        get: (id: string) => { if (id !== row.id) throw new Error("missing"); return row; },
        save: vi.fn(),
        sessionFolders: () => [dir],
        starting: new Set(),
        inflight: new Set(),
        mutableOperations: new Map(),
        pendingQuestions: () => [],
      };
      const controls = {
        state: () => ({ activeTurnId: null, turnStatus: "completed", turnStateKnown: true, inputStopVersion: 0 }),
        attach: vi.fn(async () => { throw new Error("should not attach when native is undefined"); }),
        refreshTurn: vi.fn(),
        approvalCount: () => 0,
        questions: () => [],
      };
      const refresh = new CodexSessionRefresh({
        store,
        native: undefined,
        controls,
        states: { read: () => ({ revision: 1, sections: {} }) },
        facts: () => [],
        context: {},
      });

      const blockers = await refresh.blockers(row.id, null, true, "task");
      expect(blockers).toContain("Native backend is not ready");
      expect(controls.attach).not.toHaveBeenCalled();

      // Verify OfficeDelivery + taskHandoffRefresh completes cleanly with no communication.error
      const sent: string[] = [];
      const task = {
        id: "task-1",
        ownerId: "head",
        phases: [{ id: "phase-1", assigneeId: row.id, status: "queued" }],
        delegations: [{ id: "handoff-1", phaseId: "phase-1", managerId: "head", workerId: row.id, state: "working", delivery: { state: "pending" } }],
      };
      const todos = {
        raw: () => task,
        rows: new Map([[task.id, task]]),
      };
      const deliverySource = {
        id: "delegation-handoff-ready-1",
        recipient: row.id,
        taskId: task.id,
        phaseId: "phase-1",
        handoffId: "handoff-1",
        hash: "source-hash-1",
        state: "pending",
        createdAt: Date.now(),
        message: "Handle task 1",
        sender: { source: "agent", id: "head", name: "Office-Head" },
        context: { role: "worker" },
      };
      const delivery = new OfficeDelivery({
        directory: dir,
        sources: () => [deliverySource],
        update: (_member: unknown, nextState: string) => { deliverySource.state = nextState; },
        send: async (_id: string, message: string) => { sent.push(message); return { turnId: "turn-delivered-1" }; },
        receipt: () => null,
      });
      const handoffRefresh = createTaskHandoffRefresh({ store, todos, refresh, delivery });
      delivery.beforeSubmit = (id: string, source: Record<string, unknown>, current: () => unknown) =>
        handoffRefresh.delivery(id, source, String(source.message), current);

      await delivery.notify(row.id);

      expect(delivery.summary(row.id).error).toBeUndefined();
      expect(sent).toEqual(["Handle task 1"]);
      expect(deliverySource.state).toBe("sent");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes totalContextTokens, highContextThreshold, and highContext in status for Codex without double-counting", async () => {
    const f = fixture();
    const prevEnv = process.env.OFFICE_HIGH_CONTEXT_TOKENS;
    delete process.env.OFFICE_HIGH_CONTEXT_TOKENS;
    try {
      expect(await f.refresh.status(f.row.id)).toMatchObject({
        totalContextTokens: null,
        highContextThreshold: 150_000,
        highContext: false,
      });

      // Below 150k: inputTokens=120k with cachedInputTokens=90k must NOT double-count to 210k.
      Object.assign(f.state, {
        tokenUsage: {
          last: { inputTokens: 120_000, cachedInputTokens: 90_000, outputTokens: 800, totalTokens: 120_800 },
          total: { inputTokens: 450_000 },
          modelContextWindow: 272_000,
        },
      });
      expect(await f.refresh.status(f.row.id)).toMatchObject({
        totalContextTokens: 120_000,
        highContextThreshold: 150_000,
        highContext: false,
      });

      // At/above 150k -> highContext: true.
      Object.assign(f.state, {
        tokenUsage: {
          last: { inputTokens: 185_000, cachedInputTokens: 150_000, outputTokens: 400, totalTokens: 185_400 },
          modelContextWindow: 272_000,
        },
      });
      expect(await f.refresh.status(f.row.id)).toMatchObject({
        totalContextTokens: 185_000,
        highContextThreshold: 150_000,
        highContext: true,
      });

      // Respects OFFICE_HIGH_CONTEXT_TOKENS override.
      process.env.OFFICE_HIGH_CONTEXT_TOKENS = "200000";
      expect(await f.refresh.status(f.row.id)).toMatchObject({
        totalContextTokens: 185_000,
        highContextThreshold: 200_000,
        highContext: false,
      });
    } finally {
      if (prevEnv === undefined) delete process.env.OFFICE_HIGH_CONTEXT_TOKENS;
      else process.env.OFFICE_HIGH_CONTEXT_TOKENS = prevEnv;
    }
  });
});
