// @vitest-environment node
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
const { OfficeTodos } = createRequire(import.meta.url)("../../server/office-todos.js");
const directories: string[] = [];
afterEach(() => directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true })));
function fixture() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "office-todos-")); directories.push(directory);
  let now = 1000;
  const projects = [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }], agents = [{ id: "alice", name: "Alice", projectId: "alpha" }, { id: "bob", name: "Bob", projectId: "beta" }];
  const deps = { projects: () => projects, agents: () => agents, now: () => now, changed: vi.fn() };
  const todos = new OfficeTodos(directory, deps);
  const create = (extra = {}) => todos.create({ requestId: crypto.randomUUID(), title: "Ship a task", departmentId: "alpha", assigneeId: "alice", phases: [{ title: "Plan" }, { title: "Build" }, { title: "Verify" }], ...extra }).todo;
  const change = (id: string, action: string, extra = {}) => todos.change({ id, revision: todos.raw(id).revision, ...extra }, action).todo;
  return { directory, todos, deps, create, change, projects, agents, advance: (ms: number) => { now += ms; } };
}
describe("incremental phase append", () => {
  it("appends phase 21 preserving two running phases, execution, handoff and persisted history", () => {
    const f = fixture(), task = f.create({ executionMode: "phases", ownerId: "alice", phases: Array.from({ length: 20 }, (_, i) => ({ title: `Phase ${i}`, assigneeId: i === 1 ? "bob" : "alice" })) });
    f.change(task.id, "start", { phaseId: task.phases[0].id, actorId: "alice" });
    f.change(task.id, "delegate", { phaseId: task.phases[1].id, actorId: "alice", assigneeId: "bob", instructions: "Independent work", requestId: "handoff" });
    f.change(task.id, "start", { phaseId: task.phases[1].id, actorId: "bob" });
    f.todos.activeTurn = (id: string) => id === "bob" ? "busy-turn" : null;
    const activity = f.todos.raw(task.id).phases[1].activity;
    f.todos.recordTurn({ agentId: "bob", taskId: task.id, phaseId: task.phases[1].id, activityId: activity.requestId, activityRole: activity.role, handoffId: activity.handoffId, turnId: "busy-turn" });
    const execution = f.todos.get({ id: task.id }).todo.phases[1].execution;
    expect(execution).toMatchObject({ agentId: "bob", turnId: "busy-turn" });
    f.advance(350);
    const before = structuredClone(f.todos.raw(task.id)), revision = before.revision;
    f.change(task.id, "edit", { actorId: "alice", appendPhases: [{ title: "Producer", assigneeId: "bob", acceptanceManagerId: "alice" }] });
    const after = f.todos.raw(task.id);
    expect(after.phases).toHaveLength(21);
    expect(after.phases.slice(0, 20)).toEqual(before.phases);
    expect(after.delegations).toEqual(before.delegations);
    expect(f.todos.get({ id: task.id }).todo.phases[1].execution).toEqual(execution);
    expect(after.phases[20]).toMatchObject({ title: "Producer", assigneeId: "bob", acceptanceManagerId: "alice", status: "queued", elapsedMs: 0, startedAt: null, completedAt: null });
    expect(JSON.parse(readFileSync(path.join(f.directory, "todos", task.id + ".json"), "utf8"))).toEqual(JSON.parse(JSON.stringify(after)));
    const saved = readFileSync(path.join(f.directory, "todos", task.id + ".json"), "utf8");
    expect(() => f.todos.change({ id: task.id, revision, actorId: "alice", appendPhases: [{ title: "Stale" }] }, "edit")).toThrow(/changed/);
    expect(readFileSync(path.join(f.directory, "todos", task.id + ".json"), "utf8")).toBe(saved);
    f.change(task.id, "edit", { actorId: "bob", phasePatch: { id: task.phases[1].id, notes: "Still working" } });
    f.change(task.id, "edit", { actorId: "alice", phases: f.todos.raw(task.id).phases.map((p: { id: string; title: string }) => ({ id: p.id, title: p.title })) });
    expect(new OfficeTodos(f.directory, f.deps).raw(task.id).phases).toHaveLength(21);
    expect(f.todos.raw(task.id).phases.slice(0, 2).map((p: { startedAt: number }) => p.startedAt)).toEqual(before.phases.slice(0, 2).map((p: { startedAt: number }) => p.startedAt));
  });
  it("keeps sequential timing on append and reopens completed tasks through the normal edit contract", () => {
    const f = fixture(), task = f.create();
    f.change(task.id, "start"); f.advance(100);
    const before = structuredClone(f.todos.raw(task.id).phases);
    f.change(task.id, "edit", { appendPhases: [{ title: "Extra" }] });
    expect(f.todos.raw(task.id).phases.slice(0, 3)).toEqual(before);
    for (const p of f.todos.raw(task.id).phases) f.change(task.id, "complete", { phaseId: p.id });
    expect(f.todos.raw(task.id).archived).toBe(true);
    f.change(task.id, "edit", { appendPhases: [{ title: "Follow-up" }] });
    expect(f.todos.raw(task.id)).toMatchObject({ status: "queued", archived: false, completedAt: null });
  });
  it("uses normal actor validation and bounds only the append request", () => {
    const f = fixture(), task = f.create();
    for (const appendPhases of [[], Array.from({ length: 21 }, () => ({ title: "Extra" })), [{ id: task.phases[0].id, title: "Old" }]]) {
      expect(() => f.change(task.id, "edit", { appendPhases })).toThrow();
    }
    expect(() => f.change(task.id, "edit", { actorId: "missing", appendPhases: [{ title: "Extra" }] })).toThrow();
    expect(f.todos.raw(task.id).phases).toHaveLength(3);
  });
});
describe("stable company task codes", () => {
  it("keeps codes across duplicate requests, renames, completion, follow-up and restart without recycling", () => {
    const f = fixture();
    const request = { requestId: "stable-request", title: "Same name" };
    const a = f.create(request), b = f.create({ title: "Same name" });
    expect([a.code, b.code]).toEqual(["T1", "T2"]);
    expect(f.create(request)).toMatchObject({ id: a.id, code: a.code });
    f.change(a.code, "edit", { title: "Renamed" });
    for (const phase of a.phases) f.change(a.code, "complete", { phaseId: phase.id });
    expect(f.todos.get({ id: a.code }).todo).toMatchObject({ id: a.id, code: "T1", archived: true });
    expect(f.create().code).toBe("T3");
    f.change(a.code, "edit", { phases: [...f.todos.raw(a.code).phases, { title: "Follow-up" }] });
    const restored = new OfficeTodos(f.directory, f.deps);
    expect(restored.get({ id: " t1 " }).todo).toMatchObject({ id: a.id, title: "Renamed", code: "T1", archived: false });
    expect(restored.create({ requestId: "after-restart", title: "Next", phases: [{ title: "Verify" }] }).todo.code).toBe("T4");
  });
  it("backfills legacy tasks deterministically above all saved codes without changing their business state", () => {
    const f = fixture(), a = f.create(), b = f.create(), c = f.create();
    const originals = new Map<string, Record<string, unknown>>();
    for (const [index, task] of [a, b, c].entries()) {
      const file = path.join(f.directory, "todos", task.id + ".json"), row = JSON.parse(readFileSync(file, "utf8"));
      if (task.id === b.id) row.code = "T37"; else delete row.code;
      row.createdAt = 100 + index; writeFileSync(file, JSON.stringify(row)); originals.set(task.id, row);
    }
    const restored = new OfficeTodos(f.directory, f.deps);
    expect([a, b, c].map(task => restored.raw(task.id).code)).toEqual(["T38", "T37", "T39"]);
    for (const task of [a, b, c]) {
      const saved = JSON.parse(readFileSync(path.join(f.directory, "todos", task.id + ".json"), "utf8"));
      expect(saved).toEqual({ ...originals.get(task.id), code: restored.raw(task.id).code });
    }
    const bytes = [a, b, c].map(task => readFileSync(path.join(f.directory, "todos", task.id + ".json"), "utf8"));
    const again = new OfficeTodos(f.directory, f.deps);
    expect([a, b, c].map(task => readFileSync(path.join(f.directory, "todos", task.id + ".json"), "utf8"))).toEqual(bytes);
    expect(again.create({ requestId: "new", title: "Next", phases: [{ title: "Plan" }] }).todo.code).toBe("T40");
  });
  it("resolves code lookups through existing mutations and actor checks, retaining canonical bindings", () => {
    const f = fixture(), task = f.create();
    f.todos.startForAgent("alice", task.code);
    const revision = f.todos.raw(task.id).revision;
    f.todos.startForAgent("alice", task.code);
    expect(f.todos.bindings.get("alice")).toBe(task.id);
    expect(f.todos.raw(task.code).revision).toBe(revision);
    f.change(task.code, "delegate", { actorId: "alice", assigneeId: "bob", instructions: "Implement", acceptanceCriteria: "Verify" });
    expect(f.change(task.code, "edit", { actorId: "alice", title: "Updated by manager" }).title).toBe("Updated by manager");
    expect(f.change(task.code, "edit", { actorId: "bob", title: "Updated by worker" })).toMatchObject({ id: task.id, code: task.code });
    expect(() => f.todos.raw("Updated by worker")).toThrow(/missing/);
    expect(f.todos.list({ query: task.code }).todos[0].id).toBe(task.id);
  });
  it("refuses duplicate persisted codes rather than rebinding an existing reference", () => {
    const f = fixture(), a = f.create(), b = f.create();
    const file = path.join(f.directory, "todos", b.id + ".json"), row = JSON.parse(readFileSync(file, "utf8"));
    row.code = a.code; writeFileSync(file, JSON.stringify(row));
    expect(() => new OfficeTodos(f.directory, f.deps)).toThrow(/duplicate task code/);
    expect(JSON.parse(readFileSync(file, "utf8")).code).toBe(a.code);
  });
});
describe("independent follow-up owners", () => {
  it("defaults agent creations to the actor, preserves explicit null and filters owner separately from execution", () => {
    const f = fixture();
    const row = f.create({ actorId: "alice", assigneeId: "bob" });
    expect(row).toMatchObject({ ownerId: "alice", ownerName: "Alice", assigneeId: "bob" });
    const cleared = f.create({ actorId: "alice", ownerId: null });
    expect(cleared.ownerId).toBeNull();
    expect(f.todos.list({ ownerId: "alice", assigneeId: "bob" }).todos.map((r: { id: string }) => r.id)).toEqual([row.id]);
    expect(f.todos.list({ ownerId: "bob" }).total).toBe(0);
    expect(f.todos.list({ ownerId: null }).todos.map((r: { id: string }) => r.id)).toEqual([cleared.id]);
    expect(() => f.create({ ownerId: "missing" })).toThrow(/owner/);
    expect(f.change(row.id, "edit", { ownerId: "bob" })).toMatchObject({ ownerId: "bob", assigneeId: "bob" });
    expect(f.change(row.id, "edit", { ownerId: null }).ownerId).toBeNull();
  });
  it("keeps ownership through nested handoffs, recall, reassignment, completion and follow-up without granting workflow authority", () => {
    const f = fixture(); f.agents.push({ id: "carol", name: "Carol", projectId: "alpha" });
    const row = f.create({ actorId: "alice" });
    const scope = { instructions: "Implement only", acceptanceCriteria: "Pass checks" };
    const check = () => expect(f.todos.get({ id: row.id }).todo.ownerId).toBe("alice");
    f.change(row.id, "delegate", { actorId: "alice", assigneeId: "bob", ...scope }); check();
    expect(f.change(row.id, "edit", { actorId: "alice", documentation: "Owner can update shared research" }).documentation).toBe("Owner can update shared research");
    f.change(row.id, "delegate", { actorId: "bob", assigneeId: "carol", ...scope }); check();
    f.change(row.id, "submit", { actorId: "carol", report: "Ready" }); check();
    expect(() => f.change(row.id, "review", { actorId: "alice", accept: true, notes: "Not the direct reviewer" })).toThrow(/delegating manager/);
    f.change(row.id, "review", { actorId: "bob", accept: true, notes: "Verified" }); check();
    f.change(row.id, "submit", { actorId: "bob", report: "Verified nested result" }); check();
    f.change(row.id, "review", { actorId: "alice", accept: true, notes: "Verified" }); check();
    f.change(row.id, "edit", { assigneeId: "bob" }); check();
    f.change(row.id, "delegate", { actorId: "bob", assigneeId: "carol", ...scope }); check();
    f.change(row.id, "recall", { actorId: "bob", reason: "Take back" }); check();
    for (const phase of row.phases) f.change(row.id, "complete", { phaseId: phase.id });
    check();
    f.change(row.id, "edit", { phases: [...f.todos.raw(row.id).phases, { title: "Follow-up" }] }); check();
    f.change(row.id, "edit", { ownerId: null });
    expect(f.change(row.id, "delegate", { actorId: "bob", assigneeId: "carol", ...scope }).ownerId).toBeNull();
  });
  it("derives only evidenced legacy owners without read writes and materializes before reassignment loses acceptance evidence", () => {
    const f = fixture();
    const known = f.create(), unknown = f.create(), explicit = f.create({ ownerId: null }), nested = f.create(), conflict = f.create();
    const paths = new Map<string, string>();
    for (const row of [known, unknown, explicit, nested, conflict]) {
      const file = path.join(f.directory, "todos", row.id + ".json"), raw = JSON.parse(readFileSync(file, "utf8"));
      if (row.id !== explicit.id) { delete raw.ownerId; delete raw.ownerName; }
      if (row.id !== unknown.id) raw.acceptanceManagerId = "alice";
      if (row.id === nested.id) { raw.acceptanceManagerId = "bob"; raw.delegations = [{ managerId: "alice", workerId: "bob", state: "working" }, { managerId: "bob", workerId: "other", state: "working" }]; }
      if (row.id === conflict.id) { raw.acceptanceManagerId = "other"; raw.delegations = [{ managerId: "alice", workerId: "bob", state: "accepted" }]; }
      writeFileSync(file, JSON.stringify(raw)); paths.set(row.id, readFileSync(file, "utf8"));
    }
    const restored = new OfficeTodos(f.directory, f.deps);
    expect(restored.get({ id: known.id }).todo.ownerId).toBe("alice");
    expect(restored.get({ id: nested.id }).todo.ownerId).toBe("alice");
    expect(restored.get({ id: unknown.id }).todo).not.toHaveProperty("ownerId");
    expect(restored.get({ id: conflict.id }).todo).not.toHaveProperty("ownerId");
    expect(restored.get({ id: explicit.id }).todo.ownerId).toBeNull();
    for (const [id, content] of paths) expect(readFileSync(path.join(f.directory, "todos", id + ".json"), "utf8")).toBe(content);
    const updated = restored.change({ id: known.id, revision: known.revision, assigneeId: "bob" }, "edit").todo;
    expect(updated).toMatchObject({ ownerId: "alice", assigneeId: "bob", acceptanceManagerId: null });
    expect(updated.phases).toEqual(known.phases); expect(updated.completedAt).toBeNull();
    const persisted = JSON.parse(readFileSync(path.join(f.directory, "todos", known.id + ".json"), "utf8"));
    expect(persisted.ownerId).toBe("alice");
    restored.change({ id: unknown.id, revision: unknown.revision, documentation: "Normal mutation" }, "edit");
    expect(JSON.parse(readFileSync(path.join(f.directory, "todos", unknown.id + ".json"), "utf8")).ownerId).toBeNull();
    restored.change({ id: conflict.id, revision: conflict.revision, assigneeId: "bob" }, "edit");
    const restarted = new OfficeTodos(f.directory, f.deps);
    expect(restarted.get({ id: conflict.id }).todo.ownerId).toBeNull();
    expect(restarted.get({ id: unknown.id }).todo.ownerId).toBeNull();
  });
});
describe("central Office task records", () => {
  it("builds the roster once per list while preserving live and historical display names", () => {
    const f = fixture(); for (let i = 0; i < 25; i++) f.create({ title: `Task ${i}` });
    const agents = vi.spyOn(f.todos, "agents"), projects = vi.spyOn(f.todos, "projects");
    const result = f.todos.list({});
    expect(result.todos).toHaveLength(25); expect(agents).toHaveBeenCalledTimes(1); expect(projects).toHaveBeenCalledTimes(1);
    expect(result.todos.every((row: { assigneeName: string; departmentName: string; assigneeAvailable: boolean }) => row.assigneeName === "Alice" && row.departmentName === "Alpha" && row.assigneeAvailable)).toBe(true);
    f.agents.splice(0, 1); f.projects[0].name = "Renamed";
    const later = f.todos.list({});
    expect(later.todos.every((row: { assigneeName: string; departmentName: string; assigneeAvailable: boolean }) => row.assigneeName === "Alice" && row.departmentName === "Renamed" && !row.assigneeAvailable)).toBe(true);
    expect(agents).toHaveBeenCalledTimes(2);
  });
  it("times phases, advances automatically, pauses and reopens without losing elapsed work", () => {
    const f = fixture(), row = f.create();
    expect(f.todos.get({ id: row.id }).todo.elapsedMs).toBe(0);
    f.change(row.id, "start"); f.advance(12500);
    let current = f.change(row.id, "complete", { phaseId: row.phases[0].id });
    expect(current.phases[0].elapsedMs).toBe(12500); expect(current.phases[1].startedAt).toBe(13500); expect(current.progress).toBe(1);
    f.advance(500); current = f.change(row.id, "pause"); f.advance(999000);
    expect(f.todos.get({ id: row.id }).todo.elapsedMs).toBe(13000);
    f.change(row.id, "start"); f.advance(1500); f.change(row.id, "complete", { phaseId: row.phases[1].id });
    f.advance(2000); current = f.change(row.id, "complete", { phaseId: row.phases[2].id });
    expect(current.status).toBe("done"); expect(current.elapsedMs).toBe(16500); expect(current.progress).toBe(3);
    current = f.change(row.id, "reopen", { phaseId: row.phases[0].id }); expect(current.status).toBe("running");
    f.advance(1000); current = f.change(row.id, "complete", { phaseId: row.phases[0].id }); expect(current.elapsedMs).toBe(17500); expect(current.status).toBe("done");
  });
  it("rejects stale edits, while repeated phase completion cannot advance twice", () => {
    const f = fixture(), row = f.create();
    f.change(row.id, "start");
    expect(() => f.todos.change({ id: row.id, revision: row.revision, title: "Overwrite" }, "edit")).toThrow(/changed/);
    const current = f.change(row.id, "complete", { phaseId: row.phases[0].id });
    expect(f.todos.change({ id: row.id, revision: row.revision, phaseId: row.phases[0].id }, "complete").todo.revision).toBe(current.revision);
  });
  it("keeps phase identity and time when editing and reordering the plan", () => {
    const f = fixture(), row = f.create(); f.change(row.id, "start"); f.advance(1200);
    const current = f.change(row.id, "edit", { documentation: "Evidence", removedPhaseIds: [row.phases[1].id], phases: [{ id: row.phases[0].id, title: "Research" }, { title: "New step" }, { id: row.phases[2].id, title: "Validate" }] });
    expect(current.phases[0].elapsedMs).toBe(1200); expect(current.phases[1].id).not.toBe(row.phases[1].id); expect(current.events.at(-2).message).toContain("Removed phase: Build");
    expect(current.documentation).toBe("Evidence"); expect(current.status).toBe("running");
  });
  it("deduplicates creations and rejects accidental request ID reuse with other data", () => {
    const f = fixture(), row = f.create({ requestId: "same" });
    expect(f.create({ requestId: "same" }).id).toBe(row.id);
    expect(() => f.create({ requestId: "same", title: "Other work" })).toThrow(/conflict/);
    expect(f.todos.list().total).toBe(1);
  });
  it("checkpoints timer progress and excludes time Office was offline", () => {
    const f = fixture(), row = f.create(); f.change(row.id, "start"); f.advance(15000); f.todos.checkpoint(); f.advance(3600000);
    const restored = new OfficeTodos(f.directory, f.deps), current = restored.get({ id: row.id }).todo;
    expect(current.status).toBe("running"); expect(current.phases[0].startedAt).toBeNull(); expect(current.elapsedMs).toBe(15000); expect(current.revision).toBe(3);
    expect(JSON.parse(readFileSync(path.join(f.directory, "todos", row.id + ".json"), "utf8")).status).toBe("running");
  });
  it("resumes the last active assignment after restart instead of a newer queued task", () => {
    const f = fixture(), active = f.create(); f.change(active.id, "start"); f.advance(5000); f.todos.checkpoint();
    f.advance(1000); f.create();
    const restored = new OfficeTodos(f.directory, f.deps);
    expect(restored.bound("alice").id).toBe(active.id);
    expect(restored.bound("alice").status).toBe("running");
  });
  it("freezes timing at graceful shutdown and preserves archive history", () => {
    const f = fixture(), row = f.create(); f.change(row.id, "start"); f.advance(2500); f.todos.close();
    f.change(row.id, "archive"); expect(f.todos.list().total).toBe(0); expect(f.todos.list({ status: "archived" }).total).toBe(1);
    const current = f.change(row.id, "restore"); expect(current.elapsedMs).toBe(2500); expect(current.status).toBe("paused"); expect(current.events.length).toBeGreaterThan(3);
  });
  it("filters departments and unassigned records while keeping global totals", () => {
    const f = fixture(); f.create({ assigneeId: null }); f.create({ departmentId: "beta", assigneeId: "bob" }); f.create({ departmentId: null, assigneeId: null });
    const listed = f.todos.list({ departmentId: "alpha", assigneeId: null });
    expect(listed.total).toBe(1); expect(listed.departments.find((p: { id: string }) => p.id === "beta").total).toBe(1);
    expect(listed.todos[0].documentation).toBeUndefined(); expect(f.todos.list({ query: "no match" }).total).toBe(0);
  });
  it("pauses after an agent turn without mistaking the reply for task completion", () => {
    const f = fixture(), row = f.create(); f.todos.startForAgent("alice", row.id); f.advance(5000);
    f.todos.finishTurn("alice", "completed");
    expect(f.todos.raw(row.id).status).toBe("running"); expect(f.todos.raw(row.id).phases[0].startedAt).toBeNull(); expect(f.todos.raw(row.id).phases[0].completedAt).toBeNull();
    expect(f.todos.get({ id: row.id }).todo.elapsedMs).toBe(5000);
  });
  it("runs one phase per owner and leaves unrelated agents untouched", () => {
    const f = fixture(), first = f.create(), second = f.create(), other = f.create({ assigneeId: "bob" });
    f.change(first.id, "start"); f.change(other.id, "start"); f.advance(1000); f.change(second.id, "start");
    expect(f.todos.raw(first.id).status).toBe("running"); expect(f.todos.raw(first.id).phases[0].startedAt).toBeNull(); expect(f.todos.raw(other.id).status).toBe("running");
    expect(f.todos.bound("alice").id).toBe(second.id);
    expect(() => f.todos.startForAgent("bob", second.id)).toThrow(/assigned/);
  });
  it("retains historical names when an owner or department disappears and supports reassignment", () => {
    const f = fixture(), row = f.create(); f.agents.shift(); f.projects.shift();
    const historical = f.todos.get({ id: row.id }).todo; expect(historical.departmentName).toBe("Alpha"); expect(historical.assigneeName).toBe("Alice"); expect(historical.assigneeAvailable).toBe(false);
    const current = f.change(row.id, "edit", { title: "Follow up", assigneeId: "bob", departmentId: "beta" }); expect(current.assigneeName).toBe("Bob");
  });
  it("validates the complete plan before saving and does not expose partial writes", () => {
    const f = fixture(), row = f.create();
    expect(() => f.change(row.id, "edit", { title: "Wrong", phases: [] })).toThrow(/at least one/);
    expect(f.todos.get({ id: row.id }).todo.title).toBe("Ship a task");
    expect(() => f.create({ actorId: "missing" })).toThrow(/existing Office agent/);
    expect(() => f.create({ departmentId: "missing" })).toThrow(/department/);
  });
});

