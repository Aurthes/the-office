# Batch conversation refresh

Run this command against an Office Gateway that provides `session.refresh.maintenance`:

```sh
node scripts/refresh-office-conversations.mjs --actor EMPLOYEE_ID
```

Set `OFFICE_TASK_GATEWAY_URL` and `OFFICE_TASK_GATEWAY_TOKEN` through the existing trusted environment. The token is never written into the run plan or result. `--help` describes options. Use `--idle-only` to skip active turns and pending automatic recovery, `--target EMPLOYEE_ID` (repeatable) for a selected roster subset, or `--output-dir DIRECTORY` for a new result directory.

The default includes every current roster employee, including busy employees executing commands. It operationally interrupts the exact observed native turn, confirms its terminal state, then uses the existing conversation refresh transaction. Cancellation can terminate an in-flight command. The command does not promise tool survival, replay previous tool calls, or restart business jobs. Check job and process status before deciding whether to repeat interrupted work.

The CLI returns an independent controller PID, log and `result.json` path before refreshing the invoking employee last. The finite controller survives interruption of the invoking model turn. Read the same result after interruption; do not start a second batch to recover it. No service restart, recurring scheduler or standing queue is involved.

Each target records the original and new conversation versions, native identities,
refresh receipt and any interrupted turn. A clean refresh starts no model turn.
It leaves the employee idle until new input arrives. Refresh does not save a
summary, replay messages or automatically resume interrupted work.

Employee identity, settings, user notes, task cards and read-only history remain
available outside the new conversation. Any progress that existed only in the
old conversation is absent from the new one. Existing eligibility rules still
apply to automatic refresh. A new assignment that triggered it is delivered
as new input.

A human Stop stays in effect. Unresolved input or approvals, uncertain delivery,
terminal or voice activity, schedules and runtime changes can still block refresh.
An empty conversation can return `noChange` without a version change.

The controller makes one mutation attempt per employee. If the connection times
out, read the existing operation receipt. Reusing the identical request ID
returns that receipt without a second interruption or conversation reset.
