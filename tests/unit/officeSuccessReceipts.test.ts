import { createRequire } from "node:module";
import { expect, it } from "vitest";

const { handle } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");

for (const backend of ["codex", "antigravity"]) {
  async function read(name: string, args: object, source: object) {
    const calls: object[] = [];
    const response = await handle({ method: "tools/call", params: { name, arguments: args } }, {
      backend, call: async (_method: string, params: object) => { calls.push(params); return source; },
    });
    expect(response.isError).not.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("includeHistory");
    return JSON.parse(response.content[0].text);
  }

  it(backend + " preserves authority and recovers the end of active and closed submissions", async () => {
    const replyContext = { questions: [{ id: "origin", summary: "private source" }] };
    const report = "a".repeat(1992) + "END_LINK";
    const phase = { id: "p", title: "Check", status: "review", reviewerId: "manager", handlingAgentId: "manager",
      assigneeId: "worker", acceptanceManagerId: "owner", notes: "x".repeat(800), handoffId: "h" };
    const handoff = { id: "h", managerId: "manager", workerId: "worker", phaseId: "p", state: "review", report, replyContext };
    const raw = { todo: { id: "t", code: "T12", title: "Task", revision: 8, replyContext, documentation: "spec",
      phases: [phase], delegations: [handoff, { ...handoff, id: "previous", state: "accepted" }] } };
    const before = structuredClone(raw);
    const get = async (args: object) => (await read("todo_get", { id: "t", ...args }, raw)).todo;
    const brief = await get({ phaseId: "p", brief: true });
    expect(brief).toMatchObject({ id: "t", code: "T12", revision: 8,
      phases: [{ id: "p", handlingAgentId: "manager", reviewerId: "manager", handoffId: "h", acceptanceManagerId: "owner" }],
      delegations: [{ id: "h", managerId: "manager", workerId: "worker", state: "review" }] });
    expect(JSON.stringify(brief)).not.toMatch(/END_LINK|private source|previous/);
    const normal = await get({});
    expect(normal.delegations[0].report).toBe(report);
    const unscopedHistory = await get({ includeHistory: true });
    expect(unscopedHistory.delegations[0].reportTruncated).toBe(true);
    const scoped = await get({ phaseId: "p" });
    expect(scoped.documentation).toBe("spec");
    expect(scoped.delegations[0].report).toBe(report);
    const history = await get({ phaseId: "p", includeHistory: true });
    expect(history.delegations[1]).toMatchObject({ id: "previous", report });
    expect(history.phases[0].notes).toBe(phase.notes);
    expect(JSON.stringify([normal, unscopedHistory, scoped, history])).not.toContain("private source");
    expect(raw).toEqual(before);
  });

  it(backend + " keeps reporting lines and directory pointers without the catalogs", async () => {
    const catalog = { tool: "lookup", total: 1, entries: [{ name: "asset" }] };
    const org = { agentId: "a", companyTools: catalog, departments: [{ id: "d", assets: catalog,
      heads: [{ id: "h", name: "Head" }], members: [{ id: "a", reportsTo: ["h", "other"] }] }] };
    const result = await read("org_get", { actorId: "a" }, org);
    expect(await read("todo_organization", { actorId: "a" }, org)).toEqual(result);
    const pointer = { tool: "lookup", total: 1 };
    expect(result.companyTools).toEqual(pointer);
    expect(result.departments[0].assets).toEqual(pointer);
    expect(result.departments[0].members[0]).toMatchObject({ id: "a", reportsTo: ["h", "other"] });
    expect(catalog.entries).toHaveLength(1);
  });

  it(backend + " scopes wakeups before returning status or historical evidence", async () => {
    const list = await handle({ method: "tools/list" }, { backend, call: async () => ({}) });
    const schema = list.tools.find((tool: { name: string }) => tool.name === "schedule_list").inputSchema;
    expect(schema.required).toEqual(["actorId"]);
    expect(schema.properties.includeHistory.type).toBe("boolean");
    const task = { id: "s", threadId: "a", enabled: false, prompt: "old prompt", nextRunAt: null,
      runs: [{ status: "sent" }, { status: "failed", error: "lost acknowledgement" }] };
    const active = { ...task, id: "active", enabled: true, prompt: "current", runs: [] };
    const raw = { tasks: [task, active, { ...task, threadId: "b" }] };
    const result = await read("schedule_list", { actorId: "a" }, raw);
    expect(result.tasks).toEqual([{ id: "s", threadId: "a", enabled: false, nextRunAt: null,
      runs: [task.runs[1]], runsOmitted: 1, promptOmitted: true }, active]);
    expect((await read("schedule_list", { actorId: "a", includeHistory: true }, raw)).tasks).toEqual([task, active]);
  });
}
