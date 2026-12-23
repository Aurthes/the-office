# The Office

A 3D workspace for your Codex conversations.

**[Download for Mac — Apple Silicon preview](https://github.com/Aurthes/the-office/releases/download/v0.1.4-preview.1/The-Office-0.1.4-macOS-arm64.dmg)**

For **M1 or newer**, macOS 13.5+, and a ChatGPT account with Codex access.
Node and Codex are included. No terminal or manual gateway setup.

> **Developer preview:** Apple signing and notarization are not finished.
> macOS may block the app. [How to open the preview](docs/macos-install.md#if-macos-blocks-the-preview).

## Get started

1. **Install.** Open the DMG, drag **The Office** to **Applications**, then open it.
2. **Sign in.** In Office, click **Sign in with ChatGPT** and finish signing in.
3. **Start working.** Recruit an agent, choose a working folder, give it a name, and send a message.

Office asks you to sign in separately from the Codex App and keeps its own chats.
Music, server dashboards and other integrations are optional.

![The Office — projects have rooms and conversations have crewmates](docs/images/office-overview.png)

## Try it in your browser

**[Open the demo](https://aurthes.github.io/the-office/)** — no installation or login.
The demo uses sample conversations and simulated replies.

## Help and development

- [Install, troubleshoot or build the Mac app](docs/macos-install.md)
- [Backend architecture: provider suites](docs/backend-architecture.md)
- [Run from source and connect Codex](docs/office-owned-state.md#setup)
- [Connect optional services](docs/operations.md) · [Remote access](docs/web-access.md)
- [Demo source](demo/README.md) · [Security](SECURITY.md)

---

Built on [Claw3D](https://github.com/iamlukethedev/Claw3D), originally by
[Luke The Dev](https://github.com/iamlukethedev), and independently maintained by
[Aurthes](https://github.com/Aurthes). Unofficial community project, not an OpenAI product.
[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md).

### Independent task phases

New Office tasks use independent phases: one Owner coordinates the goal, and each phase has its own assigned agent, timer, handoff and review. Use each phase row to start work, pause timing or open its conversation. Controls appear on hover or keyboard focus and remain visible on touch devices. Different agents can work in parallel; completing one phase does not start another. Displayed time is cumulative phase work, not elapsed wall time or an individual's hours.

Running means an agent is still responsible for following the work, including an asynchronous job. Turn completion, task switching and Office restarts stop activity timing without pausing that responsibility. Pause explicitly when follow-up stops; only an explicit decision request is shown as needing the user. Older automatically paused records are not guessed or mass-restored. A targeted `todo_edit` status update can record confirmed follow-up without starting a timer or model call; existing execution or working-handoff identity is required. Task progress prioritizes current phases and keeps completed history expandable.

The company overview can register company-wide tools using the existing Studio settings editor. Every chat Workspace Toolbox, including the CEO's, shows this shared catalog alongside its applicable department tools. Company tools are stored once in that Office's `companyTools` settings map; authenticated Studio writes patch entries individually, and agents use read-only `office_tasks.company_tools` (legacy alias `todo_company_tools`) to list or read details. Department wrappers keep their own invocation instructions and reference the company entry's stable ID, command and versioned source in the existing instructions/source/version fields. These references grant no execution or data permissions and add no automatic inheritance or command runner.

In managed Office, open a department to find its Toolbox and Library. The toolbox and bookcase in the first work bay open the same pages. The Library saves HTTP(S) links and file copies up to 20 MiB per file. HTML, Markdown and text copies can be previewed in Office; downloads remain available. Office sign-in protects the Library, and department IDs group entries without adding separate department accounts.

Chat Workspace also provides Library for the current employee's recorded department, reusing the same collection. Document previews offer **Save to Library** for the displayed Markdown, workspace text, or HTML source snapshot; it stores a permanent file copy, not the temporary preview URL. The button prevents repeated clicks and tracks the document version and department during this chat. **Open Library** returns to that Workspace collection. HTML copies preserve source, not interactive DOM or form state. A missing department or unavailable preview snapshot cannot be saved; existing upload, link and download controls remain available in Library.

Library data lives under `department-library` in the Studio data directory (`CLAW3D_DATA_DIR`, default `~/.local/share/claw3d`). Include that directory in host backup and migration. Storage is capped at 512 MiB and 1,024 entries per installation. Within a department, identical file bytes (regardless of name) and normalized identical links return the existing entry; meaningful URL query and fragment differences are preserved. Changed contents can be saved as a new version. Existing duplicates are not automatically removed. Each entry has a confirmed Delete action that removes only the archived entry and its copy, not the original source. Mutation ordering assumes the existing single Studio owner process; uploads are bounded separately from per-department commits. Deleted archives become inaccessible atomically; a filesystem cleanup failure is reported as pending and retried on deletion or service initialization.

Task Progress in the chat Workspace lists Running work first, recent recorded progress next, and other follow-up last. Its recent window defaults to one hour and is remembered in the browser. Recently completed or archived work stays in that window; document edits and system timer stops do not count as progress. History reads are bounded to the newest 200 archived tasks, with a notice when limited, and do not change assignment badges or department counts. Older work remains available through the task history.

Phase-mode tool calls require an explicit `phaseId`. Active handoffs, reviews and recalls require the exact `handoffId`. Without an active handoff, an assigned unfinished phase can submit directly to its recorded independent acceptance manager. New phases and previously unassigned responsibility capture the Owner as reviewer; existing recorded reviewers survive ordinary edits, Owner changes and reassignment unless explicitly changed. A paused phase can explicitly update `acceptanceManagerId` through `phasePatch` or the complete plan; active handoffs retain their own review chain. Managers retain acceptance through the actual reporting chain. The legitimately completed final phase archives the task once every phase is complete and no handoff remains open, without another parent approval step.

Existing tasks keep their original whole-task workflow and recorded history. To configure future phases independently, finish old handoffs and pause the timer, then explicitly choose independent assignments. Existing completed phases keep their IDs and recorded time; missing historical assignees remain unknown. The Owner coordinates assignments without restricting ordinary member or user edits.

### Agent message delivery

Ordinary Agent messages and task notices are saved and combined after the recipient's current turn ends. User messages and Stop remain immediate. An Agent may specify `urgency: "urgent"` with an `urgentReason` only when the recipient must change current action. Contributors should end their turn after submitting rather than wait for a queued reply.

Each batch preserves its original senders, questions and independent handoffs. `office_tasks.delivery_status` exposes queued and uncertain receipts; reuse the original request ID when checking a direct message. A transport timeout or interrupted send is not automatically replayed: only an exact client-ID receipt confirms delivery. This does not promise exactly-once native execution.

The private `delivery-inbox.json` in the Office runtime directory persists messages and batch receipts. Batches contain at most eight messages / 128 KiB. The inbox has hard storage and receipt limits (8 MiB, 2,048 direct messages, 4,096 batches); full storage rejects new direct messages explicitly, while accepted pending work remains visible. Include it with task files in host backups. Existing task acceptance and actor conventions remain unchanged.

### Office runtime selection

[Compare Office backend capabilities](docs/backend-architecture.md#office-backend-capabilities) for Codex, Antigravity and Claude Code · DeepSeek. The [implementation and test index](docs/backend-architecture.md#find-the-implementation-and-tests) points to the checks behind each control.

Set `CLAW3D_OFFICE_RUNTIME` on the Office Gateway to `codex` (default), `antigravity` or `deepseek` as the initial selection. Selecting a backend in Office saves the choice; later Gateway restarts restore that saved choice ahead of the environment default. Only the selected backend suite is started, with no fallback or cross-provider mixing. Existing chats retain their backend ownership, native identity, history, and model preferences. After an explicit backend switch, a later deliberate input can hand off an idle chat to the selected backend using a bounded excerpt; unfinished or unconfirmed execution is never automatically resent. Office keeps the composer visible while reconnecting and disables sending until the runtime is ready.

For **Claude Code · DeepSeek**, select **Switch backend → Claude Code · DeepSeek** after configuring the Gateway. If your `~/.zshrc` defines `_claude_deepseek`, run `node scripts/import-deepseek-key.mjs` as the Gateway user with the same Office data directory. The importer parses literal assignments without executing the shell profile. It checks all eight non-secret overrides against the SDK profile and writes only the token to `credentials/deepseek.key` under the Office runtime directory. The directory must be owner-only (0700) and the file owner-only (0600). Repeating the import leaves an identical key in place and refuses to replace a different key. Keep the source launcher private too.

The Gateway reads the file when opening DeepSeek. An explicit `DEEPSEEK_API_KEY` in the Gateway environment takes precedence. Keep a credential available across restarts while DeepSeek is selected. The official Claude Agent SDK targets `https://api.deepseek.com/anthropic`. It supplies Claude Code by default. To use an installed CLI, set `CLAW3D_OFFICE_CLAUDE_BIN` to its absolute path.

Claude Code uses the DeepSeek profile with `deepseek-flash[1m]`, max effort and default permissions initially. Steer sends follow-ups into the active SDK session. Choose Queue to wait for idle. Change model, effort or permission mode for subsequent turns in session settings. V4 Pro uses different pricing and does not process images. Office context, attachments and tool results go to DeepSeek. Type `/` for commands including `/skills`, `/mcp`, `/compact` and `/fork`. A fork shares workspace files with the source chat. Automatic edit approval requires confirmation in each chat. Office transcripts live in `deepseek` and isolated Claude session data in `claude-sessions` under the Office runtime directory. Keep both private. To exercise the Gateway with a local mock provider and no real key, run `CLAW3D_OFFICE_CLAUDE_BIN="$(command -v claude)" node --test tests/deepseek-runtime.test.mjs`.

For Antigravity, sign in to the Antigravity CLI as the Gateway host user and set `CLAW3D_OFFICE_AGY_BIN` to its absolute executable path. Office keeps the Antigravity transcript and native continuation ID under `antigravity` in the Office runtime directory.

Antigravity supports text chat, streaming, Stop and one-time tool approval. During an active turn, choose Queue to wait or Steer to intervene when available. Office applies Inbox delivery rules to agent messages. Stop holds the pending Inbox until a human starts or continues work. An interrupted connection can leave a submitted message unconfirmed. Office does not send that message again automatically.

Direct Office tasks, scheduled wakeups and task reports use the existing Office task service. Antigravity attachments support PNG and JPEG images and UTF-8 Markdown or plain text, subject to the selected runtime's advertised capabilities. Live voice, dictation and Codex-specific conversation tools remain unavailable in Antigravity chats.

### Important task reminders

Department Heads can explicitly use `office_tasks.important_notify` with a stable
`eventId` and short saved brief for verified useful results, decisions or real
blockers. Routine progress and worker submission do not automatically notify.
Updates to the same event replace its notification. Reading a brief makes no model
request; its separate voice button starts the existing call only after a click.

Installed app labels distinguish local/private entry hosts (**Office · LAN**, LAN badge) from public entry hosts (**Office · Remote**, NET badge). Existing installations may retain their old name/icon; reinstalling can require login and notification permission again. The manifest identity, launch URL and scope remain unchanged.

Enable notifications in **Settings → Notifications**. iPhone requires iOS 16.4+
and opening Office from **Safari → Share → Add to Home Screen** before enabling.
The current site address is the installation boundary: changing it requires a new
Home Screen installation, permission and subscription. Delivery remains subject
to browser permission, Focus and network conditions; push-service acceptance is
not proof of lock-screen display. Actual iPhone delivery requires a device check.

This uses standard Web Push and a notification-only service worker, without
an offline cache. Lock-screen payloads contain only an opaque reminder ID and
generic text; details require the existing website login. Single-owner identity
and installation binding use the existing trusted Auth proxy, including logout
and password/MFA version invalidation. Gateway and Auth must share the existing
`CLAW3D_PROXY_TOKEN`; the Auth loopback port is `CLAW3D_ACCESS_PORT` (default 3035).
Native shared-service `actorId` remains an actor convention, not individual
cryptographic authentication. No third-party callback URLs are accepted.

Private Gateway files `push-vapid.json` and `important-notifications.json` retain
keys, subscriptions and bounded retry state across restart. Protect them like
other private runtime state; do not rotate/delete keys as a routine upgrade.
Push delivery has bounded retries and expiry; 404/410 subscriptions are retired.
Notification tags mitigate crash-window duplicate delivery, without claiming
exactly-once delivery. Corrupt reminder state disables reminders while leaving
chat available. No automatic microphone access, phone call or paid synthesis is
triggered by a notification.

### Codex backend updates

Managed Office installations check official npm and GitHub stable releases every six hours without model calls. Office shows an update event with **Details** and **Upgrade**; the entry is also available in Settings. Details list intervening official releases and link to their full notes. Responses, pages and note sizes are bounded; incomplete history is identified. Preview versions and disagreeing release channels are not silently selected. Failed scans preserve the last successful notes and respect Retry-After.

Only an authenticated, same-origin **Upgrade** click installs an exact version into a private, versioned runtime directory; project dependencies and the bundled package pin are unchanged. A fresh, credential-free temporary home checks the protocol without a model request. Office then waits for active or unconfirmed turns, sends, retries, approvals, voice calls and Workspace terminals to finish. A durable Gateway reservation blocks new native work during the switch; Stop and read operations remain available. An independent controller changes only the Gateway runtime selection. Native homes, login paths, Office thread mappings and persistent queues are retained. Later application deployments preserve this selection. Managed switching currently requires the existing macOS LaunchAgent deployment.

The running executable's verified version supplies status and usage metadata. Internal usage adapters remain version-specific: a newer backend does not imply its token format has been validated. Protocol checks do not prove every model-dependent behavior.

Native upgrades differ from ordinary application rollback. After the old native process exits, the controller keeps a private snapshot of its root SQLite file groups, including WAL/SHM. This is recovery evidence, not a complete backup of arbitrary native migrations. If a candidate may have opened real data and startup fails, the controller stops it and **does not automatically start an older binary against potentially migrated data**. Both runtimes and recovery evidence remain available for a deliberate data-compatible recovery. A restarted Office follows the same controller receipt; it never blindly repeats an uncertain switch. Private runtime, reservation, job, snapshot and state files must remain outside the repository and public assets. Preserve referenced current and recovery runtimes during maintenance.

### Session connection recovery

Chat distinguishes a lost browser-to-Office connection from a native model failure. A reported model fault replaces the working label while preserving the active turn and Stop control. Native reconnect attempts and timestamps remain unknown when the installed protocol does not expose them; error text is not parsed to invent counters. A matching new assistant output or a successful turn clears the fault, while tool updates do not. The fault survives reconnect/restart until the same turn is reconciled.

The existing Office continuation policy remains a 15-second wait with up to three attempts, showing its actual attempt and deadline. It starts only after a terminal failed/interrupted turn and does not compete with native stream recovery. This does not configure a fixed three-second native retry interval or a ten-attempt native budget. Original input and completed tools are not replayed by this UI change.

### Mounted filesystem monitoring

The server dashboard's Disk column lists each reported local or network mount separately. It shows the mount path, filesystem type, used/total capacity and percentage; these values are not summed into a physical-disk total. Unavailable capacity stays unknown while CPU, memory and network metrics remain usable. Virtual filesystems are excluded and separate NFS exports remain separate even if they share a device number.

Capacity helpers share a short deadline and a private per-user, per-mount advisory lock. The parent never waits indefinitely for a blocked `statvfs`, and subsequent probes do not pile up helpers for that mount. An uninterruptible kernel query can outlive its parent until the filesystem responds; its lock remains held. Empty lock files in the host's temporary `claw3d-monitoring-<uid>` directory are intentional coordination state and must not be removed while a helper holds them. No daemon or mount configuration is installed. The inventory is bounded to 64 mounts with an explicit notice if limited. Linux probes require Python 3; the local Mac reuses the same isolated lookup when Python is available, otherwise retaining legacy local readings with an incomplete-information notice.

### Saved user inputs

Office saves ordinary user messages in a private, flushed atomic journal before native dispatch. A native RPC receipt is not confirmation that a message entered history or was executed. Only an exact public user-message client ID, matching its session/history scope, confirms the journal entry; confirmed bodies are cleared. Healthy in-flight sends only show ordinary delivery status. Unknown deliveries show a compact Review entry across Gateway restarts and browser reconnects; opening it keeps the local reading view stable if exact history confirmation arrives later. Copying or appending them to a draft does not send anything or replace an existing draft. Explicit recovery uses a new linked request ID, reconciles the original execution/history, and never automatically replays an uncertain request.

All unconfirmed inputs still hold automatic continuation and background deliveries for that session. Healthy consecutive user messages and steering remain immediate without recovery consent; a genuinely unknown earlier delivery requires acknowledgement before sending a separate new message. Dispatch rechecks interruption, history and process scope after asynchronous preparation. A process-generation change alone does not prove that an earlier execution ended. There is no automatic first-dispatch recovery for saved inputs. Partial or older history without client IDs stays unknown. Rewinds do not turn missing input into confirmed input. The journal has an 8 MiB total bound, up to 512 unconfirmed/retained recovery records, 128 KiB per saved payload, and 2,048 compact confirmed receipts. Capacity or storage failures reject new input before dispatch rather than evicting unconfirmed text. Uploaded files remain under the existing attachment ownership rules. Messages sent before this feature existed cannot be reconstructed if native history never recorded them; preserve those from their original browser.
