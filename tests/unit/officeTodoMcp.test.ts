// @vitest-environment node
import { createRequire } from "node:module";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
const { createGatewayClient } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
it("exposes bounded append independently from total plan length", () => {
  const { tools } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
  const edit = tools.find((tool: { name: string }) => tool.name === "todo_edit");
  expect(edit.inputSchema.properties.appendPhases).toMatchObject({ minItems: 1, maxItems: 20 });
  expect(edit.inputSchema.properties.appendPhases.items.properties).not.toHaveProperty("id");
  expect(edit.inputSchema.properties.phases).not.toHaveProperty("maxItems");
});
it("guides colleague-style handoffs and aligns MCP schema limits with shared TASK_FIELD_LIMITS", () => {
  const { tools } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
  const { TASK_FIELD_LIMITS } = createRequire(import.meta.url)("../../server/office-task-authoring.js");
  const create = tools.find((tool: { name: string }) => tool.name === "todo_create");
  const edit = tools.find((tool: { name: string }) => tool.name === "todo_edit");
  const complete = tools.find((tool: { name: string }) => tool.name === "todo_complete");
  const delegate = tools.find((tool: { name: string }) => tool.name === "todo_delegate");
  const submit = tools.find((tool: { name: string }) => tool.name === "todo_submit");
  const review = tools.find((tool: { name: string }) => tool.name === "todo_review");
  expect(TASK_FIELD_LIMITS).toMatchObject({
    documentation: 3500,
    instructions: 4000,
    report: 4000,
    acceptanceCriteria: 1600,
    phaseNotes: 1600,
    reviewNotes: 1600,
  });
  expect(create.inputSchema.properties.phases.items.properties).not.toHaveProperty("id");
  expect(edit.inputSchema.properties.phases.items.properties).toHaveProperty("id");
  expect(delegate.description).toContain("phaseId for phases");
  expect(submit.description).toContain("Include active handoffId or submit to acceptance manager");
  expect(review.description).toContain("exact handoffId");
  expect(create.inputSchema.properties.documentation).toMatchObject({ type: "string", maxLength: TASK_FIELD_LIMITS.documentation });
  expect(edit.inputSchema.properties.documentation).toMatchObject({ type: "string", maxLength: TASK_FIELD_LIMITS.documentation });
  expect(create.inputSchema.properties.phases.items.properties.notes).toMatchObject({ type: "string", maxLength: TASK_FIELD_LIMITS.phaseNotes });
  expect(edit.inputSchema.properties.phases.items.properties.notes).toMatchObject({ type: "string", maxLength: TASK_FIELD_LIMITS.phaseNotes });
  expect(edit.inputSchema.properties.appendPhases.items.properties.notes).toMatchObject({ type: "string", maxLength: TASK_FIELD_LIMITS.phaseNotes });
  expect(edit.inputSchema.properties.phasePatch.properties.notes).toMatchObject({ type: "string", maxLength: TASK_FIELD_LIMITS.phaseNotes });
  expect(complete.inputSchema.properties.notes).toMatchObject({ type: "string", minLength: 1, maxLength: TASK_FIELD_LIMITS.phaseNotes });
  expect(review.inputSchema.properties.notes).toMatchObject({ type: "string", minLength: 1, maxLength: TASK_FIELD_LIMITS.reviewNotes });
  expect(delegate.inputSchema.properties.instructions).toMatchObject({ minLength: 1, maxLength: TASK_FIELD_LIMITS.instructions, description: expect.stringContaining("executor chooses implementation") });
  expect(delegate.inputSchema.properties.acceptanceCriteria).toMatchObject({ type: "string", maxLength: TASK_FIELD_LIMITS.acceptanceCriteria });
  expect(delegate.inputSchema.properties.acceptanceCriteria).not.toHaveProperty("minLength");
  expect(submit.inputSchema.properties.report).toMatchObject({ type: "string", minLength: 1, maxLength: TASK_FIELD_LIMITS.report });
  for (const desc of [
    create.inputSchema.properties.documentation.description,
    create.inputSchema.properties.phases.items.properties.notes.description,
    complete.inputSchema.properties.notes.description,
    delegate.inputSchema.properties.instructions.description,
    delegate.inputSchema.properties.acceptanceCriteria.description,
    submit.inputSchema.properties.report.description,
    review.inputSchema.properties.notes.description,
  ]) {
    expect(desc).not.toMatch(/clear, dense bullets|prose paragraphs|no filler|evidence links?|Put long plans|Link long test/i);
  }
  expect(delegate.inputSchema.required).toEqual(["id", "revision", "actorId", "assigneeId", "instructions", "requestId"]);
  expect(submit.inputSchema.required).toEqual(["id", "revision", "actorId", "report", "requestId"]);
});
it("exposes nullable Owner metadata independently on create/edit/list without changing delegation inputs", () => {
  const { tools } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
  for (const name of ["todo_create", "todo_edit", "todo_list"]) {
    const schema = tools.find((tool: { name: string }) => tool.name === name).inputSchema;
    expect(schema.properties.ownerId).toMatchObject({ type: "string", nullable: true });
    expect(schema.properties.assigneeId).toBeTruthy(); expect(schema.required).not.toContain("ownerId");
  }
  expect(tools.find((tool: { name: string }) => tool.name === "todo_delegate").inputSchema.properties).not.toHaveProperty("ownerId");
});
const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
type RequestFrame = { id: string; method: string; params: { value?: number; parallel?: boolean; fail?: boolean } };
async function fixture(onCall: (ws: WebSocket, frame: RequestFrame) => void, options: { timeoutMs?: number; failAuth?: boolean } = {}) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  cleanup.push(() => { for (const ws of server.clients) ws.terminate(); return new Promise<void>(resolve => server.close(() => resolve())); });
  await once(server, "listening");
  const address = server.address() as { port: number }, url = `ws://127.0.0.1:${address.port}`;
  const counts = { connections: 0, auth: 0, calls: 0 };
  server.on("connection", ws => {
    counts.connections++;
    ws.on("message", raw => {
      const frame = JSON.parse(String(raw));
      if (frame.method === "connect") { counts.auth++; ws.send(JSON.stringify({ type: "res", id: frame.id, ok: !options.failAuth, error: { message: "Denied" } })); }
      else { counts.calls++; onCall(ws, frame); }
    });
  });
  const client = createGatewayClient({ address: url, token: "test-only", timeoutMs: options.timeoutMs || 1000 });
  cleanup.push(() => client.close());
  return { client, counts, url };
}
function reply(ws: WebSocket, frame: RequestFrame, payload: unknown) { ws.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload })); }
async function mcp(url: string) {
  const child = spawn(process.execPath, ["server/office-todo-mcp.js"], { env: { ...process.env, OFFICE_TASK_GATEWAY_URL: url, OFFICE_TASK_GATEWAY_TOKEN: "test-only" }, stdio: ["pipe", "pipe", "pipe"] });
  cleanup.push(() => { if (child.exitCode === null) child.kill(); });
  let serial = 0;
  const pending = new Map<number, (value: { content: Array<{ text: string }>; isError?: boolean }) => void>();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => { const frame = JSON.parse(line); pending.get(frame.id)?.(frame.result); pending.delete(frame.id); });
  return async (name: string, args: object) => {
    const id = ++serial;
    const response = new Promise<{ content: Array<{ text: string }>; isError?: boolean }>(resolve => pending.set(id, resolve));
    child.stdin.write(JSON.stringify({ id, method: name === "__list" ? "tools/list" : "tools/call", params: { name, arguments: args } }) + "\n");
    const result = await response;
    if (result.isError) throw new Error(result.content[0].text);
    if (name === "__list") return result;
    return JSON.parse(result.content[0].text);
  };
}
describe("compact model-facing Office information", () => {
  it("uses stable codes through actual MCP get/edit while returning UUIDs and keeping compact receipts", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "office-mcp-codes-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const { OfficeTodos } = createRequire(import.meta.url)("../../server/office-todos.js");
    const todos = new OfficeTodos(directory, { agents: () => ["alice", "bob"].map(id => ({ id, name: id })), projects: () => [] });
    const f = await fixture((ws, frame) => {
      try { const action = frame.method.slice(5); reply(ws, frame, ["create", "get", "list"].includes(action) ? todos[action](frame.params) : todos.change(frame.params, action)); }
      catch (error) { ws.send(JSON.stringify({ type: "res", id: frame.id, ok: false, error: { message: String(error) } })); }
    });
    const call = await mcp(f.url);
    const created = (await call("todo_create", { actorId: "alice", assigneeId: "alice", title: "Same title", priority: 12, requestId: "task-code", phases: [{ title: "Verify" }] })).todo;
    expect(created.priority).toBe(12); expect(created.code).toBe("T1"); expect(created.id).not.toBe("T1");
    const read = (await call("todo_get", { id: "T1" })).todo;
    expect(read.id).toBe(created.id); expect(read).not.toHaveProperty("events");
    const edited = (await call("todo_edit", { actorId: "alice", id: "T1", revision: read.revision, priority: 1, title: "Renamed" })).todo;
    expect(edited).toMatchObject({ id: created.id, code: "T1", priority: 1 }); expect(edited).not.toHaveProperty("documentation");
    expect((await call("todo_list", { query: "T1" })).todos[0]).toMatchObject({ id: created.id, code: "T1", priority: 1, title: "Renamed" });
    const delegated = (await call("todo_delegate", { actorId: "alice", id: "T1", revision: edited.revision, phaseId: created.phases[0].id, assigneeId: "bob", instructions: "Implement", acceptanceCriteria: "Verify", requestId: "delegate-code" })).todo;
    expect((await call("todo_edit", { actorId: "alice", id: "T1", revision: delegated.revision, title: "Shared edit" })).todo).toMatchObject({ id: created.id, code: "T1" });
  });
  it("completes nested handoffs using receipt revisions while keeping full evidence and UI records available", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "office-mcp-compact-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const { OfficeTodos } = createRequire(import.meta.url)("../../server/office-todos.js");
    const todos = new OfficeTodos(directory, { agents: () => ["alice", "bob", "carol"].map(id => ({ id, name: id })), projects: () => [], now: () => 1000 });
    const fullReplies: unknown[] = [];
    const f = await fixture((ws, frame) => {
      try {
        const action = frame.method.slice(5);
        const result = ["create", "get", "list"].includes(action) ? todos[action](frame.params) : todos.change(frame.params, action);
        fullReplies.push(result); reply(ws, frame, result);
      } catch (error) { ws.send(JSON.stringify({ type: "res", id: frame.id, ok: false, error: { message: String(error) } })); }
    });
    const call = await mcp(f.url), documentation = "Scope and restrictions. ".repeat(60).trim();
    let result = await call("todo_create", { actorId: "alice", assigneeId: "alice", requestId: "compact-create", title: "Implement one change", documentation, phases: [{ title: "Implement", notes: "Plan detail. ".repeat(60) }, { title: "Acceptance" }] });
    const id = result.todo.id, phaseIds = result.todo.phases.map((p: { id: string }) => p.id);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(Buffer.byteLength(JSON.stringify(fullReplies[0])) * 0.15);
    expect(result.todo).not.toHaveProperty("documentation"); expect(result.todo).not.toHaveProperty("events");
    const handoffStack: string[] = [];
    const change = async (action: string, actorId: string, extra = {}) => {
      const handoffId = ["submit", "review", "recall"].includes(action) ? handoffStack.at(-1) : undefined;
      result = await call("todo_" + action, { id, revision: result.todo.revision, actorId, phaseId: phaseIds[0], ...(handoffId ? { handoffId } : {}), ...extra });
      if (action === "delegate" && result.todo.handoffId) handoffStack.push(result.todo.handoffId);
      if (action === "review" && (extra as { accept?: boolean }).accept) handoffStack.pop();
      return result;
    };
    const scope = { instructions: "Implement only; no deployment", acceptanceCriteria: "Verify behavior and retain artifacts" };
    await change("delegate", "alice", { assigneeId: "bob", ...scope });
    expect(result.todo).toMatchObject({ id, phaseId: phaseIds[0], assigneeId: "bob", handoffId: handoffStack[0] });
    expect(result.todo).not.toHaveProperty("phases"); expect(result.todo).not.toHaveProperty("delegations");
    expect(result).not.toHaveProperty("next");
    expect(fullReplies.at(-1)).not.toHaveProperty("next");
    await change("delegate", "bob", { assigneeId: "carol", ...scope });
    expect(result.todo).toMatchObject({ id, phaseId: phaseIds[0], assigneeId: "carol", handoffId: handoffStack[1] });
    await expect(change("complete", "carol", { phaseId: phaseIds[0] })).rejects.toThrow(/acceptance/);
    await change("start", "carol");
    expect(result).not.toHaveProperty("next");
    await change("submit", "carol", { report: "Initial check passed. Retry coverage pending." });
    expect(result.todo).toMatchObject({ id, phaseId: phaseIds[0], phaseStatus: "review", handoffId: handoffStack[1], handoffState: "review" });
    expect(result.todo).not.toHaveProperty("phases"); expect(result.todo).not.toHaveProperty("delegations");
    const details = await call("todo_get", { id });
    expect(details.todo.phases[0]).toMatchObject({ assigneeId: "carol", reviewerId: "bob" });
    expect(details.todo.documentation).toBe(documentation); expect(details.todo).not.toHaveProperty("events");
    expect(details.todo.phases[0].notes).toContain("Plan detail");
    expect(details.todo.delegations[1]).toMatchObject({ ...scope, report: "Initial check passed. Retry coverage pending." });
    await change("review", "bob", { accept: false, notes: "Tell me when the result covers retries too." });
    expect(result).not.toHaveProperty("next");
    await change("submit", "carol", { report: "Behavior verified; artifact: result.json" });
    await change("review", "bob", { accept: true, notes: "Independently verified result.json" });
    expect(result.todo).toMatchObject({ phaseId: phaseIds[0], handoffState: "accepted" });
    expect(result).not.toHaveProperty("next");
    await change("submit", "bob", { report: "Nested result verified" });
    await change("review", "alice", { accept: true, notes: "Final behavior verified" });
    // A later round on the same route must not replay its earlier closed report.
    await change("reopen", "alice", { phaseId: phaseIds[0] });
    await change("delegate", "alice", { assigneeId: "bob", ...scope, requestId: "second-round" });
    let compact = (await call("todo_get", { id })).todo;
    expect(compact.closedDelegations).toBe(2);
    expect(compact.delegations).toHaveLength(1);
    expect(compact.delegations[0]).toMatchObject({ state: "working", ...scope });
    await change("submit", "bob", { report: "Latest verified report", requestId: "second-report" });
    compact = (await call("todo_get", { id })).todo;
    expect(compact.delegations[0]).toMatchObject({ report: "Latest verified report" });
    await change("review", "alice", { accept: true, notes: "Verified second round", requestId: "second-review" });
    await change("complete", "alice", { phaseId: phaseIds[1] });
    expect(result.todo).toMatchObject({ status: "done", archived: true, phaseId: phaseIds[1], phaseStatus: "done" });
    expect(todos.get({ id }).todo).toMatchObject({ status: "done", archived: true, assigneeId: "alice" });
    expect(todos.get({ id }).todo.phases[0].assigneeId).toBe("bob");
    await expect(call("todo_edit", { id, revision: 1, actorId: "alice", documentation: "Stale" })).rejects.toThrow(/changed/);
    const history = await call("todo_get", { id, includeHistory: true });
    const stored = todos.get({ id });
    expect(stored.todo.delegations[0].replyContext).toMatchObject({ taskId: id, phaseId: phaseIds[0] });
    const expected = structuredClone(stored);
    delete expected.todo.replyContext;
    for (const handoff of expected.todo.delegations) {
      delete handoff.replyContext;
      handoff.stage = "manager_accepted";
    }
    expect(history).toEqual(expected);
    expect(history.todo.delegations[0].report).toBe("Nested result verified");
    expect(history.todo.delegations[1].report).toBe("Behavior verified; artifact: result.json");
    expect(history.todo.events.length).toBeGreaterThan(5);
    const list = await call("todo_list", { status: "done", limit: 1 });
    expect(list).toMatchObject({ total: 1, limit: 1, todos: [{ id, phaseCount: 2, ownerId: "alice" }] });
    expect(list.todos[0]).not.toHaveProperty("phases"); expect(list.todos[0]).not.toHaveProperty("delegations");
    expect(todos.get({ id }).todo.documentation).toBe(documentation);
  });
});
describe("Office task MCP transport", () => {
  it.each(["question_context", "agent_state_get", "agent_state_save"])("rejects stale %s before opening a gateway connection", async name => {
    const calls: RequestFrame[] = [];
    const f = await fixture((ws, frame) => { calls.push(frame); reply(ws, frame, { answering: ["q-fixture"] }); });
    const child = spawn(process.execPath, ["server/office-todo-mcp.js"], { env: { ...process.env, OFFICE_TASK_GATEWAY_URL: f.url, OFFICE_TASK_GATEWAY_TOKEN: "test-only" }, stdio: ["pipe", "pipe", "pipe"] });
    cleanup.push(() => { if (child.exitCode === null) child.kill(); });
    const args = { actorId: "fixture", questions: [{ key: "q", summary: "Capacity scope" }], answering: ["q"], requestId: "semantic-q" };
    child.stdin.write(JSON.stringify({ id: 1, method: "tools/call", params: { name, arguments: args } }) + "\n");
    const [output] = await once(child.stdout, "data");
    expect(String(output)).toContain("Unknown Office task tool");
    expect(calls).toEqual([]);
    const exited = once(child, "exit"); child.stdin.end(); expect((await exited)[0]).toBe(0);
  });
  it("authenticates once and correlates parallel out-of-order replies", async () => {
    const waiting: RequestFrame[] = [];
    const f = await fixture((ws, frame) => {
      if (frame.params.parallel) { waiting.push(frame); if (waiting.length === 3) for (const row of waiting.reverse()) reply(ws, row, row.params.value); }
      else reply(ws, frame, frame.params.value);
    });
    for (let i = 0; i < 10; i++) expect(await f.client.call("todo.get", { value: i })).toBe(i);
    expect(await Promise.all([1, 2, 3].map(value => f.client.call("todo.get", { value, parallel: true })))).toEqual([1, 2, 3]);
    expect(f.counts).toEqual({ connections: 1, auth: 1, calls: 13 });
  });
  it("keeps a healthy connection after an individual tool error", async () => {
    const f = await fixture((ws, frame) => frame.params.fail ? ws.send(JSON.stringify({ type: "res", id: frame.id, ok: false, error: { message: "Stale revision" } })) : reply(ws, frame, "ok"));
    await expect(f.client.call("todo.edit", { fail: true })).rejects.toThrow("Stale revision");
    expect(await f.client.call("todo.get", {})).toBe("ok"); expect(f.counts.auth).toBe(1);
  });
  it.each(["disconnect", "timeout"])("never replays an uncertain mutation after %s; a new request reconnects", async failure => {
    const f = await fixture((ws, frame) => frame.method === "todo.edit" ? failure === "disconnect" && ws.terminate() : reply(ws, frame, "checked"), { timeoutMs: 200 });
    await expect(f.client.call("todo.edit", {})).rejects.toThrow(/outcome/);
    expect(f.counts.calls).toBe(1);
    expect(await f.client.call("todo.get", {})).toBe("checked");
    expect(f.counts).toEqual({ connections: 2, auth: 2, calls: 2 });
  });
  it("rejects all pending calls on auth failure and closes explicitly", async () => {
    const f = await fixture(() => {}, { failAuth: true });
    const outcomes = await Promise.allSettled([f.client.call("todo.get", {}), f.client.call("todo.list", {})]);
    expect(outcomes.every(value => value.status === "rejected" && value.reason.message === "Denied")).toBe(true);
    expect(f.counts.calls).toBe(0); f.client.close();
    await expect(f.client.call("todo.get", {})).rejects.toThrow("unavailable");
  });
  it("closes the persistent socket when Codex closes MCP stdin", async () => {
    const f = await fixture((ws, frame) => reply(ws, frame, "ok"));
    const child = spawn(process.execPath, ["server/office-todo-mcp.js"], { env: { ...process.env, OFFICE_TASK_GATEWAY_URL: f.url, OFFICE_TASK_GATEWAY_TOKEN: "test-only" }, stdio: ["pipe", "pipe", "pipe"] });
    cleanup.push(() => { if (child.exitCode === null) child.kill(); });
    child.stdin.write(JSON.stringify({ id: 1, method: "tools/call", params: { name: "todo_get", arguments: { id: "fixture" } } }) + "\n");
    const [output] = await once(child.stdout, "data"); expect(JSON.parse(String(output)).result.content[0].text).toBe('"ok"');
    const exited = once(child, "exit"); child.stdin.end(); expect((await exited)[0]).toBe(0);
  });
});