it("archives a completed goal and records its completion time separately from elapsed time", () => {
  const f = fixture(), row = f.create({ phases: [{ title: "Deliver" }] }); f.change(row.id, "start"); f.advance(4200);
  const finished = f.change(row.id, "complete", { phaseId: row.phases[0].id });
  expect(finished).toMatchObject({ status: "done", archived: true, completedAt: 5200, elapsedMs: 4200 });
  expect(f.todos.list().total).toBe(0); expect(f.todos.list().departments.find((p: { id: string }) => p.id === "alpha").total).toBe(0);
  expect(f.todos.list({ status: "done" }).todos[0].id).toBe(row.id);
  expect(f.todos.list({ status: "archived" }).todos[0].completedAt).toBe(5200);
});
it("keeps completion time stable when completed documentation is edited later", () => {
  const f = fixture(), row = f.create({ phases: [{ title: "Deliver" }] }); f.change(row.id, "start"); f.advance(1200);
  const finished = f.change(row.id, "complete", { phaseId: row.phases[0].id }); f.advance(90000);
  const updated = f.change(row.id, "edit", { documentation: "More evidence" });
  expect(updated.completedAt).toBe(finished.completedAt); expect(updated.archived).toBe(true); expect(updated.phases).toEqual(finished.phases);
  expect(() => f.change(row.id, "restore")).toThrow(/Add a phase or reopen/);
});
it("adds follow-up work to an archived goal without resetting completed phases", () => {
  const f = fixture(), row = f.create({ phases: [{ title: "Deliver" }] }); f.change(row.id, "start"); f.advance(1200);
  const finished = f.change(row.id, "complete", { phaseId: row.phases[0].id }); f.advance(5000);
  const followup = f.change(row.id, "edit", { phases: [{ id: row.phases[0].id, title: "Deliver" }, { title: "Follow up" }] });
  expect(followup).toMatchObject({ status: "queued", archived: false, completedAt: null }); expect(followup.phases[0]).toEqual(finished.phases[0]);
  expect(f.todos.list().total).toBe(1); f.change(row.id, "start"); f.advance(800);
  const completed = f.change(row.id, "complete", { phaseId: followup.phases[1].id });
  expect(completed).toMatchObject({ status: "done", archived: true, completedAt: 8000, elapsedMs: 2000 }); expect(completed.phases[0]).toEqual(finished.phases[0]);
});
it("allows undoing a phase completion from the archive and returns it to follow-up work", () => {
  const f = fixture(), row = f.create({ phases: [{ title: "Deliver" }] }); f.change(row.id, "start"); f.advance(700);
  f.change(row.id, "complete", { phaseId: row.phases[0].id }); f.advance(6000);
  const reopened = f.change(row.id, "reopen", { phaseId: row.phases[0].id });
  expect(reopened).toMatchObject({ status: "running", archived: false, completedAt: null, elapsedMs: 700 }); expect(f.todos.list().total).toBe(1);
});
it("migrates legacy completed work using phase timestamps, never its edit or archive date", () => {
  const f = fixture(), row = f.create(); f.change(row.id, "start");
  for (const phase of row.phases) { f.advance(2000); f.change(row.id, "complete", { phaseId: phase.id }); }
  const file = path.join(f.directory, "todos", row.id + ".json"), legacy = JSON.parse(readFileSync(file, "utf8"));
  delete legacy.completedAt; legacy.archived = false; legacy.updatedAt = 999000; writeFileSync(file, JSON.stringify(legacy)); f.advance(1000000);
  const restored = new OfficeTodos(f.directory, f.deps), historical = restored.get({ id: row.id }).todo;
  expect(historical).toMatchObject({ archived: true, completedAt: 7000, updatedAt: 999000 }); expect(historical.phases).toEqual(legacy.phases); expect(restored.list().total).toBe(0);
  const again = new OfficeTodos(f.directory, f.deps); expect(again.get({ id: row.id }).todo.revision).toBe(historical.revision);
});
it("does not invent a historical completion date when the original timestamp was not recorded", () => {
  const f = fixture(), row = f.create(), file = path.join(f.directory, "todos", row.id + ".json");
  const legacy = JSON.parse(readFileSync(file, "utf8")); legacy.status = "done"; delete legacy.completedAt; legacy.updatedAt = 123456; writeFileSync(file, JSON.stringify(legacy));
  const restored = new OfficeTodos(f.directory, f.deps); expect(restored.get({ id: row.id }).todo).toMatchObject({ archived: true, completedAt: null });
});

