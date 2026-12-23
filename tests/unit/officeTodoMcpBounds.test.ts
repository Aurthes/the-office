// @vitest-environment node
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const { modelResult } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("office-todo-mcp todo_get payload bounds", () => {
  it("keeps normal small cards and exact-boundary cards untouched with no spurious flags", () => {
    const exactDefault = {
      todo: {
        id: uuid(1),
        code: "T617",
        revision: 3,
        title: "Boundary task",
        status: "running",
        documentation: "d".repeat(3500),
        phases: [
          { id: uuid(10), title: "Active", status: "running", notes: "n".repeat(2000) },
        ],
        delegations: [
          {
            id: uuid(20),
            phaseId: uuid(10),
            state: "working",
            instructions: "i".repeat(2000),
            acceptanceCriteria: "a".repeat(2000),
            report: "r".repeat(2000),
            review: { accepted: false, notes: "v".repeat(2000) },
          },
        ],
        events: Array.from({ length: 15 }, (_, i) => ({ id: i, type: "tick" })),
      },
    };
    const defaultSnapshot = structuredClone(exactDefault);
    const defaultOut = modelResult("todo_get", { id: uuid(1) }, exactDefault);

    expect(defaultOut.todo.documentation).toBe("d".repeat(3500));
    expect(defaultOut.todo).not.toHaveProperty("documentationTruncated");
    expect(defaultOut.todo).not.toHaveProperty("documentationChars");
    expect(defaultOut.todo).not.toHaveProperty("events");
    expect(defaultOut.todo.phases[0]).toEqual(exactDefault.todo.phases[0]);
    expect(defaultOut.todo.phases[0]).not.toHaveProperty("notesTruncated");
    expect(defaultOut.todo.delegations[0]).toEqual({ ...exactDefault.todo.delegations[0], stage: "assigned" });
    expect(defaultOut.todo.delegations[0]).not.toHaveProperty("instructionsTruncated");
    expect(defaultOut.todo.delegations[0]).not.toHaveProperty("acceptanceCriteriaTruncated");
    expect(defaultOut.todo.delegations[0]).not.toHaveProperty("reportTruncated");
    expect(defaultOut.todo.delegations[0].review).not.toHaveProperty("notesTruncated");
    expect(exactDefault).toEqual(defaultSnapshot);

    const exactHistory = {
      todo: {
        id: uuid(2),
        code: "T618",
        revision: 4,
        title: "History boundary task",
        status: "running",
        documentation: "d".repeat(3500),
        phases: [
          { id: uuid(11), title: "Done", status: "done", notes: "n".repeat(1000) },
          { id: uuid(12), title: "Active", status: "running", notes: "m".repeat(1000) },
        ],
        delegations: Array.from({ length: 8 }, (_, i) => ({
          id: uuid(30 + i),
          phaseId: uuid(11),
          state: i < 7 ? "accepted" : "working",
          instructions: "i".repeat(1000),
          acceptanceCriteria: "a".repeat(1000),
          report: "r".repeat(1000),
          review: { accepted: true, notes: "v".repeat(1000) },
        })),
        events: Array.from({ length: 15 }, (_, i) => ({ id: i, type: "tick" })),
      },
    };
    const historySnapshot = structuredClone(exactHistory);
    const historyOut = modelResult("todo_get", { id: uuid(2), includeHistory: true }, exactHistory);

    expect(historyOut).not.toBe(exactHistory);
    expect(historyOut.todo).not.toBe(exactHistory.todo);
    expect(historyOut.todo).toEqual({ ...exactHistory.todo, delegations: exactHistory.todo.delegations.map(d => ({ ...d, stage: d.state === "accepted" ? "manager_accepted" : "assigned" })) });
    expect(historyOut.todo).not.toHaveProperty("documentationTruncated");
    expect(historyOut.todo).not.toHaveProperty("documentationChars");
    expect(historyOut.todo).not.toHaveProperty("eventsOmitted");
    expect(historyOut.todo).not.toHaveProperty("delegationsOmitted");
    expect(historyOut.todo.phases[0]).not.toHaveProperty("notesTruncated");
    expect(historyOut.todo.delegations[0]).not.toHaveProperty("instructionsTruncated");
    expect(historyOut.todo.delegations[0]).not.toHaveProperty("acceptanceCriteriaTruncated");
    expect(historyOut.todo.delegations[0]).not.toHaveProperty("reportTruncated");
    expect(historyOut.todo.delegations[0].review).not.toHaveProperty("notesTruncated");
    expect(exactHistory).toEqual(historySnapshot);
  });

  it("clips oversized doc, active phase notes, and active delegations in default mode while preserving pruning and immutability", () => {
    const raw = {
      todo: {
        id: uuid(3),
        code: "T619",
        revision: 9,
        title: "Oversized default task",
        status: "running",
        documentation: "D".repeat(9500),
        phases: [
          { id: uuid(101), title: "Done phase", status: "done", assigneeId: uuid(501), notes: "X".repeat(6000) },
          { id: uuid(102), title: "Active phase", status: "running", assigneeId: uuid(502), notes: "N".repeat(5200) },
          { id: uuid(103), title: "Short phase", status: "queued", notes: "short" },
        ],
        delegations: [
          {
            id: uuid(201),
            phaseId: uuid(101),
            state: "accepted",
            instructions: "A".repeat(7000),
            report: "B".repeat(7000),
          },
          {
            id: uuid(202),
            phaseId: uuid(102),
            state: "working",
            instructions: "I".repeat(2500),
            acceptanceCriteria: "C".repeat(2400),
            report: "short report",
            review: { accepted: false, notes: "V".repeat(2300) },
          },
          {
            id: uuid(203),
            phaseId: uuid(102),
            state: "review",
            instructions: "short instructions",
            report: "R".repeat(2100),
          },
        ],
        events: [{ id: 1, type: "created" }],
      },
    };
    const snapshot = structuredClone(raw);

    const out = modelResult("todo_get", { id: uuid(3) }, raw);

    expect(out.todo).not.toHaveProperty("events");
    expect(out.todo.documentation).toBe(`${"D".repeat(3500)}…`);
    expect(out.todo.documentationTruncated).toBe(true);
    expect(out.todo.documentationChars).toBe(9500);

    // Done phase stays collapsed; active oversized phase is clipped; short phase stays untouched.
    expect(out.todo.phases[0]).toEqual({
      id: uuid(101),
      title: "Done phase",
      status: "done",
      assigneeId: uuid(501),
      notesOmitted: true,
    });
    expect(out.todo.phases[1].notes).toBe(`${"N".repeat(2000)}…`);
    expect(out.todo.phases[1].notesTruncated).toBe(true);
    expect(out.todo.phases[2]).toEqual({ id: uuid(103), title: "Short phase", status: "queued", notes: "short" });
    expect(out.todo.phases[2]).not.toHaveProperty("notesTruncated");

    // Closed delegation collapsed; active delegations clipped independently per field.
    expect(out.todo.closedDelegations).toBe(1);
    expect(out.todo.delegations).toHaveLength(2);
    expect(out.todo.delegations[0].instructions).toBe(`${"I".repeat(2000)}…`);
    expect(out.todo.delegations[0].instructionsTruncated).toBe(true);
    expect(out.todo.delegations[0].acceptanceCriteria).toBe(`${"C".repeat(2000)}…`);
    expect(out.todo.delegations[0].acceptanceCriteriaTruncated).toBe(true);
    expect(out.todo.delegations[0].report).toBe("short report");
    expect(out.todo.delegations[0]).not.toHaveProperty("reportTruncated");
    expect(out.todo.delegations[0].review.notes).toBe(`${"V".repeat(2000)}…`);
    expect(out.todo.delegations[0].review.notesTruncated).toBe(true);
    expect(out.todo.delegations[0].review).not.toBe(raw.todo.delegations[1].review);
    expect(out.todo.delegations[1].instructions).toBe("short instructions");
    expect(out.todo.delegations[1]).not.toHaveProperty("instructionsTruncated");
    expect(out.todo.delegations[1].report).toBe(`${"R".repeat(2000)}…`);
    expect(out.todo.delegations[1].reportTruncated).toBe(true);

    // targetPhaseId clips the targeted phase notes and retains up to 4 recent closed delegations with full reports.
    const targeted = modelResult("todo_get", { id: uuid(3), phaseId: uuid(101) }, raw);
    expect(targeted.todo.totalPhases).toBe(3);
    expect(targeted.todo.phases).toHaveLength(1);
    expect(targeted.todo.phases[0].notes).toBe(`${"X".repeat(2000)}…`);
    expect(targeted.todo.phases[0].notesTruncated).toBe(true);
    expect(targeted.todo).not.toHaveProperty("closedDelegations");
    expect(targeted.todo.delegations).toHaveLength(1);
    expect(targeted.todo.delegations[0].id).toBe(uuid(201));
    expect(targeted.todo.delegations[0].report).toBe(`${"B".repeat(4000)}…`);
    expect(targeted.todo.delegations[0].reportTruncated).toBe(true);

    // Source object must never be mutated.
    expect(raw).toEqual(snapshot);
  });

  it("bounds includeHistory output for events, delegations (with phaseId scoping), doc, and phase notes without mutating source", () => {
    const phases = [
      { id: uuid(301), title: "P1", status: "done", notes: "P".repeat(2500) },
      { id: uuid(302), title: "P2", status: "running", notes: "short" },
    ];
    const delegations = Array.from({ length: 15 }, (_, i) => ({
      id: uuid(400 + i),
      phaseId: i < 12 ? phases[0].id : phases[1].id,
      state: i < 14 ? "accepted" : "working",
      instructions: `inst-${i}-` + "I".repeat(1500),
      acceptanceCriteria: `ac-${i}-` + "A".repeat(1500),
      report: `rep-${i}-` + "R".repeat(1500),
      review: { accepted: true, notes: `rev-${i}-` + "V".repeat(1500) },
    }));
    const events = Array.from({ length: 28 }, (_, i) => ({ id: i, type: "evt" }));
    const raw = {
      todo: {
        id: uuid(4),
        code: "T620",
        revision: 12,
        title: "History bounds test",
        status: "running",
        documentation: "H".repeat(5000),
        phases,
        delegations,
        events,
      },
    };
    const snapshot = structuredClone(raw);

    const out = modelResult("todo_get", { id: uuid(4), includeHistory: true }, raw);

    expect(out.todo.documentation).toBe(`${"H".repeat(3500)}…`);
    expect(out.todo.documentationTruncated).toBe(true);
    expect(out.todo.documentationChars).toBe(5000);

    expect(out.todo.events).toHaveLength(15);
    expect(out.todo.events[0]).toEqual({ id: 13, type: "evt" });
    expect(out.todo.events[14]).toEqual({ id: 27, type: "evt" });
    expect(out.todo.eventsOmitted).toBe(13);

    expect(out.todo.phases[0].notes).toBe(`${"P".repeat(1000)}…`);
    expect(out.todo.phases[0].notesTruncated).toBe(true);
    expect(out.todo.phases[1]).toEqual(phases[1]);
    expect(out.todo.phases[1]).not.toHaveProperty("notesTruncated");

    expect(out.todo.delegations).toHaveLength(8);
    expect(out.todo.delegationsOmitted).toBe(7);
    expect(out.todo.delegations[0].id).toBe(uuid(407));
    expect(out.todo.delegations[7].id).toBe(uuid(414));
    for (const d of out.todo.delegations) {
      expect(d.instructions.length).toBe(1001);
      expect(d.instructions.endsWith("…")).toBe(true);
      expect(d.instructionsTruncated).toBe(true);
      expect(d.acceptanceCriteria.length).toBe(1001);
      expect(d.acceptanceCriteriaTruncated).toBe(true);
      expect(d.report.length).toBe(1001);
      expect(d.report.endsWith("…")).toBe(true);
      expect(d.reportTruncated).toBe(true);
      expect(d.review.notes.length).toBe(1001);
      expect(d.review.notesTruncated).toBe(true);
    }

    // phaseId scoping in includeHistory mode caps scoped delegations (12 -> last 8, omitted 4).
    const scopedP1 = modelResult("todo_get", { id: uuid(4), includeHistory: true, phaseId: phases[0].id }, raw);
    expect(scopedP1.todo.delegations).toHaveLength(8);
    expect(scopedP1.todo.delegationsOmitted).toBe(4);
    expect(scopedP1.todo.delegations[0].id).toBe(uuid(404));
    expect(scopedP1.todo.delegations[7].id).toBe(uuid(411));

    // phaseId scoping with <= 8 delegations omits delegationsOmitted.
    const scopedP2 = modelResult("todo_get", { id: uuid(4), includeHistory: true, phaseId: phases[1].id }, raw);
    expect(scopedP2.todo.delegations).toHaveLength(3);
    expect(scopedP2.todo).not.toHaveProperty("delegationsOmitted");

    // Source object must never be mutated.
    expect(raw).toEqual(snapshot);
  });

  it("filters bookkeeping events before slicing in includeHistory and counts all omitted events accurately", () => {
    const events = [
      { id: 1, message: "To-do created" },
      { id: 2, message: "Agent turn completed; activity timer stopped" },
      { id: 3, message: "Task priority updated" },
      { id: 4, message: "Office restarted; activity timers stopped at the last checkpoint" },
      ...Array.from({ length: 18 }, (_, i) => ({ id: 10 + i, message: `Started phase: P${i}` })),
      { id: 99, message: "Agent switched task; activity timer stopped" },
    ];
    const raw = { todo: { id: uuid(55), code: "T621", revision: 2, title: "Bookkeeping filter", status: "running", phases: [], delegations: [], events } };
    const snapshot = structuredClone(raw);

    const out = modelResult("todo_get", { id: uuid(55), includeHistory: true }, raw);
    // 19 non-bookkeeping events (1 + 18) -> keeps last 15; total 23 -> 8 omitted (4 bookkeeping + 4 overflow).
    expect(out.todo.events).toHaveLength(15);
    expect(out.todo.events[0]).toEqual({ id: 13, message: "Started phase: P3" });
    expect(out.todo.events[14]).toEqual({ id: 27, message: "Started phase: P17" });
    expect(out.todo.eventsOmitted).toBe(8);
    expect(raw).toEqual(snapshot);

    // When only bookkeeping events are omitted (remaining <= 15), eventsOmitted still reflects filtered count.
    const smallRaw = {
      todo: {
        id: uuid(56),
        code: "T622",
        revision: 2,
        title: "Small bookkeeping filter",
        status: "running",
        phases: [],
        delegations: [],
        events: [
          { id: 1, message: "To-do created" },
          { id: 2, message: "Agent turn completed; activity timer stopped" },
          { id: 3, message: "Task priority updated" },
        ],
      },
    };
    const smallOut = modelResult("todo_get", { id: uuid(56), includeHistory: true }, smallRaw);
    expect(smallOut.todo.events).toEqual([{ id: 1, message: "To-do created" }]);
    expect(smallOut.todo.eventsOmitted).toBe(2);
  });

  it("tightly bounds a ~700 KB legacy card (100 events, 70 delegations, 32 KB doc) in both includeHistory and default modes", () => {
    const phases = Array.from({ length: 12 }, (_, i) => ({
      id: uuid(600 + i),
      title: `Legacy phase ${i + 1}`,
      status: i < 11 ? "done" : "running",
      assigneeId: uuid(700 + (i % 5)),
      notes: `Phase ${i + 1} notes: ` + "Detailed rollout and verification notes. ".repeat(120),
    }));
    const delegations = Array.from({ length: 70 }, (_, i) => ({
      id: uuid(800 + i),
      phaseId: phases[i % phases.length].id,
      managerId: uuid(900),
      workerId: uuid(700 + (i % 5)),
      state: i < 69 ? "accepted" : "working",
      createdAt: 1700000000000 + i * 1000,
      instructions: `Delegation ${i} instructions: ` + "Step-by-step legacy delegation instructions. ".repeat(95),
      report: `Delegation ${i} report: ` + "Verbose verification log and artifact dump. ".repeat(95),
    }));
    const events = Array.from({ length: 100 }, (_, i) => ({
      id: i,
      type: "phase.updated",
      at: 1700000000000 + i * 500,
      detail: `Event ${i}: ` + "Historical audit log payload entry. ".repeat(12),
    }));
    const legacyRaw = {
      todo: {
        id: uuid(999),
        code: "T100",
        revision: 320,
        title: "Legacy 700KB task card",
        status: "running",
        progress: 11,
        executionMode: "phases",
        documentation: "L".repeat(32_768),
        phases,
        delegations,
        events,
      },
    };
    const snapshot = structuredClone(legacyRaw);
    const rawBytes = Buffer.byteLength(JSON.stringify(legacyRaw));
    expect(rawBytes).toBeGreaterThan(650_000);

    const historyOut = modelResult("todo_get", { id: uuid(999), includeHistory: true }, legacyRaw);
    const historyBytes = Buffer.byteLength(JSON.stringify(historyOut));
    expect(historyOut.todo.documentation.length).toBe(3501);
    expect(historyOut.todo.documentationTruncated).toBe(true);
    expect(historyOut.todo.documentationChars).toBe(32_768);
    expect(historyOut.todo.events).toHaveLength(15);
    expect(historyOut.todo.eventsOmitted).toBe(85);
    expect(historyOut.todo.delegations).toHaveLength(8);
    expect(historyOut.todo.delegationsOmitted).toBe(62);
    for (const d of historyOut.todo.delegations) {
      expect(d.instructions.length).toBeLessThanOrEqual(1001);
      expect(d.report.length).toBeLessThanOrEqual(1001);
      expect(d.instructionsTruncated).toBe(true);
      expect(d.reportTruncated).toBe(true);
    }
    for (const p of historyOut.todo.phases) {
      expect(p.notes.length).toBeLessThanOrEqual(1001);
      expect(p.notesTruncated).toBe(true);
    }
    expect(historyBytes).toBeLessThan(60_000);

    const defaultOut = modelResult("todo_get", { id: uuid(999) }, legacyRaw);
    const defaultBytes = Buffer.byteLength(JSON.stringify(defaultOut));
    expect(defaultOut.todo).not.toHaveProperty("events");
    expect(defaultOut.todo.documentation.length).toBe(3501);
    expect(defaultOut.todo.documentationTruncated).toBe(true);
    expect(defaultOut.todo.documentationChars).toBe(32_768);
    expect(defaultOut.todo.closedDelegations).toBe(69);
    expect(defaultOut.todo.delegations).toHaveLength(1);
    expect(defaultOut.todo.delegations[0].instructions.length).toBe(2001);
    expect(defaultOut.todo.delegations[0].report.length).toBe(2001);
    expect(defaultBytes).toBeLessThan(15_000);

    expect(legacyRaw).toEqual(snapshot);
  });
});

