// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { CodexOfficeStore } = require("../../server/codex-office-store");
const { OfficeCompany } = require("../../server/office-company");
const { tools, handle, gatewayMethods } = require("../../server/office-todo-mcp");
const { ceo: CEO_ID } = require("../../src/lib/office/identities.json");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function createCompanyFixture({ codexReady = true }: { codexReady?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "office-todo-rename-"));
  tempDirs.push(dir);
  const workspace = path.join(dir, "repo");
  fs.mkdirSync(workspace, { recursive: true });
  const settingsFile = path.join(dir, "settings.json");
  const client = { ready: codexReady, call: vi.fn(async () => ({})) };
  const changed = vi.fn();
  const store = new CodexOfficeStore(dir, client, changed);
  const gatewayUrl = "ws://127.0.0.1:18790";

  const officeProject = (await store.createProject({ name: "office", rootPaths: [workspace], requestId: "p-office" })).project;
  const mmProject = (await store.createProject({ name: "mm", rootPaths: [workspace], requestId: "p-mm" })).project;

  const sessions = [
    { id: CEO_ID, name: "CEO", workspace, projectId: null, updatedAt: 1, status: "idle", settings: {} },
    { id: "office-head-1", name: "Office-Head", workspace, projectId: officeProject.id, updatedAt: 2, status: "idle", settings: {} },
    { id: "office-head-2", name: "Office-CoHead", workspace, projectId: officeProject.id, updatedAt: 3, status: "idle", settings: {} },
    { id: "worker-1", name: "worker1", workspace, projectId: officeProject.id, updatedAt: 4, status: "idle", settings: {} },
    { id: "mm-head", name: "MM-Head", workspace, projectId: mmProject.id, updatedAt: 5, status: "idle", settings: {} },
    { id: "mm-dev", name: "mm-dev", workspace, projectId: mmProject.id, updatedAt: 6, status: "idle", settings: {} },
  ];
  store.data.sessions.push(...sessions);
  store.save();

  fs.writeFileSync(
    settingsFile,
    JSON.stringify({
      office: {
        "ws://localhost:18790": {
          organization: {
            "office-head-1": { title: "Head", reportsTo: [CEO_ID] },
            "office-head-2": { title: "Head", reportsTo: [CEO_ID] },
            "worker-1": { title: "Worker", reportsTo: ["office-head-1"] },
            "mm-head": { title: "Head", reportsTo: [CEO_ID] },
            "mm-dev": { title: "Dev", reportsTo: ["mm-head"] },
          },
        },
      },
    }),
  );

  const company = new OfficeCompany(store, { settingsFile, gatewayUrl });
  return { dir, store, company, client, changed };
}

