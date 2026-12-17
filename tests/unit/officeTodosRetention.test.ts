// @vitest-environment node
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { OfficeTodos } = createRequire(import.meta.url)("../../server/office-todos.js");

const directories: string[] = [];
const originalEnvMax = process.env.OFFICE_MAX_HOT_ARCHIVED;

afterEach(() => {
  directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true }));
  if (originalEnvMax === undefined) delete process.env.OFFICE_MAX_HOT_ARCHIVED;
  else process.env.OFFICE_MAX_HOT_ARCHIVED = originalEnvMax;
});

function makeDeps(nowFn: () => number, extra: Record<string, unknown> = {}) {
  const projects = [{ id: "alpha", name: "Alpha" }];
  const agents = [
    { id: "alice", name: "Alice", projectId: "alpha" },
    { id: "bob", name: "Bob", projectId: "alpha" },
  ];
  return { projects: () => projects, agents: () => agents, now: nowFn, changed: vi.fn(), ...extra };
}

function fixture(options: Record<string, unknown> = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "office-todos-retention-"));
  directories.push(directory);
  let now = 10_000;
  const deps = makeDeps(() => now, options);
  const todos = new OfficeTodos(directory, deps);
  const create = (extra: Record<string, unknown> = {}) =>
    todos.create({
      requestId: crypto.randomUUID(),
      title: "Task",
      departmentId: "alpha",
      assigneeId: "alice",
      phases: [{ title: "Step 1" }],
      ...extra,
    }).todo;
  const change = (id: string, action: string, extra: Record<string, unknown> = {}) =>
    todos.change({ id, revision: todos.raw(id).revision, ...extra }, action).todo;
  const reopen = (reopenOptions: Record<string, unknown> = {}) =>
    new OfficeTodos(directory, makeDeps(() => now, { ...options, ...reopenOptions }));
  return { directory, todos, create, change, reopen, advance: (ms: number) => { now += ms; } };
}

function makeLegacyDiskRow(overrides: Record<string, unknown> = {}) {
  const id = (overrides.id as string) || crypto.randomUUID();
  return {
    version: 1,
    id,
    code: "T1",
    revision: 1,
    priority: null,
    title: "Legacy task",
    documentation: "",
    departmentId: "alpha",
    departmentName: "Alpha",
    assigneeId: "alice",
    assigneeName: "Alice",
    ownerId: "alice",
    ownerName: "Alice",
    phases: [{ id: crypto.randomUUID(), title: "Do work", notes: "", elapsedMs: 0, startedAt: null, completedAt: null }],
    status: "queued",
    archived: false,
    completedAt: null,
    acceptanceManagerId: null,
    createdAt: 1000,
    updatedAt: 1000,
    lastUpdateAt: 1000,
    savedAt: 1000,
    events: [],
    requestId: crypto.randomUUID(),
    requestHash: "hash",
    sourceThreadId: null,
    ...overrides,
  };
}

