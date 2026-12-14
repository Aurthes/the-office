# Owned background jobs

Keep the job recoverable. Prefer completion notices. When unavailable, use bounded checks or an authorized one-time wakeup for your own job. Respect no-schedule requests. Verify with `schedule_list`, reuse the same schedule ID and disable it when done. Delete after the active turn ends. Preserve user-requested recurring schedules.

An estimate or timeout alone never justifies restarting or stopping healthy jobs.
