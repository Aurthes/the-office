# Questions and original messages

Office owns reply attribution. Both Codex and Antigravity receive project,
company, task and employee state as applicable. They do not receive a question
index, selection instructions or a tool for maintaining reply metadata.
Interactive clarification cards and their answers use the existing session
question APIs independently.

## Automatic attribution

A new human message clears the active selection. When a turn has one eligible
original message, Office derives a short summary and stores its exact source.
The first assistant event or a task or handoff operation can establish the
binding. Multiple unrelated inputs without a unique source stay unresolved.
A message containing several questions has one automatic source link.
Continue, retry and task notices do not become original questions.

Replies freeze their source snapshots. Tasks and handoffs carry the original
question through review and return. Task cards and transcript links use
persisted identities. A delivery batch keeps each original and does not
implicitly select the first or last task.

Office preserves historical selections, child steps and source records in
`questions/` and `reply-context/`. Older message-only associations retain
their original links. A change to prompt construction leaves previously
sent text in native conversation history. On a normal subsequent turn,
the Gateway sends changed workflow instructions. In-flight turns and
cached tool catalogs can retain old entries until the provider reloads
them. A stale call to the retired tool fails before gateway dispatch.

## Verification

Run the attribution, transcript, native queue and backend prompt tests with

```sh
NODE_ENV=test npm test -- --run tests/unit/{officeReplyContext,sessionTranscript,sessionMessageLocation,nativeAgentQueue,codexOfficeRuntime,antigravityPromptDedup,officePromptOptimization}.test.ts
NODE_ENV=test node scripts/check-office-codex.mjs --codex "$PWD/node_modules/.bin/codex" --attribution-only
```
