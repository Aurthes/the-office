// @vitest-environment node
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { currentTasksByAgent, type DirectoryTaskSummary } from "@/features/office/operations/agentDirectory";
const { taskWorkReasons } = createRequire(import.meta.url)("../../server/codex-session-refresh-facts");
const base: DirectoryTaskSummary = { id: "goal", code: "T251", title: "One goal", executionMode: "phases", archived: false, status: "paused", ownerId: "head", assigneeId: null };
it.each([
  { name: "pure reserved QA", phases: [{ id: "qa", title: "Reserved", status: "queued", assigneeId: "qa", acceptanceManagerId: "reviewer", elapsedMs: 0, startedAt: null, completedAt: null }], ids: [] },
  { name: "unstarted pause", phases: [{ id: "qa", title: "Unstarted", status: "paused", assigneeId: "qa" }], ids: [] },
  { name: "begun pause", phases: [{ id: "qa", title: "Paused work", status: "paused", assigneeId: "qa", lastStartedAt: 1 }], ids: ["head", "qa"] },
  { name: "execution", phases: [{ id: "qa", title: "Work", status: "running", assigneeId: "qa" }], ids: ["head", "qa"] },
  { name: "actual pre-start handoff", phases: [{ id: "qa", title: "Committed work", status: "queued", assigneeId: "qa" }], delegations: [{ phaseId: "qa", managerId: "manager", workerId: "qa", state: "working" }], ids: ["head", "manager", "qa"] },
  { name: "pending review", phases: [{ id: "qa", title: "Review", status: "review", assigneeId: "qa" }], delegations: [{ phaseId: "qa", managerId: "reviewer", workerId: "qa", state: "review" }], ids: ["head", "reviewer", "qa"] },
  { name: "upstream waiting on worker", phases: [{ id: "qa", title: "Delegated", status: "running", assigneeId: "qa" }], delegations: [{phaseId: "qa", managerId: "head", workerId: "manager", state: "working"}, { phaseId: "qa", managerId: "manager", workerId: "qa", state: "working" }], ids: ["head", "manager", "qa"] },
  { name: "closed handoff reservation", phases: [{ id: "qa", title: "Reserved", status: "queued", assigneeId: "qa" }], delegations: [{ phaseId: "qa", managerId: "reviewer", workerId: "qa", state: "accepted" }], ids: [] },
])("sidebar and backend agree on $name from the same record", ({ phases, delegations, ids }) => {
  const task = { ...base, phases, delegations }, before = JSON.stringify(task);
  const index = currentTasksByAgent([task]);
  expect([...index.keys()].sort()).toEqual([...ids].sort());
  for (const id of ["head", "manager", "qa", "reviewer", "other"]) {
    const reasons = taskWorkReasons({ rows: new Map([[task.id, task]]) }, id);
    expect(reasons.length > 0).toBe(index.has(id));
    expect(taskWorkReasons({ rows: new Map([[task.id, task]]) }, id, null, null, task.id)).toEqual([]);
  }
  expect(JSON.stringify(task)).toBe(before);
  expect(currentTasksByAgent([{...task, archived: true}]).size).toBe(0);
  expect(taskWorkReasons({rows: new Map([[task.id,{...task,archived:true}]])}, "qa")).toEqual([]);
});
