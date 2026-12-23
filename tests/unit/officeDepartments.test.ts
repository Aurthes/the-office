import type { DepartmentAsset } from "@/lib/office/department-assets";
// @vitest-environment node
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultStudioSettings, mergeStudioSettings, sanitizeStudioSettings } from "@/lib/studio/settings";
import { organizationDepartments } from "@/lib/office/departments";
const require = createRequire(import.meta.url);
const { CodexOfficeStore } = require("../../server/codex-office-store");
const { OfficeCompany, WORKFLOW } = require("../../server/office-company");
const { tools, handle } = require("../../server/office-todo-mcp");
const { ceo: CEO } = require("../../src/lib/office/identities.json");
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
async function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "office-departments-")); roots.push(root);
  const workspace = path.join(root, "workspace"); mkdirSync(workspace);
  const call = vi.fn(async (method: string) => method === "thread/start" ? { thread: { id: "native-fixture" } } : { turn: { id: "turn" } });
  const store = new CodexOfficeStore(path.join(root, "office"), { ready: true, call }); store.ensureCeo();
  const makeProject = async (name: string) => (await store.createProject({ name, rootPaths: [workspace], requestId: crypto.randomUUID() })).project;
  const product = await makeProject("Product"), research = await makeProject("Research"), empty = await makeProject("Research");
  const makeAgent = async (name: string, projectId?: string) => (await store.createSession({ name, projectId, workspace, requestId: crypto.randomUUID() })).threadId;
  const head = await makeAgent("Product Head", product.id), worker = await makeAgent("Builder", product.id), researcher = await makeAgent("Research Head", research.id), sharedHead = await makeAgent("Shared Head");
  const organization = { [CEO]: { title: "CEO", reportsTo: [] }, [head]: { title: "Head", reportsTo: [CEO] }, [worker]: { title: "Engineer", reportsTo: [head] }, [researcher]: { title: "Head", reportsTo: [CEO] }, [sharedHead]: { title: "Head", reportsTo: [CEO] } };
  const gateway = "ws://localhost:18790";
  let settings = mergeStudioSettings(defaultStudioSettings(), { office: { [gateway]: { organization, departmentDescriptions: { [product.id]: "Own product implementation and product-specific investigation.", [research.id]: "General feature and signal research.", "open-workspace": "Other unowned work." } } } });
  const file = path.join(root, "settings.json"), save = () => writeFileSync(file, JSON.stringify({ ...sanitizeStudioSettings(settings), gateway: { token: "never-in-context" } })); save();
  const company = new OfficeCompany(store, { settingsFile: file, gatewayUrl: "ws://127.0.0.1:18790" });
  const patch = (value: Parameters<typeof mergeStudioSettings>[1]) => { settings = mergeStudioSettings(settings, value); save(); };
  return { root, store, company, call, head, worker, researcher, sharedHead, product, research, empty, gateway, file, patch };
}
describe("department responsibilities in the actual company context", () => {
  it("keeps responsibilities, membership, roles and reporting while omitting redundant model fields", async () => {
    const f = await fixture(), full = f.company.context(CEO), model = f.company.forTurn(CEO);
    expect(model.departments.map((d: { id: string }) => d.id)).toEqual(full.departments.map((d: { id: string }) => d.id));
    for (const department of model.departments) {
      const original = full.departments.find((d: { id: string }) => d.id === department.id);
      expect(department.description).toBe(original.description);
      expect(department.members).toEqual(original.members.map(({ id, name, title }: { id: string; name: string; title: string }) => ({ id, name, title })));
      expect(department.assets).toBeUndefined();
      expect(department.heads.map((p: { id: string }) => p.id)).toEqual(original.heads.map((p: { id: string }) => p.id));
    }
    expect(Buffer.byteLength(JSON.stringify(model))).toBeLessThan(Buffer.byteLength(JSON.stringify(full)));
    expect(f.company.context(CEO)).toEqual(full);
    expect(() => f.company.assertDelegate(f.worker, f.researcher)).not.toThrow();
  });
  it("reads the UI's saved descriptions and derives the same full directory for the CEO", async () => {
    const f = await fixture(), view = f.company.context(CEO);
    const saved = JSON.parse(readFileSync(f.file, "utf8"));
    expect(view.departments).toEqual(organizationDepartments(f.store.projects(), f.company.organization(), saved.office[f.gateway].departmentDescriptions).map(department => ({ ...department, assets: expect.objectContaining({ departmentId: department.id, total: 0 }) })));
    expect(view.departmentScope).toBe("company"); expect(view.departments).toHaveLength(4);
    expect(view.departments.find((d: { id: string }) => d.id === f.product.id)).toMatchObject({ heads: [{ id: f.head }], members: [{ id: f.head }, { id: f.worker, title: "Engineer" }] });
    expect(view.departments.at(-1).members.map((p: { id: string }) => p.id)).toEqual([f.sharedHead]);
    expect(JSON.stringify(view)).not.toContain("never-in-context");
  });
  it("defaults Head and worker to their own department but lets anyone look up the others without extra authority", async () => {
    const f = await fixture();
    for (const id of [f.head, f.worker]) expect(f.company.forTurn(id)).toMatchObject({ departmentScope: "own", departments: [{ id: f.product.id }] });
    expect(f.company.context(f.worker).departments).toHaveLength(1);
    expect(f.company.context(f.worker, { departmentId: f.research.id }).departments).toMatchObject([{ id: f.research.id, heads: [{ id: f.researcher }], description: "General feature and signal research." }]);
    expect(f.company.context(f.worker, { allDepartments: true }).departments).toHaveLength(4);
    expect(f.company.context(f.worker, { departmentId: null }).departments).toMatchObject([{ id: "open-workspace", heads: [{ id: f.sharedHead }] }]);
    expect(() => f.company.assertDelegate(f.worker, f.researcher)).not.toThrow();
    expect(() => f.company.assertDelegate(f.head, f.researcher)).not.toThrow();
    expect(() => f.company.assertDelegate(f.worker, f.worker)).toThrow(/your own work/);
    expect(() => f.company.assertDelegate(f.worker, "missing")).toThrow(/missing/);
    expect(() => f.company.assertDelegate(CEO, f.head)).not.toThrow();
  });
  it("refreshes descriptions, roles, membership, names and Head vacancies from the current source", async () => {
    const f = await fixture(); f.company.context(CEO);
    f.patch({ office: { [f.gateway]: { departmentDescriptions: { [f.product.id]: "Updated product scope" }, organization: { [f.worker]: { title: "Specialist", reportsTo: [f.head] } } } } });
    f.store.project(f.product.id).name = "Renamed";
    expect(f.company.context(f.worker).departments[0]).toMatchObject({ name: "Renamed", description: "Updated product scope", members: [{ id: f.head }, { id: f.worker, title: "Specialist" }] });
    f.store.get(f.head).archived = true;
    expect(f.company.context(f.worker).departments[0].heads).toEqual([]);
    expect(f.company.context(f.worker).departments[0].members).toMatchObject([{ id: f.worker, title: "Specialist" }]);
    f.store.get(f.worker).projectId = f.research.id;
    expect(f.company.context(f.worker).departments[0].id).toBe(f.research.id);
    f.store.get(f.worker).projectId = null;
    expect(f.company.context(f.worker).departments[0].id).toBe("open-workspace");
    expect(f.store.projects()).toHaveLength(3);
  });
  it("keeps empty and same-named departments separate, rejects invalid queries and does not invent an owner", async () => {
    const f = await fixture();
    expect(f.company.context(CEO).departments.filter((d: { name: string }) => d.name === "Research")).toHaveLength(2);
    expect(f.company.context(f.worker, { departmentId: f.empty.id }).departments[0]).toMatchObject({ members: [], heads: [], description: "" });
    for (const options of [{ departmentId: "missing" }, { allDepartments: "true" }, { departmentId: null, allDepartments: true }]) expect(() => f.company.context(f.worker, options)).toThrow();
  });
  it("injects changed responsibilities into an existing native conversation once without recreating it", async () => {
    const f = await fixture(); f.store.companyContext = (id: string) => f.company.forTurn(id);
    const row = f.store.get(f.worker); row.codexThreadId = "existing-native";
    await f.store.call("turn/start", { threadId: f.worker, input: [] });
    await f.store.call("turn/start", { threadId: f.worker, input: [] });
    expect(f.call.mock.calls.filter(([m]) => m === "thread/inject_items")).toHaveLength(1);
    f.patch({ office: { [f.gateway]: { departmentDescriptions: { [f.product.id]: "Fresh scope" } } } });
    await f.store.call("turn/start", { threadId: f.worker, input: [] });
    const injections = f.call.mock.calls.filter(([m]) => m === "thread/inject_items");
    expect(injections).toHaveLength(2); expect(JSON.stringify(injections.at(-1))).toContain("Fresh scope");
    expect(f.call.mock.calls.some(([m]) => m === "thread/start")).toBe(false);
  });
  it("keeps ordinary chat and explicit existing recipients available when optional company settings fail", async () => {
    const f = await fixture(); f.company.context(f.head); writeFileSync(f.file, "invalid");
    expect(f.company.forTurn(f.worker)).toMatchObject({ unavailable: true, delegationMode: "self" });
    expect(() => f.company.context(f.worker, { allDepartments: true })).toThrow();
    expect(() => f.company.assertDelegate(CEO, f.head)).not.toThrow();
    expect(() => f.company.assertDelegate(CEO, "missing")).toThrow(/missing/);
    f.store.companyContext = (id: string) => f.company.forTurn(id);
    await expect(f.store.call("turn/start", { threadId: f.worker, input: [] })).resolves.toBeDefined();
  });
  it("publishes the existing read-only MCP lookup with optional department selection", async () => {
    const catalog = await handle({ method: "tools/list" }), tool = catalog.tools.find((t: { name: string }) => t.name === "org_get");
    expect(tool.inputSchema.required).toEqual(["actorId"]);
    expect(tool.inputSchema.properties.allDepartments.type).toBe("boolean");
    expect(tool.inputSchema.properties.departmentId).toMatchObject({ type: "string", nullable: true });
    expect(tool.annotations.readOnlyHint).toBe(true); expect(catalog.tools.filter((entry: { name: string }) => entry.name === "org_get")).toHaveLength(1);
    expect(catalog.tools.some((entry: { name: string }) => entry.name === "todo_organization")).toBe(false);
    expect(WORKFLOW).toContain("Open Workspace Head"); expect(WORKFLOW).toContain("explicit instruction");
    expect(WORKFLOW).toContain("Direct user instructions authorize the addressed agent");
  });
});