describe("collaborative metadata edits preserve workflow authority", () => {
  const setup = (state: "working" | "review" | "accepted" | "done") => {
    const f = fixture(); f.agents.push({ id: "carol", name: "Owner", projectId: "alpha" }, { id: "dave", name: "Other member", projectId: "beta" });
    const task = f.create({ actorId: "alice", ownerId: "carol" });
    f.change(task.id, "delegate", { actorId: "alice", assigneeId: "bob", instructions: "Implement", acceptanceCriteria: "Verify" });
    f.change(task.id, "start", { actorId: "bob" }); f.advance(250);
    if (state !== "working") f.change(task.id, "submit", { actorId: "bob", report: "Evidence" });
    if (["accepted", "done"].includes(state)) f.change(task.id, "review", { actorId: "alice", accept: true, notes: "Verified" });
    if (state === "done") for (const phase of task.phases) f.change(task.id, "complete", { actorId: "alice", phaseId: phase.id });
    return { ...f, task };
  };
  for (const state of ["working", "review", "accepted", "done"] as const) {
    it.each(["alice", "bob", "carol", "dave", undefined])(`allows ordinary edits in ${state} by %s without changing execution, acceptance or completion`, actorId => {
      const f = setup(state), before = f.todos.get({ id: f.task.id }).todo;
      const next = f.change(f.task.id, "edit", { actorId, title: "Shared title", documentation: "Shared evidence", ownerId: "dave",
        phases: before.phases.map((phase: { id: string; title: string }) => ({ id: phase.id, title: phase.title, notes: "Updated notes" })) });
      expect(next).toMatchObject({ title: "Shared title", documentation: "Shared evidence", ownerId: "dave", assigneeId: before.assigneeId,
        acceptanceManagerId: before.acceptanceManagerId, handlingAgentId: before.handlingAgentId, reviewerId: before.reviewerId,
        archived: before.archived, status: before.status, completedAt: before.completedAt, elapsedMs: before.elapsedMs, delegations: before.delegations });
      expect(next.phases.map((phase: { id: string; completedAt: number | null }) => [phase.id, phase.completedAt])).toEqual(before.phases.map((phase: { id: string; completedAt: number | null }) => [phase.id, phase.completedAt]));
      expect(next.events.at(-1).actor).toMatchObject(actorId ? { source: "agent", id: actorId } : { source: "user" });
    });
  }
  it("rejects unknown actors, stale revisions and invalid phase plans without writing anything", () => {
    const f = setup("working"), before = structuredClone(f.todos.raw(f.task.id));
    expect(() => f.change(f.task.id, "edit", { actorId: "not-a-member", title: "No" })).toThrow(/existing Office agent/);
    expect(() => f.todos.change({ id: f.task.id, revision: before.revision - 1, actorId: "carol", title: "Stale" }, "edit")).toThrow(/changed/);
    expect(() => f.change(f.task.id, "edit", { actorId: "dave", phases: [] })).toThrow(/at least one/);
    expect(() => f.change(f.task.id, "edit", { actorId: "dave", phases: [{ id: "unknown-phase", title: "No" }] })).toThrow(/Phase is missing/);
    expect(() => f.change(f.task.id, "edit", { actorId: "dave", phases: [before.phases[0], before.phases[0]] })).toThrow(/unique/);
    expect(f.todos.raw(f.task.id)).toEqual(before);
  });
  it.each(["bob", "carol", "dave"])("prevents %s clearing final acceptance by reassigning after an accepted handoff", actorId => {
    const f = setup("accepted"), before = structuredClone(f.todos.raw(f.task.id));
    expect(() => f.change(f.task.id, "edit", { actorId, assigneeId: "dave", ownerId: actorId })).toThrow(/current responsible/);
    expect(f.todos.raw(f.task.id)).toEqual(before);
    expect(f.change(f.task.id, "edit", { actorId: "alice", assigneeId: "dave" })).toMatchObject({ assigneeId: "dave", acceptanceManagerId: null });
  });
  it.each(["bob", "carol", "dave"])("prevents %s closing an unaccepted goal by removing its unfinished phases", actorId => {
    const f = setup("accepted"); f.change(f.task.id, "complete", { actorId: "alice", phaseId: f.task.phases[0].id });
    const before = structuredClone(f.todos.raw(f.task.id));
    expect(() => f.change(f.task.id, "edit", { actorId, phases: [before.phases[0]], removedPhaseIds: before.phases.slice(1).map((p: { id: string }) => p.id) })).toThrow(/manager can close/);
    expect(() => f.change(f.task.id, "edit", { actorId, assigneeId: "dave", phases: [before.phases[0]], removedPhaseIds: before.phases.slice(1).map((p: { id: string }) => p.id) })).toThrow(/manager can close/);
    expect(f.todos.raw(f.task.id)).toEqual(before);
    expect(f.change(f.task.id, "edit", { actorId: "alice", phases: [before.phases[0]], removedPhaseIds: before.phases.slice(1).map((p: { id: string }) => p.id) }).status).toBe("done");
  });
  it.each(["alice", "bob", "carol", "dave", undefined])("keeps active handoff final acceptance and reassignment protection for %s", actorId => {
    const f = setup("working"); f.change(f.task.id, "complete", { actorId: "bob", phaseId: f.task.phases[0].id });
    const before = structuredClone(f.todos.raw(f.task.id));
    expect(() => f.change(f.task.id, "edit", { actorId, phases: [before.phases[0]], removedPhaseIds: before.phases.slice(1).map((p: { id: string }) => p.id) })).toThrow(/manager acceptance/);
    expect(() => f.change(f.task.id, "edit", { actorId, assigneeId: "dave" })).toThrow(/active delegation/);
    expect(f.todos.raw(f.task.id)).toEqual(before);
  });
  for (const state of ["working", "review", "accepted"] as const) it.each(["start", "pause", "complete", "reopen", "archive", "restore", "delegate", "submit", "review"])(`does not give a metadata editor execution or review authority in ${state}: %s`, action => {
    const f = setup(state), before = structuredClone(f.todos.raw(f.task.id));
    f.change(f.task.id, "edit", { actorId: "carol", documentation: "Owner added evidence" });
    const edited = structuredClone(f.todos.raw(f.task.id));
    expect(() => f.change(f.task.id, action, { actorId: "carol", phaseId: before.phases[0].id, assigneeId: "dave", report: "No", accept: true, notes: "No", instructions: "No", acceptanceCriteria: "No" })).toThrow();
    expect(f.todos.raw(f.task.id)).toEqual(edited);
  });
  it("preserves the archived unfinished lifecycle rule", () => {
    const f = fixture(), task = f.create(); f.change(task.id, "archive");
    expect(() => f.change(task.id, "edit", { actorId: "bob", ownerId: "bob" })).toThrow(/Restore this archived/);
  });
});

