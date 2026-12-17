"use strict";

// Shared by the task workflow, server write validation, and MCP tool schemas.
const TASK_FIELD_LIMITS = Object.freeze({
  documentation: 3500,
  phaseNotes: 1600,
  legacyRestorePhaseNotes: 3000,
  instructions: 4000,
  acceptanceCriteria: 1600,
  report: 4000,
  reviewNotes: 1600,
  reviewEventNotesSummary: 240,
});

const TASK_CARD_GUIDANCE = "New card per request unless continuing the agreed outcome. If unsure, create new.";
const TASK_PROGRESS_GUIDANCE = "Card: clear, dense bullets (readable, no prose paragraphs): stage/done/next, evidence links, blockers. Skip mirror todo_edit.";

module.exports = { TASK_CARD_GUIDANCE, TASK_PROGRESS_GUIDANCE, TASK_FIELD_LIMITS };