describe("Head recruitment using persistent Office sessions", () => {
  it("grants department Heads including Open Workspace, but not ordinary workers, the recruitment capability", async () => {
    const f = await fixture(), before = f.store.list().length;
    expect(f.company.context(f.head).canRecruit).toBe(true); expect(f.company.context(f.sharedHead).canRecruit).toBe(true);
    expect(f.company.context(f.worker).canRecruit).toBe(false);
    for (const actorId of [f.worker, CEO]) expect(() => f.company.recruit({ actorId, name: "New employee", reason: "All suitable reports are busy", requestId: crypto.randomUUID() })).toThrow(/Head/);
    expect(f.store.list()).toHaveLength(before);
  });
  it("creates one persistent normal-permission direct report and replays retries without starting work", async () => {
    const f = await fixture(), before = f.store.list().length, settingsBefore = readFileSync(f.file, "utf8");
    const request = { actorId: f.head, name: "New builder", reason: "Existing suitable employees are occupied", requestId: crypto.randomUUID() };
    const result = await f.company.recruit(request); expect(await f.company.recruit(request)).toEqual(result);
    expect(f.store.list()).toHaveLength(before + 1);
    expect(f.store.get(result.threadId)).toMatchObject({ name: "New builder", projectId: f.product.id, workspace: f.store.get(f.head).workspace, status: "idle", settings: { accessMode: ":workspace", model: null, effort: null }, recruitment: { managerId: f.head, reason: request.reason } });
    expect(f.company.context(result.threadId)).toMatchObject({ title: "Worker", canRecruit: false, managers: [{ id: f.head }] });
    expect(f.company.context(f.head).directReports.map((p: { id: string }) => p.id)).toContain(result.threadId);
    expect(() => f.company.assertDelegate(f.head, result.threadId)).not.toThrow(); expect(f.call).not.toHaveBeenCalled();
    expect(readFileSync(f.file, "utf8")).toBe(settingsBefore);
    const restoredStore = new CodexOfficeStore(path.join(f.root, "office"), { ready: true, call: f.call });
    const restoredCompany = new OfficeCompany(restoredStore, { settingsFile: f.file, gatewayUrl: f.gateway });
    expect(await restoredCompany.recruit(request)).toEqual(result);
    expect(restoredCompany.context(result.threadId).managers[0].id).toBe(f.head);
  });
  it("keeps Open Workspace recruits unassigned to projects and under its existing Head", async () => {
    const f = await fixture(), { threadId } = await f.company.recruit({ actorId: f.sharedHead, name: "Shared helper", reason: "No suitable report is available", requestId: crypto.randomUUID() });
    expect(f.store.get(threadId)).toMatchObject({ projectId: null, workspace: f.store.get(f.sharedHead).workspace });
    expect(f.company.context(threadId)).toMatchObject({ title: "Worker", managers: [{ id: f.sharedHead }], departments: [{ id: "open-workspace", heads: [{ id: f.sharedHead }] }] });
  });
  it("reports to the recruiting Head in a multi-Head department and lets saved organization edits override bootstrap", async () => {
    const f = await fixture();
    const second = (await f.store.createSession({ name: "Second Head", projectId: f.product.id, requestId: crypto.randomUUID() })).threadId;
    f.patch({ office: { [f.gateway]: { organization: { [second]: { title: "Head", reportsTo: [CEO] } } } } });
    const { threadId } = await f.company.recruit({ actorId: second, name: "Second helper", reason: "No suitable available reports", requestId: crypto.randomUUID() });
    expect(f.company.context(threadId).managers.map((p: { id: string }) => p.id)).toEqual([second]);
    f.patch({ office: { [f.gateway]: { organization: { [threadId]: { title: "Specialist", reportsTo: [f.head] } } } } });
    expect(f.company.context(threadId)).toMatchObject({ title: "Specialist", managers: [{ id: f.head }] });
  });
  it("uses the same bootstrap for the UI and gateway without overriding a later department move", async () => {
    const f = await fixture(), { threadId } = await f.company.recruit({ actorId: f.head, name: "Helper", reason: "No suitable available report", requestId: crypto.randomUUID() });
    const { reconcileOrganization } = require("../../src/lib/office/organization-structure");
    const saved = JSON.parse(readFileSync(f.file, "utf8")).office[f.gateway].organization;
    const members = f.store.list().map((p: { id: string; projectId: string | null; recruitment?: { managerId: string } }) => ({ id: p.id, projectId: p.projectId, recruitedBy: p.recruitment?.managerId }));
    expect(reconcileOrganization(saved, { projects: f.store.projects(), members })[threadId]).toMatchObject({ title: "Worker", reportsTo: [f.head] });
    f.store.get(threadId).projectId = f.research.id;
    expect(f.company.context(threadId).managers.map((p: { id: string }) => p.id)).toEqual([f.researcher]);
  });
  it("fails closed before creation on missing or invalid reporting data and rejects invalid recruitment input", async () => {
    const f = await fixture(), before = f.store.list().length, request = { actorId: f.head, name: "Helper", reason: "No available suitable report", requestId: crypto.randomUUID() };
    for (const extra of [{ reason: "" }, { reason: "x".repeat(501) }, { name: "" }, { requestId: "" }]) expect(() => f.company.recruit({ ...request, ...extra })).toThrow();
    f.company.context(f.head); writeFileSync(f.file, "invalid");
    expect(() => f.company.recruit(request)).toThrow(); expect(f.company.forTurn(f.head).canRecruit).toBe(false);
    expect(f.store.list()).toHaveLength(before);
  });
  it("does not let the ordinary session-create input forge recruitment metadata", async () => {
    const f = await fixture(), { threadId } = await f.store.createSession({ name: "Manual", projectId: f.product.id, recruitment: { managerId: f.worker }, requestId: crypto.randomUUID() });
    expect(f.store.get(threadId).recruitment).toBeUndefined();
    const tool = tools.find((t: { name: string }) => t.name === "org_recruit");
    expect(tool.inputSchema.required).toEqual(["actorId", "name", "reason", "requestId"]); expect(tool.inputSchema.properties).not.toHaveProperty("departmentId");
    expect(tool.annotations.readOnlyHint).toBe(false);
    expect(WORKFLOW).toContain("Heads independently manage recruitment, roles and direct reports"); expect(WORKFLOW).toContain("add no approval gates");
  });
});


