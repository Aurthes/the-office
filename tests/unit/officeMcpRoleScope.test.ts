// @vitest-environment node
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const {
  UI_ONLY_MCP_TOOLS,
  LEADERSHIP_ONLY_MCP_TOOLS,
  isLeadershipCompanyContext,
  roleScopeEnabled,
  filterMcpToolsForRole,
} = require("../../server/office-mcp-role-scope");
const { createOfficeMcpHttpHandler } = require("../../server/office-mcp-http");
const { handle: handleMcpFrame } = require("../../server/office-todo-mcp");

const CEO_ID = "00000000-0000-4000-8000-000000000001";
const HEAD_ID = "78bad9e9-4dc9-493d-8d8d-dfeb70142ac9";
const WORKER_ID = "666df251-87c9-475d-9d76-2a7b336a7c95";

const WORKER_COMPANY = {
  agentId: WORKER_ID,
  title: "Worker",
  canRecruit: false,
  directReports: [],
  departments: [{ id: "dept-1", name: "office", heads: [{ id: HEAD_ID, name: "Office-Head" }] }],
};

const HEAD_COMPANY = {
  agentId: HEAD_ID,
  title: "Head",
  canRecruit: true,
  directReports: [{ id: WORKER_ID, name: "worker3" }],
  departments: [{ id: "dept-1", name: "office", heads: [{ id: HEAD_ID, name: "Office-Head" }] }],
};