describe("monotonic task-code counter in todos/meta.json", () => {
  it("creates meta.json atomically and advances on create without burning codes on rejected creates", () => {
    const f = fixture();
    const metaPath = path.join(f.directory, "todos", "meta.json");
    expect(JSON.parse(readFileSync(metaPath, "utf8"))).toEqual({ version: 1, lastCode: 0 });

    const first = f.create({ title: "First" });
    expect(first.code).toBe("T1");
    expect(JSON.parse(readFileSync(metaPath, "utf8"))).toEqual({ version: 1, lastCode: 1 });

    // Rejected create must not advance lastCode
    expect(() => f.create({ title: "Too long doc", documentation: "x".repeat(3501) })).toThrow(/0–3500 characters \(got 3501, 1 over limit\)/);
    expect(JSON.parse(readFileSync(metaPath, "utf8"))).toEqual({ version: 1, lastCode: 1 });

    const second = f.create({ title: "Second" });
    expect(second.code).toBe("T2");
    expect(JSON.parse(readFileSync(metaPath, "utf8"))).toEqual({ version: 1, lastCode: 2 });
  });

  it("initializes lastCode from max(meta.lastCode, maxHotCode, maxColdCode) and never collides after cold eviction", () => {
    const f = fixture({ maxHotArchived: 1 });
    const t1 = f.create({ title: "T1" });
    f.advance(100);
    f.change(t1.id, "complete", { phaseId: t1.phases[0].id });
    f.advance(100);
    const t2 = f.create({ title: "T2" });
    f.advance(100);
    f.change(t2.id, "complete", { phaseId: t2.phases[0].id });
    f.advance(100);
    const t3 = f.create({ title: "T3" });
    f.advance(100);
    f.change(t3.id, "complete", { phaseId: t3.phases[0].id });

    // Only T3 remains hot; T1 and T2 moved to todos-cold
    expect(f.todos.rows.size).toBe(1);
    expect(f.todos.rows.has(t3.id)).toBe(true);
    expect(existsSync(path.join(f.directory, "todos-cold", `${t1.id}.json`))).toBe(true);
    expect(existsSync(path.join(f.directory, "todos-cold", `${t2.id}.json`))).toBe(true);

    // Delete meta.json and put a higher-coded cold card to prove cold scan is used on startup
    const metaPath = path.join(f.directory, "todos", "meta.json");
    rmSync(metaPath);
    const coldHighId = crypto.randomUUID();
    writeFileSync(
      path.join(f.directory, "todos-cold", `${coldHighId}.json`),
      JSON.stringify(makeLegacyDiskRow({ id: coldHighId, code: "T42", archived: true, status: "done", completedAt: 500 })),
    );

    const restarted = f.reopen({ maxHotArchived: 1 });
    expect(JSON.parse(readFileSync(metaPath, "utf8"))).toEqual({ version: 1, lastCode: 42 });
    const next = restarted.create({
      requestId: crypto.randomUUID(),
      title: "After cold scan",
      departmentId: "alpha",
      assigneeId: "alice",
      phases: [{ title: "Step" }],
    }).todo;
    expect(next.code).toBe("T43");
    expect(JSON.parse(readFileSync(metaPath, "utf8"))).toEqual({ version: 1, lastCode: 43 });

    // Also verify meta.lastCode wins when higher than both hot and cold
    writeFileSync(metaPath, JSON.stringify({ version: 1, lastCode: 100 }) + "\n");
    const restartedHigherMeta = f.reopen({ maxHotArchived: 1 });
    const next2 = restartedHigherMeta.create({
      requestId: crypto.randomUUID(),
      title: "After high meta",
      departmentId: "alpha",
      assigneeId: "alice",
      phases: [{ title: "Step" }],
    }).todo;
    expect(next2.code).toBe("T101");
  });
});

