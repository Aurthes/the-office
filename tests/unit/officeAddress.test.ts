// @vitest-environment node
import { createRequire } from "node:module";
import { expect, it } from "vitest";
const { checkAddress } = createRequire(import.meta.url)("../../server/office-address");

it("diagnoses Office IDs without changing routing or persisted state", () => {
  const sessions = [{ id: "lead" }, { id: "peer", codexThreadId: "native" }, { id: "old", archived: true }];
  const store = { data: { sessions }, get(id: string) {
    const row = sessions.find(s => s.id === id && !s.archived);
    if (!row) throw Error("Office session is missing or archived");
    return row;
  }};
  const task = { id: "task", code: "T42", phases: [{ id: "phase", assigneeId: "peer" }],
    delegations: [{ id: "handoff", phaseId: "phase", managerId: "lead", workerId: "peer", state: "working" }] };
  const todos = { rows: new Map([[task.id, task]]) };
  const runtime = { records: new Map() };
  const before = structuredClone({ sessions, task });
  const check = (threadId: string, actorId = "lead") => checkAddress(store, todos, runtime, { actorId, threadId });
  for (const [id, code, label] of [
    ["task", "IS_TASK", "task ID"], ["T42", "IS_TASK", "task number"],
    ["phase", "IS_PHASE", "phase ID"], ["handoff", "IS_HANDOFF", "handoff ID"],
    ["native", "IS_NATIVE", "native session ID"], ["old", "ARCHIVED", "archived Office session"],
    ["absent", "UNKNOWN", "unknown ID"],
  ]) {
    expect(() => check(id)).toThrow(expect.objectContaining({ code: "OFFICE_ADDRESS_" + code,
      message: expect.stringContaining("threadId: " + label) }));
    if (code.startsWith("IS_")) expect(() => check(id)).toThrow("candidate threadId=peer");
  }
  expect(() => check("peer", "bad")).toThrow(/missing or archived.*OFFICE_ADDRESS_INVALID_ACTOR.*agentId/);
  expect(() => check("peer")).not.toThrow();
  expect({ sessions, task }).toEqual(before);
  task.delegations.push({ ...task.delegations[0], id: "other", workerId: "another" });
  expect(() => check("task")).toThrow(expect.objectContaining({ message: expect.not.stringContaining("candidate") }));
});