async function invokeMockHandler(
  handler: (req: unknown, res: unknown) => Promise<void>,
  {
    method = "POST",
    remoteAddress = "127.0.0.1",
    headers = {},
    body = "",
  }: {
    method?: string;
    remoteAddress?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
) {
  const req = Object.assign(new EventEmitter(), {
    method,
    headers,
    socket: { remoteAddress },
    resume: vi.fn(),
  });
  let status = 0;
  let responseHeaders: Record<string, string> = {};
  let responseBody = "";
  const res = {
    writableEnded: false,
    writeHead(code: number, hdrs: Record<string, string> = {}) {
      status = code;
      responseHeaders = hdrs;
    },
    end(chunk?: string) {
      if (chunk) responseBody += chunk;
      this.writableEnded = true;
    },
  };
  const promise = handler(req, res);
  if (body) req.emit("data", Buffer.from(body, "utf8"));
  req.emit("end");
  await promise;
  return { status, headers: responseHeaders, body: responseBody };
}

describe("office-mcp-role-scope unit contract", () => {
  it("detects leadership contexts accurately, aligns isDepartmentManager, excludes Coordinator, and fails closed on missing/invalid/unavailable context", () => {
    expect(isLeadershipCompanyContext(WORKER_COMPANY, WORKER_ID)).toBe(false);
    expect(isLeadershipCompanyContext(HEAD_COMPANY, HEAD_ID)).toBe(true);
    expect(isLeadershipCompanyContext({ agentId: CEO_ID, title: "Worker", canRecruit: false, directReports: [] }, CEO_ID)).toBe(true);
    expect(isLeadershipCompanyContext({ agentId: WORKER_ID, title: "CEO", canRecruit: false, directReports: [] }, WORKER_ID)).toBe(true);
    expect(isLeadershipCompanyContext({ agentId: WORKER_ID, title: "Manager", canRecruit: false, directReports: [] }, WORKER_ID)).toBe(true);
    expect(isLeadershipCompanyContext({ agentId: WORKER_ID, title: "经理", canRecruit: false, directReports: [] }, WORKER_ID)).toBe(true);
    expect(isLeadershipCompanyContext({ agentId: WORKER_ID, title: "Worker", canRecruit: true, directReports: [] }, WORKER_ID)).toBe(true);
    expect(isLeadershipCompanyContext({ agentId: WORKER_ID, title: "Worker", canRecruit: false, directReports: [{ id: "sub-1" }] }, WORKER_ID)).toBe(true);
    expect(
      isLeadershipCompanyContext(
        { agentId: WORKER_ID, title: "Specialist", canRecruit: false, directReports: [], departments: [{ id: "d1", heads: [{ id: WORKER_ID }] }] },
        WORKER_ID,
      ),
    ).toBe(true);

    // Coordinator is always excluded from leadership even with directReports/canRecruit.
    expect(isLeadershipCompanyContext({ agentId: WORKER_ID, title: "Coordinator", canRecruit: true, directReports: [{ id: "sub-1" }] }, WORKER_ID)).toBe(false);
    expect(isLeadershipCompanyContext({ agentId: WORKER_ID, title: "协调员", canRecruit: true, directReports: [{ id: "sub-1" }] }, WORKER_ID)).toBe(false);

    // Fail-closed cases: missing/invalid/unavailable company context is NOT treated as leadership.
    expect(isLeadershipCompanyContext(null, WORKER_ID)).toBe(false);
    expect(isLeadershipCompanyContext(undefined, WORKER_ID)).toBe(false);
    expect(isLeadershipCompanyContext("invalid", WORKER_ID)).toBe(false);
    expect(isLeadershipCompanyContext({ agentId: WORKER_ID, title: "Worker", unavailable: true }, WORKER_ID)).toBe(false);
  });

  it("supports OFFICE_MCP_ROLE_SCOPING opt-out values and defaults to enabled", () => {
    expect(roleScopeEnabled({})).toBe(true);
    expect(roleScopeEnabled({ OFFICE_MCP_ROLE_SCOPING: "" })).toBe(true);
    expect(roleScopeEnabled({ OFFICE_MCP_ROLE_SCOPING: "1" })).toBe(true);
    expect(roleScopeEnabled({ OFFICE_MCP_ROLE_SCOPING: "true" })).toBe(true);
    for (const off of ["0", "false", "FALSE", "off", "Off", "none", " NONE "]) {
      expect(roleScopeEnabled({ OFFICE_MCP_ROLE_SCOPING: off })).toBe(false);
    }
  });

  it("filters real office_tasks catalog to 18 core Worker tools plus peer handoffs and 27 Head/CEO tools with significant byte reduction", async () => {
    const full = await handleMcpFrame({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { verify: null, backend: "antigravity" });
    const fullTools: Array<{ name: string }> = full.tools;
    const headTools = filterMcpToolsForRole(fullTools, { company: HEAD_COMPANY, actorId: HEAD_ID, env: {} });
    const workerTools = filterMcpToolsForRole(fullTools, { company: WORKER_COMPANY, actorId: WORKER_ID, env: {} });
    const disabledTools = filterMcpToolsForRole(fullTools, { company: WORKER_COMPANY, actorId: WORKER_ID, env: { OFFICE_MCP_ROLE_SCOPING: "0" } });

    expect(fullTools).toHaveLength(33);
    expect(headTools).toHaveLength(29);
    expect(workerTools).toHaveLength(22);
    expect(disabledTools).toHaveLength(33);

    const headNames = new Set(headTools.map((t: { name: string }) => t.name));
    const workerNames = new Set(workerTools.map((t: { name: string }) => t.name));

    const fullNames = new Set(fullTools.map((t: { name: string }) => t.name));
    for (const uiTool of UI_ONLY_MCP_TOOLS) {
      expect(headNames.has(uiTool)).toBe(false);
      expect(workerNames.has(uiTool)).toBe(false);
    }
    for (const leadTool of LEADERSHIP_ONLY_MCP_TOOLS) {
      if (fullNames.has(leadTool)) expect(headNames.has(leadTool)).toBe(true);
      expect(workerNames.has(leadTool)).toBe(false);
    }
    // Both canonical and legacy leadership-only names are stripped for non-leadership actors.
    const syntheticLegacy = filterMcpToolsForRole(
      [{ name: "org_recruit" }, { name: "todo_recruit" }, { name: "org_rename" }, { name: "todo_rename" }, { name: "org_set_title" }, { name: "org_get" }],
      { company: WORKER_COMPANY, actorId: WORKER_ID },
    );
    expect(syntheticLegacy.map((t: { name: string }) => t.name)).toEqual(["org_get"]);

    const peerTools = ["todo_delegate", "todo_review", "todo_recall"];
    const expectedWorkerCore = [
      "session_progress",
      "todo_get",
      "todo_list",
      "todo_start",
      "todo_submit",
      "todo_edit",
      "todo_pause",
      "todo_complete",
      "session_send",
      "escalate",
      "delivery_status",
      "library_access",
      "company_tools",
      "department_assets",
      "org_get",
      "schedule_list",
      "schedule_create",
      "schedule_update",
      "schedule_delete",
    ];
    expect([...workerNames].sort()).toEqual([...expectedWorkerCore, ...peerTools].sort());

    const fullBytes = Buffer.byteLength(JSON.stringify({ tools: fullTools }), "utf8");
    const headBytes = Buffer.byteLength(JSON.stringify({ tools: headTools }), "utf8");
    const workerBytes = Buffer.byteLength(JSON.stringify({ tools: workerTools }), "utf8");
    expect(headBytes).toBeLessThan(fullBytes);
    expect(workerBytes).toBeLessThan(headBytes);
    // Keep the original budget for the core list and account for the three shared handoff tools separately.
    const core = workerTools.filter((t: { name: string }) => !peerTools.includes(t.name));
    const coreBytes = Buffer.byteLength(JSON.stringify({ tools: core }), "utf8");
    expect(core).toHaveLength(19);
    expect((fullBytes - coreBytes) / fullBytes).toBeGreaterThanOrEqual(0.3);
    expect(workerBytes - coreBytes).toBeLessThan(2800);
    expect(workerBytes).toBeLessThan(15000);
  });
});

describe("office-mcp-http role-scoping integration", () => {
  it("scopes tools/list by actor bearer token, records accurate catalog meter bytes, fails closed on resolver error, and blocks hidden tools on tools/call", async () => {
    const tokens = new Map([
      ["worker-tok", WORKER_ID],
      ["head-tok", HEAD_ID],
      ["broken-tok", "99999999-9999-4999-8999-999999999999"],
    ]);
    const dispatch = vi.fn(async (_actor: string, _cred: string, method: string) => {
      if (method === "todo.create") return { todo: { id: "t-1", code: "T1", title: "Allowed for Head" } };
      return { ok: true };
    });
    const recorded: Array<Record<string, unknown>> = [];
    const meter = {
      enabled: true,
      projectionEnabled: false,
      record: (entry: Record<string, unknown>) => recorded.push(entry),
      fingerprint: () => "fp",
    };

    const handler = createOfficeMcpHttpHandler({
      resolveActor: (tok: string) => tokens.get(tok) || null,
      resolveCompany: (actorId: string) => {
        if (actorId === WORKER_ID) return WORKER_COMPANY;
        if (actorId === HEAD_ID) return HEAD_COMPANY;
        throw new Error("company store unavailable");
      },
      dispatch,
      meter,
    });

    // Workers can own a handoff without gaining unrelated management tools.
    const workerRes = await invokeMockHandler(handler, {
      headers: { authorization: "Bearer worker-tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(workerRes.status).toBe(200);
    const workerList = JSON.parse(workerRes.body).result.tools;
    expect(workerList).toHaveLength(22);
    expect(workerList.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(["todo_delegate", "todo_review", "todo_recall", "escalate"]));
    expect(workerList.some((t: { name: string }) => t.name === "todo_create")).toBe(false);
    expect(workerList.some((t: { name: string }) => t.name === "session_refresh")).toBe(false);

    // Head gets 29 tools
    const headRes = await invokeMockHandler(handler, {
      headers: { authorization: "Bearer head-tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(headRes.status).toBe(200);
    const headList = JSON.parse(headRes.body).result.tools;
    expect(headList).toHaveLength(29);
    expect(headList.some((t: { name: string }) => t.name === "todo_create")).toBe(true);
    expect(headList.some((t: { name: string }) => t.name === "org_rename")).toBe(true);
    expect(headList.some((t: { name: string }) => t.name === "org_set_title")).toBe(true);
    expect(headList.some((t: { name: string }) => t.name === "org_recruit")).toBe(true);
    expect(headList.some((t: { name: string }) => t.name === "todo_rename")).toBe(false);
    expect(headList.some((t: { name: string }) => t.name === "todo_recruit")).toBe(false);
    expect(headList.some((t: { name: string }) => t.name === "session_refresh")).toBe(false);

    // Broken resolver fails closed to non-leadership (22 tools)
    const brokenRes = await invokeMockHandler(handler, {
      headers: { authorization: "Bearer broken-tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(brokenRes.status).toBe(200);
    expect(JSON.parse(brokenRes.body).result.tools).toHaveLength(22);

    // Meter recorded exact filtered counts (once per tools/list, no double recording)
    const catalogEvents = recorded.filter(e => e.kind === "catalog");
    expect(catalogEvents).toHaveLength(3);
    expect(catalogEvents[0].toolCount).toBe(22);
    expect(catalogEvents[0].bytes).toBe(Buffer.byteLength(JSON.stringify({ tools: workerList }), "utf8"));
    expect(catalogEvents[1].toolCount).toBe(29);
    expect(catalogEvents[1].bytes).toBe(Buffer.byteLength(JSON.stringify({ tools: headList }), "utf8"));
    expect(catalogEvents[2].toolCount).toBe(22);

    // tools/call enforces the same role filter: Worker cannot call leadership-only or UI-only tools.
    const blockedWorkerCall = await invokeMockHandler(handler, {
      headers: { authorization: "Bearer worker-tok" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "todo_create", arguments: { title: "Unauthorized", requestId: "req-1" } },
      }),
    });
    expect(blockedWorkerCall.status).toBe(200);
    expect(JSON.parse(blockedWorkerCall.body).result.isError).toBe(true);
    expect(JSON.parse(blockedWorkerCall.body).result.content[0].text).toMatch(/not permitted/i);
    expect(dispatch).not.toHaveBeenCalled();

    // Legacy alias is also blocked for Worker.
    const blockedAliasCall = await invokeMockHandler(handler, {
      headers: { authorization: "Bearer worker-tok" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "todo_recruit", arguments: { name: "X", reason: "nope", requestId: "req-2" } },
      }),
    });
    expect(JSON.parse(blockedAliasCall.body).result.isError).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();

    // Head IS allowed to call todo_create.
    const headCall = await invokeMockHandler(handler, {
      headers: { authorization: "Bearer head-tok" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "todo_create", arguments: { title: "Allowed for Head", requestId: "req-3" } },
      }),
    });
    expect(headCall.status).toBe(200);
    expect(JSON.parse(headCall.body).result.isError).toBeUndefined();
    expect(dispatch).toHaveBeenCalledWith(HEAD_ID, "head-tok", "todo.create", {
      actorId: HEAD_ID,
      executionMode: "phases",
      title: "Allowed for Head",
      requestId: "req-3",
    });

    // Head is still blocked from UI-only tools like session_refresh.
    const blockedUiCall = await invokeMockHandler(handler, {
      headers: { authorization: "Bearer head-tok" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "session_refresh", arguments: { threadId: WORKER_ID } },
      }),
    });
    expect(JSON.parse(blockedUiCall.body).result.isError).toBe(true);
  });

  it("keeps full tools/list backward-compatible when resolveCompany is omitted", async () => {
    const handler = createOfficeMcpHttpHandler({
      resolveActor: (tok: string) => (tok === "tok" ? WORKER_ID : null),
      dispatch: vi.fn(),
    });
    const res = await invokeMockHandler(handler, {
      headers: { authorization: "Bearer tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).result.tools).toHaveLength(33);
  });
});