describe("numeric task priority", () => {
  it.each([undefined, "phases"])("persists, clears and preserves omitted priority in %s mode without touching work", mode => {
    const f = fixture(), task = f.create({ actorId: "alice", ...(mode ? { executionMode: mode, phases: [{ title: "Plan", assigneeId: "alice" }, { title: "Verify", assigneeId: "alice" }] } : {}), priority: 12 });
    expect(task.priority).toBe(12);
    const id = task.id, phaseId = task.phases[0].id;
    f.change(id, "start", { actorId: "alice", ...(mode ? { phaseId } : {}) });
    f.advance(5000);
    const before = structuredClone(f.todos.raw(id));
    const { taskTracking } = createRequire(import.meta.url)("../../server/office-todo-progress.js");
    const tracking = taskTracking(before), bindings = [...f.todos.bindings];
    f.change(id, "edit", { actorId: "bob", priority: 1 });
    const after = structuredClone(f.todos.raw(id));
    expect(after.priority).toBe(1); expect(after.revision).toBe(before.revision + 1);
    for (const key of ["phases", "activity", "status", "lastStartedAt", "lastUpdateAt", "acceptanceManagerId", "delegations", "ownerId", "assigneeId"]) expect(after[key]).toEqual(before[key]);
    expect([...f.todos.bindings]).toEqual(bindings); expect(taskTracking(after)).toEqual(tracking);
    expect(f.todos.list({ includeProgress: true }).todos.find((r: { id: string }) => r.id === id).priority).toBe(1);
    expect(f.todos.context("alice").priority).toBe(1);
    f.change(id, "pause", { actorId: "alice", ...(mode ? { phaseId } : {}) });
    f.change(id, "edit", { documentation: "Only docs" });
    expect(f.todos.get({ id }).todo.priority).toBe(1);
    const loaded = new OfficeTodos(f.directory, f.deps);
    expect(loaded.get({ id }).todo.priority).toBe(1);
    f.change(id, "edit", { priority: null }); expect(f.todos.get({ id }).todo.priority).toBeNull();
    expect(() => f.todos.change({ id, revision: 1, priority: 2 }, "edit")).toThrow(/changed/);
  });
  it("rejects invalid values atomically on create and both edit paths", () => {
    for (const priority of [0, 1000, -1, 1.1, true, false, NaN, Infinity, "1", {}, []]) {
      const f = fixture(); expect(() => f.create({ priority })).toThrow(/Priority/);
      for (const mode of [undefined, "phases"]) {
        const task = f.create({ ...(mode ? { executionMode: mode } : {}) });
        const before = structuredClone(f.todos.raw(task.id));
        for (const extra of [{}, { documentation: "Other edit" }]) expect(() => f.change(task.id, "edit", { ...extra, priority })).toThrow(/Priority/);
        expect(f.todos.raw(task.id)).toEqual(before);
      }
    }
  });
  it("sorts numerically before pagination, null last, retaining previous tie order", () => {
    const f = fixture(); const a = f.create({ priority: 2 }); f.advance(1);
    const b = f.create({ priority: 2 }); f.advance(1);
    const unset = f.create(); const high = f.create({ priority: 1 });
    expect(f.todos.list().todos.map((r: { id: string }) => r.id)).toEqual([high.id, b.id, a.id, unset.id]);
    expect(f.todos.list({ offset: 1, limit: 1 }).todos[0].id).toBe(b.id);
    delete f.todos.raw(unset.id).priority; expect(f.todos.get({ id: unset.id }).todo.priority).toBeNull();
    expect(f.todos.list().todos.at(-1).priority).toBeNull();
    const requestId = "priority-dedup"; const t = f.create({ priority: 999, requestId });
    expect(f.create({ priority: 999, requestId }).id).toBe(t.id);
    expect(() => f.create({ priority: 1, requestId })).toThrow(/conflict/);
  });
  it.each([undefined, "phases"])("does not reopen completed %s tasks when changing priority", mode => {
    const f = fixture(); const t = f.create({ ...(mode ? { executionMode: mode } : {}) });
    for (const phase of t.phases) f.change(t.id, "complete", { phaseId: phase.id });
    const before = structuredClone(f.todos.raw(t.id)); f.advance(5000);
    const result = f.change(t.id, "edit", { priority: 1 });
    expect(result).toMatchObject({ status: "done", archived: true, completedAt: before.completedAt, priority: 1 });
    expect(result.phases).toMatchObject(before.phases);
  });
});

