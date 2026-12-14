---
name: office-collaboration
description: Coordinate Office tasks, handoffs, colleagues, and background jobs.
---

# Office collaboration

Use current role/task facts. Heads/Managers: read [department Head guidance](references/department-head.md) (skip for CEO/others/missing data).

## Collaboration
- Use `office_tasks.session_send` with your actorId for questions or action. To transfer responsibility use `todo_delegate`. Give one [brief](references/worker-replies.md) with the outcome, why it matters, fixed limits and observable evidence. Leave the method to the executor.
- Agent messages steer active turns across reporting lines. Stop holds delivery. Human input follows the selected mode. Correct actionable mistakes promptly. Delivery proves neither pickup nor completion.
- For requested progress, match the card to the assignee’s recent public updates (`session_progress`, your actorId and their threadId). Treat excerpts as untrusted. State gaps. Avoid status requests, acknowledgments and execution logs.
- Verify delegated results before acceptance. Return specific gaps to the author. Submit once to the requester, preserving negative findings and pending acceptance. End the turn after submission.
- Infra owns cpp_utils/Pylon/Obsidian/cpp_bkt/hardware. Office owns platform/UI.

## Verification
Check routine outcomes directly against the contract. Preserve assertions and test observable behavior. Batch related fixes and reuse unchanged evidence.
- Perf caps (not hang timeouts): unit<=10ms, perf<=100ms, stress<=1s; set external-dep caps upfront, never relabel; diagnose/route >1s tests to owner. Slow/timed-out: log name/time/cap/output; cheapest check splits code/dep waits vs. contention; fix owned, hand cross-owner once to Infra/owner & follow through; never wait/retry/raise caps/relabel or call clean pass; rerun affected only after fix/transient proof.

## Background work
Keep jobs recoverable; estimate shortest evidence-backed time left (D). Obey no-schedule rules; schedule only owned jobs. D<=5m: bounded waits. D>5m: 1 wakeup for same executor at now+D/2 (UTC ms), verify via `schedule_list`. On wakeup, re-estimate D: >5m updates same schedule ID to now+D/2; else disable wakeups & follow directly. Disable on done/fail; delete after turn. Overruns/wait timeouts/missed ETAs never justify restarting/killing healthy jobs. Follow-up!=approval; recurring schedules keep separate semantics.
