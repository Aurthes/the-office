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
        documentation: "d".repeat(8000),
        phases: [
          { id: uuid(10), title: "Active", status: "running", notes: "n".repeat(4000) },
        ],
        delegations: [
          {
            id: uuid(20),
            phaseId: uuid(10),
            state: "working",
            instructions: "i".repeat(4000),
            report: "r".repeat(4000),
          },
        ],
        events: Array.from({ length: 20 }, (_, i) => ({ id: i, type: "tick" })),
      },
    };
    const defaultSnapshot = structuredClone(exactDefault);
    const defaultOut = modelResult("todo_get", { id: uuid(1) }, exactDefault);

    expect(defaultOut.todo.documentation).toBe("d".repeat(8000));
    expect(defaultOut.todo).not.toHaveProperty("documentationTruncated");
    expect(defaultOut.todo).not.toHaveProperty("documentationChars");
    expect(defaultOut.todo).not.toHaveProperty("events");
    expect(defaultOut.todo.phases[0]).toEqual(exactDefault.todo.phases[0]);
    expect(defaultOut.todo.phases[0]).not.toHaveProperty("notesTruncated");
    expect(defaultOut.todo.delegations[0]).toEqual(exactDefault.todo.delegations[0]);
    expect(defaultOut.todo.delegations[0]).not.toHaveProperty("instructionsTruncated");
    expect(defaultOut.todo.delegations[0]).not.toHaveProperty("reportTruncated");
    expect(exactDefault).toEqual(defaultSnapshot);

    const exactHistory = {
      todo: {
        id: uuid(2),
        code: "T618",
        revision: 4,
        title: "History boundary task",
        status: "running",
        documentation: "d".repeat(12000),
        phases: [
          { id: uuid(11), title: "Done", status: "done", notes: "n".repeat(2000) },
          { id: uuid(12), title: "Active", status: "running", notes: "m".repeat(2000) },
        ],
        delegations: Array.from({ length: 10 }, (_, i) => ({
          id: uuid(30 + i),
          phaseId: uuid(11),
          state: i < 9 ? "accepted" : "working",
          instructions: "i".repeat(2000),
          report: "r".repeat(2000),
        })),
        events: Array.from({ length: 20 }, (_, i) => ({ id: i, type: "tick" })),
      },
    };
    const historySnapshot = structuredClone(exactHistory);
    const historyOut = modelResult("todo_get", { id: uuid(2), includeHistory: true }, exactHistory);

    expect(historyOut).not.toBe(exactHistory);
    expect(historyOut.todo).not.toBe(exactHistory.todo);
    expect(historyOut.todo).toEqual(exactHistory.todo);
    expect(historyOut.todo).not.toHaveProperty("documentationTruncated");
    expect(historyOut.todo).not.toHaveProperty("documentationChars");
    expect(historyOut.todo).not.toHaveProperty("eventsOmitted");
    expect(historyOut.todo).not.toHaveProperty("delegationsOmitted");
    expect(historyOut.todo.phases[0]).not.toHaveProperty("notesTruncated");
    expect(historyOut.todo.delegations[0]).not.toHaveProperty("instructionsTruncated");
    expect(historyOut.todo.delegations[0]).not.toHaveProperty("reportTruncated");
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
            instructions: "I".repeat(4500),
            report: "short report",
          },
          {
            id: uuid(203),
            phaseId: uuid(102),
            state: "review",
            instructions: "short instructions",
            report: "R".repeat(4100),
          },
        ],
        events: [{ id: 1, type: "created" }],
      },
    };
    const snapshot = structuredClone(raw);

    const out = modelResult("todo_get", { id: uuid(3) }, raw);

    expect(out.todo).not.toHaveProperty("events");
    expect(out.todo.documentation).toBe(`${"D".repeat(8000)}…`);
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
    expect(out.todo.phases[1].notes).toBe(`${"N".repeat(4000)}…`);
    expect(out.todo.phases[1].notesTruncated).toBe(true);
    expect(out.todo.phases[2]).toEqual({ id: uuid(103), title: "Short phase", status: "queued", notes: "short" });
    expect(out.todo.phases[2]).not.toHaveProperty("notesTruncated");

    // Closed delegation collapsed; active delegations clipped independently per field.
    expect(out.todo.closedDelegations).toBe(1);
    expect(out.todo.delegations).toHaveLength(2);
    expect(out.todo.delegations[0].instructions).toBe(`${"I".repeat(4000)}…`);
    expect(out.todo.delegations[0].instructionsTruncated).toBe(true);
    expect(out.todo.delegations[0].report).toBe("short report");
    expect(out.todo.delegations[0]).not.toHaveProperty("reportTruncated");
    expect(out.todo.delegations[1].instructions).toBe("short instructions");
    expect(out.todo.delegations[1]).not.toHaveProperty("instructionsTruncated");
    expect(out.todo.delegations[1].report).toBe(`${"R".repeat(4000)}…`);
    expect(out.todo.delegations[1].reportTruncated).toBe(true);

    // targetPhaseId also clips the targeted phase notes.
    const targeted = modelResult("todo_get", { id: uuid(3), phaseId: uuid(101) }, raw);
    expect(targeted.todo.totalPhases).toBe(3);
    expect(targeted.todo.phases).toHaveLength(1);
    expect(targeted.todo.phases[0].notes).toBe(`${"X".repeat(4000)}…`);
    expect(targeted.todo.phases[0].notesTruncated).toBe(true);
    expect(targeted.todo.closedDelegations).toBe(1);
    expect(targeted.todo.delegations).toEqual([]);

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
      instructions: `inst-${i}-` + "I".repeat(2500),
      report: `rep-${i}-` + "R".repeat(2500),
    }));
    const events = Array.from({ length: 28 }, (_, i) => ({ id: i, type: "evt" }));
    const raw = {
      todo: {
        id: uuid(4),
        code: "T620",
        revision: 12,
        title: "History bounds test",
        status: "running",
        documentation: "H".repeat(15000),
        phases,
        delegations,
        events,
      },
    };
    const snapshot = structuredClone(raw);

    const out = modelResult("todo_get", { id: uuid(4), includeHistory: true }, raw);

    expect(out.todo.documentation).toBe(`${"H".repeat(12000)}…`);
    expect(out.todo.documentationTruncated).toBe(true);
    expect(out.todo.documentationChars).toBe(15000);

    expect(out.todo.events).toHaveLength(20);
    expect(out.todo.events[0]).toEqual({ id: 8, type: "evt" });
    expect(out.todo.events[19]).toEqual({ id: 27, type: "evt" });
    expect(out.todo.eventsOmitted).toBe(8);

    expect(out.todo.phases[0].notes).toBe(`${"P".repeat(2000)}…`);
    expect(out.todo.phases[0].notesTruncated).toBe(true);
    expect(out.todo.phases[1]).toEqual(phases[1]);
    expect(out.todo.phases[1]).not.toHaveProperty("notesTruncated");

    expect(out.todo.delegations).toHaveLength(10);
    expect(out.todo.delegationsOmitted).toBe(5);
    expect(out.todo.delegations[0].id).toBe(uuid(405));
    expect(out.todo.delegations[9].id).toBe(uuid(414));
    for (const d of out.todo.delegations) {
      expect(d.instructions.length).toBe(2001);
      expect(d.instructions.endsWith("…")).toBe(true);
      expect(d.instructionsTruncated).toBe(true);
      expect(d.report.length).toBe(2001);
      expect(d.report.endsWith("…")).toBe(true);
      expect(d.reportTruncated).toBe(true);
    }

    // phaseId scoping in includeHistory mode caps scoped delegations (12 -> last 10, omitted 2).
    const scopedP1 = modelResult("todo_get", { id: uuid(4), includeHistory: true, phaseId: phases[0].id }, raw);
    expect(scopedP1.todo.delegations).toHaveLength(10);
    expect(scopedP1.todo.delegationsOmitted).toBe(2);
    expect(scopedP1.todo.delegations[0].id).toBe(uuid(402));
    expect(scopedP1.todo.delegations[9].id).toBe(uuid(411));

    // phaseId scoping with <= 10 delegations omits delegationsOmitted.
    const scopedP2 = modelResult("todo_get", { id: uuid(4), includeHistory: true, phaseId: phases[1].id }, raw);
    expect(scopedP2.todo.delegations).toHaveLength(3);
    expect(scopedP2.todo).not.toHaveProperty("delegationsOmitted");

    // Source object must never be mutated.
    expect(raw).toEqual(snapshot);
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
    expect(historyOut.todo.documentation.length).toBe(12001);
    expect(historyOut.todo.documentationTruncated).toBe(true);
    expect(historyOut.todo.documentationChars).toBe(32_768);
    expect(historyOut.todo.events).toHaveLength(20);
    expect(historyOut.todo.eventsOmitted).toBe(80);
    expect(historyOut.todo.delegations).toHaveLength(10);
    expect(historyOut.todo.delegationsOmitted).toBe(60);
    for (const d of historyOut.todo.delegations) {
      expect(d.instructions.length).toBeLessThanOrEqual(2001);
      expect(d.report.length).toBeLessThanOrEqual(2001);
      expect(d.instructionsTruncated).toBe(true);
      expect(d.reportTruncated).toBe(true);
    }
    for (const p of historyOut.todo.phases) {
      expect(p.notes.length).toBeLessThanOrEqual(2001);
      expect(p.notesTruncated).toBe(true);
    }
    expect(historyBytes).toBeLessThan(100_000);

    const defaultOut = modelResult("todo_get", { id: uuid(999) }, legacyRaw);
    const defaultBytes = Buffer.byteLength(JSON.stringify(defaultOut));
    expect(defaultOut.todo).not.toHaveProperty("events");
    expect(defaultOut.todo.documentation.length).toBe(8001);
    expect(defaultOut.todo.documentationTruncated).toBe(true);
    expect(defaultOut.todo.documentationChars).toBe(32_768);
    expect(defaultOut.todo.closedDelegations).toBe(69);
    expect(defaultOut.todo.delegations).toHaveLength(1);
    expect(defaultOut.todo.delegations[0].instructions.length).toBe(4001);
    expect(defaultOut.todo.delegations[0].report.length).toBe(4001);
    expect(defaultBytes).toBeLessThan(25_000);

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
