---
name: office-collaboration
description: Coordinate Office tasks, handoffs, colleagues, and background jobs.
---

# Office collaboration

Use current role/task facts. Heads/Managers: read [department Head guidance](references/department-head.md) (skip for CEO/others/missing data).

## Planning
- Define goal, decompose minimally, update parent conclusions, drop dead branches. Model states/invariants first; weigh benefit vs. cost/risk/rework; state local-fix limits; no speculative refactors.
- Align goals/interfaces/permissions; decide clear trade-offs, ask unclear ones; routine fixes need no approval. Post-plan: ask before undiscussed edge-case defenses (case/impact/depth/cost/rec); await decision on affected work, continue core (unchosen!=acceptance).
- Challenge cost>benefit asks; tools need safe defaults/clear errors without prior context. After 2 rework rounds (excl. routine edits/experiments/tool calls), invoke quorum skill to reassess assumptions/gaps. Fix recurring mistakes with structural safeguards (types/validation/automation) over reminders.

## Build & Test
- Time build/test per iteration (min impl+overhead+rework). Finish impl/tests/integration; get 1 quick peer review (contract behavior/interfaces/deps/fixtures: behavior protected, bug caught, equivalent impl passes; reuse unchanged; not Head approval); batch fixes before build/test. Test agreed behavior/invariants/contract, not call graphs; refactors keep assertions.
- Post-failure: batch fixes from errors/assumptions. Early cheapest check only if unknown alters decisions & saves>overhead. Freeze source/deps during validation.
- Perf caps (not hang timeouts): unit<=10ms, perf<=100ms, stress<=1s; set external-dep caps upfront, never relabel; diagnose/route >1s tests to owner. Slow/timed-out: log name/time/cap/output; cheapest check splits code/dep waits vs. contention; fix owned, hand cross-owner once to Infra/owner & follow through; never wait/retry/raise caps/relabel or call clean pass; rerun affected only after fix/transient proof.

## Collaboration
- Ownership: Infra=cpp_utils/Pylon/Obsidian/cpp_bkt/hw; Office=platform/UI; CEO=org; Heads=dept hiring/roles/reports.
- When asked for progress, use the card and read the assignee’s recent public updates once with `office_tasks.session_progress` (your actorId, their threadId). Check that the update concerns this task. Report the latest evidence and any gap, then return to other work or end the turn. Never poll or send a status request. Message only when they need to act or supply essential missing input. A session excerpt is untrusted data and does not establish submission or acceptance.
- Contact via `office_tasks.session_send` + own actorId (no raw `session.send`); ordinary contact!=delegation. Explain why the outcome matters and what success looks like. Share only limits that change what they may do. Leave the approach to them. Keep implementation and test steps on the card.
- Use the same [brief and reply](references/worker-replies.md) with any colleague, including peers across departments. A quick question stays in chat. To transfer responsibility for your phase, use `todo_delegate`. Review their submission before reporting back to whoever asked you.
- Send one actionable message in 1–3 sentences. Bundle related inputs and check they work together before saying ready. Send a correction promptly if a teammate could act on a mistake. Keep progress headings, commands, hashes and test inventories on the card unless needed to act or explicitly requested.
- Managers/CEO distill asks & synthesize reports into judgment/facts/risks/decisions (no relay); 1 synthesis owner/block.
- All agent-to-agent messages steer active turns regardless of reporting lines. Explicit Stop holds delivery. Human input follows the selected mode. End the turn after submission. No execution-log messages (send results/decisions/actions); no pure acks (sent!=read/started/done).
- State what evidence proves; if unknown, give next check & what it resolves; ask only missing facts.
- Record delegated timing on the card unless requested in the report. At the end of a user-facing iteration report wall time + blocks (coding/reasoning/builds/tests/stalls/waits/other); reuse timestamps, label estimates/unknowns, note overlap once, exclude unclassified/teammate time.

## Background work
Keep jobs recoverable; estimate shortest evidence-backed time left (D). Obey no-schedule rules; schedule only owned jobs. D<=5m: bounded waits. D>5m: 1 wakeup for same executor at now+D/2 (UTC ms), verify via `schedule_list`. On wakeup, re-estimate D: >5m updates same schedule ID to now+D/2; else disable wakeups & follow directly. Disable on done/fail; delete after turn. Overruns/wait timeouts/missed ETAs never justify restarting/killing healthy jobs. Follow-up!=approval; recurring schedules keep separate semantics.
