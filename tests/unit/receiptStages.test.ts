// @vitest-environment node
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { deliveryLabel, handoffLabel } from "@/lib/office/receiptLabels";
import { ZH_CN } from "@/lib/i18n/messages";

const { modelResult } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");

it.each([
  ["pending", "saved", "Saved · Not dispatched"],
  ["sending", "sending", "Waiting for receipt…"],
  ["queued", "queued", "Queued · Waiting to start"],
  ["sent", "turn_linked", "Processing started · Turn linked"],
  ["accepted", "turn_linked", "Processing started · Turn linked"],
  ["uncertain", "uncertain", "Model receipt not confirmed · Do not resend"],
  ["dismissed", "dismissed", "Dismissed · Delivery unconfirmed"],
  ["other", "unknown", "Turn status unknown"],
])("distinguishes %s receipts in both languages and MCP", (state, stage, label) => {
  const result = ["sent", "accepted"].includes(state) ? { turnId: "turn" } : { queueId: "queue" };
  const receipt = { status: state, result };
  const raw = { deliveries: [receipt], batches: [receipt] };
  const output = modelResult("delivery_status", {}, raw);
  expect(output.deliveries).toEqual([{ ...receipt, stage }]);
  expect(output.batches).toEqual(output.deliveries);
  expect(receipt).not.toHaveProperty("stage");
  expect(deliveryLabel({ state, result })).toBe(label);
  expect(ZH_CN[label]).toBeTruthy();
  expect(ZH_CN[label]).not.toContain("验收");
});

it.each([
  ["working", "executing", "Work in progress", "执行中"],
  ["review", "submitted", "Submitted · Awaiting manager review", "已提交 · 待上级验收"],
  ["accepted", "manager_accepted", "Accepted by manager", "上级已验收"],
])("separates %s from the associated notification", (state, stage, label, zh) => {
  const delivery = { requestId: "r", state: "sent" };
  const entry = { id: "h", workerId: "w", state, delivery };
  const todo = { delegations: [entry], execution: { agentId: "w", turnId: "t" },
    activity: { requestId: "r", handoffId: "h", turnId: "t" } };
  expect(handoffLabel(entry, todo)).toBe(label);
  expect(ZH_CN[label]).toBe(zh);
  expect(deliveryLabel(delivery, entry, todo)).toBe("Processing started · Turn linked");
  expect(modelResult("todo_get", { includeHistory: true }, { todo }).todo.delegations)
    .toEqual([{ ...entry, stage, delivery: { ...delivery, stage: "turn_linked" } }]);
  todo.activity.requestId = "other";
  expect(deliveryLabel(delivery, entry, todo)).toBe("Turn status unknown");
  if (state === "working") {
    expect(handoffLabel(entry, { ...todo, execution: null })).toBe("Work assigned");
    expect(modelResult("todo_get", { brief: true }, { todo }).todo.delegations[0])
      .toMatchObject({ stage, delivery: { ...delivery, stage: "unknown" } });
  }
});
