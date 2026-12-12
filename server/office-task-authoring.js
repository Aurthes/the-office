"use strict";

// Shared by the task workflow and the MCP tool descriptions.
const TASK_CARD_GUIDANCE = "Create a new task card per actionable request by default; reuse only if the user asks to continue it or work clearly fits its agreed outcome (shared topic/project alone is insufficient; if uncertain, create new).";
const TASK_PROGRESS_GUIDANCE = "Use plain phase titles. On the card only, use one sentence each for Current stage / Done / Next (当前阶段 / 已完成 / 下一步). Flag blockers and uncertainty. Link evidence. Keep goals/constraints in task docs (archive long history first). Never imply unverified completion or omit pending acceptance.";

module.exports = { TASK_CARD_GUIDANCE, TASK_PROGRESS_GUIDANCE };
