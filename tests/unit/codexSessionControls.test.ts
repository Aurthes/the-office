// @vitest-environment node
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
const { CodexSessionControls } = createRequire(import.meta.url)("../../server/codex-session-controls.js");
function setup(active = false) {
  const client = { ready: true, respond: vi.fn(), call: vi.fn(async (method: string) => {
    if (method === "thread/loaded/list") return { data: ["original-id", "id"] };
    if (method === "thread/turns/list") return { data: active ? [{ id: "active-turn", status: "inProgress" }] : [] };
    if (method === "turn/start") return { turn: { id: "new-turn" } };
    if (method === "turn/steer") return { turnId: "active-turn" };
    return {};
  }) };
  return { client, controls: new CodexSessionControls(client) };
}
describe("shared App session controls", () => {
  it("passes business purpose only as local metadata, preserving source turn for Play and recovery", async () => {
    const { client, controls } = setup(); controls.options.usageMetadata = true;
    await controls.send("id", "scheduled work", "entry", [], { usage: { purpose: "automation", trigger: "schedule", originId: "run" } });
    expect(client.call).toHaveBeenLastCalledWith("turn/start", expect.objectContaining({ threadId: "id" }), expect.objectContaining({ purpose: "automation", entryId: "entry", originId: "run" }));
    await controls.send("id", "user steer", "steer", [], { usage: { purpose: "chat_work", trigger: "userMessage" } });
    expect(client.call).toHaveBeenLastCalledWith("turn/steer", expect.objectContaining({ expectedTurnId: "new-turn" }), expect.objectContaining({ purpose: "chat_work" }));
    controls.handle({ method: "turn/completed", params: { threadId: "id", turn: { id: "stopped", status: "interrupted" } } });
    client.call.mockImplementation(async (method: string) => method === "thread/turns/list" ? { data: [{ id: "stopped", status: "interrupted" }] } : method === "turn/start" ? { turn: { id: "resumed" } } : {});
    await controls.send("id", "continue", "play", [], { resumeInterrupted: true });
    expect(client.call).toHaveBeenLastCalledWith("turn/start", expect.any(Object), expect.objectContaining({ trigger: "continue", inheritTurnId: "stopped" }));
    controls.close();
  });
  it("attaches once, then sends directly using native lifecycle state", async () => {
    const { client, controls } = setup();
    await controls.send("id", "first", "hot-1");
    expect(client.call.mock.calls.map(([method]) => method)).toEqual(["thread/resume", "thread/turns/list", "turn/start"]);
    client.call.mockClear();
    await controls.send("id", "steer", "hot-2");
    expect(client.call.mock.calls.map(([method]) => method)).toEqual(["turn/steer"]);
    expect(client.call).toHaveBeenCalledWith("turn/steer", expect.objectContaining({ expectedTurnId: "new-turn" }));
    controls.handle({ method: "turn/completed", params: { threadId: "id", turn: { id: "active-turn", status: "completed" } } });
    client.call.mockClear();
    await controls.send("id", "next", "hot-3");
    expect(client.call.mock.calls.map(([method]) => method)).toEqual(["turn/start"]);
  });
  it("marks Play as control and carries the explicit Q instead of using the continue prompt", async () => {
    const { client, controls } = setup();
    const context = { questions: [{ id: "q-known", summary: "Verify markout coverage", sources: [{ threadId: "id", turnId: "origin", itemId: "q", excerpt: "Original request" }] }] };
    const replyContext = { current: vi.fn(() => context), prepare: vi.fn() };
    controls.options.replyContext = replyContext;
    client.call.mockImplementation(async (method: string) => method === "thread/turns/list" ? { data: [{ id: "stopped", status: "interrupted" }] } : method === "turn/start" ? { turn: { id: "resumed" } } : {});
    await controls.send("id", "Continue where you left off.", "play", [], { resumeInterrupted: true });
    expect(replyContext.prepare).toHaveBeenCalledExactlyOnceWith("id", "play", context, "continue");
  });
  it("checks native status after an uncertain send without replaying that request", async () => {
    const { client, controls } = setup(); await controls.attach("id");
    client.call.mockRejectedValueOnce(new Error("Timed out"));
    await expect(controls.send("id", "first", "uncertain-1")).rejects.toThrow("Timed out");
    client.call.mockClear();
    await expect(controls.send("id", "first", "uncertain-1")).rejects.toThrow("未重复发送");
    expect(client.call).not.toHaveBeenCalled();
    await controls.send("id", "new input", "uncertain-2");
    expect(client.call.mock.calls.map(([method]) => method)).toEqual(["thread/turns/list", "turn/start"]);
  });
  it("rechecks after Stop even if its native outcome is uncertain", async () => {
    const { client, controls } = setup(true); await controls.attach("id");
    const original = client.call.getMockImplementation()!;
    client.call.mockImplementation(async (method: string) => { if (method === "turn/interrupt") throw new Error("Timed out"); return original(method); });
    await expect(controls.stop("id")).rejects.toThrow("Timed out"); client.call.mockClear();
    await controls.send("id", "new input", "after-stop");
    expect(client.call.mock.calls.map(([method]) => method)).toEqual(["thread/turns/list", "turn/steer"]);
  });
  it("counts approval flags without building or serializing chat snapshots", () => {
    const { controls } = setup();
    controls.handle({ id: 1, method: "item/tool/requestUserInput", params: { threadId: "id" } });
    controls.handle({ id: 2, method: "item/commandExecution/requestApproval", params: { threadId: "id" } });
    controls.handle({ id: 3, method: "item/fileChange/requestApproval", params: { threadId: "other" } });
    const snapshot = vi.spyOn(controls, "snapshot");
    expect(controls.approvalCount("id")).toBe(1); expect(snapshot).not.toHaveBeenCalled();
    controls.handle({ method: "serverRequest/resolved", params: { threadId: "id", requestId: 2 } });
    expect(controls.approvalCount("id")).toBe(0);
  });
  it("uses native compaction without submitting a new user prompt", async () => {
    const { client, controls } = setup();
    await expect(controls.compact("id")).resolves.toEqual({ status: "compactionRequested" });
    expect(client.call).toHaveBeenCalledWith("thread/compact/start", { threadId: "id" });
    expect(client.call.mock.calls.some(([method]) => method === "turn/start" || method === "turn/steer")).toBe(false);
  });
  it("rejects compaction while the original task is running", async () => {
    const { client, controls } = setup(true);
    await expect(controls.compact("id")).rejects.toThrow("current task");
    expect(client.call.mock.calls.some(([method]) => method === "thread/compact/start")).toBe(false);
  });
  it("defers scheduled input rather than steering an active user turn, and can send that occurrence later", async () => {
    const { client, controls } = setup(true);
    expect(await controls.send("id", "scheduled report", "schedule-one", [], { onlyIfIdle: true })).toEqual({ status: "busy" });
    expect(client.call.mock.calls.some(([method]) => method === "turn/steer" || method === "turn/start")).toBe(false);
    client.call.mockImplementation(async (method: string) => method === "thread/turns/list" ? { data: [] } : method === "turn/start" ? { turn: { id: "scheduled-turn" } } : {});
    expect(await controls.send("id", "scheduled report", "schedule-one", [], { onlyIfIdle: true })).toMatchObject({ status: "started", turnId: "scheduled-turn" });
  });
  it("continues an interrupted task in the same thread and deduplicates a repeated click", async () => {
    const { client, controls } = setup();
    client.call.mockImplementation(async (method: string) => method === "thread/turns/list" ? { data: [{ id: "stopped", status: "interrupted" }] } : method === "turn/start" ? { turn: { id: "continued" } } : {});
    const options = { resumeInterrupted: true };
    await controls.send("original-id", "Continue where you left off.", "continue-1", [], options);
    await controls.send("original-id", "Continue where you left off.", "continue-1", [], options);
    expect(client.call.mock.calls.filter(([m]) => m === "turn/start")).toEqual([["turn/start", { threadId: "original-id", input: [{ type: "text", text: "Continue where you left off." }], clientUserMessageId: "continue-1" }]]);
  });
  it("restores an interrupted turn even when token usage arrives during its history read", async () => {
    const { client, controls } = setup();
    client.call.mockImplementation(async (method: string) => {
      if (method === "thread/turns/list") {
        controls.handle({ method: "thread/tokenUsage/updated", params: { threadId: "id", tokenUsage: { last: { inputTokens: 100 } } } });
        return { data: [{ id: "stopped", status: "interrupted" }] };
      }
      return {};
    });
    await controls.attach("id");
    expect(controls.snapshot("id")).toMatchObject({ activeTurnId: null, turnStatus: "interrupted", tokenUsage: { last: { inputTokens: 100 } } });
  });
  it("lets a new live turn win over an older interrupted history response", async () => {
    const { client, controls } = setup();
    client.call.mockImplementation(async (method: string) => {
      if (method === "thread/turns/list") {
        controls.handle({ method: "turn/started", params: { threadId: "id", turn: { id: "new", status: "inProgress" } } });
        return { data: [{ id: "old", status: "interrupted" }] };
      }
      return {};
    });
    await controls.attach("id");
    expect(controls.snapshot("id")).toMatchObject({ activeTurnId: "new", turnStatus: "inProgress" });
  });
  it.each(["completed", "inProgress"])("rejects stale Play when the latest turn is %s", async status => {
    const { client, controls } = setup();
    client.call.mockImplementation(async (method: string) => method === "thread/turns/list" ? { data: [{ id: "latest", status }] } : {});
    await expect(controls.send("id", "Continue where you left off.", "stale-continue", [], { resumeInterrupted: true })).rejects.toThrow("no longer interrupted");
    expect(client.call.mock.calls.some(([m]) => ["turn/start", "turn/steer"].includes(m))).toBe(false);
  });
  it("starts the original thread without overriding its model, permissions, or workspace, and deduplicates send retries", async () => {
    const { client, controls } = setup();
    await controls.send("original-id", "hello", "request-1");
    await controls.send("original-id", "hello", "request-1");
    expect(client.call.mock.calls.filter(([method]) => method === "turn/start")).toEqual([["turn/start", { threadId: "original-id", input: [{ type: "text", text: "hello" }], clientUserMessageId: "request-1" }]]);
    expect(client.call).toHaveBeenCalledWith("thread/resume", { threadId: "original-id", excludeTurns: true });
    expect(client.call.mock.calls.some(([method]) => method === "thread/start")).toBe(false);
  });
  it("steers and stops the existing active turn", async () => {
    const { client, controls } = setup(true);
    await controls.send("original-id", "follow up", "request-2");
    expect(client.call).toHaveBeenCalledWith("turn/steer", { threadId: "original-id", expectedTurnId: "active-turn", input: [{ type: "text", text: "follow up" }], clientUserMessageId: "request-2" });
    await controls.stop("original-id");
    expect(client.call).toHaveBeenCalledWith("turn/interrupt", { threadId: "original-id", turnId: "active-turn" });
  });
  it("does not retry an uncertain send or fall back to a different owner", async () => {
    const { client, controls } = setup();
    client.call.mockImplementation(async (method: string) => { if (method === "turn/start") throw new Error("connection lost"); return ["thread/turns/list", "thread/loaded/list"].includes(method) ? { data: method === "thread/loaded/list" ? ["id"] : [] } : {}; });
    await expect(controls.send("id", "hello", "request")).rejects.toThrow("connection lost");
    await expect(controls.send("id", "hello", "request")).rejects.toThrow("未重复发送");
    expect(client.call.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(1);
    client.ready = false;
    await expect(controls.stop("id")).rejects.toThrow("disconnected");
  });
  it("matches approvals to their thread, submits once and clears only after native confirmation", () => {
    const { client, controls } = setup();
    controls.handle({ id: 17, method: "item/commandExecution/requestApproval", params: { threadId: "id", turnId: "turn", itemId: "cmd", command: "echo test" } });
    const approval = controls.snapshot("id").approvals[0];
    expect(approval).toMatchObject({ kind: "command", summary: { command: "echo test" } });
    expect(approval).not.toHaveProperty("method");
    expect(approval.requestId).not.toBe("17");
    expect(() => controls.reply("other", approval.requestId, "accept")).toThrow("不属于");
    expect(() => controls.reply("id", "17", "accept")).toThrow("不属于");
    controls.reply("id", approval.requestId, "decline");
    expect(client.respond).toHaveBeenCalledWith(17, { decision: "decline" });
    expect(controls.snapshot("id").approvals[0].submitted).toBe(true);
    expect(() => controls.reply("id", approval.requestId, "accept")).toThrow("已提交");
    controls.handle({ method: "serverRequest/resolved", params: { threadId: "id", requestId: 17 } });
    expect(controls.snapshot("id").approvals).toEqual([]);
  });
  it("leaves unsupported requests unanswered and requires complete file changes for web approval", () => {
    const { client, controls } = setup();
    controls.handle({ id: 1, method: "item/tool/call", params: { threadId: "id" } });
    expect(controls.snapshot("id").approvals[0].supported).toBe(false);
    expect(() => controls.reply("id", controls.snapshot("id").approvals[0].requestId, "accept")).toThrow("unsupported here");
    controls.handle({ id: 2, method: "item/fileChange/requestApproval", params: { threadId: "id", turnId: "t", itemId: "file" } });
    expect(() => controls.reply("id", controls.snapshot("id").approvals[1].requestId, "accept")).toThrow("fully displayed");
    expect(client.respond).not.toHaveBeenCalled();
  });
  it("preserves long replies and native phases through start, delta and authoritative completion", () => {
    const { controls } = setup();
    controls.handle({ method: "item/started", params: { threadId: "id", turnId: "t", item: { id: "m", type: "agentMessage", phase: "commentary", text: "" } } });
    controls.handle({ method: "item/agentMessage/delta", params: { threadId: "id", turnId: "t", itemId: "m", delta: "字".repeat(10000) } });
    const snapshot = controls.snapshot("id");
    expect(snapshot.items[0]).toMatchObject({ content: "字".repeat(10000), truncated: false, phase: "commentary", turnId: "t" });
    expect(controls.snapshot("id", snapshot.version).items).toEqual([]);
    controls.handle({ method: "item/completed", params: { threadId: "id", turnId: "t", item: { id: "m", type: "agentMessage", phase: "final_answer", text: "authoritative final" } } });
    expect(controls.snapshot("id", snapshot.version).items[0]).toMatchObject({ content: "authoritative final", phase: "final_answer" });
  });
  it("drains busy snapshots in bounded chunks without skipping intermediate versions", () => {
    const { controls } = setup();
    for (let i = 0; i < 30; i++) controls.handle({ method: "item/completed", params: { threadId: "id", turnId: "t", item: { id: String(i), type: "agentMessage", text: "a".repeat(16000), phase: "commentary" } } });
    let since = 0; const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const result = controls.snapshot("id", since);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(256 * 1024);
      ids.push(...result.items.map((item: { id: string }) => item.id)); since = result.version;
      if (!result.hasMore) break;
    }
    expect(ids).toEqual(Array.from({ length: 30 }, (_, i) => `t:${i}`));
    expect(controls.snapshot("id", since).items).toEqual([]);
  });
  it("restores an unloaded original thread without requiring desktop navigation or overriding native settings", async () => {
    const { client, controls } = setup();
    await Promise.all([controls.attach("unloaded-id"), controls.attach("unloaded-id")]);
    expect(client.call.mock.calls).toEqual([
      ["thread/resume", { threadId: "unloaded-id", excludeTurns: true }],
      ["thread/turns/list", { threadId: "unloaded-id", limit: 1, itemsView: "notLoaded", sortDirection: "desc" }],
    ]);
  });
  it.each([
    { method: "thread/closed", params: { threadId: "id" } },
    { method: "thread/status/changed", params: { threadId: "id", status: { type: "notLoaded" } } },
  ])("reattaches after native unload ($method)", async frame => {
    const { client, controls } = setup();
    await controls.attach("id"); controls.handle(frame); await controls.attach("id");
    expect(client.call.mock.calls.filter(([method]) => method === "thread/resume")).toHaveLength(2);
  });
  it("surfaces a native resume error and allows a fresh attachment without starting a turn", async () => {
    const { client, controls } = setup();
    client.call.mockRejectedValueOnce(new Error("Required MCP unavailable"));
    await expect(controls.attach("id")).rejects.toThrow("Required MCP unavailable");
    await controls.attach("id");
    expect(client.call.mock.calls.map(([method]) => method)).toEqual(["thread/resume", "thread/resume", "thread/turns/list"]);
  });
  it("clears interrupted tool requests when their turn ends without a separate resolved event", () => {
    const { controls } = setup();
    controls.handle({ id: 5, method: "item/tool/call", params: { threadId: "id", turnId: "old" } });
    controls.handle({ method: "turn/started", params: { threadId: "id", turn: { id: "current" } } });
    controls.handle({ method: "turn/completed", params: { threadId: "id", turn: { id: "old", status: "interrupted" } } });
    expect(controls.snapshot("id").approvals).toEqual([]);
    expect(controls.snapshot("id").activeTurnId).toBe("current");
  });
  it("answers native questions on their original wire request and rejects duplicate or foreign replies", () => {
    const { client, controls } = setup();
    controls.handle({ id: 31, method: "item/tool/requestUserInput", params: { threadId: "id", turnId: "turn", questions: [{ id: "q", header: "Choice", question: "Which?", isOther: false, options: [{ label: "A" }, { label: "B" }] }] } });
    expect(controls.snapshot("id").questions).toHaveLength(1);
    expect(controls.snapshot("id").approvals).toEqual([]);
    expect(() => controls.replyQuestions("foreign", "31", { q: "A" })).toThrow();
    expect(() => controls.replyQuestions("id", "31", { q: "forged" })).toThrow();
    controls.replyQuestions("id", "31", { q: "B" });
    expect(client.respond).toHaveBeenCalledExactlyOnceWith(31, { answers: { q: { answers: ["B"] } } });
    expect(() => controls.replyQuestions("id", "31", { q: "B" })).toThrow();
    controls.handle({ method: "serverRequest/resolved", params: { threadId: "id", requestId: 31 } });
    expect(controls.snapshot("id").questions).toEqual([]);
  });
  it("versions asynchronous questions so they flow through the existing pushed snapshot", () => {
    let questions: unknown[] = [];
    const { client } = setup(); const controls = new CodexSessionControls(client, () => questions);
    const before = controls.snapshot("id").version;
    questions = [{ requestId: "call", questions: [{ id: "q", question: "Choose" }] }];
    const next = controls.snapshot("id", before);
    expect(next.version).toBeGreaterThan(before); expect(next.questions).toEqual(questions);
    questions = []; expect(controls.snapshot("id").questions).toEqual([]);
  });

});

