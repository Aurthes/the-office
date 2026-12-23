---
name: office-collaboration
description: Consult for unresolved Office handoffs, delivery issues, test budgets or owned job follow-up. Skip routine work already covered by the task and tool instructions.
---

# Office collaboration

Use the current task and role. Open only the reference needed for the decision at hand.

- For an unresolved handoff, see [delivery and reply examples](references/worker-replies.md).
- Ordinary messages keep the current conversation. Office does not guess topic changes. When idle with no active task, a new delegated task can start a fresh conversation automatically. Refresh carries no prior conversation or saved memory into the new session. Routine delegation needs no manual refresh. Manual and batch refresh remain available in the UI.
- Hierarchical handoff & anti-relay rule: the user aligns direction with the Manager/Head directly. Dispatch clear independent single-owner tasks directly to a Worker and check status directly via the card—never use the Coordinator as a relay. For multi-person, multi-step, or dependent work, put one coordination phase on the parent card and `todo_delegate` it to the Coordinator; the Coordinator creates execution child cards with `todo_create(..., parentTaskId)`, splits phases to workers, absorbs all routine worker `todo_submit` reviews, and submits once to the Head on the parent phase with child card pointers when done. Never have the Head `todo_delegate` every worker individually and then side-channel `session_send` the Coordinator. Write shared goals, boundaries, constraints, and acceptance criteria once on the card; pass pointers and phase deltas, and inspect raw card evidence directly on review. Workers route routine multi-step coordination to the Coordinator via `session_send`; for blockers, risks, conflicts, scope changes, or leadership decisions, either the Coordinator or a Worker may directly call `escalate` to their direct manager (specify `managerId` if you have multiple direct managers).
- For a failed pickup, ownership conflict or escalation, Heads can consult [department guidance](references/department-head.md). Infra owns cpp_utils/Pylon/Obsidian/cpp_bkt/hardware. Office owns platform/UI.
- For test timing or a slow case, use [test budgets](references/test-budgets.md).
- For an owned background job, use [job follow-up](references/background-work.md).
