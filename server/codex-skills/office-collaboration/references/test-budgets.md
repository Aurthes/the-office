# Test budgets

Check routine outcomes directly against the contract. Preserve assertions and test observable behavior. Batch related fixes and reuse unchanged evidence.
- Perf caps (not hang timeouts): unit<=10ms, perf<=100ms, stress<=1s; set external-dep caps upfront, never relabel; diagnose/route >1s tests to owner. Slow/timed-out: log name/time/cap/output; cheapest check splits code/dep waits vs. contention; fix owned, hand cross-owner once to Infra/owner & follow through; never wait/retry/raise caps/relabel or call clean pass; rerun affected only after fix/transient proof.