it("uses the same clean spoken input for live updates", () => {
  const { controls } = setup();
  const raw = '<realtime_delegation><input>Confirm the voice channel.</input><transcript_delta>user: old question\nassistant: old answer</transcript_delta></realtime_delegation>';
  controls.handle({ method: "item/completed", params: { threadId: "original-id", turnId: "t", item: { id: "voice", type: "userMessage", content: [{ type: "text", text: raw }] } } });
  expect(controls.snapshot("original-id").items[0]).toMatchObject({ role: "user", content: "Confirm the voice channel." });
});

it("preserves the item-start time across streaming deltas and completion", () => {
  const { controls } = setup();
  controls.handle({ method: "item/started", params: { threadId: "id", turnId: "t", startedAtMs: 1793607123000, item: { id: "a", type: "agentMessage", text: "" } } });
  controls.handle({ method: "item/agentMessage/delta", params: { threadId: "id", turnId: "t", itemId: "a", delta: "reply" } });
  expect(controls.snapshot("id").items[0].timestamp).toBe(1793607123000);
  controls.handle({ method: "item/completed", params: { threadId: "id", turnId: "t", completedAtMs: 1793607199000, item: { id: "a", type: "agentMessage", text: "complete reply" } } });
  expect(controls.snapshot("id").items[0]).toMatchObject({ timestamp: 1793607123000, content: "complete reply", status: "completed" });
  controls.handle({ method: "item/completed", params: { threadId: "id", turnId: "t", completedAtMs: 1793607200000, item: { id: "u", type: "userMessage", content: [{ type: "text", text: "question" }] } } });
  expect(controls.snapshot("id").items[1]).toMatchObject({ timestamp: 1793607200000, role: "user" });
});
it("restores native turn start time after attachment and preserves it while steering", async () => {
  const { client, controls } = setup(true);
  client.call.mockImplementation(async (method: string) => method === "thread/turns/list" ? { data: [{ id: "active-turn", status: "inProgress", startedAt: 1793607000 }] } : method === "turn/steer" ? { turnId: "active-turn" } : {});
  await controls.attach("id");
  expect(controls.snapshot("id").activeTurnStartedAt).toBe(1793607000000);
  await controls.send("id", "keep going", "timed-steer");
  expect(controls.snapshot("id").activeTurnStartedAt).toBe(1793607000000);
  controls.handle({ method: "turn/completed", params: { threadId: "id", turn: { id: "an-older-turn", status: "completed" } } });
  expect(controls.snapshot("id").activeTurnStartedAt).toBe(1793607000000);
  controls.handle({ method: "turn/completed", params: { threadId: "id", turn: { id: "active-turn", status: "completed" } } });
  expect(controls.snapshot("id")).toMatchObject({ activeTurnId: null, activeTurnStartedAt: null });
  controls.handle({ method: "turn/started", params: { threadId: "id", turn: { id: "next", startedAt: 1793607300 } } });
  expect(controls.snapshot("id")).toMatchObject({ activeTurnId: "next", activeTurnStartedAt: 1793607300000 });
});