describe("specialized worker titles using the existing organization and turn context", () => {
  async function specialized() {
    const f = await fixture();
    const ids = await Promise.all(["Ops", "Dev", "Quant", "Auditor"].map(title => f.store.createSession({ name: "Same display name", projectId: f.product.id, requestId: crypto.randomUUID() }).then((r: { threadId: string }) => ({ id: r.threadId, title }))));
    const saveTitles = () => f.patch({ office: { [f.gateway]: { organization: Object.fromEntries(ids.map(row => [row.id, { title: row.title, reportsTo: [f.head] }])) } } });
    return { ...f, ids, saveTitles };
  }
  it("gives each title its own short meaning and a manager one deduplicated dictionary without new permissions", async () => {
    const f = await specialized(), sessions = structuredClone(f.store.list()); f.saveTitles();
    const descriptions = { Ops: "Daily running, monitoring and maintenance.", Dev: "Coding, implementation and software development.", Quant: "Mathematical/statistical research and analysis.", Auditor: "Independently review goal understanding, whether question breakdown advances the core goal, scope, the shortest proportionate path and over-engineering. Implementation correctness and technical validation remain with the executor; this role adds no mandatory QA approval." };
    for (const row of f.ids) {
      const full = f.company.context(row.id), model = f.company.forTurn(row.id);
      expect(full).toMatchObject({ title: row.title, canRecruit: false, specialties: { [row.title]: descriptions[row.title as keyof typeof descriptions] } });
      expect(Object.keys(full.specialties)).toEqual([row.title]); expect(model.specialties).toEqual(full.specialties);
      expect(model.managers).toMatchObject([{ id: f.head, title: "Head" }]);
    }
    const head = f.company.forTurn(f.head), headFull = f.company.context(f.head);
    expect(head).toMatchObject({ title: "Head", canRecruit: true, specialties: descriptions });
    for (const row of f.ids) {
      expect(headFull.directReports).toContainEqual(expect.objectContaining({ id: row.id, name: "Same display name", title: row.title, reportsTo: [f.head] }));
      expect(head.directReports).toContainEqual({ id: row.id, name: "Same display name" });
      expect(head.departments[0].members).toContainEqual({ id: row.id, name: "Same display name", title: row.title });
    }
    expect(f.company.forTurn(f.worker)).not.toHaveProperty("specialties");
    expect(f.company.forTurn(CEO)).not.toHaveProperty("specialties");
    expect(f.store.list()).toEqual(sessions);
    // Specialization describes work; explicit cross-department handoffs remain allowed.
    expect(() => f.company.assertDelegate(f.ids[0].id, f.researcher)).not.toThrow();
  });
  it("does not infer a specialty from names, arbitrary titles, or unavailable organization data", async () => {
    const f = await fixture();
    const row = (await f.store.createSession({ name: "Ops/Dev/Quant", projectId: f.product.id, requestId: crypto.randomUUID() })).threadId;
    for (const title of ["Worker", "Engineer", "constructor", "ops"]) {
      f.patch({ office: { [f.gateway]: { organization: { [row]: { title, reportsTo: [f.head] } } } } });
      expect(f.company.forTurn(row)).toMatchObject({ title, canRecruit: false }); expect(f.company.forTurn(row)).not.toHaveProperty("specialties");
    }
    writeFileSync(f.file, "invalid");expect(f.company.forTurn(row)).toMatchObject({ unavailable: true });expect(f.company.forTurn(row)).not.toHaveProperty("specialties");
  });
  it("refreshes existing worker and manager context on role/description changes, and reuses the same hash across restart", async () => {
    const f = await specialized(); let changedDescription = false;
    const companyContext = vi.fn((id: string) => {
      const value = f.company.forTurn(id);
      if (changedDescription && value.specialties?.Ops) value.specialties.Ops += " Updated wording.";
      return value;
    });f.store.companyContext = companyContext;
    const worker = f.ids[0].id, injected = () => f.call.mock.calls.filter(([method]) => method === "thread/inject_items");
    await f.store.call("turn/start", { threadId: worker, input: [] }); await f.store.call("turn/start", { threadId: f.head, input: [] });
    const before = [f.store.get(worker).projectContext, f.store.get(f.head).projectContext];
    f.saveTitles();
    for (const id of [worker, f.head]) await f.store.call("turn/start", { threadId: id, input: [] });
    expect(f.store.get(worker).projectContext).not.toBe(before[0]); expect(f.store.get(f.head).projectContext).not.toBe(before[1]);
    expect(JSON.stringify(injected().at(-1))).toContain("Daily running, monitoring and maintenance.");
    for (const entry of injected()) {
      const payload = JSON.stringify(entry);
      expect(payload).toContain("Infra owns shared repositories and hardware");
      expect(payload).toContain("Office owns the work platform and UI");
      expect(payload).toContain("Define the goal. Before changing code");
      expect(payload).toContain("skip unnecessary code, checks, reads and process");
      expect(payload).toContain("easy to use without prior context, with safe defaults and clear errors for common mistakes");
      expect(payload).toContain("Challenge even user requests");
      expect(payload).toContain("the CEO owns company-level departments and organization");
    }
    const count = injected().length;
    for (const id of [worker, f.head]) await f.store.call("turn/start", { threadId: id, input: [] }); expect(injected()).toHaveLength(count);
    changedDescription = true; await f.store.call("turn/start", { threadId: worker, input: [] }); expect(injected()).toHaveLength(count+1);
    expect(JSON.stringify(injected().at(-1))).toContain("Updated wording.");
    const restored = new CodexOfficeStore(path.join(f.root, "office"), { ready: true, call: f.call }); restored.companyContext = companyContext;
    await restored.call("turn/start", { threadId: worker, input: [] }); expect(injected()).toHaveLength(count+1);
    expect(companyContext).toHaveBeenCalledTimes(8);
    expect(f.call.mock.calls.every(([method]) => ["thread/start", "thread/inject_items", "turn/start"].includes(method))).toBe(true);
  });
});

