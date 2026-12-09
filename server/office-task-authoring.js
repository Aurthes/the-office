"use strict";

// Shared by the task workflow and the MCP tool descriptions.
const TASK_CARD_GUIDANCE = "Create a new task card per actionable request by default; reuse only if the user asks to continue it or work clearly fits its agreed outcome (shared topic/project alone is insufficient; if uncertain, create new).";
const TASK_PROGRESS_GUIDANCE = "Use plain phase titles. Write phase notes/summary as 1-sentence bullets: Current stage / Done / Next (当前阶段 / 已完成 / 下一步), stating blockers/uncertainties and linking evidence instead of pasting. Keep goals/constraints in task docs (archive long history first). Never imply unverified completion or omit pending acceptance.";

module.exports = { TASK_CARD_GUIDANCE, TASK_PROGRESS_GUIDANCE };
