# Office Backend Architecture: Provider Suites

Compare [Office backend capabilities](#office-backend-capabilities) or [find the implementation and tests](#find-the-implementation-and-tests).

---

## 1. Definition

A **backend** selects an agent runtime, a model endpoint, credentials and the Office features available with them. Codex uses OpenAI services. Antigravity combines the Google CLI with optional Google dictation. The DeepSeek pilot explicitly pairs Anthropic's Claude Agent SDK with DeepSeek inference and billing. This combination is fixed when selected and has no automatic provider fallback.

```mermaid
flowchart LR
  UI["Office Studio & Gateway (Unified Capability Contract)"]

  subgraph OpenAI["Backend: OpenAI / Codex Suite"]
    CodexCore["codex app-server (chat, tools, approvals, realtime voice)"]
    CodexDict["OpenAI / ChatGPT Dictation HTTP"]
  end

  subgraph Google["Backend: Google / Antigravity Suite"]
    AgyCore["agy acp Backbone (multi-session chat, tools, HTTP MCP, images)"]
    AgyUsage["agy usage --json (quota)"]
    GoogleDict["Google / Gemini API (dictation, optional media tools)"]
    GoogleVoice["Future: agy acp audio or Gemini Live adapter"]
  end

  subgraph DeepSeek["Backend: Claude Code + DeepSeek"]
    ClaudeSDK["Claude Agent SDK"] --> ClaudeCLI["Claude Code"] --> DeepSeekAPI["DeepSeek API"]
  end

  UI -- "Choose a session model" --> DeepSeek
  UI -- "Choose a session model" --> OpenAI
  UI -- "Choose a session model" --> Google
```

Office can keep all three backends running at once. Each chat has an execution owner and an input target. The Office default applies only to new chats.

- `office.runtime.status` and `office.runtime.changed` report the new-chat default in `target`, disabled backends finishing work in `draining`, and each backend’s `enabled`, `ready`, instance `revision` and any startup error in `providers`. Use `office.runtime.configure` to enable, disable, retry or make a provider the default. The legacy selector enables a provider and sets the default. On upgrade Office enables only the saved selection. Chats without an owner belong to Codex.
- `office.snapshot.runtimeProviders` lists ready creation choices. Supply `runtimeProvider` to create a chat on a specific one. Scope model defaults and usage requests by `provider` and `targetRevision`. Each provider retains separate leadership and other-member defaults.
- In **Settings → Backends → Switch all agents to**, review the count and confirm. Keep the panel open. Closing it stops further requests and preserves completed changes. `office.runtime.previewSwitch` snapshots every non-archived chat, including hidden and unopened chats. The panel calls `office.runtime.switchAgent` per chat with both revisions. The Gateway reads that backend’s current role defaults and uses the single-chat settings path to set the next input route and model. Pending Office inbox originals resume delivery on the new route. Native queued inputs, sending or unconfirmed deliveries, and chats archived after preview cannot switch. After checking the chats, the panel uses `office.runtime.configure` with the reviewed backend revision to set the default for new sessions. The result reports this separately. If interrupted, review again to finish. Chats already targeting the backend retain their settings. Expand the results to see busy or incompatible chats and failures. Review again to retry with fresh revisions.
- `session.inspect`, `session.attach` and `session.stream` expose the execution owner in `runtimeProvider` and the next user input destination in `settingsTarget`. Read `session.settings.choices` for each provider independently. Send `provider`, `targetRevision` and the chat’s `routeRevision` with `session.settings.update` and `session.send`. A model selection changes the input target without sending a prompt. Selecting the owner again cancels a pending handoff. On a stale response, refresh the chat and keep the draft.
- Schedules, inbox input, retries, approvals, Stop and history follow the execution owner. Voice, dictation and native commands wait for a matching owner. A disabled provider rejects new work while its active turns and native queues finish. Office refuses to disable the last ready provider.

---

## 2. Design Rationale & Invariants

1. **No silent provider substitution**
   - Each suite supplies its own runtime, credentials, dictation, voice, usage readers and capability flags.
   - An active Google/Antigravity suite must **never** silently call OpenAI/Codex for dictation, voice, or fallback turns (and vice versa). This keeps authentication, billing, data residency/privacy, and failure domains cleanly separated per provider.
2. **Unified Office Capability Contract**
   - Office UI, task orchestration (`office_tasks` MCP), schedules, and inbox delivery depend only on Office's normalized capability flags (`send`, `stop`, `queue`, `approvals`, `subagents`, `schedules`, `dictation`, `voice`, `terminal`), never on whether a provider fulfills them through 1 executable or N official tools.
3. **Package Multiple Provider Components When Needed**
   - Different providers evolve their interfaces at different speeds. Requiring every feature to exist inside a single protocol (such as ACP) would artificially block useful capabilities that the same provider already ships via an adjacent official API or CLI.
   - Conversely, if a provider later consolidates a capability into its backbone (for example, if `agy acp` adds native audio/dictation), Office can simplify the internal suite adapter without changing the user-facing contract.
4. **Honest Unavailability Over Invasive Overrides**
   - If a capability is neither exposed by the suite's backbone nor packaged via an official companion adapter (for example, realtime voice chat on Google today), Office explicitly marks it unavailable (`voice: false`) rather than hacking into a desktop App's private state or silently routing to another provider.
   - See [Non-invasive Codex integration](codex-integration-boundary.md) and [Office-owned runtime](office-owned-state.md) for the non-invasive ownership rules that apply equally to every provider suite.
5. **Explicit Handoff on Suite Switch**
   - Existing conversations retain their provider ownership, native identity, history, and model preferences. After a chat model switch, the first explicit user send transfers up to 24 recent messages with at most 12,000 bytes of text. Earlier history stays read-only. Office rolls back a handoff known to precede a native write and blocks further dispatch if the outcome is unknown. Unfinished or unconfirmed execution is never automatically replayed across suites.

---

## 3. Current Provider Suite Mapping

### Office backend capabilities

Use this table for the backend **selected and ready** in Office. **Yes** means Office exposes the feature. **No** means the Office integration has no such control. A condition describes the limit. A standalone CLI may offer additional features. See [Gateway setup and credentials](../README.md#office-runtime-selection).

| What do I need? | Codex (`codex`) | Antigravity (`antigravity`) | Claude Code · DeepSeek (`deepseek`, pilot) |
|---|---|---|---|
| Agent runtime | `codex app-server` over stdio | `agy acp` over stdio | Claude Agent SDK starts Claude Code with the DeepSeek Anthropic-compatible endpoint |
| Sign-in and billing | ChatGPT or OpenAI API key | Google sign-in for the Antigravity CLI | DeepSeek key file or `DEEPSEEK_API_KEY` override |
| Text chat, streaming, Stop and history | Yes | Yes | Yes |
| Send while busy | Queue or Steer | Queue or Steer | Queue or Steer (default) |
| Model, effort and role defaults | Yes, subject to model support | Native models and available thinking levels | Flash (default) or V4 Pro, high or max effort, role defaults |
| Permission settings | Read only, Workspace or Full access | Modes reported and confirmed by ACP | Default, Plan, Accept Edits or Full access (confirm either elevated mode) |
| One-time tool approval | Yes | Yes | Yes, when the SDK requests permission |
| Structured question forms | Yes | Supported ACP form schemas | `AskUserQuestion` single or multiple choice and custom answers |
| Board, employee messages and schedules | Yes | Yes | Yes |
| Office task tools | Session MCP over stdio | Employee-scoped HTTP MCP | Employee-scoped HTTP MCP |
| Inspect subagents | List and child history | Parent delegation activity only | Parent activity and current session’s SDK child list and paged text history |
| Image input | PNG, JPEG, GIF, WebP | PNG or JPEG if ACP advertises images | PNG or JPEG on Flash only |
| Other attachments | Uploaded file references | UTF-8 TXT or MD up to 128 KiB each if ACP advertises embedded context | UTF-8 TXT or MD up to 128 KiB each |
| Clean refresh, batch refresh and previous conversations | Yes | Yes | Yes |
| Refresh from a buffered message UID (`session.refresh.from`) | Yes, subject to buffer and eligibility checks | No | No |
| Fork a conversation | Current or selected turn | No | Latest completed conversation only |
| Edit prior input | Yes | No | No |
| Manual compaction | Yes | No | `/compact` on a completed conversation |
| Inspect MCP servers | Native status | No | `/mcp` shows the last SDK observation of Office MCP |
| Skills and slash commands | Codex composer | No native menu | Office-managed skills and command menu |
| Automatic recovery | Office scheduler | Office scheduler | SDK request retries and one local launch retry before input is read |
| Composer references and native workspace file browser | Yes | No | No |
| Dictation into the composer | Signed-in Codex dictation | Separate Gemini key and available transcription service | No |
| Realtime voice conversation | Codex WebRTC | No | No |
| Session context usage | Native token reports | ACP usage updates or prompt response when available | Last SDK assistant usage, with aggregate result as fallback |
| AI Center quota and detailed usage | Account quota and Office usage detail | `agy usage --json` quota only | DeepSeek API account balance only |
| Local Mac terminal | Office host and access checks | Same | Same |

**Switching and refreshing.** An active turn, approval, voice call or unresolved queue prevents a cross-backend handoff. Office blocks handoff of a Codex read-only chat to either target that cannot enforce that restriction. Refresh keeps the same employee and backend, archives the old conversation and starts clean. It sends no save, recap or warm-up turn. Pending real input keeps its own delivery identity.

**Claude Code and the DeepSeek profile.** The [Claude Code client](../server/claude-code-client.js) streams input to the [Agent SDK](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode). Steer appends to the running session. During a tool call the model can read it after the call finishes. If the response ends first, Claude can handle the message in a following response. Queue waits in Office. A pending question or approval must be resolved before steering.

Full access uses Claude Code's `bypassPermissions` mode for this chat, including Office MCP calls. Office still checks the employee's permissions. Interactive questions still go to the user. Forks start in Default unless the source was in Plan mode.

The [profile](../server/office-runtime-profiles.js) supplies endpoint and defaults. Model, effort and permission changes apply on the next new turn. Plan mode does not enforce Office read-only isolation. The subagent model alias stays on Flash. The [DeepSeek API](https://api-docs.deepseek.com/guides/anthropic_api/) accepts images on Flash. Office rejects image uploads on Pro. The [account balance](https://api-docs.deepseek.com/api/get-user-balance/) is separate from token usage and subscription limits.

**Claude commands.** Type `/` for the menu. Use `/skills` to select `/office-library` or `/office-collaboration`, then add your request. Office packages those skills as a local plugin. It keeps personal settings, project hooks and unrelated MCP servers out of the session. `/mcp` reports the last observed status and available tool count without starting a turn.

Use `/fork` to branch an idle, completed conversation into a new employee in the same workspace. The branch has its own Claude history and Office identity. The two sessions still share files. Automatic edit approval does not transfer. `/compact` asks Claude to summarize context in place and may use model tokens. Office keeps its transcript and reports whether the SDK confirmed compaction. Refresh still starts clean without a model turn.

Office verifies the current parent and child on every page of subagent history. Load earlier messages to read older public text. Each page holds up to 50 entries and 128 KiB of text. Long messages can span pages. Tool payloads and reasoning are omitted.

**Recovery.** Office retries a temporary local resource failure once if the SDK has not read input or produced an event. Stop cancels the wait. Claude handles its own retryable API calls and Office shows SDK retry notices. Office never automatically resubmits the whole Claude turn after an ambiguous failure.

**Local access.** The local terminal requires an authenticated Office browser, a working PTY, Workspace or Full access and explicit shell confirmation. It is separate from the Codex workspace file browser.

### Find the implementation and tests

For a missing control, check `office.runtime.status` for the enabled providers and `session.inspect` for the chat owner, capability flags and settings target. During a switch these can differ. Look up the names below in the linked files.

| Question | Implementation | Direct checks |
|---|---|---|
| Which backend owns this turn? | [OfficeSessionRuntime](../server/office-session-runtime.js) · `capabilities`, `configure`, `dispatch` · [handoff packet](../server/office-runtime-handoff.js) | [Parallel Gateway](../tests/integration/office-parallel-runtime.mjs) · [Switch, drain and handoff](../tests/unit/officeRuntimeSwitch.test.ts) · [Studio selector](../tests/unit/officeRuntimeSwitchControl.test.ts) |
| Why is an action unavailable? | [Gateway](../server/codex-office-gateway.js) · `nativeConversationMethods`, `refreshMethods`, `activeFeatures` · [local terminal](../server/office-local-terminal.js) · `available` | [Refresh eligibility](../tests/unit/codexSessionRefreshFacts.test.ts) · [Antigravity refresh](../tests/unit/antigravityRefreshE2E.test.ts) |
| Can I steer, change permissions or select a model? | [Codex settings](../server/codex-session-settings.js) · [Antigravity](../server/antigravity-session-runtime.js) · `prepareTurn`, `queueModeOf` · [DeepSeek](../server/deepseek-session-runtime.js) · `settingsChoices`, `prepareTurn` · [Claude streaming and permissions](../server/claude-code-client.js) · `prompt`, `permission` | [Codex choices](../tests/unit/codexSessionSettings.test.ts) · [ACP readback](../tests/unit/antigravitySettings.test.ts) · [Queue and Steer](../tests/unit/antigravityQueueGateway.test.ts) |
| Where are Claude commands, skills, compaction and fork implemented? | [Commands and branch checks](../server/deepseek-session-runtime.js) · [SDK fork](../server/claude-fork.mjs) · [Plugin, retry and MCP status](../server/claude-code-client.js) | [Gateway and SDK](../tests/deepseek-runtime.test.mjs) · [Command menu](../tests/unit/sessionComposer.test.ts) · [Edit consent](../tests/unit/nativeSessionSettings.test.ts) |
| How does the DeepSeek launcher map to Office? | [Importer](../scripts/import-deepseek-key.mjs) · [profile](../server/office-runtime-profiles.js) · [credential loader](../server/deepseek-credentials.js) · [SDK options](../server/claude-code-client.js) | [Override drift and key privacy](../tests/deepseek-credentials.test.mjs) · [Steer, questions, images, MCP, approvals and reset](../tests/deepseek-runtime.test.mjs) with a local mock model endpoint |
| Where are subagent history and activity recorded? | [Codex runtime](../server/codex-session-runtime.js) · `subagentHistory` · [ACP runtime](../server/antigravity-session-runtime.js) · `observeDelegation` · [Claude child lookup](../server/claude-subagents.mjs) | [Claude parent validation and paging](../tests/deepseek-runtime.test.mjs) · [Codex children](../tests/unit/codexSubagents.test.ts) · [Parent activity](../tests/unit/antigravitySubagentActivity.test.ts) |
| Why does dictation work without a voice call, or usage without quota? | [Google dictation](../server/office-google-dictation.js) · [Codex voice](../server/codex-office-voice.js) · [Gateway](../server/codex-office-gateway.js) · `usageOverview` | [Dictation key and cooldown](../tests/unit/officeGoogleDictation.test.ts) · [Context usage](../tests/unit/antigravityContextUsage.test.ts) · [Quota](../tests/unit/antigravityQuota.test.ts) |

### Explicit Non-Goals Inside the Google Suite

- **`Gemini CLI` (`@google/gemini-cli`)**: Not used. Google transitioned individual free and Google AI Pro/Ultra plans to Antigravity CLI (`agy`) on 2026-06-18, narrowed Gemini CLI to enterprise Google Cloud Code Assist, and explicitly noted it is not optimized for Gemini 4+.
- **`agy --input-format stream-json` as primary backbone**: Not used as the main host protocol. It runs one process per session, accepts text-only input blocks (no images), disables dictation/voice, and lacks interactive approval and per-session HTTP MCP wiring.
- **`google-antigravity` Python SDK as primary backbone**: Not used in Gateway. It only authenticates via `GEMINI_API_KEY` or Vertex AI (no personal Antigravity OAuth subscription) and would add a Python bridge to the Node.js Gateway.

---

## 4. Adding or Extending a Provider Suite

When adding a new provider suite or completing a missing capability inside an existing suite:

1. **Keep the suite self-contained**: Declare the runtime, model endpoint and credential source together. Never silently borrow another suite's authentication or services.
2. **Expose truthful capability flags**: Return accurate `capabilities()` and `features` from the suite adapter so Studio enables only what is genuinely wired and configured (e.g., enable Google dictation only when Google dictation credentials are configured).
3. **Keep Office-owned state provider-neutral**: Tasks, organization, reply-context, schedules, inbox delivery, and user notes belong to Office — never couple them to a single vendor's native thread format.
