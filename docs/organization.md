# Office organization and delegation

See [Office Agent communication protocol v1](agent-communication-protocol.md) for addressing, delivery receipts and acceptance.

Projects are departments. The CEO and every employee are normal persistent Office
sessions. The scene and gateway share the same reporting-graph reconciliation.
Gateway-scoped Studio preferences store `organization`, keyed by stable Office
session ID, with `{ title, reportsTo, delegationMode? }`. Direct reports are
computed from upward edges; multiple managers are supported and cycles rejected.
Legacy `npc:ceo` identities are normalized to the real CEO session ID.

Use **Character → Organization → Edit organization → Work strategy** to choose
an employee's default. With **Role default**, CEO and Coordinators prefer
delegation (`prefer`), managers and employees with direct reports delegate when
useful (`auto`), and other workers handle work directly (`self`). Explicit user
instructions override these defaults. They guide model decisions; they do not
force every request through the hierarchy. Changing a title/reporting line
preserves an explicit strategy. Older clients that omit the strategy cannot
erase it; `null` explicitly restores the default.

**Coordinator** (or `协调员`) is a non-manager coordination role:
`isCoordinator` recognizes it while `isDepartmentManager` returns `false`, so a
Coordinator does not become a department Head, does not reparent peers, and
still reports to the department Head/Manager. Coordinators stay on the worker
model tier (`modelLeadershipIds` excludes them), are exposed via
`department.coordinators` and `compactCompanyContext` when non-empty, receive
the Coordinator workflow delta, and can use `todo_create` and `todo_reopen`
alongside shared handoff tools while `org_recruit`, `org_rename`, `org_set_title`,
`todo_archive`, and `important_notify` remain leadership-only. Heads may pass
an optional non-manager `title` (such as `Coordinator`) to `org_recruit` to
initialize the new employee's position directly; CEO and manager titles are
rejected.

In the top-down collaboration flow, the user typically aligns direction and goals
directly with the Manager/Head:

- **Clear, independent, single-owner tasks**: the Manager/Head dispatches
  directly to the Worker via `todo_delegate` (no Coordinator hop) and checks
  status/progress directly via the task card and Worker `session_progress`.
- **Multi-person, multi-step, or dependent work (hierarchical card handoff)**:
  the Manager/Head creates **one** coordination milestone phase on the parent
  card and delegates it via `todo_delegate` to the Coordinator. The Coordinator
  creates execution child cards via `todo_create(..., parentTaskId)` (accepting
  a canonical UUID or `Txxx` code, normalized to UUID), splits phases for
  workers, absorbs all routine worker `todo_submit` reviews and handoffs, and
  submits **once** back to the Head on the parent phase with child card
  pointers when complete. **Never** have the Head `todo_delegate` every worker
  individually and then side-channel `session_send` the Coordinator.

To avoid repeating context across handoffs (Option A), write goals, boundaries,
constraints, and acceptance criteria once on the shared task card; pass only the
card pointer and phase-specific delta between Manager, Coordinator, and Worker.
During review and acceptance, the Manager inspects the raw evidence on the
parent/child task cards directly instead of asking the Coordinator to relay
secondhand summaries. When facing critical matters beyond routine coordination
or requiring leadership judgment, either the Coordinator or any Worker may
directly call `escalate` to reach their direct Manager.

The shared protocol lives in `server/office-company.js` (`WORKFLOW`). Office
injects the current role, managers, direct reports and task inbox at turn start,
using the existing change-only context injection. It requires no per-session
page, extra model call or copy of an organization's names in AGENTS.md. The
protocol stays Office-specific and does not alter user-global or repository
AGENTS.md files. Changing the protocol requires a gateway release; changing an
employee's strategy or reporting line applies to subsequent turns without one.
If optional organization data cannot be read, ordinary chat continues with an
explicit unavailable/self-work context; delegation fails rather than guessing.

## One task, real employee conversations, manager acceptance

The existing Office Tasks MCP connection exposes six additional organization and handoff tools, including
in resumed conversations:

