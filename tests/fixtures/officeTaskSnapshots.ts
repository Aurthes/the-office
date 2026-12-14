import { createRequire } from "node:module";
import { expect } from "vitest";
const { OfficeTodos } = createRequire(import.meta.url)("../../server/office-todos");

// Exercise the fallback after a newer task completes, including an unrelated
// delivery arriving while the backend still owns the paused activity.
export function officeTaskSnapshots(root: string, actorId: string) {
  const todos = new OfficeTodos(root, {
    projects: () => [{ id: "p", name: "Office" }],
    agents: () => [actorId, "manager"].map(id => ({ id, name: id, projectId: "p" })),
  });
  const create = (title: string, owner = actorId) => todos.create({
    title, requestId: title, actorId: owner, executionMode: "phases",
    phases: [{ title: "Work" }], startFirst: owner === actorId,
  }).todo;
  const change = (id: string, action: string, extra = {}) => {
    const row = todos.raw(id);
    todos.change({ id, revision: row.revision, phaseId: row.phases[0].id, actorId, ...extra }, action);
  };
  const capture = () => ({ ...todos.context(actorId, { includePause: true }),
    communication: { pending: 0, queued: 0, uncertain: 0 } });
  const old = create("T316");
  change(old.id, "pause");
  const fresh = capture();
  const current = create("T890");
  const active = capture();
  change(current.id, "complete");
  const idle = capture();
  expect(idle).toMatchObject({ todoId: old.id, phaseStatus: "paused" });
  const incoming = create("Incoming", "manager");
  change(incoming.id, "delegate", { actorId: "manager", assigneeId: actorId, instructions: "Take this" });
  const handoff = capture();
  return { snapshots: [fresh, active, idle, idle, handoff], incomingId: incoming.id };
}