describe("bounded hot-archive rollover to todos-cold", () => {
  it("parses maxHotArchived from constructor option, OFFICE_MAX_HOT_ARCHIVED env var, and defaults to 200", () => {
    delete process.env.OFFICE_MAX_HOT_ARCHIVED;
    expect(fixture().todos.maxHotArchived).toBe(200);

    process.env.OFFICE_MAX_HOT_ARCHIVED = "15";
    expect(fixture().todos.maxHotArchived).toBe(15);

    process.env.OFFICE_MAX_HOT_ARCHIVED = "0";
    expect(fixture().todos.maxHotArchived).toBe(0);

    process.env.OFFICE_MAX_HOT_ARCHIVED = "-5";
    expect(fixture().todos.maxHotArchived).toBe(200);

    process.env.OFFICE_MAX_HOT_ARCHIVED = "not-a-number";
    expect(fixture().todos.maxHotArchived).toBe(200);

    process.env.OFFICE_MAX_HOT_ARCHIVED = "15";
    expect(fixture({ maxHotArchived: 3 }).todos.maxHotArchived).toBe(3);
    expect(fixture({ maxHotArchived: 0 }).todos.maxHotArchived).toBe(0);
  });

  it("evicts oldest archived cards by (completedAt || lastUpdateAt || createdAt || 0) tie-broken by id and removes from rows & requests", () => {
    const f = fixture({ maxHotArchived: 2 });
    const reqA = "req-a", reqB = "req-b", reqC = "req-c", reqD = "req-d";

    const a = f.create({ requestId: reqA, title: "A" });
    f.advance(100);
    f.change(a.id, "archive"); // archived without completedAt -> uses lastUpdateAt

    f.advance(100);
    const b = f.create({ requestId: reqB, title: "B" });
    f.advance(100);
    f.change(b.id, "complete", { phaseId: b.phases[0].id });

    f.advance(100);
    const c = f.create({ requestId: reqC, title: "C" });
    f.advance(100);
    f.change(c.id, "complete", { phaseId: c.phases[0].id });

    // Now 3 archived cards > maxHotArchived(2): A is oldest and should be evicted
    expect(f.todos.rows.has(a.id)).toBe(false);
    expect(f.todos.requests.has(reqA)).toBe(false);
    expect(f.todos.rows.has(b.id)).toBe(true);
    expect(f.todos.rows.has(c.id)).toBe(true);

    const coldDir = path.join(f.directory, "todos-cold");
    expect(statSync(coldDir).mode & 0o777).toBe(0o700);
    expect(existsSync(path.join(coldDir, `${a.id}.json`))).toBe(true);
    expect(existsSync(path.join(f.directory, "todos", `${a.id}.json`))).toBe(false);

    // Complete one more -> B should be evicted
    f.advance(100);
    const d = f.create({ requestId: reqD, title: "D" });
    f.advance(100);
    f.change(d.id, "complete", { phaseId: d.phases[0].id });

    expect(f.todos.rows.has(b.id)).toBe(false);
    expect(f.todos.requests.has(reqB)).toBe(false);
    expect(existsSync(path.join(coldDir, `${b.id}.json`))).toBe(true);
    expect([...f.todos.rows.keys()].sort()).toEqual([c.id, d.id].sort());
  });

  it("never evicts active cards (queued, running, paused) or cards with a running phase, even with maxHotArchived=0", () => {
    const f = fixture({ maxHotArchived: 0 });
    const queued = f.create({ title: "Queued" });
    const running = f.create({ title: "Running" });
    f.change(running.id, "start");
    const paused = f.create({ title: "Paused" });
    f.change(paused.id, "start");
    f.change(paused.id, "pause", { reason: "Waiting" });

    // Phase-mode task with one running phase
    const phased = f.create({
      title: "Phased running",
      executionMode: "phases",
      ownerId: "alice",
      phases: [{ title: "P1", assigneeId: "bob" }],
    });
    f.change(phased.id, "start", { phaseId: phased.phases[0].id, actorId: "bob" });

    // Complete a phase-mode task -> immediately evicted because maxHotArchived=0, but return value still succeeds
    const donePhased = f.create({
      title: "Phased done",
      executionMode: "phases",
      ownerId: "alice",
      phases: [{ title: "P1", assigneeId: "alice" }],
    });
    const completed = f.change(donePhased.id, "complete", { phaseId: donePhased.phases[0].id, actorId: "alice" });
    expect(completed.status).toBe("done");
    expect(completed.archived).toBe(true);
    expect(f.todos.rows.has(donePhased.id)).toBe(false);
    expect(existsSync(path.join(f.directory, "todos-cold", `${donePhased.id}.json`))).toBe(true);

    // All active cards remain hot
    expect(f.todos.rows.has(queued.id)).toBe(true);
    expect(f.todos.rows.has(running.id)).toBe(true);
    expect(f.todos.rows.has(paused.id)).toBe(true);
    expect(f.todos.rows.has(phased.id)).toBe(true);
  });

  it("rolls over overflow on startup after legacy completion auto-archive & code assignment, breaking timestamp ties by id", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "office-todos-startup-rollover-"));
    directories.push(directory);
    const todosDir = path.join(directory, "todos");
    mkdirSync(todosDir, { recursive: true, mode: 0o700 });

    const id1 = "00000000-0000-4000-8000-000000000001";
    const id2 = "00000000-0000-4000-8000-000000000002";
    const id3 = "00000000-0000-4000-8000-000000000003";

    // Two cards with identical completedAt (tie broken by id: id1 < id2), plus one newer done unarchived legacy card without code
    const phase1 = { id: crypto.randomUUID(), title: "Done", notes: "", elapsedMs: 100, startedAt: null, completedAt: 5000 };
    const phase2 = { id: crypto.randomUUID(), title: "Done", notes: "", elapsedMs: 100, startedAt: null, completedAt: 5000 };
    const phase3 = { id: crypto.randomUUID(), title: "Done", notes: "", elapsedMs: 100, startedAt: null, completedAt: 6000 };

    writeFileSync(path.join(todosDir, `${id1}.json`), JSON.stringify(makeLegacyDiskRow({
      id: id1, code: undefined, status: "done", archived: false, completedAt: null, phases: [phase1], createdAt: 1000,
    })));
    writeFileSync(path.join(todosDir, `${id2}.json`), JSON.stringify(makeLegacyDiskRow({
      id: id2, code: undefined, status: "done", archived: false, completedAt: null, phases: [phase2], createdAt: 1001,
    })));
    writeFileSync(path.join(todosDir, `${id3}.json`), JSON.stringify(makeLegacyDiskRow({
      id: id3, code: undefined, status: "done", archived: false, completedAt: null, phases: [phase3], createdAt: 1002,
    })));

    const todos = new OfficeTodos(directory, makeDeps(() => 10_000, { maxHotArchived: 1 }));

    // id1 and id2 should be evicted to cold (id1 < id2 tie-break, both 5000 < 6000); id3 stays hot
    expect([...todos.rows.keys()]).toEqual([id3]);
    expect(readdirSync(path.join(directory, "todos-cold")).sort()).toEqual([`${id1}.json`, `${id2}.json`]);

    // meta.json must have persisted lastCode = 3 before eviction
    expect(JSON.parse(readFileSync(path.join(todosDir, "meta.json"), "utf8"))).toEqual({ version: 1, lastCode: 3 });

    // Cold files must have received their assigned codes before eviction
    expect(JSON.parse(readFileSync(path.join(directory, "todos-cold", `${id1}.json`), "utf8")).code).toBe("T1");
    expect(JSON.parse(readFileSync(path.join(directory, "todos-cold", `${id2}.json`), "utf8")).code).toBe("T2");
    expect(todos.raw(id3).code).toBe("T3");
  });
});

