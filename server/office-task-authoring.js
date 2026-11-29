"use strict";

// Shared by the supplied task workflow and the existing MCP write fields.
const TASK_PROGRESS_GUIDANCE = "Use plain phase titles. Write phase notes and the task progress summary as short bullets: Current stage / Done / Next (当前阶段 / 已完成 / 下一步), normally one sentence each. A reader with only high-level context should understand where the work is in the overall goal. State material blockers and uncertain conclusions in the relevant bullet. Link detailed logs, implementation, test and deployment evidence instead of listing them on the card. Keep the goal and real constraints available in task documentation; archive long history before replacing it. Never imply unverified completion or omit unfinished acceptance.";

module.exports = { TASK_PROGRESS_GUIDANCE };