- `org_get` (legacy alias `todo_organization`): read the current employee's live reporting line.
- `org_set_title` (leadership-only: CEO or department Head): update an existing
  employee's non-manager position `title` (`actorId`, `agentId`, `title`,
  `requestId`; 1–80 trimmed characters; `CEO` and `isDepartmentManager` titles
  are rejected). CEO may update any non-CEO employee; a department Head may
  update non-Head members in their own department or direct non-Head reports.
  Workers and Coordinators are rejected. Existing `reportsTo` and
  `delegationMode` are preserved, persisted through Studio `/api/studio` `PUT`
  with read-back confirmation, and immediately reflected on the session stream.
- `todo_delegate`: hand the current assigned task or phase to an existing active
  employee (direct report or authorized peer handoff validated by `OfficeTodos`),
  with bounded scope/deliverables, the original user's restrictions and explicit
  acceptance criteria. The gateway checks session readiness and sends through the
  normal session sender. It does not spawn temporary employees, change
  sandbox/approval policies or interrupt a busy chat.
- `todo_submit`: record evidence and return the same task to the delegating
  manager for review. The final unfinished phase remains open.
- `todo_review`: the delegating manager accepts with verification evidence or
  returns concrete correction feedback to the same worker. Acceptance itself
  does not close the goal. Nested handoffs return up the same chain before the
  final manager checks the last phase.
- `escalate`: available to all employees with an active direct manager (or an
  explicit `managerId` matching the task's `ownerId` or phase `acceptanceManagerId`)
  to raise critical `decision`, `blocker`, `risk`, `conflict`, or `scope` items
  directly to a manager through the durable delivery queue (with `requestId`
  idempotency, `context.escalation` metadata, task card event logging, and
  best-effort Coordinator FYI when the phase was delegated by a Coordinator).

`todo_recall` lets the delegating manager take an unsuccessful handoff back,
without treating it as accepted. Inspect the worker first; active work must be
stopped before recall. The first version uses one responsible assignee and one
active handoff chain per goal, rather than parallel branches of the same task.

Results follow the task's actual handoff chain, not every reporting manager.
A direct user request to a Head ends at that Head: workers return to the Head,
and CEO is not notified. A request initiated through CEO returns through the
participating managers to CEO for the final response.

A task stores its handoff history and current assignment. Existing phase IDs,
prior timing and unrelated tasks remain intact. Open handoffs prevent final
completion, archival and ordinary reassignment, including through the task board.
Employees involved in open handoffs must finish or recall them before their
conversation can be archived, so a task cannot lose its responsible manager.
A report and successful model turn never imply acceptance. The board shows the
handoff chain, criteria, reports and review notes; submitted work is labelled
**Awaiting manager review**. Questions and small tasks continue to be answered
directly without creating work records merely for a lookup.

Task metadata is the durable delivery inbox. A busy manager receives the review
notification after a normal turn completes. Pending unsent deliveries survive a
gateway restart. Stop intent, pending user questions/approvals and retry activity
are respected. A dispatch marked `sending` or `uncertain` is never blindly
replayed: inspect its conversation first; the report remains in the task and
next-turn context. The existing task board's **Start with agent** can be used
for explicit follow-up. There is no additional periodic scheduling service.

Office Tasks retains its existing single-user gateway-token trust model:
`actorId` identifies the attributed employee, not a separate authenticated user.
The gateway checks task responsibility and reporting edges, but this is not a
security boundary against an operator impersonating an actor or a fully trusted
agent using another actor ID. Reporting relationships grant no additional file,
account, approval or tool permissions. Do not delegate around a user's limits.

## Organization edits

New recruits inherit the existing department manager. When a manager is archived,
reports inherit the nearest surviving upstream managers, with CEO as fallback.
No surviving worker is automatically promoted. On first promotion to **Head** or
**Manager**, department peers sharing the selected upstream manager report to the
new manager; their other reporting lines and descendants remain intact. Entirely
new departments keep the existing initial Head assignment. Selecting a person
or reporting link still focuses the camera and opens their normal conversation.
