// @vitest-environment node
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const requireFs: typeof import("node:fs") = createRequire(import.meta.url)("node:fs");
const { OfficeDelivery } = createRequire(import.meta.url)("../../server/office-delivery.js");
const roots: string[] = [];
beforeEach(() => {
 const write=writeFileSync;
 vi.spyOn(requireFs, "writeFileSync").mockImplementation((file:Parameters<typeof writeFileSync>[0],data:Parameters<typeof writeFileSync>[1],opts?:Parameters<typeof writeFileSync>[2])=>write(file,data,opts&&typeof opts==='object'?{...opts,flush:false}:opts));
});
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });
function fixture() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "office-delivery-")); roots.push(directory);
  let idle = false;
  type Source = { id: string; recipient: string; sender?: { id: string; name?: string }; message?: string; context?: Record<string, unknown>; taskId?: string; phaseId?: string; handoffId?: string; createdAt?: number; state: string; hash: string; error?: string };
  const sources: Source[] = [];
  const send = vi.fn<(recipient: string, message: string, requestId: string, context: { taskId?: string; deliveries: Array<Record<string, unknown>> }, urgent: boolean, originalInputs: Array<Record<string, unknown>>) => Promise<{ status: string; turnId: string }>>(async () => ({ status: "started", turnId: "turn" }));
  const update = vi.fn((member, state, error) => { const source = sources.find(row => row.id === member.id); if (source) Object.assign(source, { state, error }); });
  const options = { directory, sources: () => sources, update, canSend: async () => idle, send, receipt: vi.fn<(recipient: string, requestId: string) => Promise<{ status: string; turnId: string } | null>>(async () => null) };
  const queue = new OfficeDelivery(options);
  const input = (id: string, extra = {}) => ({ requestId: id, recipient: "head", sender: { source: "agent", id: "worker", name: "Worker" }, message: "**From agent: Worker**\n\nresult", ...extra });
  return { directory, sources, send, update, options, queue, input, idle: () => { idle = true; }, busy: () => { idle = false; } };
}
it("submits idle and busy originals separately, with no merging or urgent steering", async () => {
  const f = fixture();
  f.queue.enqueue(f.input("one", { context: { questions: [{ id: "original-q" }] } }));
  f.queue.enqueue(f.input("two", { urgency: "urgent", urgentReason: "legacy priority" }));
  await f.queue.flush();
  expect(f.send).toHaveBeenCalledTimes(2);
  expect(f.send.mock.calls.map(args => args[3].deliveries.length)).toEqual([1, 1]);
  expect(f.send.mock.calls.every(args => args[4] === false)).toBe(true);
  expect(f.send.mock.calls[0][5][0]).toMatchObject({ uid: "one", sourceKind: "agent", senderId: "worker" });
});
it("queue ACK is not a turn ACK; exact native item later settles and archives the original", async () => {
  const f = fixture(); f.send.mockResolvedValue({ status: "queued", queueId: "native-q" } as never);
  f.queue.enqueue(f.input("one")); await f.queue.flush();
  const receipt = f.queue.status("worker")[0];
  expect(receipt).toMatchObject({ status: "queued", result: { queueId: "native-q" } });
  expect(f.queue.incoming("head").messages[0]).toMatchObject({ uid: "one", state: "queued" });
  expect(f.queue.hasNativeInput("head")).toBe(true);
  expect(f.queue.accepted("head", "one", receipt.batchId, f.queue.data.messages.one.hash)).toBeNull();
  f.queue.observe("head", receipt.batchId, { status: "accepted", turnId: "actual" });
  expect(f.queue.status("worker")[0]).toMatchObject({ status: "sent", result: { turnId: "actual" } });
  expect(f.queue.hasNativeInput("head")).toBe(false);
  expect(f.send).toHaveBeenCalledTimes(1);
});
it("settles a task notice after the task changes while the notice is queued", async () => {
  const f = fixture();
  f.sources.push({
    id: "notice", recipient: "head", taskId: "task", phaseId: "phase", handoffId: "handoff",
    state: "pending", hash: "at-dispatch",
  });
  f.send.mockResolvedValueOnce({ status: "queued", queueId: "native-q" } as never);
  await f.queue.flush();
  const batchId = f.queue.incoming("head").messages[0].batchId;
  f.sources[0].hash = "after-task-edit";
  expect(f.queue.incoming("head").messages[0].state).toBe("queued");

  f.queue.observe("head", batchId, { turnId: "actual" });

  expect(f.queue.incoming("head").messages).toEqual([]);
  expect(f.queue.incoming("head", undefined, ["notice"]).settled).toMatchObject([
    { uid: "notice", state: "sent", result: { turnId: "actual" } },
  ]);
  expect(f.send).toHaveBeenCalledTimes(1);
});
it("clears an old unconfirmed task card only when its archived turn matches the original notice", async () => {
  const f = fixture();
  const source = {
    id: "notice", recipient: "head", taskId: "task", phaseId: "phase", handoffId: "handoff",
    state: "uncertain", hash: "current", error: "Source changed after dispatch",
  };
  f.sources.push(source);
  const receipt = { id: "notice", recipient: "head", state: "sent", batchId: "batch", result: { turnId: "actual" } };
  const batch = {
    id: "batch", recipient: "head", state: "sent", result: { turnId: "actual" },
    members: [{ ...source, phaseId: "other", hash: "original" }],
  };
  f.queue.archive.put([["source", receipt], ["batch", batch]]);
  const restored = new OfficeDelivery(f.options);
  await restored.flush();
  expect(restored.incoming("head").messages[0].state).toBe("uncertain");

  batch.members[0].phaseId = "phase";
  f.queue.archive.put([["batch", batch]]);
  await restored.flush();

  expect(restored.incoming("head").messages).toEqual([]);
  expect(restored.summary("head").uncertain).toBe(0);
  expect(source.error).toBeUndefined();
  expect(f.send).not.toHaveBeenCalled();
});
it("retries retain the immutable original and reject a changed payload", async () => {
  const f = fixture(); f.queue.close();
  f.queue.enqueue(f.input("one", { context: { taskId: "original" } }));
  f.queue.enqueue(f.input("one", { context: { taskId: "later" } }));
  expect(f.queue.data.messages.one.context.taskId).toBe("original");
  expect(() => f.queue.enqueue(f.input("one", { message: "changed" }))).toThrow("conflict");
});
it("explicit Stop/refresh holds saved originals; release submits once without a busy gate", async () => {
  const f = fixture(); f.queue.dispatchAllowed = () => false;
  f.queue.enqueue(f.input("one")); await f.queue.flush(); expect(f.send).not.toHaveBeenCalled();
  expect(f.queue.incoming("head").messages[0].state).toBe("pending");
  f.queue.dispatchAllowed = () => true; await f.queue.notify("head");
  expect(f.send).toHaveBeenCalledTimes(1);
});
it("lost queue ACK is never re-added, including restart and absence from native queue", async () => {
  const f = fixture(); f.send.mockRejectedValueOnce(new Error("response lost"));
  f.queue.enqueue(f.input("one")); await f.queue.flush();
  const batchId = f.queue.status("worker")[0].batchId;
  const restored = new OfficeDelivery(f.options); await restored.flush();
  expect(f.send).toHaveBeenCalledTimes(1); expect(restored.status("worker")[0].status).toBe("uncertain");
  f.options.receipt.mockResolvedValue({ status: "queued", queueId: "found" } as never);
  await restored.reconcile("head"); expect(restored.status("worker")[0].status).toBe("queued");
  restored.observe("head", batchId, { turnId: "actual" });
  expect(restored.status("worker")[0].status).toBe("sent"); expect(f.send).toHaveBeenCalledTimes(1);
});
it("archives only explicitly dismissed unknown deliveries and retains deduplication after restart", async () => {
  const f = fixture();
  f.send.mockRejectedValueOnce(new Error("response lost"));
  f.send.mockRejectedValueOnce(new Error("another response lost"));
  f.queue.enqueue(f.input("obsolete"));
  f.queue.enqueue(f.input("keep"));
  await f.queue.flush();
  const batchId = f.queue.status("worker").find((row: { deliveryId: string }) => row.deliveryId === "obsolete").batchId;
  expect(() => f.queue.dismissUnconfirmed([batchId, "delivery-00000000-0000-0000-0000-000000000000"])).toThrow();
  expect(f.queue.incoming("head").messages).toHaveLength(2);
  expect(f.queue.dismissUnconfirmed([batchId])).toEqual({ dismissedBatchIds: [batchId] });
  f.queue.close();
  const restored = new OfficeDelivery(f.options);
  expect(restored.dismissUnconfirmed([batchId])).toEqual({ dismissedBatchIds: [batchId] });
  expect(restored.incoming("head").messages.map((row: { uid: string }) => row.uid)).toEqual(["keep"]);
  expect(restored.enqueue(f.input("obsolete"))).toMatchObject({ deliveryState: "dismissed", error: "response lost" });
  await restored.flush();
  expect(f.send).toHaveBeenCalledTimes(2);
});
it("autonomous start before a late queue ACK remains turn-accepted", async () => {
  const f = fixture(); f.send.mockImplementationOnce(async (_id, _message, requestId) => {
    f.queue.observe("head", requestId, { turnId: "already-started" });
    return { status: "queued", queueId: "late-queue" } as never;
  });
  f.queue.enqueue(f.input("one")); await f.queue.flush();
  expect(f.queue.status("worker")[0]).toMatchObject({ status: "sent", result: { turnId: "already-started" } });
});
it("pre-native prevention preserves a definitely unsent original; historical sending never replays", async () => {
  const f = fixture(); f.send.mockRejectedValueOnce(Object.assign(new Error("Stop won"), { nativeDispatchPrevented: true }));
  f.queue.enqueue(f.input("one")); await f.queue.flush();
  expect(f.queue.status("worker")[0].status).toBe("pending");
  expect(Object.keys(f.queue.data.batches)).toHaveLength(0);
  f.queue.close();
  f.sources.push({ id: "legacy", recipient: "head", taskId: "task", handoffId: "handoff", state: "sending", hash: "old" });
  const restored = new OfficeDelivery(f.options); await restored.flush();
  expect(f.sources[0].state).toBe("uncertain");
  expect(f.send).toHaveBeenCalledTimes(2); // only the definitely unsent ordinary original migrated
});
it("reclaims delivered payloads while preserving exact deduplication, status and provenance across restart", async () => {
  const f = fixture(); f.idle();
  const context = { taskId: "original-task", questions: [{ id: "q-original", sources: [{ threadId: "user", turnId: "original", itemId: "item", excerpt: "large original text" }] }] };
  f.queue.enqueue(f.input("delivered", { context })); await f.queue.flush();
  expect(Object.keys(f.queue.data.messages)).toHaveLength(0);
  expect(Object.keys(f.queue.data.batches)).toHaveLength(0);
  const receipt = f.queue.archive.get("message", "delivered");
  expect(receipt.message).toBeUndefined();
  expect(receipt.context.questions[0]).toEqual({ id: "q-original", sources: [{ threadId: "user", turnId: "original", itemId: "item" }] });
  f.queue.close(); const next = new OfficeDelivery(f.options);
  expect(next.enqueue(f.input("delivered", { context: { taskId: "different" } }))).toMatchObject({ deliveryState: "sent", turnId: "turn" });
  expect(() => next.enqueue(f.input("delivered", { message: "different payload" }))).toThrow("conflict");
  await next.flush(); expect(f.send).toHaveBeenCalledTimes(1);
  expect(next.status("worker")).toHaveLength(1);
  expect(next.receipts("worker")[0]).toMatchObject({ status: "sent", deliveryIds: ["delivered"] });
});