it("reads phase status and current authority without loading reports or changing normal reads", () => {
  const todo = {id:"t",title:"Work",revision:7,executionMode:"phases",documentation:"long docs",
    phases:[{id:"p",title:"Verify",status:"running",assigneeId:"a",acceptanceManagerId:"m",handlingAgentId:"a",handoffId:"h",startedAt:0,notes:"details"},{id:"q",title:"Other"}],
    delegations:[{id:"h",phaseId:"p",managerId:"m",workerId:"a",state:"working",report:"report",delivery:{state:"sent",body:"long"}},{id:"old",phaseId:"p",state:"accepted"}]};
  const normal = modelResult("todo_get", {id:"t"}, {todo});
  const result = modelResult("todo_get", {id:"t",phaseId:"p",brief:true}, {todo});
  expect(result.todo).toMatchObject({brief:true,revision:7,phaseCount:2,phases:[{id:"p",timing:true,acceptanceManagerId:"m",handoffId:"h"}],delegations:[{id:"h",delivery:{state:"sent"}}]});
  expect(JSON.stringify(result)).not.toMatch(/long|details|report|Other|old/);
  expect(modelResult("todo_get",{id:"t"},{todo})).toEqual(normal);
  expect(modelResult("todo_get",{id:"t",brief:true,includeHistory:true},{todo}).todo.documentation).toBe("long docs");
});

