# Office Backend Architecture: Provider Suites

**Takeaway:** In The Office, a **Backend** is a **Provider Suite** — the complete, self-contained package of official components from one AI provider that fulfills Office's capability contract. Switching backends switches the **entire provider suite**, not merely one CLI or protocol.

---

## 1. Definition

A **Backend** (Provider Suite) in Office is the integration boundary for **one service provider's ecosystem** (for example, the **OpenAI / Codex Suite** or the **Google / Antigravity Suite**).

- **When a provider offers one unified entrypoint** that already covers conversation execution, approvals, dictation, and realtime voice (as OpenAI currently does with `codex app-server` + ChatGPT auth), Office's backend package is simple: it wraps that single entrypoint.
- **When a provider splits capabilities across multiple official components** (as Google currently does: `agy acp` for multi-session agent execution, Gemini API / `gemini-api` for dedicated speech transcription and multimodal utilities, and Gemini Live for realtime voice), Office packages those components **together inside that provider's backend suite**.
- **The boundary is the provider, not the binary.** Using one component versus composing several official components from the same provider is an internal packaging detail of that suite — never a reason to change Office's user-facing model or to mix providers.

```mermaid
flowchart LR
  UI["Office Studio & Gateway (Unified Capability Contract)"]

  subgraph OpenAI["Backend: OpenAI / Codex Suite"]
    CodexCore["codex app-server (chat, tools, approvals, realtime voice)"]
    CodexDict["OpenAI / ChatGPT Dictation HTTP"]
  end

  subgraph Google["Backend: Google / Antigravity Suite"]
    AgyCore["agy acp Backbone (multi-session chat, tools, HTTP MCP, images, quota)"]
    GoogleDict["Google / Gemini API (dictation, optional media tools)"]
    GoogleVoice["Future: agy acp audio or Gemini Live adapter"]
  end

  UI -- "Switch suite (exclusive)" --> OpenAI
  UI -- "Switch suite (exclusive)" --> Google
```

*(Office runs **one selected Provider Suite at a time**. There are no cross-provider edges between the OpenAI/Codex Suite and the Google/Antigravity Suite.)*

---

## 2. Design Rationale & Invariants

1. **No Cross-Provider Mixing**
   - Switching backend means switching the entire suite atomically: agent runtime, credentials, dictation, voice, usage/quota readers, and capability flags.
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
   - Existing conversations retain their provider ownership, native identity, history, and model preferences. After switching suites, a deliberate new message hands an idle conversation over using a bounded context excerpt while preserving earlier read-only history. Unfinished or unconfirmed execution is never automatically replayed across suites.

---

## 3. Current Provider Suite Mapping

| Office Capability | OpenAI / Codex Suite (`codex`) | Google / Antigravity Suite (`antigravity`) | Claude Code · DeepSeek pilot (`deepseek`) |
|---|---|---|---|
| **Conversation & Agent Backbone** | `codex app-server` (stdio JSON-RPC) | `agy acp` (single Go binary, stdio ACP JSON-RPC, Gemini 4+) | Anthropic Claude Agent SDK with the DeepSeek Anthropic-compatible endpoint |
| **Office Collaboration Tools (MCP)** | `office-todo-mcp` (stdio per session) | Gateway in-process loopback Streamable HTTP `/mcp` (29 Gemini-compatible tools, 0 child processes) | Office loopback HTTP MCP with employee-scoped credentials |
| **Authentication & Billing** | ChatGPT OAuth / OpenAI API key | Antigravity Google OAuth (personal / Google AI Pro & Ultra / Enterprise) for backbone; separate `GEMINI_API_KEY` if optional Gemini API companions are enabled | Private Gateway key file or `DEEPSEEK_API_KEY` override, billed by DeepSeek |
| **Image & File Attachments** | Supported via `codex app-server` | Supported via `agy acp` (`image: true`, UTF-8 text/Markdown) | UTF-8 text and Markdown |
| **Voice Dictation (Speech-to-Text)** | ChatGPT / OpenAI `/dictation` HTTP adapter *(live)* | Pure-Google Gemini API (`generateContent`, default `gemini-2.5-flash`) behind Office `/dictation` *(live; optional `GEMINI_API_KEY` env or `<office-data-dir>/gemini-api-key` file)* | Unavailable |
| **Realtime Voice Chat** | `thread/realtime/start` WebRTC *(live)* | Unavailable (`voice: false`); Antigravity App/TUI `/voice live` is not exposed over ACP today. Future options: native `agy acp` support or dedicated Gemini Live adapter | Unavailable |
| **Quota / Account Telemetry** | Codex account & token usage APIs | `agy usage --json` (account quota); ACP does not yet emit per-turn token counts | Session context usage only |
| **Workspace Mac Terminal** | Office-owned `OfficeLocalTerminal` (provider-independent) | Office-owned `OfficeLocalTerminal` (provider-independent) | Office-owned `OfficeLocalTerminal` |

### Explicit Non-Goals Inside the Google Suite

- **`Gemini CLI` (`@google/gemini-cli`)**: Not used. Google transitioned individual free and Google AI Pro/Ultra plans to Antigravity CLI (`agy`) on 2026-06-18, narrowed Gemini CLI to enterprise Google Cloud Code Assist, and explicitly noted it is not optimized for Gemini 4+.
- **`agy --input-format stream-json` as primary backbone**: Not used as the main host protocol. It runs one process per session, accepts text-only input blocks (no images), disables dictation/voice, and lacks interactive approval and per-session HTTP MCP wiring.
- **`google-antigravity` Python SDK as primary backbone**: Not used in Gateway. It only authenticates via `GEMINI_API_KEY` or Vertex AI (no personal Antigravity OAuth subscription) and would add a Python bridge to the Node.js Gateway.

---

## 4. Adding or Extending a Provider Suite

When adding a new provider suite or completing a missing capability inside an existing suite:

1. **Keep the suite self-contained**: Every runtime, auth flow, helper CLI, and HTTP API used by the suite must belong to that provider (or be strictly local/provider-neutral infrastructure like `OfficeLocalTerminal`).
2. **Expose truthful capability flags**: Return accurate `capabilities()` and `features` from the suite adapter so Studio enables only what is genuinely wired and configured (e.g., enable Google dictation only when Google dictation credentials are configured).
3. **Keep Office-owned state provider-neutral**: Tasks, organization, reply-context, schedules, inbox delivery, and user notes belong to Office — never couple them to a single vendor's native thread format.