it("a crash after writing archive but before inbox commit preserves one receipt and no replay", async () => {
  const f = fixture(); f.idle(); f.queue.enqueue(f.input("one")); await f.queue.flush();
  const row = f.queue.archive.get("message", "one"), batch = f.queue.archive.list("batch")[0];
  // The old inbox can still contain the same settled records after a failed rename.
  writeFileSync(path.join(f.directory, "delivery-inbox.json"), JSON.stringify({ version: 1, messages: { one: row }, batches: { [batch.id]: batch } }));
  f.queue.close(); const next = new OfficeDelivery(f.options);
  await next.flush();
  expect(next.status("worker")).toHaveLength(1);
  expect(next.receipts("worker")).toHaveLength(1);
  expect(f.send).toHaveBeenCalledTimes(1);
});

it("archive failure leaves the positive native receipt recoverable and never causes another send", async () => {
  const f = fixture(); f.idle();
  const put = f.queue.archive.put.bind(f.queue.archive);
  f.queue.archive.put = (records: unknown[]) => { if (records.length) throw new Error("archive unavailable"); return put(records); };
  f.queue.enqueue(f.input("one")); await f.queue.flush();
  const persisted = JSON.parse(readFileSync(path.join(f.directory, "delivery-inbox.json"), "utf8"));
  expect(Object.values(persisted.batches)).toEqual([expect.objectContaining({ state: "sent", result: expect.objectContaining({ turnId: "turn" }) })]);
  expect(persisted.messages.one).toBeDefined();
  f.queue.close(); const next = new OfficeDelivery(f.options); await next.flush();
  expect(next.status("worker")[0]).toMatchObject({ status: "sent" });
  expect(Object.keys(next.data.messages)).toHaveLength(0);
  expect(f.send).toHaveBeenCalledTimes(1);
});

