# Handoff examples

- Uncertain delivery — inspect the existing request with `delivery_status` before considering a retry. A missing confirmation does not prove failure.
- Missing input — use `session_send` to ask “Which ledger covers Friday’s close?” Keep the handoff open.
- Completed work — use `todo_submit` with the active phase and handoff. For example, “Friday’s totals match. Saturday’s file was unavailable. See the attached comparison.”
- Review — retrieve the phase with `todo_get` without brief mode for the full report. Return a concrete gap through `todo_review`.