describe("documentation write limit (3500 chars) with legacy compatibility", () => {
  it("enforces 3500-char limit on create and edit (legacy and phase-mode)", () => {
    const f = fixture();
    const okDoc = "a".repeat(3500);
    const badDoc = "a".repeat(3501);

    expect(() => f.create({ documentation: badDoc })).toThrow(/Documentation must contain 0–3500 characters \(got 3501, 1 over limit\)/);
    const legacy = f.create({ documentation: okDoc });
    expect(legacy.documentation.length).toBe(3500);
    expect(() => f.change(legacy.id, "edit", { documentation: badDoc })).toThrow(/Documentation must contain 0–3500 characters \(got 3501, 1 over limit\)/);
    expect(f.change(legacy.id, "edit", { documentation: okDoc }).documentation.length).toBe(3500);

    const phased = f.create({
      executionMode: "phases",
      ownerId: "alice",
      documentation: okDoc,
      phases: [{ title: "P1", assigneeId: "alice" }],
    });
    expect(() => f.change(phased.id, "edit", { actorId: "alice", documentation: badDoc })).toThrow(/Documentation must contain 0–3500 characters \(got 3501, 1 over limit\)/);
    expect(f.change(phased.id, "edit", { actorId: "alice", documentation: okDoc }).documentation.length).toBe(3500);
  });

  it("loads legacy cards with >3500-char documentation and allows reading and non-documentation updates", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "office-todos-legacy-doc-"));
    directories.push(directory);
    const todosDir = path.join(directory, "todos");
    mkdirSync(todosDir, { recursive: true, mode: 0o700 });

    const longDoc = "L".repeat(15_000);
    const id = crypto.randomUUID();
    const phaseId = crypto.randomUUID();
    writeFileSync(path.join(todosDir, `${id}.json`), JSON.stringify(makeLegacyDiskRow({
      id,
      code: "T7",
      documentation: longDoc,
      phases: [{ id: phaseId, title: "Work", notes: "", elapsedMs: 0, startedAt: null, completedAt: null }],
    })));

    let now = 20_000;
    const todos = new OfficeTodos(directory, makeDeps(() => now));

    // Readable via get()
    expect(todos.get({ id }).todo.documentation).toBe(longDoc);

    // Non-documentation edit succeeds and preserves existing long documentation
    const edited = todos.change({ id, revision: todos.raw(id).revision, title: "Updated title" }, "edit").todo;
    expect(edited.title).toBe("Updated title");
    expect(edited.documentation).toBe(longDoc);

    // start, pause, complete all succeed
    const started = todos.change({ id, revision: todos.raw(id).revision }, "start").todo;
    expect(started.status).toBe("running");
    now += 500;
    const paused = todos.change({ id, revision: todos.raw(id).revision, reason: "Break" }, "pause").todo;
    expect(paused.status).toBe("paused");
    now += 500;
    const completed = todos.change({ id, revision: todos.raw(id).revision, phaseId }, "complete").todo;
    expect(completed.status).toBe("done");
    expect(completed.documentation).toBe(longDoc);

    // Passing unchanged legacy documentation back in todo_edit succeeds
    const unchangedDoc = todos.change({ id, revision: todos.raw(id).revision, documentation: longDoc, title: "Updated again" }, "edit").todo;
    expect(unchangedDoc.documentation).toBe(longDoc);

    // Explicit modified documentation edit >3500 chars is still rejected
    expect(() => todos.change({ id, revision: todos.raw(id).revision, documentation: "x".repeat(3501) }, "edit")).toThrow(/0–3500 characters \(got 3501, 1 over limit\)/);
  });
});