it("reconcile archives orphaned task-backed uncertain batches while retaining active task or non-task uncertain batches", async () => {
  const f = fixture();
  const changed: string[] = [];
  const queue = new OfficeDelivery({ ...f.options, changed: (id: string) => changed.push(id) });
  queue.data.batches["delivery-11111111-1111-4111-8111-111111111111"] = {
    id: "delivery-11111111-1111-4111-8111-111111111111",
    recipient: "head",
    state: "uncertain",
    appliedState: "uncertain",
    createdAt: 1,
    members: [{ id: "notice-done", recipient: "head", taskId: "task-done", phaseId: "p1", handoffId: "h1", hash: "h-done" }],
  };
  queue.data.batches["delivery-22222222-2222-4222-8222-222222222222"] = {
    id: "delivery-22222222-2222-4222-8222-222222222222",
    recipient: "head",
    state: "uncertain",
    appliedState: "uncertain",
    createdAt: 2,
    members: [{ id: "notice-live", recipient: "head", taskId: "task-live", phaseId: "p2", handoffId: "h2", hash: "h-live" }],
  };
  f.sources.push({ id: "notice-live", recipient: "head", taskId: "task-live", phaseId: "p2", handoffId: "h2", hash: "h-live", state: "uncertain" });
  queue.save();
  changed.length = 0;

  await queue.reconcile("head");

  expect(queue.data.batches["delivery-11111111-1111-4111-8111-111111111111"]).toBeUndefined();
  expect(queue.archive.get("batch", "delivery-11111111-1111-4111-8111-111111111111")).toMatchObject({
    id: "delivery-11111111-1111-4111-8111-111111111111",
    state: "dismissed",
    appliedState: "dismissed",
  });
  expect(queue.data.batches["delivery-22222222-2222-4222-8222-222222222222"]).toBeDefined();
  expect(changed).toContain("head");
});

