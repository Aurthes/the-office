"use strict";

const { actorError } = require("./office-address");

const ESCALATION_REASONS = ["decision", "blocker", "risk", "conflict", "scope"];
const ESCALATION_REASON_SET = new Set(ESCALATION_REASONS);
const MAX_SUMMARY_CHARS = 160;
const MAX_DETAILS_CHARS = 4000;
const MAX_MESSAGE_BYTES = 16000;

function escalationError(code, message) {
  return Object.assign(new Error(`${message} [${code}]`), { code });
}

function escapeMarkdownInline(value) {
  return String(value || "").replace(/\s+/g, " ").trim().replace(/[\\`*_[\]<>]/g, "\\$&");
}

function validateEscalationInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Escalation payload must be an object");
  }
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!ESCALATION_REASON_SET.has(reason)) {
    throw new Error(`Choose an escalation reason: ${ESCALATION_REASONS.join(", ")}`);
  }
  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  if (!summary || summary.length > MAX_SUMMARY_CHARS) {
    throw new Error(`Escalation summary must contain 1–${MAX_SUMMARY_CHARS} characters`);
  }
  const details = typeof input.details === "string" ? input.details.trim() : "";
  if (!details || details.length > MAX_DETAILS_CHARS) {
    throw new Error(`Escalation details must contain 1–${MAX_DETAILS_CHARS} characters`);
  }
  const optionalId = (field, value) => {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`Escalation ${field} must be a non-empty string`);
    }
    return value.trim();
  };
  return {
    reason,
    summary,
    details,
    taskId: optionalId("taskId", input.taskId),
    phaseId: optionalId("phaseId", input.phaseId),
    managerId: optionalId("managerId", input.managerId),
  };
}

function resolveEscalationManager(store, company, actorId, managerId, options = {}) {
  let sender;
  try {
    sender = store.get(actorId);
  } catch (error) {
    throw actorError(error.message);
  }
  if (sender.archived) throw actorError("Choose an active Office sender actor");

  const context = company.context(sender.id);
  const directManagers = Array.isArray(context?.managers) ? context.managers : [];
  const activeManagers = [];
  for (const manager of directManagers) {
    if (!manager?.id) continue;
    try {
      const row = store.get(manager.id);
      if (row && !row.archived) activeManagers.push({ id: row.id, name: row.name || manager.name || row.id, title: manager.title });
    } catch {
      // Inactive or archived managers are excluded from live escalation routing.
    }
  }

  const allowedTaskManagerIds = Array.isArray(options?.allowedTaskManagerIds) ? options.allowedTaskManagerIds : [];
  if (managerId !== undefined) {
    const matched = activeManagers.find(m => m.id === managerId);
    if (matched) return { sender, recipient: matched };
    if (allowedTaskManagerIds.includes(managerId)) {
      try {
        const row = store.get(managerId);
        if (row && !row.archived) {
          return { sender, recipient: { id: row.id, name: row.name || row.id } };
        }
      } catch {
        // Inactive or archived task manager is not eligible.
      }
    }
    if (activeManagers.length === 0) {
      throw escalationError("OFFICE_ESCALATION_NO_MANAGER", "No active direct manager is available for escalation.");
    }
    const formatChoices = () => activeManagers.map(m => `${m.name} (${m.id})`).join(", ");
    throw escalationError(
      "OFFICE_ESCALATION_NOT_DIRECT_MANAGER",
      `managerId must be one of your active direct managers: ${formatChoices()}.`,
    );
  }

  if (activeManagers.length === 0) {
    throw escalationError("OFFICE_ESCALATION_NO_MANAGER", "No active direct manager is available for escalation.");
  }

  const formatChoices = () => activeManagers.map(m => `${m.name} (${m.id})`).join(", ");

  if (activeManagers.length > 1) {
    throw escalationError(
      "OFFICE_ESCALATION_AMBIGUOUS_MANAGER",
      `Multiple direct managers found; specify managerId. Direct managers: ${formatChoices()}.`,
    );
  }

  return { sender, recipient: activeManagers[0] };
}

function formatEscalationMessage({ sender, senderDepartment = undefined, reason, summary, details, task = null, phaseId = undefined }) {
  const safeName = escapeMarkdownInline(sender?.name || sender?.id || "Sender not recorded").slice(0, 120);
  const safeDept = typeof senderDepartment === "string" ? escapeMarkdownInline(senderDepartment).slice(0, 80) : "";
  const senderLabel = safeDept ? `${safeName} (${safeDept})` : safeName;
  const parts = [`**[Escalation · ${reason}] From agent: ${senderLabel}**`];
  if (task && task.id) {
    const label = escapeMarkdownInline([task.code, task.title].filter(Boolean).join(" · ") || task.id);
    parts.push(`[${label}](task://${task.id})${phaseId ? ` (phase: ${escapeMarkdownInline(phaseId)})` : ""}`);
  }
  parts.push(`Summary: ${summary}`);
  parts.push(details);
  const message = parts.join("\n\n");
  if (Buffer.byteLength(message, "utf8") > MAX_MESSAGE_BYTES) {
    throw new Error(`Escalation message must not exceed ${MAX_MESSAGE_BYTES} UTF-8 bytes`);
  }
  return message;
}

module.exports = {
  ESCALATION_REASONS,
  MAX_SUMMARY_CHARS,
  MAX_DETAILS_CHARS,
  MAX_MESSAGE_BYTES,
  escalationError,
  validateEscalationInput,
  resolveEscalationManager,
  formatEscalationMessage,
};