describe("todos.context() runningPhaseId and compacted delegatedTasks", () => {
  it("omits runningPhaseId when a phase is paused and restores it when resumed", () => {
    const f = fixture();
    const task = f.create({ executionMode: "phases", phases: [{ title: "Build", assigneeId: "alice" }] });
    const phaseId = task.phases[0].id;

    f.change(task.id, "start", { actorId: "alice", phaseId });
    expect(f.todos.context("alice")).toMatchObject({ todoId: task.id, runningPhaseId: phaseId });

    f.change(task.id, "pause", { actorId: "alice", phaseId, reason: "Blocked" });
    const paused = f.todos.context("alice");
    expect(paused.todoId).toBe(task.id);
    expect(paused.runningPhaseId).toBeUndefined();
    expect(paused).toMatchObject({ phaseId, phaseStatus: "paused" });

    f.change(task.id, "start", { actorId: "alice", phaseId });
    expect(f.todos.context("alice")).toMatchObject({ todoId: task.id, runningPhaseId: phaseId });
  });

  it("compacts delegatedTasks in context() while keeping non-default priority, reviewerId, handlingAgentId and managerId", () => {
    const f = fixture();
    const task = f.create({ actorId: "alice", executionMode: "phases", priority: 2, phases: [{ title: "Ship" }] });
    const phaseId = task.phases[0].id;
    const delegated = f.change(task.id, "delegate", {
      actorId: "alice",
      phaseId,
      assigneeId: "bob",
      instructions: "Ship it",
      acceptanceCriteria: "Green tests",
    });
    const handoffId = delegated.phases[0].handoffId;

    const managerEntry = f.todos.context("alice").delegatedTasks[0];
    expect(managerEntry).toEqual({
      id: task.id,
      priority: 2,
      phaseId,
      handoffId,
      workerId: "bob",
      state: "working",
      delivery: "pending",
    });

    const workerEntry = f.todos.context("bob").delegatedTasks[0];
    expect(workerEntry).toEqual({
      id: task.id,
      priority: 2,
      phaseId,
      handoffId,
      managerId: "alice",
      workerId: "bob",
      state: "working",
      delivery: "pending",
    });

    f.change(task.id, "submit", { actorId: "bob", phaseId, handoffId, report: "Done" });
    const reviewEntry = f.todos.context("alice").delegatedTasks[0];
    expect(reviewEntry).toEqual({
      id: task.id,
      priority: 2,
      phaseId,
      handoffId,
      handlingAgentId: "alice",
      reviewerId: "alice",
      workerId: "bob",
      state: "review",
      delivery: "pending",
    });
  });
});

describe("single-write phase bookkeeping", () => {
  const start = { executionMode: "phases", actorId: "alice", startFirst: true, requestId: "first", phases: [{title: "Ship"}] };
  it("starts the caller once, preserves time, and saves evidence with completion", () => {
    const f = fixture(), task = f.create(start), phaseId = task.phases[0].id;
    expect(task).toMatchObject({revision: 1, status: "running", phases: [{status: "running", assigneeId: "alice", acceptanceManagerId: "alice"}]});
    const context = f.todos.context("alice");
    expect(context).toMatchObject({todoId: task.id, runningPhaseId: phaseId, activityRole: "self"});
    f.todos.recordTurn({...context, taskId: task.id, phaseId, turnId: "turn"});
    f.advance(300);
    expect(f.create(start).elapsedMs).toBe(300);
    expect(f.todos.raw(task.id).phases[0].activity.turnId).toBe("turn");
    const finish = {actorId: "alice", phaseId, notes: "Verified output"};
    expect(() => f.change(task.id, "complete", {...finish, notes: "x".repeat(1601)})).toThrow(/1–1600 characters \(got 1601, 1 over limit\)/);
    expect(() => f.change(task.id, "complete", {...finish, actorId: "bob"})).toThrow();
    expect(() => f.change(task.id, "complete", {...finish, revision: 0})).toThrow(/changed/);
    expect(f.todos.raw(task.id).revision).toBe(1);
    const done = f.change(task.id, "complete", finish);
    expect(done).toMatchObject({revision: 2, status: "done", archived: true, elapsedMs: 300, phases: [{notes: finish.notes}]});
    expect(f.create(start).status).toBe("done");
    expect(new OfficeTodos(f.directory, f.deps).raw(task.id).phases[0].notes).toBe(finish.notes);
  });
  it("never saves a partial task or starts another agent", () => {
    const f = fixture();
    for (const change of [{actorId: undefined}, {ownerId: "bob"}, {executionMode: undefined}, {phases: [{title:"Job", assigneeId:"bob"}]}]) {
      expect(() => f.create({...start, ...change})).toThrow(/startFirst/);
    }
    expect(f.todos.list({}).total).toBe(0);
    const task = f.create(start);
    expect(() => f.create({...start, requestId:"busy"})).toThrow(/already working/);
    expect(f.todos.list({}).total).toBe(1);
    expect(f.todos.context("alice").todoId).toBe(task.id);
    expect(f.create({...start, requestId:"normal", startFirst:false}).status).toBe("queued");
  });
  it("keeps independent acceptance and prevents a worker from self-completing", () => {
    const f = fixture(), task = f.create({...start, phases:[{title:"Job",acceptanceManagerId:"bob",notes:"Keep"}]});
    expect(() => f.change(task.id, "complete", {phaseId:task.phases[0].id, actorId:"alice", notes:"Skip"})).toThrow(/responsible manager/);
    expect(f.todos.raw(task.id).phases[0].notes).toBe("Keep");
  });
});

it("keeps unknown continuation IDs and filters archived cards across rollover", () => {
  const f = fixture(), task = f.create();
  expect(f.todos.isTaskActive(task.id)).toBe(true);
  f.change(task.id, "archive");
  expect(f.todos.isTaskActive(task.id)).toBe(false);
  f.todos.maxHotArchived = 0;
  expect(f.todos.rolloverArchived()).toEqual([task.id]);
  expect(f.todos.isTaskActive(task.id)).toBe(false);
  expect(f.todos.isTaskActive(crypto.randomUUID())).toBe(true);
  expect(f.todos.isTaskActive("../meta")).toBe(true);
});