it("retireUncertainBatches dismisses uncertain batches and linked non-task messages without touching sending or pending", () => {
  const f = fixture();
  const changed: string[] = [];
  const queue = new OfficeDelivery({ ...f.options, changed: (id: string) => changed.push(id) });
  queue.data.messages["msg-uncertain"] = { id: "msg-uncertain", recipient: "head", sender: { source: "agent", id: "worker" }, state: "uncertain", hash: "hu", batchId: "delivery-33333333-3333-4333-8333-333333333333", createdAt: 1 };
  queue.data.messages["msg-pending"] = { id: "msg-pending", recipient: "head", sender: { source: "agent", id: "worker" }, state: "pending", hash: "hp", createdAt: 2 };
  queue.data.messages["msg-sending"] = { id: "msg-sending", recipient: "head", sender: { source: "agent", id: "worker" }, state: "sending", hash: "hs", batchId: "delivery-44444444-4444-4444-8444-444444444444", createdAt: 3 };
  queue.data.batches["delivery-33333333-3333-4333-8333-333333333333"] = {
    id: "delivery-33333333-3333-4333-8333-333333333333",
    recipient: "head",
    state: "uncertain",
    appliedState: "uncertain",
    createdAt: 1,
    members: [{ id: "msg-uncertain", recipient: "head", hash: "hu" }],
  };
  queue.data.batches["delivery-44444444-4444-4444-8444-444444444444"] = {
    id: "delivery-44444444-4444-4444-8444-444444444444",
    recipient: "head",
    state: "sending",
    appliedState: "sending",
    createdAt: 3,
    members: [{ id: "msg-sending", recipient: "head", hash: "hs" }],
  };
  queue.data.batches["delivery-55555555-5555-4555-8555-555555555555"] = {
    id: "delivery-55555555-5555-4555-8555-555555555555",
    recipient: "other",
    state: "uncertain",
    appliedState: "uncertain",
    createdAt: 4,
    members: [{ id: "other-task", recipient: "other", taskId: "t-other", hash: "ho" }],
  };
  queue.save();
  changed.length = 0;

  const res = queue.retireUncertainBatches("head");
  expect(res).toEqual({ retiredBatchIds: ["delivery-33333333-3333-4333-8333-333333333333"] });
  expect(queue.data.batches["delivery-33333333-3333-4333-8333-333333333333"]).toBeUndefined();
  expect(queue.data.messages["msg-uncertain"]).toBeUndefined();
  expect(queue.archive.get("batch", "delivery-33333333-3333-4333-8333-333333333333")).toMatchObject({ state: "dismissed", appliedState: "dismissed" });
  expect(queue.archive.get("message", "msg-uncertain")).toMatchObject({ state: "dismissed" });
  // Pending, sending, and other recipients remain untouched.
  expect(queue.data.messages["msg-pending"]).toMatchObject({ state: "pending" });
  expect(queue.data.messages["msg-sending"]).toMatchObject({ state: "sending" });
  expect(queue.data.batches["delivery-44444444-4444-4444-8444-444444444444"]).toMatchObject({ state: "sending" });
  expect(queue.data.batches["delivery-55555555-5555-4555-8555-555555555555"]).toMatchObject({ state: "uncertain" });
  expect(changed).toEqual(["head"]);
});

