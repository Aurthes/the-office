import { deliveryStage, handoffStage } from "./receiptStages";

export function deliveryLabel(receipt: { state: string; result?: { turnId?: string } }, entry?: object, todo?: object) {
  return {
    saved: "Saved · Not dispatched",
    sending: "Waiting for receipt…",
    queued: "Queued · Waiting to start",
    turn_linked: "Processing started · Turn linked",
    uncertain: "Model receipt not confirmed · Do not resend",
    dismissed: "Dismissed · Delivery unconfirmed",
    unknown: "Turn status unknown",
  }[deliveryStage(receipt, entry, todo)];
}

export function handoffLabel(entry: { state: string }, todo: object) {
  return {
    assigned: "Work assigned",
    executing: "Work in progress",
    submitted: "Submitted · Awaiting manager review",
    manager_accepted: "Accepted by manager",
    recalled: "Recalled by manager",
    unknown: "Delegation status unknown",
  }[handoffStage(entry, todo)];
}