it("exposes and preserves watchers through actual MCP create/edit/get/list compact receipts", async () => {
  const { tools, } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
  for (const name of ["todo_create", "todo_edit"]) expect(tools.find((t: { name: string }) => t.name === name).inputSchema.properties.watcherIds).toMatchObject({ type: "array", items: { type: "string" } });
  const directory = mkdtempSync(path.join(os.tmpdir(), "office-mcp-watchers-")); cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const { OfficeTodos } = createRequire(import.meta.url)("../../server/office-todos.js");
  const todos = new OfficeTodos(directory, { agents: () => ["alice", "bob"].map(id => ({ id, name: id })), projects: () => [] });
  const f = await fixture((ws, frame) => { const action = frame.method.slice(5); reply(ws, frame, ["create", "get", "list"].includes(action) ? todos[action](frame.params) : todos.change(frame.params, action)); });
  const call = await mcp(f.url);
  const created = (await call("todo_create", { actorId: "alice", title: "Watched", watcherIds: ["bob", "bob"], requestId: "watcher-create", phases: [{ title: "Work" }] })).todo;
  expect(created.watcherIds).toEqual(["bob"]);
  const edited = (await call("todo_edit", { actorId: "alice", id: created.id, revision: created.revision, watcherIds: [] })).todo;
  expect(edited).toMatchObject({ id: created.id, watcherIds: [] });
  expect((await call("todo_get", { id: created.id })).todo).toMatchObject({ ownerId: "alice", watcherIds: [] });
  expect((await call("todo_list", {})).todos[0]).toMatchObject({ id: created.id, ownerId: "alice" });
  expect((await call("todo_list", {})).todos[0]).not.toHaveProperty("watcherIds");
});