it("prunes orphaned waits on startup and save while preserving waits for live non-sent messages and sources", () => {
  const f = fixture();
  f.sources.push(
    { id: "src-pending", recipient: "head", taskId: "t1", phaseId: "p1", handoffId: "h1", state: "pending", hash: "h-p" },
    { id: "src-sent", recipient: "head", taskId: "t2", phaseId: "p2", handoffId: "h2", state: "sent", hash: "h-s" },
  );
  writeFileSync(path.join(f.directory, "delivery-inbox.json"), JSON.stringify({
    version: 1,
    messages: {
      "msg-uncertain": { id: "msg-uncertain", recipient: "head", sender: { source: "agent", id: "worker" }, state: "uncertain", hash: "hu", createdAt: 1 },
      "msg-sent": { id: "msg-sent", recipient: "head", sender: { source: "agent", id: "worker" }, state: "sent", hash: "hs", createdAt: 2 },
    },
    batches: {},
    waits: [
      { recipient: "head", sourceUID: "msg-uncertain", gate: "explicit-hold", reasons: ["refresh-or-stop"], time: 100 },
      { recipient: "head", sourceUID: "src-pending", gate: "explicit-hold", reasons: ["refresh-or-stop"], time: 200 },
      { recipient: "head", sourceUID: "msg-sent", gate: "readiness", reasons: ["active-turn"], time: 300 },
      { recipient: "head", sourceUID: "src-sent", gate: "readiness", reasons: ["active-turn"], time: 400 },
      { recipient: "head", sourceUID: "missing-recalled", gate: "readiness", reasons: ["active-turn"], time: 500 },
      { recipient: "other", sourceUID: "msg-uncertain", gate: "readiness", reasons: ["active-turn"], time: 600 },
    ],
  }));

  const restored = new OfficeDelivery(f.options);
  expect(restored.data.waits.map((w: { sourceUID: string }) => w.sourceUID)).toEqual(["msg-uncertain", "src-pending"]);
  const persisted = JSON.parse(readFileSync(path.join(f.directory, "delivery-inbox.json"), "utf8"));
  expect(persisted.waits.map((w: { sourceUID: string }) => w.sourceUID)).toEqual(["msg-uncertain", "src-pending"]);

  // Completing/removing a source prunes its wait on the next save().
  f.sources.splice(0, 1);
  restored.save();
  expect(restored.data.waits.map((w: { sourceUID: string }) => w.sourceUID)).toEqual(["msg-uncertain"]);
  expect(restored.summary("head").waits).toEqual([
    { sourceUID: "msg-uncertain", gate: "explicit-hold", reasons: ["refresh-or-stop"] },
  ]);

  // Safely tolerates a throwing sources() without wiping live waits.
  restored.sources = () => { throw new Error("sources unavailable"); };
  restored.pruneOrphanedWaits();
  expect(restored.data.waits).toHaveLength(1);
});