it("retains up to 4 recent closed delegations with full reports on explicit phaseId read, exposes 3500-char docs, and mentions coordinators in recipientId", async () => {
  const { handle } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
  const catalog = await handle({ method: "tools/list" }, { verify: null });
  const sendSchema = catalog.tools.find((t: { name: string }) => t.name === "session_send").inputSchema.properties.threadId.description;
  expect(sendSchema).toContain("departments[].coordinators[].id");

  const todo = {
    id: uuid(70),
    title: "Option A review visibility",
    revision: 5,
    executionMode: "phases",
    documentation: "x".repeat(3500),
    phases: [{ id: uuid(71), title: "P1", status: "review" }],
    delegations: [
      ...Array.from({ length: 6 }, (_, i) => ({
        id: uuid(80 + i), phaseId: uuid(71), state: "accepted", report: `closed-report-${i}-` + "r".repeat(3000),
      })),
      { id: uuid(90), phaseId: uuid(71), state: "review", report: "active-report-" + "a".repeat(3000) },
    ],
  };

  const scoped = modelResult("todo_get", { id: uuid(70), phaseId: uuid(71) }, { todo });
  expect(scoped.todo.documentation.length).toBe(3500);
  expect(scoped.todo).not.toHaveProperty("documentationTruncated");
  // Keeps 4 most recent closed (82..85) + 1 active (90) = 5; omits 2 older closed (80, 81)
  expect(scoped.todo.closedDelegations).toBe(2);
  expect(scoped.todo.delegations.map((d: { id: string }) => d.id)).toEqual([uuid(82), uuid(83), uuid(84), uuid(85), uuid(90)]);
  expect(scoped.todo.delegations[0].report).toContain("closed-report-2-");
  expect(scoped.todo.delegations[0]).not.toHaveProperty("reportTruncated");

  // Without phaseId, all 6 closed delegations stay collapsed
  const full = modelResult("todo_get", { id: uuid(70) }, { todo });
  expect(full.todo.closedDelegations).toBe(6);
  expect(full.todo.delegations.map((d: { id: string }) => d.id)).toEqual([uuid(90)]);
});
