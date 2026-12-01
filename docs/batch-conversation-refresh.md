# Batch conversation refresh

Run this command against an Office Gateway that provides `session.refresh.maintenance`:

```sh
node scripts/refresh-office-conversations.mjs --actor EMPLOYEE_ID
```

Set `OFFICE_TASK_GATEWAY_URL` and `OFFICE_TASK_GATEWAY_TOKEN` through the existing trusted environment. The token is never written into the run plan or result. `--help` describes options. Use `--idle-only` to skip active turns and pending automatic recovery, `--target EMPLOYEE_ID` (repeatable) for a selected roster subset, or `--output-dir DIRECTORY` for a new result directory.

The default includes every current roster employee, including busy employees executing commands. It operationally interrupts the exact observed native turn, confirms its terminal state, then uses the existing conversation refresh transaction. Cancellation can terminate an in-flight command. The command does not promise tool survival, replay previous tool calls, or restart business jobs. A resumed agent must first reconcile existing job/process evidence.

The CLI returns an independent controller PID, log and `result.json` path before refreshing the invoking employee last. The finite controller survives interruption of the invoking model turn. Read the same result after interruption; do not start a second batch to recover it. No service restart, recurring scheduler or standing queue is involved.

Each target records the original/new conversation version and native identity, refresh receipt, exact interrupted turn and continuation receipt. A completed idle refresh starts no model turn; interrupted work or pending automatic recovery gets one control continuation carrying its existing semantic questions and sources. A positive native start ACK establishes dispatch, not business-job success. State, employee identity/settings, tasks and read-only previous history use the existing preservation transaction. Unsaved reasoning is not reconstructed.

Human Stop wins and is never cleared by maintenance. Existing non-turn blockers remain: unresolved input/approval, unknown delivery, terminal/voice resources, schedules and runtime mutations. These employees appear with explicit blocked outcomes. An empty/unstarted conversation can report `noChange`; that does not mean its version advanced.

Read the existing operation receipt after an unknown outcome. A repeated identical request ID reads that receipt without another interrupt, candidate or continuation; it does not retry an uncertain operation. The controller makes one mutation attempt per employee. A transport deadline is uncertainty, not proof of failure or permission to repeat.