it("filters summary(recipient) waits to active pending/sending/uncertain rows, caps to 5 most recent, and omits recipient", () => {
  const f = fixture();
  for (let i = 1; i <= 7; i++) {
    const state = i <= 5 ? "pending" : i === 6 ? "sending" : "uncertain";
    f.queue.data.messages[`m-${i}`] = { id: `m-${i}`, recipient: "head", sender: { source: "agent", id: "worker" }, state, hash: `h-${i}`, createdAt: i };
  }
  f.queue.data.messages["m-queued"] = { id: "m-queued", recipient: "head", sender: { source: "agent", id: "worker" }, state: "queued", hash: "h-q", createdAt: 8 };
  f.queue.data.waits = [
    ...Array.from({ length: 7 }, (_, idx) => ({
      recipient: "head",
      sourceUID: `m-${idx + 1}`,
      gate: "explicit-hold",
      reasons: ["refresh-or-stop"],
      time: 1000 + idx + 1,
    })),
    { recipient: "head", sourceUID: "m-queued", gate: "readiness", reasons: ["active-turn"], time: 2000 },
    { recipient: "head", sourceUID: "orphan-uid", gate: "readiness", reasons: ["active-turn"], time: 3000 },
    { recipient: "other", sourceUID: "m-1", gate: "readiness", reasons: ["active-turn"], time: 4000 },
  ];
  f.queue.lastError = "temporary error";

  const summary = f.queue.summary("head");
  expect(summary).toEqual({
    pending: 5,
    queued: 1,
    uncertain: 2,
    statusTool: "office_tasks.delivery_status",
    error: "temporary error",
    waits: [
      { sourceUID: "m-3", gate: "explicit-hold", reasons: ["refresh-or-stop"] },
      { sourceUID: "m-4", gate: "explicit-hold", reasons: ["refresh-or-stop"] },
      { sourceUID: "m-5", gate: "explicit-hold", reasons: ["refresh-or-stop"] },
      { sourceUID: "m-6", gate: "explicit-hold", reasons: ["refresh-or-stop"] },
      { sourceUID: "m-7", gate: "explicit-hold", reasons: ["refresh-or-stop"] },
    ],
  });
  for (const wait of summary.waits) {
    expect(wait).not.toHaveProperty("recipient");
    expect(wait).not.toHaveProperty("time");
  }
  // Idle recipient with no activity omits statusTool and empty waits.
  f.queue.lastError = null;
  expect(f.queue.summary("idle-agent")).toEqual({ pending: 0, queued: 0, uncertain: 0 });
});