describe("T1011 concise task card write limits, legacy compatibility, and review sync", () => {
  it("enforces shared field limits on create, edit, delegate, submit, review, and complete", () => {
    const f = fixture();
    expect(() => f.create({ executionMode: "phases", ownerId: "alice", documentation: "d".repeat(3501), phases: [{ title: "P1" }] })).toThrow(/Documentation must contain 0–3500 characters \(got 3501, 1 over limit\)/);
    expect(() => f.create({ executionMode: "phases", ownerId: "alice", phases: [{ title: "P1", notes: "n".repeat(1601) }] })).toThrow(/Phase notes must contain 0–1600 characters \(got 1601, 1 over limit\)/);
    expect(() => f.create({ executionMode: "phases", ownerId: "alice", title: "   ", phases: [{ title: "P1" }] })).toThrow(/^To-do title must contain 1–200 characters$/);

    const task = f.create({
      executionMode: "phases",
      ownerId: "alice",
      documentation: "d".repeat(3500),
      phases: [{ title: "P1", notes: "n".repeat(1600), assigneeId: "alice" }],
    });
    const phaseId = task.phases[0].id;

    expect(() => f.change(task.id, "edit", { actorId: "alice", appendPhases: [{ title: "P2", notes: "n".repeat(1605) }] })).toThrow(/Phase notes must contain 0–1600 characters \(got 1605, 5 over limit\)/);
    expect(() => f.change(task.id, "edit", { actorId: "alice", phasePatch: { id: phaseId, notes: "n".repeat(1601) } })).toThrow(/Phase notes must contain 0–1600 characters \(got 1601, 1 over limit\)/);

    expect(() => f.change(task.id, "delegate", { actorId: "alice", phaseId, assigneeId: "bob", instructions: "i".repeat(4001) })).toThrow(/Delegation scope must contain 1–4000 characters \(got 4001, 1 over limit\)/);
    expect(() => f.change(task.id, "delegate", { actorId: "alice", phaseId, assigneeId: "bob", instructions: "ok", acceptanceCriteria: "a".repeat(1602) })).toThrow(/Acceptance criteria must contain 0–1600 characters \(got 1602, 2 over limit\)/);

    const delegated = f.change(task.id, "delegate", {
      actorId: "alice",
      phaseId,
      assigneeId: "bob",
      instructions: "i".repeat(4000),
      acceptanceCriteria: "a".repeat(1600),
    });
    const handoffId = delegated.delegations.at(-1).id;

    expect(() => f.change(task.id, "submit", { actorId: "bob", phaseId, handoffId, report: "r".repeat(4003) })).toThrow(/Delivery report and evidence must contain 1–4000 characters \(got 4003, 3 over limit\)/);
    f.change(task.id, "submit", { actorId: "bob", phaseId, handoffId, report: "r".repeat(4000) });

    expect(() => f.change(task.id, "review", { actorId: "alice", phaseId, handoffId, accept: true, notes: "v".repeat(1601) })).toThrow(/Acceptance evidence or return feedback must contain 1–1600 characters \(got 1601, 1 over limit\)/);
    const reviewed = f.change(task.id, "review", { actorId: "alice", phaseId, handoffId, accept: true, notes: "v".repeat(1600) });
    expect(reviewed.phases[0].status).toBe("done");
    expect(reviewed.phases[0].notes).toBe("v".repeat(1600));
  });

  it("preserves legacy oversized documentation and phase.notes on unchanged edits and restorePhase <= 3000", () => {
    const f = fixture();
    const longDoc = "D".repeat(4500);
    const longNotes = "N".repeat(2500);
    const id = crypto.randomUUID();
    const p1 = crypto.randomUUID();
    const p2 = crypto.randomUUID();
    writeFileSync(path.join(f.directory, "todos", `${id}.json`), JSON.stringify({
      version: 1,
      executionMode: "phases",
      id,
      code: "T90",
      revision: 1,
      priority: null,
      title: "Legacy phase card",
      documentation: longDoc,
      departmentId: null,
      departmentName: "Open Workspace",
      assigneeId: null,
      assigneeName: null,
      ownerId: "alice",
      ownerName: "Alice",
      status: "queued",
      archived: false,
      completedAt: null,
      acceptanceManagerId: null,
      createdAt: 1000,
      updatedAt: 1000,
      events: [],
      phases: [
        { id: p1, title: "Keep", notes: longNotes, assigneeId: "alice", assigneeName: "Alice", acceptanceManagerId: "alice", status: "queued", elapsedMs: 0, startedAt: null, completedAt: null },
        { id: p2, title: "Removable", notes: longNotes, assigneeId: null, assigneeName: null, acceptanceManagerId: null, status: "queued", elapsedMs: 0, startedAt: null, completedAt: null },
      ],
    }));

    const reloaded = new OfficeTodos(f.directory, f.deps);
    expect(reloaded.get({ id }).todo.documentation).toBe(longDoc);

    // Passing back identical legacy documentation and phase.notes, or omitting them, succeeds.
    const sameDocAndNotes = reloaded.change({
      id,
      revision: reloaded.raw(id).revision,
      actorId: "alice",
      title: "Renamed legacy card",
      documentation: longDoc,
      phases: [
        { id: p1, title: "Keep renamed", notes: longNotes, assigneeId: "alice", acceptanceManagerId: "alice" },
        { id: p2, title: "Removable", assigneeId: null, acceptanceManagerId: null },
      ],
    }, "edit").todo;
    expect(sameDocAndNotes.documentation).toBe(longDoc);
    expect(sameDocAndNotes.phases[0].notes).toBe(longNotes);
    expect(sameDocAndNotes.phases[1].notes).toBe(longNotes);

    // phasePatch touching only title preserves legacy oversized notes.
    const patchedTitle = reloaded.change({
      id,
      revision: reloaded.raw(id).revision,
      actorId: "alice",
      phasePatch: { id: p1, title: "Keep patched" },
    }, "edit").todo;
    expect(patchedTitle.phases[0].notes).toBe(longNotes);

    // Modifying legacy documentation or phase.notes to a new oversized value still fails.
    expect(() => reloaded.change({ id, revision: reloaded.raw(id).revision, actorId: "alice", documentation: `${longDoc}!` }, "edit")).toThrow(/0–3500 characters \(got 4501, 1001 over limit\)/);
    expect(() => reloaded.change({ id, revision: reloaded.raw(id).revision, actorId: "alice", phasePatch: { id: p1, notes: `${longNotes}!` } }, "edit")).toThrow(/0–1600 characters \(got 2501, 901 over limit\)/);

    // Removing and restoring a legacy phase with 2500-char notes succeeds (restorePhase keeps 3000 limit).
    const snapshotPhase = structuredClone(reloaded.raw(id).phases[1]);
    reloaded.change({
      id,
      revision: reloaded.raw(id).revision,
      actorId: "alice",
      phases: [{ id: p1, title: "Keep patched", assigneeId: "alice", acceptanceManagerId: "alice" }],
      removedPhaseIds: [p2],
    }, "edit");
    const restored = reloaded.change({
      id,
      revision: reloaded.raw(id).revision,
      actorId: "alice",
      restorePhase: { index: 1, phase: snapshotPhase },
    }, "edit").todo;
    expect(restored.phases[1].notes).toBe(longNotes);
  });

  it("syncs review.notes to phase.notes only on final phase acceptance and clips review event summaries to <=240 chars", () => {
    const f = fixture();
    f.agents.push({ id: "carol", name: "Carol", projectId: "alpha" });
    const task = f.create({
      executionMode: "phases",
      ownerId: "alice",
      phases: [{ title: "Deliver", notes: "Initial phase note", assigneeId: "alice" }],
    });
    const phaseId = task.phases[0].id;

    // Nested delegation: alice -> bob -> carol
    const d1 = f.change(task.id, "delegate", { actorId: "alice", phaseId, assigneeId: "bob", instructions: "Lead delivery" }).delegations.at(-1).id;
    const d2 = f.change(task.id, "delegate", { actorId: "bob", phaseId, assigneeId: "carol", instructions: "Implement" }).delegations.at(-1).id;
    f.change(task.id, "submit", { actorId: "carol", phaseId, handoffId: d2, report: "Draft ready" });

    // Return (accept: false) does not overwrite phase.notes and clips event summary to <=240 chars.
    const longReturnNotes = `Return feedback: ${"R".repeat(350)}`;
    const returned = f.change(task.id, "review", { actorId: "bob", phaseId, handoffId: d2, accept: false, notes: longReturnNotes });
    expect(returned.phases[0].notes).toBe("Initial phase note");
    expect(returned.delegations.find((d: { id: string }) => d.id === d2).review.notes).toBe(longReturnNotes);
    const returnEventMsg = returned.events.at(-1).message as string;
    const returnSummary = returnEventMsg.slice(`Manager returned phase Deliver: `.length);
    expect(returnSummary.length).toBeLessThanOrEqual(240);
    expect(returnSummary.endsWith("…")).toBe(true);

    // Nested accept (parent delegation d1 still open) does not overwrite phase.notes or close phase.
    f.change(task.id, "submit", { actorId: "carol", phaseId, handoffId: d2, report: "Fixed draft" });
    const nestedAccept = f.change(task.id, "review", { actorId: "bob", phaseId, handoffId: d2, accept: true, notes: "Nested check passed" });
    expect(nestedAccept.phases[0].status).toBe("paused");
    expect(nestedAccept.phases[0].notes).toBe("Initial phase note");

    // Final accept closes phase, syncs full review.notes into phase.notes, keeps entry.review.notes intact, and clips event summary <= 240.
    f.change(task.id, "submit", { actorId: "bob", phaseId, handoffId: d1, report: "Ready for final acceptance" });
    const longFinalNotes = `Final acceptance: ${"A".repeat(400)}`;
    const finalAccept = f.change(task.id, "review", { actorId: "alice", phaseId, handoffId: d1, accept: true, notes: longFinalNotes });
    expect(finalAccept.phases[0].status).toBe("done");
    expect(finalAccept.phases[0].notes).toBe(longFinalNotes);
    expect(finalAccept.delegations.find((d: { id: string }) => d.id === d1).review.notes).toBe(longFinalNotes);
    const finalEventMsg = finalAccept.events.at(-1).message as string;
    const finalSummary = finalEventMsg.slice(`Manager accepted phase Deliver: `.length);
    expect(finalSummary.length).toBeLessThanOrEqual(240);
    expect(finalSummary.endsWith("…")).toBe(true);
  });
});