it("reads a bounded department catalog and exact current details through the actual MCP bridge without task creation", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "department-assets-mcp-"));cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const { writeFileSync } = await import("node:fs");
  const { OfficeCompany } = createRequire(import.meta.url)("../../server/office-company");
  const entry = { kind: "tool", name: "Existing checker", summary: "Use for health checks", instructions: "example --readonly", source: "https://example.com", version: "1", status: "active" };
  const file = path.join(root, "settings.json");writeFileSync(file, JSON.stringify({ office: { "ws://localhost:18790": { departmentAssets: { dept: { checker: entry } } } } }));
  const store = { list: () => [{ id: "alice", name: "Alice", projectId: "dept" }], projects: () => [{ id: "dept", name: "Team" }], get: () => ({ id: "alice" }) };
  const company = new OfficeCompany(store, { settingsFile: file });
  const f = await fixture((ws, frame) => { try { expect(frame.method).toBe("todo.department_assets");reply(ws, frame, company.departmentAssets(frame.params)); } catch(error) { ws.send(JSON.stringify({ type: "res", id: frame.id, ok: false, error: { message: String(error) } })); } });
  const call = await mcp(f.url), args = { actorId: "alice", departmentId: "dept" };
  const catalog = await call("department_assets", args);expect(catalog.entries).toMatchObject([{ id: "checker", version: "1" }]);expect(catalog.entries[0]).not.toHaveProperty("instructions");
  expect((await call("department_assets", { ...args, assetId: "checker" })).entry).toEqual(entry);
  expect((await call("todo_department_assets", { ...args, assetId: "checker" })).entry).toEqual(entry);
  await expect(call("department_assets", { ...args, assetId: "missing" })).rejects.toThrow(/not found/);
  const { tools } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");expect(tools.find((t: { name: string }) => t.name === "department_assets").annotations.readOnlyHint).toBe(true);
});

it("routes discoverable direct contact through session.send with an explicit actor and no free sender name", async () => {
  const { tools } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
  const tool = tools.find((t: { name: string }) => t.name === "session_send");
  expect(tool.inputSchema.required).toEqual(["actorId", "threadId", "message", "requestId"]);
  expect(tool.inputSchema.properties).not.toHaveProperty("senderName");
  expect(tool.description).toContain("does not authenticate an individual");
  const received: unknown[] = [];
  const f = await fixture((ws, frame) => { received.push(frame); reply(ws, frame, { status: "started", turnId: "fixture-turn" }); });
  const call = await mcp(f.url), args = { actorId: "alice", threadId: "bob", message: "Exact content", requestId: "direct-one" };
  await expect(call("session_send", args)).resolves.toMatchObject({ turnId: "fixture-turn" });
  expect(received).toEqual([expect.objectContaining({ method: "session.send", params: args })]);
  await expect(call("session_send", { ...args, actorId: undefined })).rejects.toThrow(/actorId/);
  expect(received).toHaveLength(1);
});

it("makes scheduler CRUD discoverable and usable from two actual department contexts without extra model turns", async () => {
  const require = createRequire(import.meta.url);
  const { OfficeSchedules } = require("../../server/office-schedules.js");
  const { CodexOfficeStore } = require("../../server/codex-office-store.js");
  const { OfficeCompany } = require("../../server/office-company.js");
  const directory = mkdtempSync(path.join(os.tmpdir(), "office-mcp-wakeup-")); cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  let serial = 0;
  const nativeCalls: Array<{ method: string; params: unknown }> = [];
  const native = { ready: true, call: async (method: string, params: unknown) => { nativeCalls.push({ method, params }); return method === "thread/start" ? { thread: { id: "native-"+ ++serial } } : method === "turn/start" ? { turn: { id: "turn-"+ ++serial } } : {}; } };
  const store = new CodexOfficeStore(directory, native), actors: string[] = [], graph: Record<string, object> = {};
  for (const name of ["Department One", "Department Two"]) {
    const workspace = path.join(directory, name); mkdirSync(workspace);
    const project = (await store.createProject({ name, workspace, requestId: name })).project;
    const actor = (await store.createSession({ name: name+" executor", projectId: project.id, requestId: name+"-agent" })).threadId;
    actors.push(actor); graph[actor] = { title: "Worker", reportsTo: [] };
  }
  const settingsFile = path.join(directory, "settings.json"); writeFileSync(settingsFile, JSON.stringify({ office: { "ws://localhost:18790": { organization: graph } } }));
  const company = new OfficeCompany(store, { settingsFile }); store.companyContext = (actor: string) => company.forTurn(actor);
  const scheduler = new OfficeSchedules(directory, { getSession: (id: string) => store.get(id), canSend: async () => true, send: async () => ({ status: "started", turnId: "wake-turn" }) });
  const f = await fixture((ws, frame) => {
    void (async () => {
      const p = frame.params as unknown as Record<string, unknown>; // Existing protocol fixture payload.
      store.get(p.actorId);
      let result;
      if (frame.method === "schedule.list") result = { ...scheduler.list(), sessions: store.list() };
      else result = await store.once(p, () => frame.method === "schedule.create" ? { id: scheduler.create(p).task.id } : frame.method === "schedule.update" ? { id: scheduler.update(p).task.id } : scheduler.remove(p));
      reply(ws, frame, result);
    })().catch(error => ws.send(JSON.stringify({ type: "res", id: frame.id, ok: false, error: { message: error.message } })));
  });
  const call = await mcp(f.url), config = { name: "Same job check", prompt: "job-unique checkpoint; original task and Q", intervalMinutes: 1, firstRunAt: Date.now()+60000, enabled: true };
  for (const actor of actors) {
    const context = company.forTurn(actor); expect(context.departments).toHaveLength(1);
    await store.call("turn/start", { threadId: actor, input: [] });
    const payload = JSON.stringify(nativeCalls.at(-2));
    expect(payload).toContain(context.departments[0].name); expect(payload).not.toMatch(/recoverable job|now\+D\/2/);
    const discovered = await call("__list", {});
    expect(discovered.tools.filter((t: { name: string }) => t.name.startsWith("schedule_")).map((t: { name: string }) => t.name)).toEqual(["schedule_list", "schedule_create", "schedule_update", "schedule_delete"]);
    const input = { ...config, actorId: actor, threadId: actor, requestId: actor+"-create" };
    const created = await call("schedule_create", input); expect(await call("schedule_create", input)).toEqual(created);
    const own = await call("schedule_list", { actorId: actor }); expect(own.tasks).toHaveLength(1); expect(own).not.toHaveProperty("sessions");
    expect(own.tasks[0]).toMatchObject({ id: created.id, threadId: actor, nextRunAt: config.firstRunAt });
    const next = { ...input, id: created.id, firstRunAt: config.firstRunAt+30000, requestId: actor+"-rearm" };
    await call("schedule_update", next);
    expect((await call("schedule_list", { actorId: actor })).tasks[0].nextRunAt).toBe(next.firstRunAt);
    await expect(call("schedule_update", { id: created.id, actorId: actor, enabled: false, requestId: actor+"-bad" })).rejects.toThrow();
    const { intervalMinutes, firstRunAt, ...shared } = config; void intervalMinutes; void firstRunAt;
    const specified = { ...shared, actorId: actor, threadId: actor, id: created.id, invocations: [Date.now()+120000], requestId: actor+"-specified" };
    await call("schedule_update", specified); await call("schedule_update", specified);
    const read = (await call("schedule_list", { actorId: actor })).tasks[0];
    expect(read).toMatchObject({ invocations: specified.invocations, nextRunAt: specified.invocations[0], lastInvocationAt: null });
    expect(read).not.toHaveProperty("intervalMinutes"); expect(read).not.toHaveProperty("firstRunAt");
    await expect(call("schedule_update", { ...next, requestId: actor+"-old-client" })).rejects.toThrow(/Include invocations/);
    await expect(call("schedule_update", { ...specified, invocations: null, requestId: actor+"-invalid-times" })).rejects.toThrow(/Invocations/);
    const schema = discovered.tools.find((t: { name: string }) => t.name === "schedule_create").inputSchema;
    expect(schema.properties.invocations).toMatchObject({ type: "array", uniqueItems: true });
    for (const name of ["schedule_create", "schedule_update"]) {
      const tool = discovered.tools.find((t: { name: string }) => t.name === name);
      expect(tool.description).toContain("either invocations OR firstRunAt+intervalMinutes, never both");
      expect(tool.description).toContain("owned job wakeup");
      expect(tool.description).not.toContain("now+D/2");
      expect(tool.inputSchema).not.toHaveProperty("oneOf");
    }
    expect(schema.required).not.toContain("intervalMinutes");
    await expect(call("schedule_create", { ...input, actorId: "unknown", requestId: actor+"-unknown" })).rejects.toThrow();
  }
  expect(scheduler.list().tasks).toHaveLength(2);
  expect((await call("schedule_list", { actorId: actors[0], threadId: actors[1] })).tasks.map((t: { threadId: string }) => t.threadId)).toEqual([actors[1]]); // Existing target semantics, no new department ACL.
  await expect(call("schedule_list", {})).rejects.toThrow(/actorId/);
  await expect(call("schedule_list", { actorId: actors[0], threadId: null })).rejects.toThrow(/threadId/);
  const own = (await call("schedule_list", { actorId: actors[0] })).tasks[0];
  scheduler.runNow({ id: own.id }); await scheduler.tick();
  await expect(call("schedule_delete", { actorId: actors[0], id: own.id, requestId: "early-delete" })).rejects.toThrow(/finish/);
  await call("schedule_update", { name: config.name, prompt: config.prompt, invocations: own.invocations, actorId: actors[0], threadId: actors[0], id: own.id, enabled: false, requestId: "disable" });
  expect(scheduler.get(own.id).runs.at(-1).status).toBe("running");
  scheduler.turnEnded({ threadId: actors[0], turnId: "wake-turn", status: "completed" });
  await call("schedule_delete", { actorId: actors[0], id: own.id, requestId: "delete-after-turn" });
  expect((await call("schedule_list", { actorId: actors[0] })).tasks).toEqual([]);
  expect(nativeCalls.filter(c => c.method === "turn/start")).toHaveLength(2);
  scheduler.close();
});

