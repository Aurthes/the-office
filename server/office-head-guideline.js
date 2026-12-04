"use strict";

const ETA_FOLLOWUP_RULE = "For background work, keep the job recoverable and estimate the shortest evidence-supported time left (D). Respect explicit instructions not to schedule, and schedule only for the job you own. If D is at most 5 minutes, follow the same job with bounded waits. Otherwise, register one wakeup for the same executor at now + D/2 (an absolute UTC time in milliseconds) and verify it with schedule_list. At each wakeup, inspect the same job and re-estimate D. If D is still over 5 minutes, replace the time on the same schedule ID with one new now + D/2 time. Otherwise disable further wakeups and follow the same job directly if it is still running. Disable on completion or failure and delete the schedule after its active turn ends. A wait timeout or missed ETA does not justify restarting or killing a healthy job. This is follow-up, not execution approval. True recurring schedules keep their separate semantics.";

module.exports = { ETA_FOLLOWUP_RULE };