it("stops only the exact observed task turn and refuses a stale task stop without marking newer work stopped", async () => {
  const { client, controls } = setup(true); await controls.attach("id");
  client.call.mockClear();
  await expect(controls.stop("id", "stale-turn")).rejects.toThrow(/execution changed/);
  expect(client.call.mock.calls.some(([method]) => method === "turn/interrupt")).toBe(false); expect(controls.state("id").recovery.stopped).toBe(false);
  client.call.mockClear(); await controls.stop("id", "active-turn");
  expect(client.call).toHaveBeenCalledWith("turn/interrupt", { threadId: "id", turnId: "active-turn" });
  expect(controls.state("id").recovery.stopped).toBe(true); controls.close();
});

it("reserves the final native start against idle-only mail while a user start awaits its ACK", async () => {
  const { client, controls } = setup();
  let complete!: (value: { turn: { id: string } }) => void;
  const ack = new Promise<{ turn: { id: string } }>(resolve => { complete = resolve; });
  const original = client.call.getMockImplementation()!;
  client.call.mockImplementation(async (method: string) => method === "turn/start" ? ack : original(method));
  const user = controls.send("id", "user", "user-start");
  await vi.waitFor(() => expect(client.call.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(1));
  expect(await controls.send("id", "mail", "mail-start", [], { onlyIfIdle: true })).toEqual({ status: "busy" });
  expect(client.call.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(0);
  complete({ turn: { id: "real" } }); await user;
  controls.close();
});

it("does not let normal mail clear a user's stop intent or pending retry", async () => {
  const { client, controls } = setup();
  await controls.attach("id");
  controls.state("id").recovery.stopped = true;
  expect(await controls.send("id", "mail", "stopped-mail", [], { onlyIfIdle: true })).toEqual({ status: "busy" });
  expect(controls.state("id").recovery.stopped).toBe(true);
  expect(client.call.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(0);
  controls.close();
});

it("waits only for the same conversation's start result before steering later direct user input", async () => {
  const { client, controls } = setup();
  let complete!: (value: { turn: { id: string } }) => void;
  const ack = new Promise<{ turn: { id: string } }>(resolve => { complete = resolve; });
  const original = client.call.getMockImplementation()!;
  client.call.mockImplementation(async (method: string) => method === "turn/start" ? ack : original(method));
  const one = controls.send("id", "first", "one");
  await vi.waitFor(() => expect(client.call.mock.calls.some(([method]) => method === "turn/start")).toBe(true));
  const two = controls.send("id", "second", "two");
  complete({ turn: { id: "new-turn" } });
  await one; await two;
  expect(client.call.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(1);
  expect(client.call.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(1);
  controls.close();
});

it("rechecks the final reservation for several waiters after completion arrived before the first ACK", async () => {
  const { client, controls } = setup();
  const acknowledgements: Array<(value: { turn: { id: string } }) => void> = [];
  const original = client.call.getMockImplementation()!;
  client.call.mockImplementation(async (method: string) => method === "turn/start"
    ? new Promise<{ turn: { id: string } }>(resolve => { acknowledgements.push(resolve); }) : original(method));
  const first = controls.send("id", "first", "race-first");
  await vi.waitFor(() => expect(acknowledgements).toHaveLength(1));
  const second = controls.send("id", "second", "race-second");
  const third = controls.send("id", "third", "race-third");
  controls.handle({ method: "turn/completed", params: { threadId: "id", turn: { id: "first", status: "completed" } } });
  acknowledgements[0]({ turn: { id: "first" } });
  await first;
  await vi.waitFor(() => expect(acknowledgements).toHaveLength(2));
  expect(client.call.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(2);
  acknowledgements[1]({ turn: { id: "second" } });
  await second; await third;
  expect(client.call.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(2);
  expect(client.call.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(1);
  controls.close();
});
it("allows immediate user steering and Stop once native identifies a turn, without waiting for its start ACK", async () => {
  const { client, controls } = setup();
  let finish!: (value: { turn: { id: string } }) => void;
  const original = client.call.getMockImplementation()!;
  client.call.mockImplementation(async (method: string) => method === "turn/start"
    ? new Promise<{ turn: { id: string } }>(resolve => { finish = resolve; }) : method === "turn/steer" ? { turnId: "native-turn" } : original(method));
  const start = controls.send("id", "batch", "batch-start", [], { onlyIfIdle: true });
  await vi.waitFor(() => expect(finish).toBeDefined());
  controls.handle({ method: "turn/started", params: { threadId: "id", turn: { id: "native-turn" } } });
  await expect(controls.send("id", "change now", "urgent-user")).resolves.toMatchObject({ status: "steered" });
  expect(client.call).toHaveBeenCalledWith("turn/steer", expect.objectContaining({ expectedTurnId: "native-turn" }));
  await controls.stop("id"); expect(client.call).toHaveBeenCalledWith("turn/interrupt", expect.objectContaining({ turnId: "native-turn" }));
  finish({ turn: { id: "native-turn" } }); await start; controls.close();
});
it("honors final idle gates after earlier readiness, and a rejected batch does not consume its stable ID", async () => {
  const { client, controls } = setup();
  controls.options.idleDispatchAllowed = () => false;
  expect(await controls.send("id", "batch", "gated", [], { onlyIfIdle: true })).toEqual({ status: "busy" });
  expect(client.call.mock.calls.some(([method]) => method === "turn/start")).toBe(false);
  controls.options.idleDispatchAllowed = () => true;
  expect(await controls.send("id", "batch", "gated", [], { onlyIfIdle: true })).toMatchObject({ status: "started" });
  controls.close();
});