it("exposes follow-up updates and explicit decisions without changing the list filter or execution controls", () => {
  const { tools } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
  const schema = (name: string) => tools.find((t: {name: string}) => t.name === name).inputSchema;
  expect(schema("todo_edit").properties.status).toMatchObject({ type: "string", enum: ["running", "paused"] });
  expect(schema("todo_edit").properties.phaseId).toBeTruthy();
  expect(schema("todo_pause").properties.needsUserDecision).toMatchObject({type:"boolean"});
  expect(schema("todo_list").properties.status.enum).toContain("all");
});

it("exposes and passes phasePatch/explicit removal/restore through the existing edit MCP without evidence-file reads", async()=>{
 const {tools,OfficeTodos}=Object.assign({},createRequire(import.meta.url)("../../server/office-todo-mcp.js"),createRequire(import.meta.url)("../../server/office-todos.js"));
 const schema=tools.find((t:{name:string})=>t.name==='todo_edit').inputSchema;
 expect(schema.properties.phasePatch.required).toEqual(['id']);expect(schema.properties.phases.description).toContain('Complete plan');
 expect(schema.properties.restorePhase).toEqual({ type: 'object', description: 'UI restore payload (optional).' });expect(schema.properties.removedPhaseIds.uniqueItems).toBe(true);
 const directory=mkdtempSync(path.join(os.tmpdir(),'mcp-phase-edit-'));cleanup.push(()=>rmSync(directory,{recursive:true,force:true}));
 const todos=new OfficeTodos(directory,{projects:()=>[],agents:()=>[{id:'alice',name:'Alice'}]});
 const task=todos.create({requestId:'r',actorId:'alice',executionMode:'phases',title:'Task',phases:[{title:'Build'},{title:'Accept'}]}).todo;
 const f=await fixture((ws,frame)=>{try{reply(ws,frame,todos.change(frame.params,'edit'))}catch(e){ws.send(JSON.stringify({type:'res',id:frame.id,ok:false,error:{message:String(e)}}))}});
 const call=await mcp(f.url),edit=(params:object)=>call('todo_edit',{id:task.id,revision:todos.raw(task.id).revision,actorId:'alice',...params});
 await edit({phasePatch:{id:task.phases[0].id,notes:'Local'}});expect(todos.raw(task.id).phases[0].notes).toBe('Local');expect(todos.raw(task.id).phases).toHaveLength(2);
 await expect(edit({phases:[task.phases[0]]})).rejects.toThrow(/removedPhaseIds/);
 const original=structuredClone(todos.raw(task.id).phases[1]);await edit({phases:[todos.raw(task.id).phases[0]],removedPhaseIds:[original.id]});
 await edit({restorePhase:{phase:original,index:1}});expect(todos.raw(task.id).phases[1]).toEqual(original);
});
it("exposes numeric priority for create/edit only with a bounded nullable contract", () => {
  const { tools } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
  for (const name of ["todo_create", "todo_edit"]) {
    const tool = tools.find((t: { name: string }) => t.name === name);
    expect(tool.inputSchema.properties.priority).toMatchObject({ type: "integer", nullable: true, minimum: 1, maximum: 999 });
  }
  expect(tools.find((t: { name: string }) => t.name === "todo_start").inputSchema.properties).not.toHaveProperty("priority");
});
it("keeps priority on real MCP compact edit/get/list for existing legacy and phased records", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "priority-mcp-")); cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const { OfficeTodos } = createRequire(import.meta.url)("../../server/office-todos.js");
  const todos = new OfficeTodos(directory, { agents: () => [{ id: "alice", name: "Alice" }], projects: () => [] });
  const tasks = [undefined, "phases"].map(executionMode => todos.create({ actorId: "alice", requestId: executionMode || "legacy", executionMode, title: "Priority fixture", priority: 12, phases: [{ title: "Work" }] }).todo);
  const f = await fixture((ws, frame) => {
    try { const action = frame.method.slice(5); reply(ws, frame, ["get", "list"].includes(action) ? todos[action](frame.params) : todos.change(frame.params, action)); }
    catch (error) { ws.send(JSON.stringify({ type: "res", id: frame.id, ok: false, error: { message: String(error) } })); }
  });
  const call = await mcp(f.url);
  for (const task of tasks) {
    const edited = (await call("todo_edit", { id: task.id, revision: task.revision, actorId: "alice", priority: 1 })).todo;
    expect(edited.priority).toBe(1);
    expect((await call("todo_get", { id: task.id })).todo.priority).toBe(1);
    expect((await call("todo_list", {})).todos.find((t: { id: string }) => t.id === task.id).priority).toBe(1);
  }
  const loaded = new OfficeTodos(directory, { agents: () => [{ id: "alice", name: "Alice" }], projects: () => [] });
  expect(tasks.map(t => loaded.get({ id: t.id }).todo.priority)).toEqual([1, 1]);
});
it("exposes optional normal/urgent delivery and narrow receipt discovery without changing required legacy fields", () => {
  const { tools } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
  for (const name of ["session_send", "todo_delegate", "todo_submit", "todo_review"]) {
    const schema = tools.find((tool: { name: string }) => tool.name === name).inputSchema;
    expect(schema.properties.urgency.enum).toEqual(["normal", "urgent"]);
    expect(schema.properties.urgentReason.maxLength).toBe(500);
    expect(schema.required).not.toContain("urgency");
  }
  const status = tools.find((tool: { name: string }) => tool.name === "delivery_status");
  expect(status.annotations.readOnlyHint).toBe(true);
  expect(status.inputSchema.required).toEqual(["actorId"]);
});
it("describes the direct assignment route and exposes the existing recorded reviewer without loosening active IDs", () => {
  const { tools } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
  const submit = tools.find((tool: { name: string }) => tool.name === "todo_submit");
  expect(submit.description).toContain("handoffId");
  expect(submit.description).toContain("acceptance manager");
  expect(submit.inputSchema.properties.report.description).toContain("new facts only");
  for (const name of ["todo_create", "todo_edit"]) {
    const schema = tools.find((tool: { name: string }) => tool.name === name).inputSchema;
    expect(schema.properties.phases.items.properties.acceptanceManagerId).toMatchObject({ type: "string", nullable: true });
  }
});

it.each(["codex", "antigravity"])("retires Agent State and keeps conversation checks on %s", async backend => {
  const { handle } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
  const calls: string[] = [];
  const options = { backend, meter: { enabled: false }, call: async (method: string) => calls.push(method) };
  const { tools } = await handle({ method: "tools/list" }, options);
  for (const name of ["agent_state_get", "agent_state_save"]) {
    expect(tools.some((t: { name: string }) => t.name === name)).toBe(false);
    await expect(handle({ method: "tools/call", params: { name, arguments: { actorId: "worker" } } }, options))
      .rejects.toThrow("Unknown Office task tool");
  }
  expect(calls).toEqual([]);
  for (const name of ["session_refresh", "session_refresh_checkpoint"]) {
    const { inputSchema } = tools.find((t: { name: string }) => t.name === name);
    expect(inputSchema.required).toEqual(expect.arrayContaining(["actorId", "requestId", "expectedVersion"]));
    expect(JSON.stringify(inputSchema)).not.toMatch(/stateVerified|stateRevision/);
    if (name === "session_refresh_checkpoint") {
      expect(inputSchema.required).toEqual(expect.arrayContaining(["turnId", "closedScope", "noUntrackedWork", "noPendingReports"]));
    }
  }
});
it('reads current company tools via its distinct read-only MCP bridge without mixing departments',async()=>{
 const root=mkdtempSync(path.join(os.tmpdir(),'company-tools-mcp-'));cleanup.push(()=>rmSync(root,{recursive:true,force:true}));const{OfficeCompany}=createRequire(import.meta.url)('../../server/office-company');const entry={kind:'tool',name:'Company core',summary:'Offline',instructions:'ranking-report',source:'inline',version:'1',status:'active'};const file=path.join(root,'settings.json');writeFileSync(file,JSON.stringify({office:{'ws://localhost:18790':{companyTools:{core:entry},departmentAssets:{dept:{wrapper:{...entry,name:'Local wrapper'}}}}}}));const store={list:()=>[{id:'alice',name:'Alice',projectId:'dept'}],projects:()=>[{id:'dept',name:'Team'}],get:()=>({id:'alice'})};const company=new OfficeCompany(store,{settingsFile:file});const f=await fixture((ws,frame)=>{expect(frame.method).toBe('todo.company_tools');reply(ws,frame,company.companyTools(frame.params));});const call=await mcp(f.url);expect((await call('company_tools',{actorId:'alice'})).entries.map((x:{id:string})=>x.id)).toEqual(['core']);expect((await call('company_tools',{actorId:'alice',assetId:'core'})).entry.instructions).toBe('ranking-report');expect((await call('todo_company_tools',{actorId:'alice',assetId:'core'})).entry.instructions).toBe('ranking-report');const{tools}=createRequire(import.meta.url)('../../server/office-todo-mcp.js');const tool=tools.find((t:{name:string})=>t.name==='company_tools');expect(tool.annotations.readOnlyHint).toBe(true);expect(tool.inputSchema.properties).not.toHaveProperty('departmentId');
});

