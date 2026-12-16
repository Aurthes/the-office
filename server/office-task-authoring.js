"use strict";

// Shared by the task workflow, server write validation, and MCP tool schemas.
const TASK_FIELD_LIMITS = Object.freeze({
  documentation: 1500,
  phaseNotes: 800,
  legacyRestorePhaseNotes: 3000,
  instructions: 2000,
  acceptanceCriteria: 800,
  report: 2000,
  reviewNotes: 800,
  reviewEventNotesSummary: 240,
});

const TASK_CARD_GUIDANCE = "New card per request unless continuing the agreed outcome. If unsure, create new.";
const TASK_PROGRESS_GUIDANCE = "Card: clear, dense bullets (readable, no prose paragraphs): stage/done/next, evidence links, blockers. Skip mirror todo_edit.";

module.exports = { TASK_CARD_GUIDANCE, TASK_PROGRESS_GUIDANCE, TASK_FIELD_LIMITS };
