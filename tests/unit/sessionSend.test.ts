import { expect, it, vi } from "vitest";
import { sendSessionMessage } from "@/features/office/components/sessionSend";
import { GatewayResponseError } from "@/lib/gateway/errors";
it.each(["started", "steered"] as const)("shares exact echo identity and retains all original normal-send parameters: %s", async status => {
  const call = vi.fn(async () => ({ status, turnId: "native-turn" })), states = vi.fn(), sync = vi.fn();
  const params = { requestId: "fixed-request", message: "Frozen text", attachments: ["fixture-ref"], references: [{ threadId: "ref" }], purpose: "preserve-future-purpose" };
  await expect(sendSessionMessage({ call }, "thread", params, { onSendState: states, onHistorySync: sync, attachmentNames: ["file"], historyEpoch: "epoch" })).resolves.toEqual({ status, turnId: "native-turn" });
  expect(call).toHaveBeenCalledExactlyOnceWith("session.send", { threadId: "thread", ...params });
  expect(states.mock.calls.map(([, item]) => [item.id, item.clientId, item.delivery])).toEqual([["local-send:fixed-request", "fixed-request", "sending"], ["local-send:fixed-request", "fixed-request", "accepted"]]);
  expect(sync).toHaveBeenCalledOnce(); expect(params.message).toBe("Frozen text"); expect(params.attachments).toEqual(["fixture-ref"]);
});
const refusal = "This conversation is still finishing on its previous backend. Nothing was sent; keep your draft.";
it.each([
  [new GatewayResponseError({ code: "SESSION_SEND_NOT_DISPATCHED", message: refusal }), "failed"],
  [new GatewayResponseError({ code: "UNAVAILABLE", message: refusal }), "unknown"],
  [Object.assign(Error("Validation rejected"), { code: "INVALID_PARAMS" }), "failed"],
  [Error("Disconnected"), "unknown"],
])("classifies only explicit refusals as failed and never retries", async (cause, delivery) => {
  const call = vi.fn(async () => { throw cause; }), states = vi.fn(), sync = vi.fn();
  await expect(sendSessionMessage({ call }, "thread", { requestId: "id", message: "Text" }, { onSendState: states, onHistorySync: sync })).rejects.toMatchObject({ delivery });
  expect(call).toHaveBeenCalledOnce(); expect(states.mock.calls.at(-1)?.[1].delivery).toBe(delivery); expect(sync).toHaveBeenCalledTimes(delivery === "unknown" ? 1 : 0);
});
it.each([{ status: "busy" }, { status: "steered" }, { status: "cancelled", turnId: "t" }, null])("never accepts an unconfirmed native result %j", async result => {
  const states = vi.fn(); await expect(sendSessionMessage({ call: vi.fn(async () => result) }, "t", { requestId: "id", message: "Text" }, { onSendState: states })).rejects.toMatchObject({ delivery: "unknown" });
  expect(states.mock.calls.at(-1)?.[1].delivery).toBe("unknown");
});

it("returns a healthy queued receipt without claiming native acceptance or suggesting retry", async () => {
  const states = vi.fn(), call = vi.fn(async () => ({ status: "queued", journalId: "held", operationId: "refresh" }));
  await expect(sendSessionMessage({ call }, "employee", { requestId: "held", message: "fragment" }, { onSendState: states })).resolves.toMatchObject({ status: "queued" });
  expect(states.mock.calls.at(-1)?.[1]).toMatchObject({ delivery: "queued", clientId: "held" }); expect(call).toHaveBeenCalledOnce();
});

it("accepts queued receipts with journalId or native queueId and rejects unconfirmed queued receipts", async () => {
  const withQueueId = vi.fn(), callWithQueueId = vi.fn(async () => ({ status: "queued", queueId: "native-q1" }));
  await expect(sendSessionMessage({ call: callWithQueueId }, "employee", { requestId: "req-q1", message: "later" }, { onSendState: withQueueId })).resolves.toEqual({ status: "queued", queueId: "native-q1" });
  expect(withQueueId.mock.calls.at(-1)?.[1]).toMatchObject({ delivery: "queued", clientId: "req-q1" });

  for (const invalid of [{ status: "queued" }, { status: "queued", journalId: "other-id" }]) {
    const states = vi.fn();
    await expect(sendSessionMessage({ call: vi.fn(async () => invalid) }, "employee", { requestId: "req-bad", message: "later" }, { onSendState: states })).rejects.toMatchObject({ delivery: "unknown" });
    expect(states.mock.calls.at(-1)?.[1]).toMatchObject({ delivery: "unknown", clientId: "req-bad" });
  }
});

it("does not replay a durable receipt whose native acknowledgement was lost", async () => {
  const saved = { status: "saved", journalId: "held", error: "Input is saved, but native delivery is unconfirmed." };
  const call = vi.fn(async () => saved), states = vi.fn(), sync = vi.fn();
  await expect(sendSessionMessage({ call }, "employee", { requestId: "held", message: "Draft" },
    { onSendState: states, onHistorySync: sync })).resolves.toEqual(saved);
  expect(states.mock.calls.at(-1)?.[1]).toMatchObject({ delivery: "unknown", clientId: "held" });
  expect(call).toHaveBeenCalledOnce();
  expect(sync).toHaveBeenCalledOnce();
});
