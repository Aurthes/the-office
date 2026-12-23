// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { CodexOfficeStore } = require("../../server/codex-office-store");
const { OfficeCompany, persistOrganizationPosition } = require("../../server/office-company");
const { tools, handle, gatewayMethods } = require("../../server/office-todo-mcp");
const { LEADERSHIP_ONLY_MCP_TOOLS } = require("../../server/office-mcp-role-scope");
const { officeToolEffect } = require("../../server/office-tool-permissions");
const { ceo: CEO_ID } = require("../../src/lib/office/identities.json");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

type OrgEntry = { title: string; reportsTo: string[]; delegationMode?: "self" | "auto" | "prefer" | null };

async function createCompanyFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "office-org-set-title-"));
  tempDirs.push(dir);
  const workspace = path.join(dir, "repo");
  fs.mkdirSync(workspace, { recursive: true });
  const settingsFile = path.join(dir, "settings.json");
  const client = { ready: false, call: vi.fn(async () => ({})) };
  const changed = vi.fn();
  const store = new CodexOfficeStore(dir, client, changed);
  const gatewayUrl = "ws://127.0.0.1:18790";

  const officeProject = (await store.createProject({ name: "office", rootPaths: [workspace], requestId: "p-office" })).project;
  const mmProject = (await store.createProject({ name: "mm", rootPaths: [workspace], requestId: "p-mm" })).project;

  const sessions = [
    { id: CEO_ID, name: "CEO", workspace, projectId: null, updatedAt: 1, status: "idle", settings: {} },
    { id: "office-head-1", name: "Clara", workspace, projectId: officeProject.id, updatedAt: 2, status: "idle", settings: {} },
    { id: "office-head-2", name: "CoHead", workspace, projectId: officeProject.id, updatedAt: 3, status: "idle", settings: {} },
    { id: "office-coord", name: "Quinn", workspace, projectId: officeProject.id, updatedAt: 4, status: "idle", settings: {} },
    { id: "worker-1", name: "Iris", workspace, projectId: officeProject.id, updatedAt: 5, status: "idle", settings: {} },
    { id: "worker-2", name: "Leo", workspace, projectId: officeProject.id, updatedAt: 6, status: "idle", settings: {} },
    { id: "mm-head", name: "MM-Head", workspace, projectId: mmProject.id, updatedAt: 7, status: "idle", settings: {} },
    { id: "mm-dev", name: "MM-Dev", workspace, projectId: mmProject.id, updatedAt: 8, status: "idle", settings: {} },
    { id: "mm-direct-to-office", name: "CrossDirect", workspace, projectId: mmProject.id, updatedAt: 9, status: "idle", settings: {} },
  ];
  store.data.sessions.push(...sessions);
  store.save();

  const org: Record<string, OrgEntry> = {
    [CEO_ID]: { title: "CEO", reportsTo: [] },
    "office-head-1": { title: "Head", reportsTo: [CEO_ID], delegationMode: "auto" },
    "office-head-2": { title: "Head", reportsTo: [CEO_ID] },
    "office-coord": { title: "Coordinator", reportsTo: ["office-head-1"] },
    "worker-1": { title: "Worker", reportsTo: ["office-head-1"], delegationMode: "self" },
    "worker-2": { title: "Worker", reportsTo: ["office-head-2"] },
    "mm-head": { title: "Head", reportsTo: [CEO_ID] },
    "mm-dev": { title: "Dev", reportsTo: ["mm-head"] },
    "mm-direct-to-office": { title: "Analyst", reportsTo: ["office-head-1", "mm-head"], delegationMode: "prefer" },
  };

  const writeOrg = () => {
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({
        office: {
          "ws://localhost:18790": {
            organization: org,
          },
        },
      }),
    );
  };
  writeOrg();

  const persisted: Array<{ key: string; id: string; position: OrgEntry }> = [];
  const persist = vi.fn(async (key: string, id: string, position: OrgEntry) => {
    persisted.push({ key, id, position });
    org[id] = { ...position };
    writeOrg();
  });

  const company = new OfficeCompany(store, { settingsFile, gatewayUrl });
  return { dir, store, company, org, writeOrg, persist, persisted };
}