describe("T1076 create phase id rejection, phase revision drift tolerance, and structured conflicts", () => {
  it("rejects phase.id on create with 'New phases must omit id'", () => {
    const f = fixture();
    expect(() => f.create({ executionMode: "phases", ownerId: "alice", phases: [{ id: "p1", title: "P1" }] })).toThrow("New phases must omit id");
    expect(() => f.create({ executionMode: "phases", ownerId: "alice", phases: [{ id: undefined, title: "P1" }] })).toThrow("New phases must omit id");
    expect(() => f.create({ phases: [{ id: "legacy-p1", title: "P1" }] })).toThrow("New phases must omit id");
  });

  it("tolerates harmless revision drift on phase-mode start when queued/paused and rejects real conflicts with TODO_REVISION_CONFLICT", () => {
    const f = fixture();
    const task = f.create({
      executionMode: "phases",
      ownerId: "alice",
      phases: [
        { title: "P1", assigneeId: "alice" },
        { title: "P2", assigneeId: "bob" },
      ],
    });
    const [p1, p2] = task.phases.map((p: { id: string }) => p.id);
    const rev1 = task.revision;
    // Sibling edit bumps revision from 1 -> 2 while P2 remains queued.
    f.change(task.id, "edit", { actorId: "alice", documentation: "Updated doc" });
    expect(f.todos.raw(task.id).revision).toBe(2);

    // Worker bob starting queued P2 with stale revision 1 succeeds.
    const startedP2 = f.todos.change({ id: task.id, revision: rev1, actorId: "bob", phaseId: p2 }, "start").todo;
    expect(startedP2.phases[1].status).toBe("running");

    // Starting already-running P2 with stale revision fails with structured TODO_REVISION_CONFLICT.
    type RevisionConflict = { code?: string; current?: Record<string, unknown> };
    let err: RevisionConflict | undefined;
    try {
      f.todos.change({ id: task.id, revision: rev1, actorId: "bob", phaseId: p2 }, "start");
    } catch (e) { err = e as RevisionConflict; }
    expect(err?.code).toBe("TODO_REVISION_CONFLICT");
    expect(err?.current).toMatchObject({ id: task.id, revision: startedP2.revision, phaseId: p2, phaseStatus: "running", timing: true });

    // Pause P2, bump revision again, then resume paused P2 with stale revision succeeds.
    f.change(task.id, "pause", { actorId: "bob", phaseId: p2, reason: "Break" });
    const pausedRev = f.todos.raw(task.id).revision;
    f.change(task.id, "edit", { actorId: "alice", documentation: "Another doc edit" });
    const resumedP2 = f.todos.change({ id: task.id, revision: pausedRev, actorId: "bob", phaseId: p2 }, "start").todo;
    expect(resumedP2.phases[1].status).toBe("running");

    // Future revision is always rejected with TODO_REVISION_CONFLICT.
    err = undefined;
    try {
      f.todos.change({ id: task.id, revision: resumedP2.revision + 5, actorId: "alice", phaseId: p1 }, "start");
    } catch (e) { err = e as RevisionConflict; }
    expect(err?.code).toBe("TODO_REVISION_CONFLICT");
    expect(err?.current).toMatchObject({ revision: resumedP2.revision, phaseId: p1, phaseStatus: "queued" });

    // Archived task rejects start with stale revision.
    f.change(task.id, "archive", { actorId: "alice" });
    err = undefined;
    try {
      f.todos.change({ id: task.id, revision: rev1, actorId: "alice", phaseId: p1 }, "start");
    } catch (e) { err = e as RevisionConflict; }
    expect(err?.code).toBe("TODO_REVISION_CONFLICT");
    expect(err?.current).toMatchObject({ archived: true, phaseId: p1 });
  });

  it("returns structured TODO_REVISION_CONFLICT across all phase-mode write actions on real conflicts", () => {
    const f = fixture();
    const task = f.create({
      executionMode: "phases",
      ownerId: "alice",
      phases: [{ title: "P1", assigneeId: "alice" }],
    });
    const phaseId = task.phases[0].id;
    f.change(task.id, "edit", { actorId: "alice", documentation: "Bump rev to 2" });
    const curRev = f.todos.raw(task.id).revision;

    const captureConflict = (fn: () => void) => {
      try { fn(); } catch (e) { return e as { code?: string; current?: Record<string, unknown> }; }
      throw new Error("Expected conflict");
    };

    for (const [action, extra] of [
      ["edit", { documentation: "stale" }],
      ["edit", { priority: 2 }],
      ["edit", { phasePatch: { id: phaseId, notes: "stale" } }],
      ["pause", { phaseId, reason: "stale" }],
      ["complete", { phaseId, notes: "stale" }],
      ["reopen", { phaseId }],
      ["archive", {}],
      ["delegate", { phaseId, assigneeId: "bob", instructions: "stale" }],
    ] as Array<[string, Record<string, unknown>]>) {
      const err = captureConflict(() => f.todos.change({ id: task.id, revision: 1, actorId: "alice", ...extra }, action));
      expect(err.code).toBe("TODO_REVISION_CONFLICT");
      expect(err.current).toMatchObject({ id: task.id, revision: curRev });
    }
  });

  it("rejects pre-return, pre-reopen, pre-delegate, and legacy returned drift while allowing post-return/post-reopen drift", () => {
    const f = fixture();
    const task = f.create({
      executionMode: "phases",
      ownerId: "alice",
      phases: [
        { title: "P1", assigneeId: "bob", acceptanceManagerId: "alice" },
        { title: "P2", assigneeId: "alice" },
      ],
    });
    const [p1] = task.phases.map((p: { id: string }) => p.id);
    const preDelegateRev = task.revision;

    // Delegate P1 to bob -> stamps entry.activeRevision
    const delegated = f.change(task.id, "delegate", { actorId: "alice", phaseId: p1, assigneeId: "bob", instructions: "Do work" });
    const handoffId = delegated.delegations.at(-1).id;
    expect(delegated.delegations.at(-1).activeRevision).toBe(delegated.revision);

    // Pre-delegate revision must not slip through start/submit drift tolerance.
    const capture = (fn: () => void) => {
      try { fn(); } catch (e) { return e as { code?: string; current?: Record<string, unknown> }; }
      throw new Error("Expected conflict");
    };
    expect(capture(() => f.todos.change({ id: task.id, revision: preDelegateRev, actorId: "bob", phaseId: p1 }, "start"))).toMatchObject({
      code: "TODO_REVISION_CONFLICT", current: { revision: delegated.revision, phaseId: p1, handoffId },
    });
    expect(capture(() => f.todos.change({ id: task.id, revision: preDelegateRev, actorId: "bob", phaseId: p1, handoffId, report: "stale" }, "submit"))).toMatchObject({
      code: "TODO_REVISION_CONFLICT", current: { revision: delegated.revision, phaseId: p1, handoffId },
    });

    // Submit and return (accept: false) -> stamps entry.activeRevision to returnRev
    const submitted = f.change(task.id, "submit", { actorId: "bob", phaseId: p1, handoffId, report: "First try" });
    const preReturnRev = delegated.revision;
    const returned = f.change(task.id, "review", { actorId: "alice", phaseId: p1, handoffId, accept: false, notes: "Fix edge case" });
    const returnRev = returned.revision;
    expect(returned.delegations.at(-1).activeRevision).toBe(returnRev);
    expect(submitted.revision).toBeLessThan(returnRev);

    // Pre-return stale revisions reject on both start and submit.
    expect(capture(() => f.todos.change({ id: task.id, revision: preReturnRev, actorId: "bob", phaseId: p1 }, "start"))).toMatchObject({
      code: "TODO_REVISION_CONFLICT", current: { revision: returnRev, phaseId: p1, handoffId, handoffState: "working" },
    });
    expect(capture(() => f.todos.change({ id: task.id, revision: preReturnRev, actorId: "bob", phaseId: p1, handoffId, report: "Blind retry" }, "submit"))).toMatchObject({
      code: "TODO_REVISION_CONFLICT", current: { revision: returnRev, phaseId: p1, handoffId, handoffState: "working" },
    });

    // Legacy returned entry without activeRevision rejects drift strictly.
    const rawRow = f.todos.raw(task.id);
    delete rawRow.delegations.at(-1).activeRevision;
    f.change(task.id, "edit", { actorId: "alice", documentation: "Bump rev after legacy return" });
    expect(capture(() => f.todos.change({ id: task.id, revision: returnRev, actorId: "bob", phaseId: p1, handoffId, report: "Legacy drift" }, "submit"))).toMatchObject({
      code: "TODO_REVISION_CONFLICT",
    });
    // Restore activeRevision -> post-return drift (sibling edit) succeeds on start & submit!
    f.todos.raw(task.id).delegations.at(-1).activeRevision = returnRev;
    const startedAfterReturn = f.todos.change({ id: task.id, revision: returnRev, actorId: "bob", phaseId: p1 }, "start").todo;
    expect(startedAfterReturn.phases[0].status).toBe("running");
    const submittedAfterReturn = f.todos.change({ id: task.id, revision: returnRev, actorId: "bob", phaseId: p1, handoffId, report: "Fixed edge case" }, "submit").todo;
    expect(submittedAfterReturn.phases[0].status).toBe("review");

    // Accept (completes P1) then reopen -> stamps phase.activeRevision
    const accepted = f.change(task.id, "review", { actorId: "alice", phaseId: p1, handoffId, accept: true, notes: "Verified" });
    const preReopenRev = accepted.revision;
    const reopened = f.change(task.id, "reopen", { actorId: "alice", phaseId: p1 });
    const reopenRev = reopened.revision;
    expect(reopened.phases[0].activeRevision).toBe(reopenRev);

    // Pre-reopen stale revision rejects on start and direct submit.
    expect(capture(() => f.todos.change({ id: task.id, revision: preReopenRev, actorId: "bob", phaseId: p1 }, "start"))).toMatchObject({
      code: "TODO_REVISION_CONFLICT", current: { revision: reopenRev, phaseId: p1, phaseStatus: "queued" },
    });
    expect(capture(() => f.todos.change({ id: task.id, revision: preReopenRev, actorId: "bob", phaseId: p1, report: "Stale direct" }, "submit"))).toMatchObject({
      code: "TODO_REVISION_CONFLICT", current: { revision: reopenRev, phaseId: p1, phaseStatus: "queued" },
    });

    // Post-reopen drift (sibling edit) succeeds on start & direct submit.
    f.change(task.id, "edit", { actorId: "alice", documentation: "Sibling edit after reopen" });
    const startedAfterReopen = f.todos.change({ id: task.id, revision: reopenRev, actorId: "bob", phaseId: p1 }, "start").todo;
    expect(startedAfterReopen.phases[0].status).toBe("running");
    const submittedAfterReopen = f.todos.change({ id: task.id, revision: reopenRev, actorId: "bob", phaseId: p1, report: "Reopened work done" }, "submit").todo;
    expect(submittedAfterReopen.phases[0].status).toBe("review");
  });
});

