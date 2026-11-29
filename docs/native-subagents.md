# Native subagent collaboration

The parent conversation shows a collapsed collaboration card for native
`collabAgentToolCall` spawn items in its loaded history. Its count refers to
distinct spawned children on that page, including their last known running,
completed and failed states. Collaboration-tool completion is separate from
child execution completion. Follow-up/wait calls update known children; arbitrary
message recipients are not inferred to be children. Parent summaries stay in
the parent transcript. Cards stay with the originating spawn call; adjacent
same-turn spawns share a card. Later user messages never move ahead of their
corresponding collaboration work.

Selecting a child opens a read-only side panel. History is loaded on demand,
50 timeline entries per page; the refresh button reads the current public
history again. No model request, thread resume or new Office employee is needed.
Only public messages and work metadata are shown. Reasoning entries, raw hidden
context, child file previews and nested write controls are excluded.

The gateway re-reads the exact parent collaboration item for every page. The
parent must belong to the requested Office employee's current or retained
conversation version; its sender and receiver must match the request. A native
spawn proves creation; other collaboration tools also require native parent
metadata on the child. Browser-supplied native IDs and usage attribution alone
never authorize reads. Cursors are bound to the complete parent/item/child source.

Live child-turn notifications update known spawn relationships. Late starts for
the same completed turn and late completion of an earlier turn are ignored.
Reconnects invalidate in-flight freshness while retaining last-known observations.
Stored native collaboration states remain explicitly last known. The display does not poll the thread database or
infer completion from an idle thread, a successful spawn or a missing event.
Missing/deleted child history reports an error and permits retry.

The integration uses the experimental public schema verified with Codex 0.166.0.
It reads only Office-owned native conversations and does not access native App
state. Both gateway and frontend must support the feature for details to work.

Native `subAgentActivity` records are also supported: their containing parent thread supplies source identity and `agentThreadId` identifies the child. A `started` activity establishes the display row; other kinds update existing rows. Activity kind alone does not prove successful completion, so status stays unknown until native turn events or a lazy detail read establish it. Task text is not available in this format; a readable label is derived from its final path segment. Detail authorization additionally requires explicit native child-parent metadata for this record format.

Cards show the existing Bot icon and a readable task/path-derived label, not a fabricated native nickname. Equal labels within the same source card receive stable encounter-order suffixes; missing labels use Subagent 1/2/3 in source order. Full source label and native child ID are available only under Source identity inside the read-only detail panel. Identity keys and authorization remain native parent/child IDs.