describe("stale gateway token rejection on MCP startup", () => {
  async function rpcChild(url: string) {
    const child = spawn(process.execPath, ["server/office-todo-mcp.js"], {
      env: { ...process.env, OFFICE_TASK_GATEWAY_URL: url, OFFICE_TASK_GATEWAY_TOKEN: "stale-token" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanup.push(() => { if (child.exitCode === null) child.kill(); });
    let serial = 0;
    const pending = new Map<number, (frame: { result?: unknown; error?: { code: number; message: string } }) => void>();
    const lines = createInterface({ input: child.stdout });
    lines.on("line", line => {
      const frame = JSON.parse(line);
      pending.get(frame.id)?.(frame);
      pending.delete(frame.id);
    });
    return (method: string, params: object = {}) => {
      const id = ++serial;
      const response = new Promise<{ result?: unknown; error?: { code: number; message: string } }>(resolve => pending.set(id, resolve));
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      return response;
    };
  }

  it("rejects initialize and tools/list when Gateway explicitly rejects the token so stale persisted ACP MCP servers advertise zero tools", async () => {
    const f = await fixture(() => {}, { failAuth: true });
    const send = await rpcChild(f.url);
    const init = await send("initialize", { protocolVersion: "2024-11-05" });
    expect(init.error?.message).toBe("Denied");
    const list = await send("tools/list");
    expect(list.error?.message).toBe("Denied");
  });

  it("succeeds initialize and tools/list when Gateway accepts auth and tolerates transient ECONNREFUSED during startup", async () => {
    const f = await fixture(() => {});
    const okSend = await rpcChild(f.url);
    const okInit = await okSend("initialize", { protocolVersion: "2024-11-05" });
    expect(okInit.error).toBeUndefined();
    expect((okInit.result as { serverInfo?: { name?: string } })?.serverInfo?.name).toBe("office_tasks");
    const okList = await okSend("tools/list");
    expect(okList.error).toBeUndefined();
    expect(((okList.result as { tools?: unknown[] })?.tools || []).length).toBeGreaterThanOrEqual(31);
    expect(f.counts.auth).toBe(1);

    // Unreachable loopback port (ECONNREFUSED) is not an explicit auth rejection.
    const probe = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(probe, "listening");
    const unusedPort = (probe.address() as { port: number }).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const offlineSend = await rpcChild(`ws://127.0.0.1:${unusedPort}`);
    const offlineInit = await offlineSend("initialize", { protocolVersion: "2024-11-05" });
    expect(offlineInit.error).toBeUndefined();
    const offlineList = await offlineSend("tools/list");
    expect(offlineList.error).toBeUndefined();
    expect(((offlineList.result as { tools?: unknown[] })?.tools || []).length).toBeGreaterThanOrEqual(31);
  });
});

describe("compact Gemini-compatible MCP schemas and backend filtering", () => {
  it("keeps tools/list payloads within byte budgets and eliminates Gemini-stripped JSON Schema keywords", () => {
    const { tools, toolsForBackend } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
    const agyTools = toolsForBackend("antigravity");
    const allBytes = Buffer.byteLength(JSON.stringify({ tools }));
    const agyBytes = Buffer.byteLength(JSON.stringify({ tools: agyTools }));
    expect(tools).toHaveLength(34);
    expect(agyTools).toHaveLength(33);
    expect(allBytes).toBeLessThanOrEqual(20_000);
    expect(agyBytes).toBeLessThanOrEqual(19_500);
    const agyDiskBytes = agyTools.reduce(
      (sum: number, t: { name: string; description: string; inputSchema: unknown }) =>
        sum + Buffer.byteLength(JSON.stringify({ name: t.name, description: t.description, parameters: t.inputSchema })),
      0,
    );
    expect(agyDiskBytes).toBeLessThanOrEqual(16_500);
    for (const tool of tools) {
      expect(typeof tool.description).toBe("string");
      expect(tool.description.trim().length).toBeGreaterThanOrEqual(15);
    }
    const qTool = tools.find((tool: { name: string }) => tool.name === "question_context");
    expect(qTool).toBeUndefined();

    const issues: string[] = [];
    const walk = (node: unknown, loc: string) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach((v, i) => walk(v, `${loc}[${i}]`)); return; }
      const record = node as Record<string, unknown>;
      for (const bad of ["const", "oneOf", "anyOf", "not"]) if (Object.hasOwn(record, bad)) issues.push(`${loc}.${bad}`);
      if (Array.isArray(record.type)) issues.push(`${loc}.type=${JSON.stringify(record.type)}`);
      if (record.type === "null") issues.push(`${loc}.type="null"`);
      if (record.enum && !record.type) issues.push(`${loc}.enum without type`);
      for (const [k, v] of Object.entries(record)) walk(v, `${loc}.${k}`);
    };
    walk(tools, "tools");
    expect(issues).toEqual([]);

    const send = tools.find((tool: { name: string }) => tool.name === "session_send");
    expect(send.description).not.toMatch(/native Codex queue/i);

    for (const name of ["schedule_create", "schedule_update"]) {
      const tool = tools.find((entry: { name: string }) => entry.name === name);
      expect(tool.inputSchema.oneOf).toBeUndefined();
      expect(tool.inputSchema.required).not.toContain("intervalMinutes");
      expect(tool.inputSchema.properties.invocations.uniqueItems).toBe(true);
      expect(tool.description).toContain("either invocations OR firstRunAt+intervalMinutes, never both");
      expect(tool.description).toContain("owned job wakeup");
      expect(tool.description).not.toContain("now+D/2");
    }
  });

  it("hides only session_refresh_from on Antigravity while exposing manual/status/checkpoint refresh tools and keeping all 32 tools on Codex/default", async () => {
    const { tools, toolsForBackend, handle } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
    const hidden = ["session_refresh_from"];
    const exposedRefresh = ["session_refresh", "session_refresh_status", "session_refresh_checkpoint"];
    expect(toolsForBackend(undefined).map((t: { name: string }) => t.name)).toEqual(tools.map((t: { name: string }) => t.name));
    expect(toolsForBackend("codex")).toHaveLength(34);
    const agyNames = toolsForBackend("antigravity").map((t: { name: string }) => t.name);
    expect(agyNames).toHaveLength(33);
    for (const name of hidden) expect(agyNames).not.toContain(name);
    for (const name of exposedRefresh) expect(agyNames).toContain(name);

    const listedAgy = await handle({ method: "tools/list" }, { backend: "antigravity", verify: null });
    expect(listedAgy.tools).toHaveLength(33);
    for (const name of hidden) {
      await expect(handle({ id: 1, method: "tools/call", params: { name, arguments: { actorId: "alice" } } }, { backend: "antigravity", call: async () => ({}) })).rejects.toThrow("Unknown Office task tool");
    }
    const listedCodex = await handle({ method: "tools/list" }, { backend: "codex", verify: null });
    expect(listedCodex.tools).toHaveLength(34);

    // Verify OFFICE_MCP_BACKEND=antigravity over actual stdio MCP process.
    const f = await fixture(() => {});
    const child = spawn(process.execPath, ["server/office-todo-mcp.js"], {
      env: { ...process.env, OFFICE_TASK_GATEWAY_URL: f.url, OFFICE_TASK_GATEWAY_TOKEN: "test-only", OFFICE_MCP_BACKEND: "antigravity" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanup.push(() => { if (child.exitCode === null) child.kill(); });
    const lines = createInterface({ input: child.stdout });
    const pending = new Map<number, (frame: { result?: { tools?: Array<{ name: string }> } }) => void>();
    lines.on("line", line => { const frame = JSON.parse(line); pending.get(frame.id)?.(frame); pending.delete(frame.id); });
    const response = new Promise<{ result?: { tools?: Array<{ name: string }> } }>(resolve => pending.set(1, resolve));
    child.stdin.write(JSON.stringify({ id: 1, method: "tools/list", params: {} }) + "\n");
    const listed = (await response).result?.tools || [];
    expect(listed).toHaveLength(33);
    for (const name of hidden) expect(listed.some(t => t.name === name)).toBe(false);
    for (const name of exposedRefresh) expect(listed.some(t => t.name === name)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify({ tools: listed }))).toBeLessThanOrEqual(24_000);
  });

  it("still accepts null arguments on nullable fields at runtime", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "office-mcp-nulls-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const { OfficeTodos } = createRequire(import.meta.url)("../../server/office-todos.js");
    const todos = new OfficeTodos(directory, { agents: () => [{ id: "alice", name: "Alice" }], projects: () => [] });
    const f = await fixture((ws, frame) => {
      try { const action = frame.method.slice(5); reply(ws, frame, ["create", "get", "list"].includes(action) ? todos[action](frame.params) : todos.change(frame.params, action)); }
      catch (error) { ws.send(JSON.stringify({ type: "res", id: frame.id, ok: false, error: { message: String(error) } })); }
    });
    const call = await mcp(f.url);
    const created = (await call("todo_create", { actorId: "alice", ownerId: null, departmentId: null, priority: null, title: "Nullable", requestId: "null-create", phases: [{ title: "Step", assigneeId: null, acceptanceManagerId: null }] })).todo;
    expect(created.ownerId).toBeNull();
    expect(created.priority).toBeNull();
    const edited = (await call("todo_edit", { actorId: "alice", id: created.id, revision: created.revision, ownerId: null, priority: null })).todo;
    expect(edited.ownerId).toBeNull();
    expect(edited.priority).toBeNull();
  });
});

it.each(["codex", "antigravity"])("gives %s a conversational brief and preserves delivery problems", async backend => {
  const { handle } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
  const catalog = await handle({ method: "tools/list" }, { backend, verify: null });
  const brief = catalog.tools.find((tool: { name: string }) => tool.name === "todo_delegate").inputSchema.properties;
  expect(brief.instructions.description).toMatch(/executor chooses implementation/i);
  expect(brief.instructions.description).not.toMatch(/clear, dense bullets|prose paragraphs/i);
  expect(brief.acceptanceCriteria.description).not.toMatch(/clear, dense bullets|Link long/i);
  const field = (name: string, key: string) => catalog.tools.find((tool: { name: string }) => tool.name === name).inputSchema.properties[key].description;
  for (const name of ["session_send", "session_progress", "delivery_status"]) {
    expect(field(name, "threadId")).toMatch(/Office session ID.*directReports.*managers.*assigneeId.*workerId.*managerId.*task.*handoff.*native/);
  }
  expect(field("session_send", "message")).toContain("Do not resend assignments or reports.");
  expect(field("session_send", "message")).not.toMatch(/link details/i);
  expect(field("todo_submit", "report")).not.toMatch(/clear, dense bullets|evidence links?|material limits/i);
  for (const state of ["uncertain", "failed"]) {
    const call = async () => ({ todo: { id: "task", delegations: [{ id: "h", workerId: "bob", state: "working", delivery: { state } }] } });
    const reply = await handle({ method: "tools/call", params: { name: "todo_delegate", arguments: { assigneeId: "bob" } } }, { backend, call });
    const visible = JSON.parse(reply.content[0].text);
    expect(visible.todo.delivery.state).toBe(state);
    expect(visible).not.toHaveProperty("next");
  }
});

it.each(["codex", "antigravity"])("omits duplicate reply instructions on %s and keeps questions separate from submission", async backend => {
  const { handle } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const call = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === "session.send") return { status: "started" };
    const state = params.actorId === "lead" ? "review" : "working";
    return { todo: { id: "task", phases: [{ id: "phase", handoffId: "handoff" }], delegations: [{ id: "handoff", phaseId: "phase", workerId: "worker", state }] } };
  };
  const invoke = async (name: string, args: object) => {
    const reply = await handle({ method: "tools/call", params: { name, arguments: args } }, { backend, call });
    expect(reply.isError).not.toBe(true);
    return JSON.parse(reply.content[0].text);
  };
  const phase = { id: "task", phaseId: "phase", actorId: "worker", revision: 3 };
  expect(await invoke("todo_start", phase)).not.toHaveProperty("next");
  expect(await invoke("todo_start", { ...phase, actorId: "lead" })).not.toHaveProperty("next");
  const message = "I’m reconciling Friday’s total. Which ledger should I use?";
  await invoke("session_send", { actorId: "worker", threadId: "lead", message, requestId: "question" });
  expect(calls.map(c => c.method)).toEqual(["todo.start", "todo.start", "session.send"]);
  expect(calls[2].params.message).toBe(message);
  expect(JSON.stringify(calls)).not.toMatch(/Submit once|Never poll/);
});

