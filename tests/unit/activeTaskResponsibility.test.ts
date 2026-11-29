// @vitest-environment node
import { expect, it } from "vitest";
import { activeTasksByAgent, currentTasksByAgent } from "@/lib/office/current-task-responsibility";
import type { DirectoryTaskSummary } from "@/features/office/operations/agentDirectory";
const scope = (status: string, handoff?: string): DirectoryTaskSummary => ({ id: "t", title: "Goal", code: "T1", executionMode: "phases", status: "running", archived: false, ownerId: "owner", assigneeId: null,
  phases: [{ id: "p", title: "Scope", status, assigneeId: "worker", lastStartedAt: 1, completedAt: status === "done" ? 2 : null }],
  delegations: handoff ? [{ phaseId: "p", managerId: "manager", workerId: "worker", state: handoff }] : [] });
it.each([
  ["running", undefined, true], ["review", "review", true], ["queued", "working", true],
  ["queued", undefined, false], ["queued", "accepted", false], ["queued", "recalled", false],
  ["paused", "working", false], ["paused", "review", false], ["done", "working", false],
  ["unknown", "working", false], ["waiting", "working", false],
] as const)("projects %s with %s handoff as active=%s without altering full responsibility", (status, handoff, active) => {
  const task = scope(status, handoff), before = JSON.stringify(task), retained = currentTasksByAgent([task]);
  const result = activeTasksByAgent([task]);
  expect(result.has("worker")).toBe(active);
  if (active) expect(result.get("worker")?.[0].phases?.[0]).toMatchObject({ id: "p", status });
  expect(currentTasksByAgent([task])).toEqual(retained); expect(JSON.stringify(task)).toBe(before);
  expect(activeTasksByAgent([{ ...task, archived: true }]).size).toBe(0);
  expect(activeTasksByAgent([{ ...task, status: "done", completedAt: 3 }]).size).toBe(0);
});
it("keeps nested upstream waiting and reviewer/submitter roles with original phase identities", () => {
  const task = scope("review", "review"); task.delegations!.unshift({ phaseId: "p", managerId: "owner", workerId: "manager", state: "working" });
  const result = activeTasksByAgent([task]);
  expect([...result.keys()].sort()).toEqual(["manager", "owner", "worker"]);
  expect(result.get("manager")?.[0].phases?.[0]).toMatchObject({ id: "p", status: "review", roles: ["Reviewer"] });
  expect(result.get("worker")?.[0].phases?.[0].roles).toEqual(["Assignee"]);
  const paused = { ...task, phases: task.phases!.map(p => ({ ...p, status: "paused" })) };
  expect(activeTasksByAgent([paused]).size).toBe(0); expect(currentTasksByAgent([paused]).size).toBe(3);
  expect(activeTasksByAgent([{ ...paused, phases: task.phases }])).toEqual(result);
});
it("keeps legacy waiting and review as their recorded workflow status, not fabricated running", () => {
  const base: DirectoryTaskSummary = { id: "legacy", title: "Goal", status: "queued", archived: false, ownerId: "manager", assigneeId: "worker", delegations: [{ managerId: "manager", workerId: "worker", state: "working" }] };
  expect(activeTasksByAgent([base]).get("worker")?.[0]).toMatchObject({ status: "queued", roles: ["Assignee"] });
  expect(activeTasksByAgent([{ ...base, status: "running", delegations: [{ managerId: "manager", workerId: "worker", state: "review" }] }]).get("manager")?.[0].status).toBe("review");
  for (const status of ["paused", "done", "unknown"]) expect(activeTasksByAgent([{ ...base, status }]).size).toBe(0);
  expect(activeTasksByAgent([{ ...base, delegations: [] }]).size).toBe(0);
});