describe("T1476 Phase 1: Option A single-card closure, multi-phase startDeliveredPhase, permissions & deduplicated delegatedTasks", () => {
  const CEO_ID = "00000000-0000-4000-8000-000000000001";

  it("preserves preset acceptanceManagerId on coordinator delegation, prevents silent closure by non-acceptanceManager, and supports direct acceptance review", () => {
    const f = fixture();
    f.agents.push({ id: "coord", name: "Coord", projectId: "alpha" }, { id: "outsider", name: "Outsider", projectId: "beta" });
    // Case A: Option A — preset acceptanceManagerId ("alice"), coordinator delegates to "bob"
    const task = f.create({
      executionMode: "phases", actorId: "alice", ownerId: "alice",
      phases: [{ title: "Deliver", assigneeId: "coord", acceptanceManagerId: "alice" }],
    });
    const phaseId = task.phases[0].id;
    const delegated = f.change(task.id, "delegate", { actorId: "coord", phaseId, assigneeId: "bob", instructions: "Implement" });
    expect(delegated.phases[0].acceptanceManagerId).toBe("alice");
    const handoffId = delegated.phases[0].handoffId;

    // Worker submits -> review
    f.change(task.id, "submit", { actorId: "bob", phaseId, handoffId, report: "Worker raw report" });
    // Unrelated agent cannot review
    expect(() => f.change(task.id, "review", { actorId: "outsider", phaseId, handoffId, accept: true, notes: "No" })).toThrow(/delegating manager/);

    // Coordinator accepts worker handoff -> must NOT complete phase or close/archive card
    const coordAccepted = f.change(task.id, "review", { actorId: "coord", phaseId, handoffId, accept: true, notes: "Coord pre-check ok" });
    expect(coordAccepted.status).not.toBe("done");
    expect(coordAccepted.archived).toBe(false);
    expect(coordAccepted.phases[0].completedAt).toBeNull();
    expect(coordAccepted.phases[0].status).toBe("paused");
    expect(coordAccepted.phases[0].assigneeId).toBe("coord");
    expect(coordAccepted.phases[0].acceptanceManagerId).toBe("alice");

    // Coordinator can now submit directly to preset acceptanceManagerId ("alice")
    const resubmitted = f.change(task.id, "submit", { actorId: "coord", phaseId, report: "Ready for manager acceptance" });
    expect(resubmitted.phases[0].status).toBe("review");
    const finalClosed = f.change(task.id, "review", { actorId: "alice", phaseId, handoffId: resubmitted.phases[0].handoffId, accept: true, notes: "Final accepted" });
    expect(finalClosed.status).toBe("done");
    expect(finalClosed.archived).toBe(true);

    // Case B: Nested delegation (alice -> coord -> bob) where acceptanceManagerId ("alice") directly reviews bob's submission
    const nested = f.create({
      executionMode: "phases", actorId: "alice", ownerId: "alice",
      phases: [{ title: "Nested", assigneeId: "coord", acceptanceManagerId: "alice" }],
    });
    const np = nested.phases[0].id;
    f.change(nested.id, "delegate", { actorId: "alice", phaseId: np, assigneeId: "coord", instructions: "Coordinate" });
    const sub = f.change(nested.id, "delegate", { actorId: "coord", phaseId: np, assigneeId: "bob", instructions: "Execute" });
    const subId = sub.phases[0].handoffId;
    f.change(nested.id, "submit", { actorId: "bob", phaseId: np, handoffId: subId, report: "Nested worker evidence" });
    const directAccepted = f.change(nested.id, "review", { actorId: "alice", phaseId: np, handoffId: subId, accept: true, notes: "Direct manager acceptance" });
    expect(directAccepted.status).toBe("done");
    expect(directAccepted.archived).toBe(true);
    expect(directAccepted.phases[0].status).toBe("done");
    expect(directAccepted.delegations.every((d: { state: string }) => d.state === "accepted")).toBe(true);
  });

  it("tolerates cross-phase revision drift in startDeliveredPhase while still guarding phase state and handoff identity", () => {
    const f = fixture();
    const task = f.create({
      executionMode: "phases", actorId: "alice", ownerId: "alice",
      phases: [{ title: "P1", assigneeId: "alice" }, { title: "P2", assigneeId: "bob" }],
    });
    const p1 = task.phases[0].id, p2 = task.phases[1].id;
    const delegated = f.change(task.id, "delegate", { actorId: "alice", phaseId: p2, assigneeId: "bob", instructions: "Do P2" });
    const handoffId = delegated.phases[1].handoffId;
    const deliveryId = f.todos.raw(task.id).delegations.find((d: { id: string }) => d.id === handoffId).delivery.requestId;
    const noticeRevision = delegated.revision;
    f.todos.delivery(task.id, deliveryId, "sent");

    // Concurrent write on sibling phase P1 bumps whole-card revision
    f.change(task.id, "start", { actorId: "alice", phaseId: p1 });
    expect(f.todos.raw(task.id).revision).toBeGreaterThan(noticeRevision);

    f.todos.activeTurn = (id: string) => id === "bob" ? "turn-bob-1" : null;
    const member = {
      id: deliveryId, taskId: task.id, phaseId: p2, handoffId, recipient: "bob",
      context: { role: "worker", handoffState: "working", notice: { revision: noticeRevision } },
    };
    const started = f.todos.startDeliveredPhase(member, "turn-bob-1");
    expect(started?.todo.phases[1].status).toBe("running");
    expect(started?.todo.phases[1].activity?.turnId).toBe("turn-bob-1");

    // Negative: calling again when phase is already running (not queued) is a no-op
    expect(f.todos.startDeliveredPhase(member, "turn-bob-1")).toBeUndefined();
  });

  it("hardens phase-mode edit, ownerId/departmentId mutations, and archive/restore permissions while preserving UI (no actorId) and CEO access", () => {
    const f = fixture();
    f.agents.push({ id: CEO_ID, name: "CEO", projectId: "alpha" }, { id: "outsider", name: "Outsider", projectId: "beta" });
    const task = f.create({
      executionMode: "phases", actorId: "alice", ownerId: "alice", departmentId: "alpha",
      phases: [{ title: "P1", assigneeId: "bob", acceptanceManagerId: "alice" }],
    });

    // Unrelated agent cannot edit, archive, or restore
    expect(() => f.change(task.id, "edit", { actorId: "outsider", documentation: "Tamper" })).toThrow(/Owner, CEO or an assigned phase participant/);
    expect(() => f.change(task.id, "archive", { actorId: "outsider" })).toThrow(/Owner or CEO/);

    // Phase participant ("bob") can edit docs, but CANNOT tamper with ownerId or departmentId or archive
    expect(f.change(task.id, "edit", { actorId: "bob", documentation: "Worker doc update" }).documentation).toBe("Worker doc update");
    expect(() => f.change(task.id, "edit", { actorId: "bob", ownerId: "bob" })).toThrow(/Owner or CEO can change the task owner/);
    expect(() => f.change(task.id, "edit", { actorId: "bob", departmentId: "beta" })).toThrow(/Owner or CEO can change the task department/);
    expect(() => f.change(task.id, "archive", { actorId: "bob" })).toThrow(/Owner or CEO/);

    // CEO can change departmentId, archive, and restore
    expect(f.change(task.id, "edit", { actorId: CEO_ID, departmentId: "beta" }).departmentId).toBe("beta");
    expect(f.change(task.id, "archive", { actorId: CEO_ID }).archived).toBe(true);
    expect(() => f.change(task.id, "restore", { actorId: "bob" })).toThrow(/Owner or CEO/);
    expect(f.change(task.id, "restore", { actorId: CEO_ID }).archived).toBe(false);

    // Owner and UI (no actorId) retain full access
    expect(f.change(task.id, "edit", { actorId: "alice", ownerId: "alice", departmentId: "alpha" }).departmentId).toBe("alpha");
    expect(f.change(task.id, "archive").archived).toBe(true);
    expect(f.change(task.id, "restore").archived).toBe(false);
  });

  it("deduplicates delegatedTasks by (taskId, phaseId) preferring reviewer/handler and sorts descending by updatedAt capped at 20", () => {
    const f = fixture();
    f.agents.push({ id: "coord", name: "Coord", projectId: "alpha" });
    const nested = f.create({
      executionMode: "phases", actorId: "alice", ownerId: "alice",
      phases: [{ title: "Shared", assigneeId: "coord", acceptanceManagerId: "alice" }],
    });
    const phaseId = nested.phases[0].id;
    f.change(nested.id, "delegate", { actorId: "alice", phaseId, assigneeId: "coord", instructions: "Top" });
    const sub = f.change(nested.id, "delegate", { actorId: "coord", phaseId, assigneeId: "bob", instructions: "Sub" });
    const subId = sub.phases[0].handoffId;
    f.change(nested.id, "submit", { actorId: "bob", phaseId, handoffId: subId, report: "Done" });

    // Coord appears in both alice->coord (working) and coord->bob (review); must dedupe to the review record
    const coordList = f.todos.delegated("coord");
    expect(coordList).toHaveLength(1);
    expect(coordList[0]).toMatchObject({ id: nested.id, phaseId, handoffId: subId, state: "review", reviewerId: "coord" });

    // Create 22 more delegated tasks with increasing timestamps -> sorted desc and capped at 20
    const createdIds: string[] = [];
    for (let i = 0; i < 22; i++) {
      f.advance(10);
      const t = f.create({ executionMode: "phases", actorId: "alice", ownerId: "alice", phases: [{ title: `T${i}`, assigneeId: "alice" }] });
      f.change(t.id, "delegate", { actorId: "alice", phaseId: t.phases[0].id, assigneeId: "bob", instructions: `Work ${i}` });
      createdIds.push(t.id);
    }
    const bobList = f.todos.delegated("bob");
    expect(bobList).toHaveLength(20);
    expect(bobList[0].id).toBe(createdIds.at(-1));
    expect(bobList[19].id).toBe(createdIds[2]);
  });

  it("validates and resolves optional parentTaskId on create and exposes parentTask/childTasks in view, get, and list", () => {
    const f = fixture();
    const parent = f.create({
      executionMode: "phases", actorId: "alice", title: "Parent Goal",
      phases: [{ title: "Coordinate" }],
    });

    // Tasks without parentTaskId persist neither parentTaskId nor empty childTasks
    expect(parent).not.toHaveProperty("parentTaskId");
    expect(parent).not.toHaveProperty("parentTask");
    expect(parent).not.toHaveProperty("childTasks");
    expect(Object.hasOwn(f.todos.raw(parent.id), "parentTaskId")).toBe(false);

    // Invalid parentTaskId values are rejected before persisting
    expect(() => f.create({ actorId: "alice", title: "Empty parent", parentTaskId: "" })).toThrow(/non-empty/);
    expect(() => f.create({ actorId: "alice", title: "Blank parent", parentTaskId: "   " })).toThrow(/non-empty/);
    expect(() => f.create({ actorId: "alice", title: "Numeric parent", parentTaskId: 123 })).toThrow(/non-empty/);
    expect(() => f.create({ actorId: "alice", title: "Missing UUID", parentTaskId: "00000000-0000-4000-8000-000000000999" })).toThrow(/Parent task not found/);
    expect(() => f.create({ actorId: "alice", title: "Missing code", parentTaskId: "T99999" })).toThrow(/Parent task not found/);
    expect(() => f.todos.resolveParentTaskId(parent.id, parent.id)).toThrow(/cannot reference itself/i);

    // Create child 1 via canonical UUID (with surrounding whitespace)
    f.advance(10);
    const child1 = f.create({
      executionMode: "phases", actorId: "bob", title: "Child One",
      parentTaskId: `  ${parent.id}  `,
      phases: [{ title: "Impl A" }],
    });
    expect(child1.parentTaskId).toBe(parent.id);
    expect(child1.parentTask).toEqual({ id: parent.id, code: parent.code, title: "Parent Goal", status: "queued" });
    expect(child1).not.toHaveProperty("childTasks");
    expect(f.todos.raw(child1.id).parentTaskId).toBe(parent.id);

    // Create child 2 via case-insensitive Txxx code -> normalized to canonical UUID
    f.advance(10);
    const child2 = f.create({
      executionMode: "phases", actorId: "bob", title: "Child Two",
      parentTaskId: ` ${parent.code.toLowerCase()} `,
      phases: [{ title: "Impl B" }],
    });
    expect(child2.parentTaskId).toBe(parent.id);
    expect(child2.parentTask).toEqual({ id: parent.id, code: parent.code, title: "Parent Goal", status: "queued" });
    expect(f.todos.raw(child2.id).parentTaskId).toBe(parent.id);

    // Parent get() and list() expose stably ordered childTasks (by createdAt/code)
    const parentGot = f.todos.get({ id: parent.id }).todo;
    expect(parentGot.childTasks).toEqual([
      { id: child1.id, code: child1.code, title: "Child One", status: "queued" },
      { id: child2.id, code: child2.code, title: "Child Two", status: "queued" },
    ]);

    const listed = f.todos.list({}).todos;
    const listedParent = listed.find((t: { id: string }) => t.id === parent.id);
    const listedChild1 = listed.find((t: { id: string }) => t.id === child1.id);
    expect(listedParent.childTasks).toEqual(parentGot.childTasks);
    expect(listedChild1.parentTaskId).toBe(parent.id);
    expect(listedChild1.parentTask).toEqual({ id: parent.id, code: parent.code, title: "Parent Goal", status: "queued" });
    expect(listedChild1).not.toHaveProperty("childTasks");

    // todo_edit does not alter parentTaskId or break state transitions
    const editedChild1 = f.change(child1.id, "edit", { actorId: "bob", title: "Child One Updated" });
    expect(editedChild1.parentTaskId).toBe(parent.id);
    expect(editedChild1.parentTask).toEqual({ id: parent.id, code: parent.code, title: "Parent Goal", status: "queued" });
    expect(f.todos.get({ id: parent.id }).todo.childTasks[0].title).toBe("Child One Updated");
  });
});
