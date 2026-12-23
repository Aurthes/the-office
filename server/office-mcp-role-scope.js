"use strict";

const { isCoordinator, isDepartmentManager } = require("../src/lib/office/organization-structure");

const CEO_ID = "00000000-0000-4000-8000-000000000001";

const UI_ONLY_MCP_TOOLS = new Set([
  "session_refresh",
  "session_refresh_checkpoint",
  "session_refresh_status",
  "todo_restore",
]);

// Any phase executor can hand work to a peer. OfficeTodos validates who may act on each handoff.
const LEADERSHIP_ONLY_MCP_TOOLS = new Set([
  "todo_create",
  "org_recruit",
  "todo_recruit",
  "org_rename",
  "todo_rename",
  "org_set_title",
  "todo_archive",
  "todo_reopen",
  "important_notify",
]);

const COORDINATOR_MCP_TOOLS = new Set([
  "todo_create",
  "todo_reopen",
]);

const DISABLED_VALUES = new Set(["0", "false", "off", "none"]);

function roleScopeEnabled(env = process.env) {
  const raw = env?.OFFICE_MCP_ROLE_SCOPING;
  if (raw === undefined || raw === null || raw === "") return true;
  return !DISABLED_VALUES.has(String(raw).trim().toLowerCase());
}

function isLeadershipCompanyContext(company, actorId) {
  // Fail-closed: if company context is missing, invalid, or marked unavailable,
  // do not grant leadership tools.
  if (!company || typeof company !== "object" || company.unavailable === true) return false;
  if (isCoordinator(company)) return false;
  const id = actorId || company.agentId || null;
  if (
    id === CEO_ID
    || /^ceo$/i.test(String(company.title || "").trim())
    || isDepartmentManager({ title: company.title })
  ) {
    return true;
  }
  if (company.canRecruit === true) return true;
  if (Array.isArray(company.directReports) && company.directReports.length > 0) return true;
  if (
    id &&
    Array.isArray(company.departments) &&
    company.departments.some(
      dept =>
        Array.isArray(dept?.heads) &&
        dept.heads.some(head => (typeof head === "string" ? head : head?.id) === id),
    )
  ) {
    return true;
  }
  return false;
}

function isCoordinatorCompanyContext(company, actorId) {
  if (!company || typeof company !== "object" || company.unavailable === true) return false;
  if (isLeadershipCompanyContext(company, actorId)) return false;
  if (isCoordinator(company)) return true;
  const id = actorId || company.agentId || null;
  if (
    id &&
    Array.isArray(company.departments) &&
    company.departments.some(
      dept =>
        Array.isArray(dept?.coordinators) &&
        dept.coordinators.some(coord => (typeof coord === "string" ? coord : coord?.id) === id),
    )
  ) {
    return true;
  }
  return false;
}

function filterMcpToolsForRole(tools, { company, actorId, env = process.env } = {}) {
  if (!Array.isArray(tools) || !roleScopeEnabled(env)) return tools;
  const leadership = isLeadershipCompanyContext(company, actorId);
  const coordinator = !leadership && isCoordinatorCompanyContext(company, actorId);
  return tools.filter(tool => {
    const name = tool?.name;
    if (UI_ONLY_MCP_TOOLS.has(name)) return false;
    if (!leadership && LEADERSHIP_ONLY_MCP_TOOLS.has(name)) {
      if (coordinator && COORDINATOR_MCP_TOOLS.has(name)) return true;
      return false;
    }
    return true;
  });
}

module.exports = {
  UI_ONLY_MCP_TOOLS,
  LEADERSHIP_ONLY_MCP_TOOLS,
  COORDINATOR_MCP_TOOLS,
  isLeadershipCompanyContext,
  isCoordinatorCompanyContext,
  roleScopeEnabled,
  filterMcpToolsForRole,
};