describe("org_rename thin MCP contract", () => {
  it("registers org_rename in MCP tool catalog and routes both canonical and legacy todo_rename calls to todo.rename", async () => {
    const renameTool = tools.find((tool: { name: string }) => tool.name === "org_rename");
    expect(renameTool).toBeDefined();
    expect(tools.some((tool: { name: string }) => tool.name === "todo_rename")).toBe(false);
    expect(renameTool.annotations).toEqual({ readOnlyHint: false });
    expect(renameTool.inputSchema.required).toEqual(["actorId", "agentId", "name", "requestId"]);
    expect(gatewayMethods.has("todo.rename")).toBe(true);

    for (const toolName of ["org_rename", "todo_rename"]) {
      const call = vi.fn(async () => ({ agentId: "worker-1", name: "Maya" }));
      const res = await handle(
        {
          id: 1,
          method: "tools/call",
          params: {
            name: toolName,
            arguments: { actorId: "office-head-1", agentId: "worker-1", name: "Maya", requestId: "req-1" },
          },
        },
        { call },
      );
      expect(call).toHaveBeenCalledExactlyOnceWith("todo.rename", {
        actorId: "office-head-1",
        agentId: "worker-1",
        name: "Maya",
        requestId: "req-1",
      });
      expect(res.isError).toBeUndefined();
      expect(JSON.parse(res.content[0].text)).toEqual({ agentId: "worker-1", name: "Maya" });
    }
  });

  it("lets a department Head rename direct reports and themselves, while rejecting other departments, co-Heads, and CEO", async () => {
    const { store, company, changed } = await createCompanyFixture();

    await expect(
      company.rename({ actorId: "office-head-1", agentId: "worker-1", name: "  Maya  ", requestId: "ren-1" }),
    ).resolves.toEqual({ agentId: "worker-1", name: "Maya" });
    expect(store.get("worker-1").name).toBe("Maya");
    expect(company.context("office-head-1").directReports).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "worker-1", name: "Maya" })]),
    );
    expect(changed).toHaveBeenCalled();

    // Idempotent replay with the same requestId returns the same result cleanly.
    await expect(
      company.rename({ actorId: "office-head-1", agentId: "worker-1", name: "  Maya  ", requestId: "ren-1" }),
    ).resolves.toEqual({ agentId: "worker-1", name: "Maya" });

    // Head can rename themselves.
    await expect(
      company.rename({ actorId: "office-head-1", agentId: "office-head-1", name: "Alex", requestId: "ren-self" }),
    ).resolves.toEqual({ agentId: "office-head-1", name: "Alex" });
    expect(store.get("office-head-1").name).toBe("Alex");

    // Head cannot rename another department's agent, a co-Head, or the CEO.
    expect(() =>
      company.rename({ actorId: "office-head-1", agentId: "mm-dev", name: "Nope", requestId: "ren-other-dept" }),
    ).toThrow(/own department/i);
    expect(() =>
      company.rename({ actorId: "office-head-1", agentId: "office-head-2", name: "Nope", requestId: "ren-cohead" }),
    ).toThrow(/own department/i);
    expect(() =>
      company.rename({ actorId: "office-head-1", agentId: CEO_ID, name: "Nope", requestId: "ren-ceo" }),
    ).toThrow(/own department/i);
  });

  it("rejects Workers and allows CEO to rename any agent across departments", async () => {
    const { store, company } = await createCompanyFixture();

    expect(() =>
      company.rename({ actorId: "worker-1", agentId: "worker-1", name: "Self", requestId: "w-self" }),
    ).toThrow(/CEO or a department Head/i);
    expect(() =>
      company.rename({ actorId: "worker-1", agentId: "mm-dev", name: "Other", requestId: "w-other" }),
    ).toThrow(/CEO or a department Head/i);

    await expect(
      company.rename({ actorId: CEO_ID, agentId: "mm-head", name: "Elena", requestId: "ceo-1" }),
    ).resolves.toEqual({ agentId: "mm-head", name: "Elena" });
    await expect(
      company.rename({ actorId: CEO_ID, agentId: "worker-1", name: "Leo", requestId: "ceo-2" }),
    ).resolves.toEqual({ agentId: "worker-1", name: "Leo" });
    expect(store.get("mm-head").name).toBe("Elena");
    expect(store.get("worker-1").name).toBe("Leo");
  });

  it("validates agent existence, name bounds, and skips Codex thread/name/set for non-Codex or offline Codex sessions", async () => {
    const { store, company, client } = await createCompanyFixture({ codexReady: false });

    expect(() =>
      company.rename({ actorId: "office-head-1", agentId: "missing-agent", name: "Ghost", requestId: "err-1" }),
    ).toThrow(/existing Office agent/i);
    expect(() =>
      company.rename({ actorId: "office-head-1", agentId: "worker-1", name: "   ", requestId: "err-2" }),
    ).toThrow(/1–120 characters/i);

    // Antigravity session with a legacy codexThreadId renames locally without calling Codex RPC.
    const row = store.get("worker-1");
    row.runtimeProvider = "antigravity";
    row.codexThreadId = "legacy-codex-thread";
    await expect(
      company.rename({ actorId: "office-head-1", agentId: "worker-1", name: "Nora", requestId: "agy-1" }),
    ).resolves.toEqual({ agentId: "worker-1", name: "Nora" });
    expect(client.call).not.toHaveBeenCalled();

    // Active Codex session syncs thread/name/set when Codex client is ready.
    const codexFixture = await createCompanyFixture({ codexReady: true });
    codexFixture.store.get("worker-1").codexThreadId = "live-codex-thread";
    await expect(
      codexFixture.company.rename({ actorId: "office-head-1", agentId: "worker-1", name: "Owen", requestId: "cdx-1" }),
    ).resolves.toEqual({ agentId: "worker-1", name: "Owen" });
    expect(codexFixture.client.call).toHaveBeenCalledExactlyOnceWith("thread/name/set", {
      threadId: "live-codex-thread",
      name: "Owen",
    });

    // Legacy Codex session renames locally when Codex client is absent (null/undefined, e.g. Antigravity-only gateway).
    const noCodexClientFixture = await createCompanyFixture({ codexReady: true });
    noCodexClientFixture.store.client = null;
    noCodexClientFixture.store.get("worker-1").codexThreadId = "legacy-codex-thread";
    await expect(
      noCodexClientFixture.company.rename({ actorId: "office-head-1", agentId: "worker-1", name: "Owen", requestId: "no-client-1" }),
    ).resolves.toEqual({ agentId: "worker-1", name: "Owen" });
    expect(noCodexClientFixture.store.get("worker-1").name).toBe("Owen");
  });
});
