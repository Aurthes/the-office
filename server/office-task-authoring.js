"use strict";

// Shared by the task workflow and the MCP tool descriptions.
const TASK_CARD_GUIDANCE = "Create a new task card for each new actionable user request by default. Reuse a card only when the user explicitly asks to continue that card or the work is clearly part of its existing agreed outcome. A shared topic or project is insufficient. If the request is actionable and the fit is uncertain, create a new card.";
const TASK_PROGRESS_GUIDANCE = "Use plain phase titles. Write phase notes and the task progress summary as short bullets: Current stage / Done / Next (当前阶段 / 已完成 / 下一步), normally one sentence each. A reader with only high-level context should understand where the work is in the overall goal. State material blockers and uncertain conclusions in the relevant bullet. Link detailed logs, implementation, test and deployment evidence instead of listing them on the card. Keep the goal and real constraints available in task documentation; archive long history before replacing it. Never imply unverified completion or omit unfinished acceptance.";

module.exports = { TASK_CARD_GUIDANCE, TASK_PROGRESS_GUIDANCE };