describe("R2-C compact todo_* MCP mutation receipts", () => {
  it("cuts receipt size by >=75% on a 6-phase 5-delegation task across delegate/start/submit/review and covers all mutation shapes", () => {
    const { modelResult } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
    const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const head = uuid(99);
    const phases = Array.from({ length: 6 }, (_, i) => ({
      id: uuid(100 + i),
      title: `Phase ${i + 1}: Execute track ${i + 1} optimization`,
      completedAt: i < 4 ? 1796805000000 + i * 1000 : null,
      assigneeId: uuid(200 + i),
      status: i < 4 ? "done" : i === 4 ? "running" : "queued",
      handlingAgentId: uuid(200 + i),
      reviewerId: i === 4 ? head : null,
      handoffId: i === 4 ? uuid(304) : null,
    }));
    const delegations = Array.from({ length: 5 }, (_, i) => ({
      id: uuid(300 + i),
      phaseId: phases[i].id,
      managerId: head,
      workerId: uuid(200 + i),
      state: i < 4 ? "accepted" : "working",
      delivery: {
        recipientId: uuid(200 + i),
        requestId: `delegation-${uuid(400 + i)}`,
        state: "sent",
        sender: { source: "agent", id: head, name: "Office-Head" },
        urgency: "normal",
      },
    }));
    const raw = {
      todo: {
        id: uuid(1), code: "T518", revision: 24, executionMode: "phases", status: "running",
        archived: false, assigneeId: null, ownerId: head, watcherIds: [], priority: null,
        handlingAgentId: head, reviewerId: null, progress: 4, phases, delegations,
      },
      serverTime: 1796806793622,
    };
    // Baseline legacy mutation projection (dumped all phases + all delegations).
    const legacyBytes = Buffer.byteLength(JSON.stringify({
      ...raw,
      todo: {
        id: raw.todo.id, code: raw.todo.code, revision: raw.todo.revision, executionMode: raw.todo.executionMode,
        status: raw.todo.status, archived: raw.todo.archived, assigneeId: raw.todo.assigneeId, ownerId: raw.todo.ownerId,
        watcherIds: raw.todo.watcherIds, priority: raw.todo.priority, handlingAgentId: raw.todo.handlingAgentId,
        reviewerId: raw.todo.reviewerId, progress: raw.todo.progress,
        phases: raw.todo.phases.map(({ id, title, completedAt, assigneeId, status, handlingAgentId, reviewerId, handoffId }) => ({ id, title, completedAt, assigneeId, status, handlingAgentId, reviewerId, handoffId })),
        delegations: raw.todo.delegations.map(({ id, phaseId, managerId, workerId, state, delivery }) => ({ id, phaseId, managerId, workerId, state, delivery })),
      },
    }));

    const delegated = modelResult("todo_delegate", { id: uuid(1), revision: 23, actorId: head, phaseId: phases[4].id, assigneeId: uuid(204), instructions: "Do work", requestId: "r1" }, raw);
    expect(delegated).toEqual({
      todo: {
        id: uuid(1), code: "T518", revision: 24, status: "running", progress: 4,
        phaseId: phases[4].id, handoffId: delegations[4].id, assigneeId: uuid(204),
        handoffStage: "assigned", delivery: { requestId: delegations[4].delivery.requestId, state: "sent", stage: "unknown" },
      },
      serverTime: raw.serverTime,
    });

    const started = modelResult("todo_start", { id: uuid(1), revision: 24, actorId: uuid(204), phaseId: phases[4].id }, raw);
    expect(started).toEqual({
      todo: {
        id: uuid(1), code: "T518", revision: 24, status: "running", progress: 4,
        phaseId: phases[4].id, phaseStatus: "running", handoffId: delegations[4].id, handoffState: "working",
        handoffStage: "assigned", delivery: { requestId: delegations[4].delivery.requestId, state: "sent", stage: "unknown" },
      },
      serverTime: raw.serverTime,
    });

    const submitted = modelResult("todo_submit", { id: uuid(1), revision: 25, actorId: uuid(204), phaseId: phases[4].id, handoffId: delegations[4].id, report: "Done", requestId: "r2" }, raw);
    const reviewed = modelResult("todo_review", { id: uuid(1), revision: 26, actorId: head, phaseId: phases[4].id, handoffId: delegations[4].id, accept: true, notes: "OK", requestId: "r3" }, raw);
    const recalled = modelResult("todo_recall", { id: uuid(1), revision: 26, actorId: head, phaseId: phases[4].id, handoffId: delegations[4].id, reason: "Stop", requestId: "r4" }, raw);
    const paused = modelResult("todo_pause", { id: uuid(1), revision: 24, actorId: uuid(204), phaseId: phases[4].id, reason: "Wait" }, raw);
    const reopened = modelResult("todo_reopen", { id: uuid(1), revision: 24, actorId: head, phaseId: phases[0].id }, raw);
    const archived = modelResult("todo_archive", { id: uuid(1), revision: 24, actorId: head }, { ...raw, todo: { ...raw.todo, archived: true } });
    const restored = modelResult("todo_restore", { id: uuid(1), revision: 24, actorId: head }, { ...raw, todo: { ...raw.todo, archived: false } });

    for (const receipt of [delegated, started, submitted, reviewed]) {
      const afterBytes = Buffer.byteLength(JSON.stringify(receipt));
      expect(afterBytes).toBeLessThanOrEqual(legacyBytes * 0.25);
    }
    expect(recalled.todo).toMatchObject({ phaseId: phases[4].id, handoffId: delegations[4].id });
    expect(paused.todo).toMatchObject({ phaseId: phases[4].id, phaseStatus: "running" });
    expect(reopened.todo).toMatchObject({ phaseId: phases[0].id, phaseStatus: "done" });
    expect(archived.todo).toEqual({ id: uuid(1), code: "T518", revision: 24, status: "running", progress: 4, archived: true });
    expect(restored.todo).toEqual({ id: uuid(1), code: "T518", revision: 24, status: "running", progress: 4, archived: false });

    const created = modelResult("todo_create", { actorId: head, title: "Task", phases: phases.map(p => ({ title: p.title })), requestId: "r0" }, raw);
    expect(created.todo).toEqual({
      id: uuid(1), code: "T518", revision: 24, status: "running", progress: 4, executionMode: "phases",
      phases: phases.map(({ id, title, status, assigneeId }) => ({ id, title, status, assigneeId })),
    });
    expect(created.todo).not.toHaveProperty("delegations");

    const editLocal = modelResult("todo_edit", { id: uuid(1), revision: 24, actorId: head, phasePatch: { id: phases[4].id, notes: "Note" } }, raw);
    expect(editLocal.todo).toEqual({ id: uuid(1), code: "T518", revision: 24, status: "running", progress: 4, phaseId: phases[4].id, phaseStatus: "running" });
    expect(editLocal.todo).not.toHaveProperty("phases");
    expect(editLocal.todo).not.toHaveProperty("delegations");

    const editAppend = modelResult("todo_edit", { id: uuid(1), revision: 24, actorId: head, appendPhases: [{ title: "Extra" }] }, raw);
    expect(editAppend.todo.phases).toHaveLength(6);
    expect(editAppend.todo.phases[0]).toEqual({ id: phases[0].id, title: phases[0].title, status: phases[0].status, assigneeId: phases[0].assigneeId });
    expect(editAppend.todo).not.toHaveProperty("delegations");

    // todo_get remains full & readable (with closed delegations collapsed and done phases compacted by default).
    const fullGet = modelResult("todo_get", { id: uuid(1) }, raw);
    expect(fullGet.todo.phases).toHaveLength(6);
    expect(fullGet.todo.closedDelegations).toBe(4);
    expect(fullGet.todo.delegations).toEqual([{ ...delegations[4], stage: "assigned", delivery: { ...delegations[4].delivery, stage: "unknown" } }]);
  });

  it("prunes closed (accepted/recalled) delegations in todo_get by default, preserves active ones, supports includeHistory, and reduces size >=80%", async () => {
    const { tools, modelResult, handle } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
    const getTool = tools.find((tool: { name: string }) => tool.name === "todo_get");
    expect(getTool.inputSchema.properties.includeHistory).toMatchObject({
      type: "boolean",
      description: expect.any(String),
    });
    expect(getTool.inputSchema.required).toEqual(["id"]);

    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const managerId = uuid(100);
    const phases = Array.from({ length: 10 }, (_, i) => ({
      id: uuid(200 + i),
      title: `Phase ${i + 1}`,
      notes: `Concise phase ${i + 1} summary.`,
      status: i < 5 ? "done" : i === 5 ? "running" : "queued",
      assigneeId: uuid(300 + (i % 4)),
      acceptanceManagerId: managerId,
      elapsedMs: i < 5 ? 60_000 : 10_000,
    }));
    const heavyProse = (label: string) => `${label}: ` + "Detailed historical delegation context, verification logs, and review prose. ".repeat(65);
    const delegations = [
      ...Array.from({ length: 5 }, (_, i) => ({
        id: uuid(400 + i),
        phaseId: phases[i].id,
        managerId,
        workerId: uuid(300 + (i % 4)),
        state: "accepted",
        createdAt: 1700000000000 + i * 1000,
        submittedAt: 1700000000500 + i * 1000,
        acceptedAt: 1700000000900 + i * 1000,
        instructions: heavyProse(`instructions-${i}`),
        acceptanceCriteria: heavyProse(`criteria-${i}`),
        report: heavyProse(`report-${i}`),
        review: { accepted: true, notes: heavyProse(`review-${i}`) },
        questions: [{ id: `q-${i}`, summary: heavyProse(`question-${i}`) }],
        delivery: { status: "delivered", uid: `del-${i}` },
      })),
      {
        id: uuid(405),
        phaseId: phases[5].id,
        managerId,
        workerId: uuid(301),
        state: "working",
        createdAt: 1700000010000,
        submittedAt: null,
        instructions: "Active phase instructions",
        acceptanceCriteria: "Active phase criteria",
        report: null,
        review: null,
        questions: [{ id: "q-active", summary: "Active question" }],
        delivery: { status: "delivered", uid: "del-active" },
      },
    ];
    const raw10Phase = {
      todo: {
        id: uuid(1),
        code: "T518",
        revision: 42,
        title: "10-phase optimization task",
        status: "running",
        progress: 5,
        executionMode: "phases",
        documentation: "Shared task spec.",
        phases,
        delegations,
        events: Array.from({ length: 20 }, (_, i) => ({ id: i, type: "event", detail: "x".repeat(120) })),
      },
    };

    const pruned = modelResult("todo_get", { id: uuid(1) }, raw10Phase);
    const full = modelResult("todo_get", { id: uuid(1), includeHistory: true }, raw10Phase);

    expect(pruned.todo).not.toHaveProperty("events");
    const active = { ...delegations[5], stage: "assigned", delivery: { ...delegations[5].delivery, stage: "unknown" } };
    expect(pruned.todo.delegations).toEqual([active]);
    expect(pruned.todo.closedDelegations).toBe(5);
    for (let i = 0; i < 5; i += 1) {
      expect(pruned.todo.phases[i]).toEqual({
        id: phases[i].id,
        title: phases[i].title,
        status: "done",
        assigneeId: phases[i].assigneeId,
        notesOmitted: true,
      });
    }
    expect(pruned.todo.phases[5]).toEqual(phases[5]);
    expect(full.todo.events).toEqual(raw10Phase.todo.events.slice(-15));
    expect(full.todo.eventsOmitted).toBe(5);
    expect(full.todo.phases).toEqual(raw10Phase.todo.phases);
    expect(full.todo.delegations).toHaveLength(6);
    for (let i = 0; i < 5; i += 1) {
      expect(full.todo.delegations[i].instructions).toBe(`${delegations[i].instructions.slice(0, 1000)}…`);
      expect(full.todo.delegations[i].instructionsTruncated).toBe(true);
      expect(full.todo.delegations[i].report).toBe(`${delegations[i].report!.slice(0, 1000)}…`);
      expect(full.todo.delegations[i].reportTruncated).toBe(true);
    }
    expect(full.todo.delegations[5]).toEqual(active);

    // Optional phaseId filter scopes to that single phase (full details) + its delegations.
    const singlePhase = modelResult("todo_get", { id: uuid(1), phaseId: phases[5].id }, raw10Phase);
    expect(singlePhase.todo.totalPhases).toBe(10);
    expect(singlePhase.todo.phases).toEqual([phases[5]]);
    expect(singlePhase.todo.delegations).toEqual([active]);
    expect(singlePhase.todo).not.toHaveProperty("closedDelegations");

    // Measure before/after JSON byte size on the 10-phase task (5 accepted + 1 active delegation).
    const beforeBytes = Buffer.byteLength(JSON.stringify(full));
    const afterBytes = Buffer.byteLength(JSON.stringify(pruned));
    const reduction = (beforeBytes - afterBytes) / beforeBytes;
    expect(reduction).toBeGreaterThanOrEqual(0.8);

    // Also verify recalled + review states and that handle() strips includeHistory before forwarding to gateway.
    const mixedRaw = {
      todo: {
        id: uuid(2),
        code: "T519",
        revision: 3,
        status: "running",
        phases: [phases[0], phases[1]],
        delegations: [
          {
            id: uuid(501),
            phaseId: phases[0].id,
            managerId,
            workerId: uuid(300),
            state: "recalled",
            createdAt: 1700000020000,
            submittedAt: null,
            recalledAt: 1700000020500,
            instructions: "Recalled instructions",
            acceptanceCriteria: "Recalled criteria",
            report: null,
            review: { reason: "Recalled" },
            questions: [{ id: "q-rec" }],
            delivery: { status: "delivered" },
          },
          {
            id: uuid(502),
            phaseId: phases[1].id,
            managerId,
            workerId: uuid(301),
            state: "review",
            createdAt: 1700000030000,
            submittedAt: 1700000030500,
            instructions: "Review instructions",
            acceptanceCriteria: "Review criteria",
            report: "Submitted report awaiting review",
            review: null,
            questions: [{ id: "q-rev" }],
            delivery: { status: "delivered" },
          },
        ],
      },
    };
    const mixedPruned = modelResult("todo_get", { id: uuid(2) }, mixedRaw);
    expect(mixedPruned.todo.closedDelegations).toBe(1);
    const staged = mixedRaw.todo.delegations.map(d => ({
      ...d, stage: d.state === "review" ? "submitted" : "recalled", delivery: { ...d.delivery, stage: "unknown" },
    }));
    expect(mixedPruned.todo.delegations).toEqual([staged[1]]);

    const forwarded: Array<{ method: string; params: Record<string, unknown> }> = [];
    const callMock = async (method: string, params: Record<string, unknown>) => {
      forwarded.push({ method, params });
      return mixedRaw;
    };
    const defaultRes = await handle({ id: 1, method: "tools/call", params: { name: "todo_get", arguments: { id: uuid(2), phaseId: phases[1].id, includeHistory: false } } }, { call: callMock });
    const historyRes = await handle({ id: 2, method: "tools/call", params: { name: "todo_get", arguments: { id: uuid(2), includeHistory: true } } }, { call: callMock });
    expect(forwarded).toEqual([
      { method: "todo.get", params: { id: uuid(2) } },
      { method: "todo.get", params: { id: uuid(2) } },
    ]);
    const parsedDefault = JSON.parse(defaultRes.content[0].text);
    expect(parsedDefault.todo.totalPhases).toBe(2);
    expect(parsedDefault.todo.phases).toEqual([phases[1]]);
    expect(parsedDefault.todo.delegations).toEqual([staged[1]]);
    expect(JSON.parse(historyRes.content[0].text)).toEqual({ ...mixedRaw, todo: { ...mixedRaw.todo, delegations: staged } });
  });

  it("M2: compacts todo_list, org_get (and legacy todo_organization), delivery_status, and trims todo_edit.restorePhase schema", () => {
    const { tools, modelResult } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");

    // (b) todo_list -> compact operational row fields (-75%+)
    const rawTodoList = {
      todos: Array.from({ length: 10 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(100 + i).padStart(12, "0")}`,
        code: `T${500 + i}`,
        title: `Task ${i}`,
        status: i === 0 ? "done" : "running",
        revision: 10 + i,
        priority: i === 1 ? 1 : null,
        ownerId: "owner-1",
        ownerName: "Office-Head",
        ownerAvailable: true,
        assigneeId: i % 2 === 0 ? "worker-1" : null,
        assigneeName: i % 2 === 0 ? "worker1" : null,
        assigneeAvailable: true,
        handlingAgentId: i === 2 ? "worker-2" : (i % 2 === 0 ? "worker-1" : "owner-1"),
        handlingAgentName: "Agent",
        handlingAgentAvailable: true,
        runningPhaseId: i === 2 ? "phase-run-2" : null,
        archived: i === 0,
        departmentId: "dept-1",
        departmentName: "office",
        watcherIds: [],
        documentation: "Detailed spec prose. ".repeat(40),
        phases: [{ id: "p1", title: "P1", notes: "Notes. ".repeat(20) }, { id: "p2", title: "P2", notes: "Notes. ".repeat(20) }],
        delegations: [{ id: "d1", state: "working", instructions: "Do work. ".repeat(30) }],
        replyContext: { questions: [{ id: "q1", summary: "Q1" }] },
        createdAt: 1796800000000,
        updatedAt: 1796800001000,
        savedAt: 1796800001000,
        lastUpdateAt: 1796800001000,
        elapsedMs: 123456,
        progress: 1,
      })),
      total: 10,
      offset: 0,
      limit: 10,
      nextCursor: "cur-1",
      hasMore: false,
      serverTime: 1796809999000,
      agents: Array.from({ length: 40 }, (_, i) => ({ id: `agent-${i}`, name: `Agent ${i}`, available: true })),
      departments: Array.from({ length: 8 }, (_, i) => ({ id: `dept-${i}`, name: `Dept ${i}` })),
    };
    const compactList = modelResult("todo_list", {}, rawTodoList);
    expect(compactList).not.toHaveProperty("agents");
    expect(compactList).not.toHaveProperty("departments");
    const withRoster = modelResult("todo_list", { includeRoster: true }, rawTodoList);
    expect(withRoster.agents).toHaveLength(40);
    expect(withRoster.departments).toHaveLength(8);
    expect(compactList).toMatchObject({ total: 10, offset: 0, limit: 10, nextCursor: "cur-1", hasMore: false, serverTime: 1796809999000 });
    expect(compactList.todos[0]).toEqual({
      id: rawTodoList.todos[0].id,
      code: "T500",
      title: "Task 0",
      status: "done",
      revision: 10,
      ownerId: "owner-1",
      assigneeId: "worker-1",
      phaseCount: 2,
      archived: true,
    });
    expect(compactList.todos[1]).toEqual({
      id: rawTodoList.todos[1].id,
      code: "T501",
      title: "Task 1",
      status: "running",
      revision: 11,
      priority: 1,
      ownerId: "owner-1",
      handlingAgentId: "owner-1",
      phaseCount: 2,
    });
    expect(compactList.todos[2]).toMatchObject({
      assigneeId: "worker-1",
      handlingAgentId: "worker-2",
      runningPhaseId: "phase-run-2",
    });
    const todoListReduction = 1 - Buffer.byteLength(JSON.stringify(compactList)) / Buffer.byteLength(JSON.stringify(rawTodoList));
    expect(todoListReduction).toBeGreaterThanOrEqual(0.75);

    // (d) org_get (and legacy todo_organization) -> compactCompanyContext
    const ceoId = "00000000-0000-4000-8000-000000000001";
    const rawOrg = {
      agentId: "w-1",
      title: "Worker",
      managers: [{ id: "h-1", name: "Office-Head", title: "Head", departmentId: "d-1", extra: "drop" }],
      directReports: [],
      companyTools: { tool: "office_tasks.company_tools", total: 0, entries: [], more: 0 },
      departments: [{
        id: "d-1",
        name: "office",
        description: "Office dept",
        heads: [{ id: "h-1", name: "Office-Head", title: "Head" }],
        members: [
          { id: "h-1", name: "Office-Head", title: "Head", reportsTo: [ceoId] },
          { id: "w-1", name: "worker1", title: "Worker", reportsTo: ["h-1"] },
          { id: "w-2", name: "worker2", title: "Worker", reportsTo: ["h-1", ceoId] },
        ],
        assets: { tool: "office_tasks.department_assets", total: 0, entries: [], more: 0 },
      }],
    };
    const compactOrg = modelResult("org_get", { actorId: "w-1" }, rawOrg);
    expect(modelResult("todo_organization", { actorId: "w-1" }, rawOrg)).toEqual(compactOrg);
    expect(compactOrg).not.toHaveProperty("companyTools");
    expect(compactOrg.departments[0]).not.toHaveProperty("assets");
    expect(compactOrg.departments[0].heads[0]).toEqual({ id: "h-1", name: "Office-Head" });
    expect(compactOrg.departments[0].members[0]).toEqual({ id: "h-1", name: "Office-Head", title: "Head" });
    expect(compactOrg.departments[0].members[1]).toEqual({ id: "w-1", name: "worker1", title: "Worker" });
    expect(compactOrg.departments[0].members[2]).toEqual({ id: "w-2", name: "worker2", title: "Worker", reportsTo: ["h-1", ceoId] });
    expect(Buffer.byteLength(JSON.stringify(compactOrg))).toBeLessThan(Buffer.byteLength(JSON.stringify(rawOrg)));

    // (e) delivery_status -> strips null/undefined/empty noise while preserving all operational status fields
    const rawDelivery = {
      deliveries: [
        { deliveryId: "del-1", recipient: "w-1", status: "sent", state: "sent", batchId: "b-1", taskId: "t-1", phaseId: "p-1", handoffId: "h-1", result: { turnId: "tu-1", empty: null }, error: null, lastWait: null },
        { deliveryId: "del-2", recipient: "w-2", status: "uncertain", batchId: null, taskId: null, phaseId: null, handoffId: null, result: null, error: "timeout", lastWait: { gate: "readiness", reasons: ["active-turn"], extra: "" } },
      ],
      inbox: {
        pending: 0,
        queued: 0,
        uncertain: 1,
        statusTool: "office_tasks.delivery_status",
        waits: [{ recipient: "w-1", sourceUID: "s-1", gate: "readiness", reasons: ["active-turn"], error: null }],
        error: null,
      },
      batches: [{ batchId: "b-1", recipient: "w-1", status: "sent", deliveryIds: ["del-1"], result: { turnId: "tu-1" }, error: null }],
    };
    const compactDel = modelResult("delivery_status", { actorId: "h-1" }, rawDelivery);
    expect(compactDel.inbox).toEqual({
      pending: 0,
      queued: 0,
      uncertain: 1,
      waits: [{ recipient: "w-1", sourceUID: "s-1", gate: "readiness", reasons: ["active-turn"] }],
    });
    expect(compactDel.deliveries[0]).toEqual({
      deliveryId: "del-1", stage: "turn_linked",
      recipient: "w-1",
      status: "sent",
      state: "sent",
      batchId: "b-1",
      taskId: "t-1",
      phaseId: "p-1",
      handoffId: "h-1",
      result: { turnId: "tu-1" },
    });
    expect(compactDel.deliveries[1]).toEqual({
      deliveryId: "del-2", stage: "uncertain",
      recipient: "w-2",
      status: "uncertain",
      error: "timeout",
      lastWait: { gate: "readiness", reasons: ["active-turn"] },
    });
    expect(compactDel.batches[0]).toEqual({ stage: "turn_linked", batchId: "b-1", recipient: "w-1", status: "sent", deliveryIds: ["del-1"], result: { turnId: "tu-1" } });
    expect(Buffer.byteLength(JSON.stringify(compactDel))).toBeLessThan(Buffer.byteLength(JSON.stringify(rawDelivery)));

    // (2) todo_edit.restorePhase schema trimmed cleanly
    const editTool = tools.find((tool: { name: string }) => tool.name === "todo_edit");
    expect(editTool.inputSchema.properties.restorePhase).toEqual({ type: "object", description: "UI restore payload (optional)." });
    expect(Buffer.byteLength(JSON.stringify(editTool.inputSchema.properties.restorePhase))).toBeLessThan(100);
  });

  it("omits plaintext/formatting/evidence-link baselines from the entire MCP catalog and accepts minimal cards", () => {
    const { tools } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
    const { OfficeTodos } = createRequire(import.meta.url)("../../server/office-todos.js");
    const serialized = JSON.stringify(tools);
    expect(serialized).not.toMatch(/clear, dense bullets|prose paragraphs|no filler|evidence links?|Put long plans|Link long test|link details|status-mirror|material limits/i);

    const directory = mkdtempSync(path.join(os.tmpdir(), "office-minimal-card-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const todos = new OfficeTodos(directory, {
      agents: () => [{ id: "lead", name: "Lead" }, { id: "dev", name: "Dev" }],
      projects: () => [],
    });
    const created = todos.create({
      actorId: "lead",
      title: "Minimal",
      documentation: "",
      requestId: "min-create",
      executionMode: "phases",
      phases: [{ title: "P1", notes: "" }, { title: "P2", assigneeId: "lead" }],
    }).todo;
    expect(created.documentation).toBe("");
    const delegated = todos.change({
      id: created.id,
      revision: created.revision,
      actorId: "lead",
      assigneeId: "dev",
      phaseId: created.phases[0].id,
      instructions: "Fix bug",
      requestId: "min-delegate",
    }, "delegate").todo;
    const handoffId = delegated.delegations[0].id;
    const submitted = todos.change({
      id: created.id,
      revision: delegated.revision,
      actorId: "dev",
      phaseId: created.phases[0].id,
      handoffId,
      report: "Done",
      requestId: "min-submit",
    }, "submit").todo;
    const reviewed = todos.change({
      id: created.id,
      revision: submitted.revision,
      actorId: "lead",
      phaseId: created.phases[0].id,
      handoffId,
      accept: true,
      notes: "OK",
      requestId: "min-review",
    }, "review").todo;
    expect(reviewed.phases[0].status).toBe("done");
    const started = todos.change({
      id: created.id,
      revision: reviewed.revision,
      actorId: "lead",
      phaseId: created.phases[1].id,
    }, "start").todo;
    const completed = todos.change({
      id: created.id,
      revision: started.revision,
      actorId: "lead",
      phaseId: created.phases[1].id,
      notes: "Done",
    }, "complete").todo;
    expect(completed.status).toBe("done");
  });

  it("exposes only canonical non-task tool names in tools/list while forwarding legacy todo_* aliases in tools/call", async () => {
    const { handle, gatewayMethods } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
    const pairs: Array<[string, string, string, Record<string, unknown>]> = [
      ["org_get", "todo_organization", "todo.organization", { actorId: "a-1" }],
      ["org_recruit", "todo_recruit", "todo.recruit", { actorId: "h-1", name: "New", reason: "Busy", requestId: "r-1" }],
      ["org_rename", "todo_rename", "todo.rename", { actorId: "h-1", agentId: "a-1", name: "Renamed", requestId: "r-2" }],
      ["company_tools", "todo_company_tools", "todo.company_tools", { actorId: "a-1" }],
      ["department_assets", "todo_department_assets", "todo.department_assets", { actorId: "a-1", departmentId: "d-1" }],
    ];

    const list = await handle({ method: "tools/list" }, { verify: null });
    const listedNames = new Set(list.tools.map((tool: { name: string }) => tool.name));
    for (const [canonical, legacy, rpcMethod] of pairs) {
      expect(listedNames.has(canonical)).toBe(true);
      expect(listedNames.has(legacy)).toBe(false);
      expect(gatewayMethods.has(rpcMethod)).toBe(true);
    }

    for (const [canonical, legacy, rpcMethod, args] of pairs) {
      const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
      const call = async (method: string, params: Record<string, unknown>) => {
        seen.push({ method, params });
        return { ok: true, method };
      };
      const canonicalRes = await handle({ method: "tools/call", params: { name: canonical, arguments: args } }, { call, verify: null });
      const legacyRes = await handle({ method: "tools/call", params: { name: legacy, arguments: args } }, { call, verify: null });
      expect(canonicalRes.isError).toBeUndefined();
      expect(legacyRes.isError).toBeUndefined();
      const canonicalPayload = JSON.parse(canonicalRes.content[0].text);
      const legacyPayload = JSON.parse(legacyRes.content[0].text);
      expect(canonicalPayload).toMatchObject({ ok: true, method: rpcMethod });
      expect(legacyPayload).toEqual(canonicalPayload);
      expect(seen).toEqual([
        { method: rpcMethod, params: args },
        { method: rpcMethod, params: args },
      ]);
    }
  });

  it("exposes optional parentTaskId on todo_create and preserves parentTaskId/parentTask/childTasks in compactTodo, todo_list, and todo_get", async () => {
    const { handle, modelResult } = createRequire(import.meta.url)("../../server/office-todo-mcp.js");
    const list = await handle({ method: "tools/list" }, { verify: null });
    const createTool = list.tools.find((t: { name: string }) => t.name === "todo_create");
    expect(createTool.inputSchema.properties.parentTaskId).toEqual({ type: "string" });
    expect(createTool.inputSchema.required).not.toContain("parentTaskId");
    expect(Buffer.byteLength(JSON.stringify({ tools: list.tools }))).toBeLessThanOrEqual(20_000);

    const parentSummary = { id: "p-1", code: "T10", title: "Parent Goal", status: "running" };
    const childSummaries = [
      { id: "c-1", code: "T11", title: "Child One", status: "queued" },
      { id: "c-2", code: "T12", title: "Child Two", status: "done" },
    ];

    // todo_create compact mutation keeps parentTaskId and parentTask when set, omits when absent
    const createdChild = modelResult("todo_create", { parentTaskId: "T10" }, {
      todo: { id: "c-1", code: "T11", revision: 1, status: "queued", executionMode: "phases", parentTaskId: "p-1", parentTask: parentSummary, phases: [{ id: "ph-1", title: "P1", status: "queued", assigneeId: null }] },
    });
    expect(createdChild.todo.parentTaskId).toBe("p-1");
    expect(createdChild.todo.parentTask).toEqual(parentSummary);

    const createdStandalone = modelResult("todo_create", {}, {
      todo: { id: "s-1", code: "T13", revision: 1, status: "queued", executionMode: "phases", phases: [{ id: "ph-2", title: "P1", status: "queued", assigneeId: null }] },
    });
    expect(createdStandalone.todo).not.toHaveProperty("parentTaskId");
    expect(createdStandalone.todo).not.toHaveProperty("parentTask");

    // todo_list compact rows keep parentTaskId/parentTask/childTasks when present and omit when absent
    const listOut = modelResult("todo_list", {}, {
      todos: [
        { id: "p-1", code: "T10", title: "Parent Goal", status: "running", revision: 2, childTasks: childSummaries, phases: [{ id: "ph-0" }] },
        { id: "c-1", code: "T11", title: "Child One", status: "queued", revision: 1, parentTaskId: "p-1", parentTask: parentSummary, phases: [{ id: "ph-1" }] },
        { id: "s-1", code: "T13", title: "Standalone", status: "queued", revision: 1, childTasks: [], phases: [{ id: "ph-2" }] },
      ],
      total: 3, offset: 0, limit: 25,
    });
    expect(listOut.todos[0].childTasks).toEqual(childSummaries);
    expect(listOut.todos[0]).not.toHaveProperty("parentTaskId");
    expect(listOut.todos[1].parentTaskId).toBe("p-1");
    expect(listOut.todos[1].parentTask).toEqual(parentSummary);
    expect(listOut.todos[1]).not.toHaveProperty("childTasks");
    expect(listOut.todos[2]).not.toHaveProperty("childTasks");

    // todo_get preserves parentTaskId/parentTask/childTasks in full, brief, and includeHistory modes
    const parentCard = {
      todo: { id: "p-1", code: "T10", title: "Parent Goal", status: "running", revision: 2, executionMode: "phases", childTasks: childSummaries, phases: [{ id: "ph-0", title: "Coord", status: "running" }], delegations: [], events: [] },
    };
    const childCard = {
      todo: { id: "c-1", code: "T11", title: "Child One", status: "queued", revision: 1, executionMode: "phases", parentTaskId: "p-1", parentTask: parentSummary, phases: [{ id: "ph-1", title: "Impl", status: "queued" }], delegations: [], events: [] },
    };
    expect(modelResult("todo_get", { id: "p-1" }, parentCard).todo.childTasks).toEqual(childSummaries);
    expect(modelResult("todo_get", { id: "p-1", brief: true }, parentCard).todo.childTasks).toEqual(childSummaries);
    expect(modelResult("todo_get", { id: "p-1", includeHistory: true }, parentCard).todo.childTasks).toEqual(childSummaries);
    expect(modelResult("todo_get", { id: "c-1" }, childCard).todo).toMatchObject({ parentTaskId: "p-1", parentTask: parentSummary });
    expect(modelResult("todo_get", { id: "c-1", brief: true }, childCard).todo).toMatchObject({ parentTaskId: "p-1", parentTask: parentSummary });
  });
});