describe("department registry discovery through real company/turn modules", () => {
  const asset: DepartmentAsset = { kind: "tool", name: "Checker", summary: "When a health check is needed", instructions: "PRIVATE LONG BODY "+"x".repeat(9000), source: "https://example.com/document", version: "v1", status: "active" };
  it("keeps assets with the department across turnover, new members and empty membership", async () => {
    const f = await fixture();
    f.patch({ office: { [f.gateway]: { departmentAssets: { [f.product.id]: { checker: asset }, [f.research.id]: { checker: { ...asset, name: "Different checker" } } } } } });
    expect(f.company.departmentAssets({ actorId: f.worker, departmentId: f.product.id, assetId: "checker" }).entry.name).toBe("Checker");
    f.store.get(f.worker).projectId = f.research.id; f.store.get(f.head).archived = true;
    const fresh = (await f.store.createSession({ name: "New employee", projectId: f.product.id, requestId: crypto.randomUUID() })).threadId;
    expect(f.company.forTurn(fresh).departments[0].assets).toMatchObject({ departmentId: f.product.id, total: 1, tool: "office_tasks.department_assets" });
    expect(f.company.departmentAssets({ actorId: fresh, departmentId: f.product.id, assetId: "checker" }).entry).toEqual(asset);
    f.store.get(fresh).archived = true;
    expect(f.company.context(CEO, { departmentId: f.product.id }).departments[0]).toMatchObject({ members: [], assets: { total: 1 } });
    expect(f.company.departmentAssets({ actorId: f.worker, departmentId: f.product.id, assetId: "checker" }).entry.name).toBe("Checker");
    expect(() => f.company.departmentAssets({ actorId: f.worker, departmentId: "missing", assetId: "checker" })).toThrow(/department/);
    expect(() => f.company.departmentAssets({ actorId: f.worker, departmentId: f.product.id, assetId: "missing" })).toThrow(/not found/);
  });
  it("bounds default indexes and read pages, refreshes only changed indexes, and reads the latest body on demand", async () => {
    const f = await fixture(), entries = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [String(i).padStart(2, "0"), asset]));
    f.patch({ office: { [f.gateway]: { departmentAssets: { [f.product.id]: entries } } } });
    f.store.companyContext = (id: string) => f.company.forTurn(id);
    const context = f.company.forTurn(f.worker);expect(context.departments[0].assets).toMatchObject({ total: 31, more: 26, counts: { tool: 31, guideline: 0, workflow: 0 } });
    expect(context.departments[0].assets.entries).toHaveLength(5);expect(JSON.stringify(context)).not.toContain("PRIVATE LONG BODY");expect(JSON.stringify(context)).not.toContain(asset.source);
    const list = f.company.departmentAssets({ actorId: f.worker, departmentId: f.product.id });expect(list.entries).toHaveLength(25);expect(list.total).toBe(31);expect(JSON.stringify(list)).not.toContain("instructions");
    expect(f.company.departmentAssets({ actorId: f.worker, departmentId: f.product.id, offset: 25 }).entries).toHaveLength(6);
    expect(f.company.departmentAssets({ actorId: f.worker, departmentId: f.product.id, query: "00" }).entries).toMatchObject([{ id: "00" }]);
    for (const args of [{ limit: 26 }, { offset: -1 }, { kind: "bad" }, { query: null }]) expect(() => f.company.departmentAssets({ actorId: f.worker, departmentId: f.product.id, ...args })).toThrow();
    await f.store.call("turn/start", { threadId: f.worker, input: [] });const injections = () => f.call.mock.calls.filter(([m]) => m === "thread/inject_items");const n = injections().length;
    await f.store.call("turn/start", { threadId: f.worker, input: [] });expect(injections()).toHaveLength(n);
    const changed = { ...asset, instructions: "Updated body only" };f.patch({ office: { [f.gateway]: { departmentAssets: { [f.product.id]: { "00": changed } } } } });
    await f.store.call("turn/start", { threadId: f.worker, input: [] });expect(injections()).toHaveLength(n);
    expect(f.company.departmentAssets({ actorId: f.worker, departmentId: f.product.id, assetId: "00" }).entry.instructions).toBe(changed.instructions);
    f.patch({ office: { [f.gateway]: { departmentAssets: { [f.product.id]: { new: { ...asset, name: "New capability" } } } } } });
    await f.store.call("turn/start", { threadId: f.worker, input: [] });expect(injections()).toHaveLength(n+1);
    const restored = new CodexOfficeStore(path.join(f.root, "office"), { ready: true, call: f.call });restored.companyContext = (id: string) => f.company.forTurn(id);
    await restored.call("turn/start", { threadId: f.worker, input: [] });expect(injections()).toHaveLength(n+1);
  });
});

it("refreshes the shared responsibility rule once in existing CEO, Head and Worker threads", async () => {
  const f = await fixture(); f.store.companyContext = (id: string) => f.company.forTurn(id);
  for (const id of [CEO, f.head, f.worker]) {
    const row = f.store.get(id); row.codexThreadId = `old-${id}`; row.projectContext = "previous-rule-hash";
    f.call.mockClear();
    await f.store.call("turn/start", { threadId: id, input: [] });
    const injections = () => f.call.mock.calls.filter(([method]) => method === "thread/inject_items");
    expect(injections()).toHaveLength(1);
    const payload = JSON.stringify(injections()[0]);
    expect(payload).toContain("Infra owns shared repositories and hardware");
    expect(payload).toContain("Office owns the work platform and UI");
    expect(payload).toContain("Define the goal. Before changing code");
    expect(payload).toContain("skip unnecessary code, checks, reads and process");
    expect(payload).toContain("easy to use without prior context, with safe defaults and clear errors for common mistakes");
    expect(payload).toContain("Challenge even user requests");
    expect(payload).toContain("the CEO owns company-level departments and organization");
    await f.store.call("turn/start", { threadId: id, input: [] });
    expect(injections()).toHaveLength(1);
  }
});