describe("org_set_title thin MCP contract", () => {
  it("registers org_set_title in MCP tool catalog, role scope, permissions, and routes to todo.set_title", async () => {
    const tool = tools.find((entry: { name: string }) => entry.name === "org_set_title");
    expect(tool).toBeDefined();
    expect(tool.annotations).toEqual({ readOnlyHint: false });
    expect(tool.inputSchema.required).toEqual(["actorId", "agentId", "title", "requestId"]);
    expect(Object.keys(tool.inputSchema.properties)).toEqual(["actorId", "agentId", "title", "requestId"]);
    expect(gatewayMethods.has("todo.set_title")).toBe(true);
    expect(LEADERSHIP_ONLY_MCP_TOOLS.has("org_set_title")).toBe(true);
    expect(officeToolEffect("org_set_title")).toBe("bookkeeping");

    const call = vi.fn(async () => ({ agentId: "worker-1", title: "Coordinator" }));
    const res = await handle(
      {
        id: 1,
        method: "tools/call",
        params: {
          name: "org_set_title",
          arguments: { actorId: "office-head-1", agentId: "worker-1", title: "Coordinator", requestId: "req-1" },
        },
      },
      { call },
    );
    expect(call).toHaveBeenCalledExactlyOnceWith("todo.set_title", {
      actorId: "office-head-1",
      agentId: "worker-1",
      title: "Coordinator",
      requestId: "req-1",
    });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0].text)).toEqual({ agentId: "worker-1", title: "Coordinator" });
  });

  it("enforces CEO and department Head permission boundaries while rejecting Workers and Coordinators", async () => {
    const { company, persist } = await createCompanyFixture();

    // Head can update a non-Head member in their own department (direct or reporting to co-Head)
    await expect(
      company.setTitle({ actorId: "office-head-1", agentId: "worker-1", title: "  Coordinator  ", requestId: "h-1" }, persist),
    ).resolves.toEqual({ agentId: "worker-1", title: "Coordinator" });
    expect(company.context("worker-1").title).toBe("Coordinator");

    await expect(
      company.setTitle({ actorId: "office-head-1", agentId: "worker-2", title: "Specialist", requestId: "h-2" }, persist),
    ).resolves.toEqual({ agentId: "worker-2", title: "Specialist" });
    expect(company.context("worker-2").title).toBe("Specialist");

    // Head can update a cross-department direct non-Head report
    await expect(
      company.setTitle({ actorId: "office-head-1", agentId: "mm-direct-to-office", title: "Researcher", requestId: "h-3" }, persist),
    ).resolves.toEqual({ agentId: "mm-direct-to-office", title: "Researcher" });
    expect(company.context("mm-direct-to-office").title).toBe("Researcher");

    // Head CANNOT update themselves, a co-Head, another department's Head, another department's non-direct member, or CEO
    const callsBefore = persist.mock.calls.length;
    expect(() =>
      company.setTitle({ actorId: "office-head-1", agentId: "office-head-1", title: "Worker", requestId: "h-self" }, persist),
    ).toThrow(/non-Head/i);
    expect(() =>
      company.setTitle({ actorId: "office-head-1", agentId: "office-head-2", title: "Worker", requestId: "h-cohead" }, persist),
    ).toThrow(/non-Head/i);
    expect(() =>
      company.setTitle({ actorId: "office-head-1", agentId: "mm-head", title: "Worker", requestId: "h-other-head" }, persist),
    ).toThrow(/non-Head/i);
    expect(() =>
      company.setTitle({ actorId: "office-head-1", agentId: "mm-dev", title: "Worker", requestId: "h-other-dept" }, persist),
    ).toThrow(/non-Head/i);
    expect(() =>
      company.setTitle({ actorId: "office-head-1", agentId: CEO_ID, title: "Worker", requestId: "h-ceo" }, persist),
    ).toThrow(/CEO/i);

    // Worker and Coordinator are always rejected
    expect(() =>
      company.setTitle({ actorId: "worker-2", agentId: "worker-2", title: "Coordinator", requestId: "w-self" }, persist),
    ).toThrow(/CEO or a department Head/i);
    expect(() =>
      company.setTitle({ actorId: "office-coord", agentId: "worker-2", title: "Dev", requestId: "c-peer" }, persist),
    ).toThrow(/CEO or a department Head/i);
    expect(() =>
      company.setTitle({ actorId: "office-coord", agentId: "office-coord", title: "Worker", requestId: "c-self" }, persist),
    ).toThrow(/CEO or a department Head/i);
    expect(persist).toHaveBeenCalledTimes(callsBefore);

    // CEO can update any non-CEO target across departments, but cannot change CEO's own title
    await expect(
      company.setTitle({ actorId: CEO_ID, agentId: "mm-dev", title: "Coordinator", requestId: "ceo-1" }, persist),
    ).resolves.toEqual({ agentId: "mm-dev", title: "Coordinator" });
    await expect(
      company.setTitle({ actorId: CEO_ID, agentId: "mm-head", title: "Advisor", requestId: "ceo-2" }, persist),
    ).resolves.toEqual({ agentId: "mm-head", title: "Advisor" });
    expect(() =>
      company.setTitle({ actorId: CEO_ID, agentId: CEO_ID, title: "Advisor", requestId: "ceo-self" }, persist),
    ).toThrow(/CEO/i);
  });

  it("rejects empty, over-long, CEO, and manager titles and handles idempotency/conflicts", async () => {
    const { company, persist } = await createCompanyFixture();

    const invalidTitles = ["", "   ", "x".repeat(81), "CEO", "ceo", "  CEO  ", "Head", "head", "Manager", "manager", "主管", "经理", "部门经理"];
    for (const [idx, badTitle] of invalidTitles.entries()) {
      expect(() =>
        company.setTitle({ actorId: "office-head-1", agentId: "worker-1", title: badTitle, requestId: `bad-${idx}` }, persist),
      ).toThrow();
    }
    expect(() =>
      company.setTitle({ actorId: "office-head-1", agentId: "missing-agent", title: "Dev", requestId: "missing-1" }, persist),
    ).toThrow(/existing Office agent/i);
    expect(() =>
      company.setTitle({ actorId: "office-head-1", agentId: "worker-1", title: "Dev", requestId: "" }, persist),
    ).toThrow(/operation ID/i);
    expect(persist).not.toHaveBeenCalled();

    // 80-character boundary succeeds
    const maxTitle = "A".repeat(80);
    await expect(
      company.setTitle({ actorId: "office-head-1", agentId: "worker-1", title: maxTitle, requestId: "max-80" }, persist),
    ).resolves.toEqual({ agentId: "worker-1", title: maxTitle });
    expect(persist).toHaveBeenCalledTimes(1);

    // Idempotent replay with same requestId returns cached result without calling persist again
    await expect(
      company.setTitle({ actorId: "office-head-1", agentId: "worker-1", title: ` ${maxTitle} `, requestId: "max-80" }, persist),
    ).resolves.toEqual({ agentId: "worker-1", title: maxTitle });
    expect(persist).toHaveBeenCalledTimes(1);

    // Same requestId with different title throws conflict
    expect(() =>
      company.setTitle({ actorId: "office-head-1", agentId: "worker-1", title: "Other", requestId: "max-80" }, persist),
    ).toThrow(/conflict/i);
  });

  it("preserves existing reportsTo and delegationMode (including unset delegationMode)", async () => {
    const { company, persist, persisted } = await createCompanyFixture();

    // Target with explicit delegationMode ("prefer") and multiple reportsTo
    await company.setTitle(
      { actorId: "office-head-1", agentId: "mm-direct-to-office", title: "Coordinator", requestId: "pres-1" },
      persist,
    );
    expect(persisted[0].position).toEqual({
      title: "Coordinator",
      reportsTo: ["office-head-1", "mm-head"],
      delegationMode: "prefer",
    });

    // Target with explicit delegationMode ("self")
    await company.setTitle(
      { actorId: "office-head-1", agentId: "worker-1", title: "Tester", requestId: "pres-2" },
      persist,
    );
    expect(persisted[1].position).toEqual({
      title: "Tester",
      reportsTo: ["office-head-1"],
      delegationMode: "self",
    });

    // Target with unset delegationMode omits delegationMode so role default applies dynamically
    await company.setTitle(
      { actorId: "office-head-1", agentId: "worker-2", title: "Coordinator", requestId: "pres-3" },
      persist,
    );
    expect(persisted[2].position).toEqual({
      title: "Coordinator",
      reportsTo: ["office-head-2"],
    });
    expect(Object.hasOwn(persisted[2].position, "delegationMode")).toBe(false);
    expect(company.context("worker-2").delegationMode).toBe("prefer");
  });

  it("persists via Studio /api/studio PUT and rejects HTTP errors or read-back verification mismatches", async () => {
    const key = "ws://localhost:18790";
    const id = "worker-1";
    const position = { title: "Coordinator", reportsTo: ["office-head-1"], delegationMode: "self" as const };

    // Success path: verifies URL, method, proxy token header, payload, and read-back match
    const okFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        settings: {
          office: {
            [key]: {
              organization: {
                [id]: { title: "Coordinator", reportsTo: ["office-head-1"], delegationMode: "self" },
              },
            },
          },
        },
      }),
    }));
    const saved = await persistOrganizationPosition(key, id, position, {
      fetchImpl: okFetch,
      studioPort: 4044,
      proxyToken: "secret-tok",
      saveError: "Could not save the position title",
      confirmError: "Position title was not confirmed",
    });
    expect(saved).toEqual(position);
    expect(okFetch).toHaveBeenCalledExactlyOnceWith(
      "http://127.0.0.1:4044/api/studio",
      expect.objectContaining({
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-office-proxy-token": "secret-tok" },
        body: JSON.stringify({ office: { [key]: { organization: { [id]: position } } } }),
      }),
    );

    // Non-OK HTTP status
    const failStatusFetch = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    await expect(
      persistOrganizationPosition(key, id, position, {
        fetchImpl: failStatusFetch,
        saveError: "Could not save the position title",
        confirmError: "Position title was not confirmed",
      }),
    ).rejects.toThrow("Could not save the position title");

    // Read-back title mismatch
    const badTitleFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        settings: { office: { [key]: { organization: { [id]: { ...position, title: "Worker" } } } } },
      }),
    }));
    await expect(
      persistOrganizationPosition(key, id, position, {
        fetchImpl: badTitleFetch,
        confirmError: "Position title was not confirmed",
      }),
    ).rejects.toThrow("Position title was not confirmed");

    // Read-back reportsTo mismatch
    const badReportsFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        settings: { office: { [key]: { organization: { [id]: { ...position, reportsTo: [CEO_ID] } } } } },
      }),
    }));
    await expect(
      persistOrganizationPosition(key, id, position, {
        fetchImpl: badReportsFetch,
        confirmError: "Position title was not confirmed",
      }),
    ).rejects.toThrow("Position title was not confirmed");

    // Read-back delegationMode mismatch
    const badDelegationFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        settings: { office: { [key]: { organization: { [id]: { ...position, delegationMode: "auto" } } } } },
      }),
    }));
    await expect(
      persistOrganizationPosition(key, id, position, {
        fetchImpl: badDelegationFetch,
        confirmError: "Position title was not confirmed",
      }),
    ).rejects.toThrow("Position title was not confirmed");
  });
});
