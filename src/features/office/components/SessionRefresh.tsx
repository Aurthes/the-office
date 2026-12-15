"use client";
import { useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { LockKeyhole, RefreshCw, X } from "lucide-react";
import { SessionTaskContext } from "./SessionTaskContext";
import { SessionTranscript } from "./SessionTranscript";
import type { LiveSessionItem, SessionClient } from "./SessionControls";
import { useUiText } from "@/lib/i18n/ui-language";

export type RefreshIntent = { checkpointId: string; independentNewTopic: true };

export const DEFAULT_HIGH_CONTEXT_TOKENS = 150_000;

export type SessionTokenUsage = {
  last?: {
    inputTokens?: number;
    input_tokens?: number;
    cachedInputTokens?: number;
    cached_input_tokens?: number;
    cacheReadTokens?: number;
    cache_read_tokens?: number;
    cache_read_input_tokens?: number;
    cacheCreationInputTokens?: number;
    cache_creation_input_tokens?: number;
    cacheWriteTokens?: number;
    cache_write_tokens?: number;
    outputTokens?: number;
    output_tokens?: number;
    totalTokens?: number;
    total_tokens?: number;
    used?: number;
  };
  total?: Record<string, unknown>;
  modelContextWindow?: number | null;
  totalContextTokens?: number | null;
  highContextThreshold?: number;
  highContext?: boolean;
};

const nonNegativeInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;

export function computeTotalContextTokens(usage: SessionTokenUsage | null | undefined): number | null {
  if (!usage || typeof usage !== "object") return null;
  const direct = nonNegativeInt(usage.totalContextTokens);
  if (direct !== null) return direct;
  const sample = usage.last && typeof usage.last === "object"
    ? usage.last
    : ("last" in usage || "total" in usage) ? null : (usage as SessionTokenUsage["last"]);
  if (!sample) return null;

  const used = nonNegativeInt(sample.used);
  if (used !== null) return used;

  const input = nonNegativeInt(sample.inputTokens ?? sample.input_tokens);
  const cachedSubset = nonNegativeInt(sample.cachedInputTokens ?? sample.cached_input_tokens);
  const cacheRead = nonNegativeInt(sample.cacheReadTokens ?? sample.cache_read_tokens ?? sample.cache_read_input_tokens);
  const cacheCreate = nonNegativeInt(
    sample.cacheCreationInputTokens ?? sample.cache_creation_input_tokens ?? sample.cacheWriteTokens ?? sample.cache_write_tokens,
  );

  if (input !== null) {
    if (cacheRead !== null || cacheCreate !== null) {
      return input + (cacheRead ?? 0) + (cacheCreate ?? 0);
    }
    return cachedSubset !== null ? Math.max(input, cachedSubset) : input;
  }
  if (cacheRead !== null || cacheCreate !== null) {
    return (cacheRead ?? 0) + (cacheCreate ?? 0);
  }
  if (cachedSubset !== null) return cachedSubset;

  const total = nonNegativeInt(sample.totalTokens ?? sample.total_tokens);
  if (total !== null) {
    const output = nonNegativeInt(sample.outputTokens ?? sample.output_tokens);
    return output !== null && total >= output ? total - output : total;
  }
  return null;
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(Math.round(tokens));
}

type Operation = {
  id: string;
  guided?: boolean;
  maintenance?: boolean;
  mode?: string;
  status: "waiting" | "preparing" | "completed" | "blocked" | "cancelled" | "uncertain" | string;
  phase?: string;
  conversationVersion?: number;
  reason?: string;
  reasons?: string[];
};
type Status = {
  threadId: string;
  conversationVersion: number;
  lastTurnId: string | null;
  preparing: boolean;
  blockers: string[];
  automaticBlockers?: string[];
  checkpoint: { id: string; version: number; invalidated?: boolean; consumedBy?: string } | null;
  operation: Operation | null;
  nextRequest?: { id: string } | null;
  totalContextTokens?: number | null;
  highContextThreshold?: number;
  highContext?: boolean;
  conversations: { version: number; current: boolean; retiredAt?: number; turnCount?: number }[];
};

const HARD_BLOCKERS = new Set([
  "Native backend is not ready",
  "Office is stopping or the backend is reserved",
  "A voice call is starting or active",
]);

export const IN_PROGRESS_STATUSES = new Set(["waiting", "preparing", "running", "interrupting", "refreshing", "committed", "continuing", "injecting", "updating_state"]);
export const TERMINAL_STATUSES = new Set(["completed", "blocked", "cancelled", "uncertain", "failed"]);

export function HighContextRefreshCue({
  client,
  threadId,
  tokenUsage,
  totalContextTokens,
  highContext,
  highContextThreshold = DEFAULT_HIGH_CONTEXT_TOKENS,
  disabled = false,
}: {
  client: SessionClient;
  threadId: string;
  tokenUsage?: SessionTokenUsage | null;
  totalContextTokens?: number | null;
  highContext?: boolean;
  highContextThreshold?: number;
  disabled?: boolean;
}) {
  const t = useUiText();
  const [refreshingThread, setRefreshingThread] = useState<string | null>(null);
  const [externalRefreshingThread, setExternalRefreshingThread] = useState<string | null>(null);
  const alive = useRef(true);
  const owner = useRef(threadId);

  useEffect(() => {
    alive.current = true;
    owner.current = threadId;
    return () => { alive.current = false; };
  }, [threadId]);

  useEffect(() => {
    if (!client.onEvent) return;
    return client.onEvent(event => {
      if (event.event !== "session.refresh") return;
      const payload = event.payload as { threadId?: string; operation?: Operation } | undefined;
      if (!payload || payload.threadId !== threadId || !alive.current || owner.current !== threadId) return;
      const op = payload.operation;
      if (!op) return;
      if (IN_PROGRESS_STATUSES.has(op.status)) {
        setExternalRefreshingThread(threadId);
      } else if (TERMINAL_STATUSES.has(op.status)) {
        setExternalRefreshingThread(prev => (prev === threadId ? null : prev));
      }
    });
  }, [client, threadId]);

  const tokens = totalContextTokens ?? computeTotalContextTokens(tokenUsage);
  const threshold = tokenUsage?.highContextThreshold ?? highContextThreshold;
  const isHigh = highContext ?? tokenUsage?.highContext ?? (tokens !== null && tokens >= threshold);
  const isRefreshing = refreshingThread === threadId || externalRefreshingThread === threadId;

  if (!isHigh || tokens === null || isRefreshing) return null;

  const severe = tokens >= threshold * 2;
  const compact = formatCompactTokens(tokens);
  const trigger = async () => {
    if (disabled || isRefreshing) return;
    setRefreshingThread(threadId);
    try {
      await client.call("session.refresh.guided", { threadId, requestId: crypto.randomUUID() });
    } catch {
      // Errors remain inspectable via the Refresh session dialog receipt.
    } finally {
      if (alive.current && owner.current === threadId) {
        setRefreshingThread(prev => (prev === threadId ? null : prev));
      }
    }
  };

  return (
    <button
      type="button"
      data-high-context-cue="true"
      data-severity={severe ? "high" : "warn"}
      disabled={disabled}
      onClick={() => void trigger()}
      title={t("High context ({tokens} tokens, threshold {threshold}). Refresh starts a clean session. Unsaved context is lost.", {
        tokens: tokens.toLocaleString(),
        threshold: formatCompactTokens(threshold),
      })}
      className={
        severe
          ? "inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-rose-400/45 bg-rose-500/15 px-2.5 text-[11px] font-medium text-rose-200 transition hover:bg-rose-500/25 disabled:cursor-not-allowed disabled:opacity-50"
          : "inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-amber-400/40 bg-amber-500/15 px-2.5 text-[11px] font-medium text-amber-200 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-50"
      }
    >
      <RefreshCw size={11} aria-hidden="true" />
      <span>{compact} · {t("Refresh")}</span>
    </button>
  );
}

// An overlay keeps the composer, file preview and Workspace mounted. A lost
// acknowledgement is inspected by the original operation ID, never retried.
export function SessionRefresh({
  client,
  threadId,
  onClose,
  intent,
  onIntent,
}: {
  client: SessionClient;
  threadId: string;
  onClose: () => void;
  intent?: RefreshIntent;
  onIntent: (intent?: RefreshIntent) => void;
}) {
  const openTask = useContext(SessionTaskContext), statusNoteId = useId();
  const t = useUiText();
  const [rawStatus, setStatus] = useState<Status | null>(null);
  const [rawLiveOperation, setLiveOperation] = useState<{ threadId: string; op: Operation } | null>(null);
  const [rawError, setError] = useState<{ threadId: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [receiptNeededFor, setReceiptNeededFor] = useState<string | null>(null);
  const [rawHistory, setHistory] = useState<{ threadId: string; version: number; messages: LiveSessionItem[]; nextCursor: string | null } | null>(null);

  const status = rawStatus?.threadId === threadId ? rawStatus : null;
  const liveOperation = rawLiveOperation?.threadId === threadId ? rawLiveOperation.op : null;
  const error = rawError?.threadId === threadId ? rawError.message : "";
  const receiptNeeded = receiptNeededFor === threadId;
  const history = rawHistory?.threadId === threadId ? rawHistory : null;

  const alive = useRef(true);
  const owner = useRef(threadId);
  const sequence = useRef(0);
  const operationId = useRef<string | undefined>(undefined);
  const root = useRef<HTMLElement>(null);

  const reload = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const next = await client.call("session.refresh.status", { threadId, requestId: operationId.current }) as Status;
      if (!alive.current || request !== sequence.current || owner.current !== threadId) return;
      if (next.threadId !== threadId) throw Error("The employee changed. Reopen refresh for the current employee.");
      setStatus(next);
      setReceiptNeededFor(next.preparing ? threadId : null);
      if (next.operation && (!operationId.current || next.operation.id === operationId.current)) {
        setLiveOperation(prev => {
          const existing = prev?.threadId === threadId ? prev.op : null;
          return !existing || existing.id !== next.operation!.id || TERMINAL_STATUSES.has(next.operation!.status)
            ? { threadId, op: next.operation! }
            : prev;
        });
      }
      setError(null);
    } catch (cause) {
      if (alive.current && request === sequence.current) setError({ threadId, message: cause instanceof Error ? cause.message : String(cause) });
    }
  }, [client, threadId]);

  useEffect(() => {
    alive.current = true;
    owner.current = threadId;
    operationId.current = undefined;
    void reload();
    return () => { alive.current = false; };
  }, [reload, threadId]);

  useEffect(() => {
    if (!client.onEvent) return;
    return client.onEvent(event => {
      if (event.event !== "session.refresh") return;
      const payload = event.payload as { threadId?: string; operation?: Operation } | undefined;
      if (!payload || payload.threadId !== threadId || !alive.current || owner.current !== threadId) return;
      const op = payload.operation;
      if (!op) return;
      if (!operationId.current || op.id === operationId.current || op.guided || op.maintenance) {
        operationId.current = op.id;
        setLiveOperation({ threadId, op });
      }
      if (TERMINAL_STATUSES.has(op.status)) {
        setReceiptNeededFor(null);
        if (op.status === "completed") onIntent(undefined);
        void reload();
      }
    });
  }, [client, threadId, reload, onIntent]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    root.current?.focus();
    return () => previous?.focus();
  }, []);

  const displayedOperation = liveOperation ?? status?.operation ?? null;
  const opInProgress = Boolean(displayedOperation && IN_PROGRESS_STATUSES.has(displayedOperation.status));
  const hardBlockers = status ? status.blockers.filter(reason => HARD_BLOCKERS.has(reason)) : [];
  const hardBlocked = hardBlockers.length > 0;
  const pending = busy || receiptNeeded || Boolean(status?.preparing) || opInProgress;

  const act = async () => {
    if (pending || !status || hardBlocked) return;
    setBusy(true);
    setError(null);
    const requestId = crypto.randomUUID();
    operationId.current = requestId;
    setLiveOperation({ threadId, op: { id: requestId, guided: true, status: "waiting", phase: "refreshing" } });
    try {
      const result = await client.call("session.refresh.guided", { threadId, requestId }) as Operation;
      if (!alive.current || owner.current !== threadId) return;
      if (result) setLiveOperation({ threadId, op: { guided: true, ...result } });
      if (result?.status === "completed") onIntent(undefined);
      await reload();
    } catch (cause) {
      if (alive.current && owner.current === threadId) {
        setReceiptNeededFor(threadId);
        setError({ threadId, message: (cause instanceof Error ? cause.message : String(cause)) + " · Check the operation receipt before trying another refresh." });
      }
    } finally {
      if (alive.current && owner.current === threadId) setBusy(false);
    }
  };

  const read = async (version: number, cursor?: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const page = await client.call("session.history", { threadId, conversationVersion: version, limit: 40, ...(cursor ? { cursor } : {}) }) as { messages: LiveSessionItem[]; nextCursor: string | null };
      if (alive.current && owner.current === threadId) {
        setHistory(previous => ({
          threadId,
          version,
          messages: cursor && previous?.threadId === threadId && previous.version === version ? [...page.messages, ...previous.messages] : page.messages,
          nextCursor: page.nextCursor,
        }));
      }
    } catch (cause) {
      if (alive.current && owner.current === threadId) setError({ threadId, message: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      if (alive.current && owner.current === threadId) setBusy(false);
    }
  };

  const automaticBlockers = status?.automaticBlockers ?? status?.blockers ?? [];
  // These are links to authoritative task codes, never a rule for permitting refresh.
  const taskCodes = [...new Set(automaticBlockers.flatMap(reason => reason.match(/\bT[1-9]\d*\b/g) || []))];
  const previousConversations = status?.conversations.filter(entry => !entry.current) ?? [];
  const terminalIssue = displayedOperation && ["blocked", "cancelled", "uncertain", "failed"].includes(displayedOperation.status);
  const issueHeading = displayedOperation?.status === "blocked" ? t("Refresh blocked")
    : displayedOperation?.status === "cancelled" ? t("Refresh cancelled")
    : displayedOperation?.status === "uncertain" ? t("Refresh outcome uncertain")
    : t("Refresh failed");

  const contextTokens = status?.totalContextTokens ?? null;
  const contextThreshold = status?.highContextThreshold ?? DEFAULT_HIGH_CONTEXT_TOKENS;
  const highContext = Boolean(status?.highContext && contextTokens !== null);
  const severeContext = highContext && contextTokens !== null && contextTokens >= contextThreshold * 2;

  return (
    <section
      ref={root}
      role="dialog"
      aria-modal="true"
      aria-label={t("Refresh session")}
      tabIndex={-1}
      className="absolute inset-0 z-40 flex min-h-0 min-w-0 flex-col bg-[var(--background)] text-[var(--foreground)]"
      onKeyDown={event => {
        if (event.key === "Escape") { event.stopPropagation(); onClose(); }
        if (event.key === "Tab") {
          const items = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),summary,[tabindex="0"]')].filter(item => item.getClientRects().length > 0 && !item.closest("details:not([open]) > :not(summary)"));
          const first = items[0], last = items.at(-1);
          if (event.shiftKey && (document.activeElement === first || document.activeElement === root.current)) { event.preventDefault(); last?.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        }
      }}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-current/15 p-3">
        <strong>{t("Refresh session")}</strong>
        <button type="button" aria-label={t("Close")} onClick={onClose}><X size={20} /></button>
      </header>
      <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4 text-sm">
        {error ? <p role="alert" className="rounded-md border border-amber-400/40 bg-amber-500/10 p-2.5 text-amber-300">{t(error)}</p> : null}
        {!status ? <p role="status">{t("Loading…")}</p> : (
          <>
            <div id={statusNoteId} className="space-y-3 rounded-xl border border-current/20 bg-current/[0.03] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-medium opacity-75">
                  {t("Conversation")} v{status.conversationVersion}
                </p>
                {highContext && !pending && !hardBlocked ? (
                  <button
                    type="button"
                    data-high-context-cue="true"
                    data-severity={severeContext ? "high" : "warn"}
                    onClick={() => void act()}
                    title={t("High context ({tokens} tokens, threshold {threshold}). Refresh starts a clean session. Unsaved context is lost.", {
                      tokens: contextTokens!.toLocaleString(),
                      threshold: formatCompactTokens(contextThreshold),
                    })}
                    className={
                      severeContext
                        ? "inline-flex items-center gap-1 rounded-full border border-rose-400/45 bg-rose-500/15 px-2.5 py-0.5 text-xs font-medium text-rose-200 transition hover:bg-rose-500/25"
                        : "inline-flex items-center gap-1 rounded-full border border-amber-400/40 bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-200 transition hover:bg-amber-500/25"
                    }
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    <span>{formatCompactTokens(contextTokens!)} · {t("Refresh")}</span>
                  </button>
                ) : contextTokens !== null ? (
                  <span className="text-xs opacity-60">{formatCompactTokens(contextTokens)}</span>
                ) : null}
              </div>
              <p className="opacity-90">
                {t("Refresh stops any active turn and starts a clean session. Unsaved context is lost. Task cards and User Notes stay available.")}
              </p>

              {hardBlocked ? (
                <div role="alert" className="rounded-lg border border-rose-400/40 bg-rose-500/10 p-3 text-rose-200">
                  <strong className="block">{t("Refresh unavailable until system blockers clear")}</strong>
                  <ul className="mt-1.5 list-disc pl-5">
                    {hardBlockers.map(reason => <li key={reason}>{t(reason)}</li>)}
                  </ul>
                </div>
              ) : null}

              <div>
                <button
                  type="button"
                  aria-describedby={statusNoteId}
                  disabled={pending || hardBlocked}
                  onClick={() => void act()}
                  className={hardBlocked
                    ? "inline-flex items-center gap-2 rounded-lg border border-dashed border-current/30 px-4 py-2 font-medium opacity-45 cursor-not-allowed"
                    : "inline-flex items-center gap-2 rounded-lg bg-sky-500 px-4 py-2 font-medium text-slate-950 transition hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-55"}
                >
                  {hardBlocked ? (
                    <LockKeyhole size={15} aria-hidden="true" />
                  ) : (
                    <RefreshCw size={15} className={busy || opInProgress ? "animate-spin" : undefined} aria-hidden="true" />
                  )}
                  {busy || opInProgress ? t("Refreshing…") : t("Refresh session")}
                </button>
              </div>

              {displayedOperation ? (
                <div role="status" aria-live="polite" className="space-y-2 rounded-lg border border-current/15 bg-current/[0.02] p-3">
                  {opInProgress ? (
                    <p className="text-xs text-sky-300">
                      {displayedOperation.phase === "interrupting" ? t("Stopping active turn…") : t("Refreshing conversation…")}
                    </p>
                  ) : displayedOperation.status === "completed" ? (
                    <p>{t("Session refreshed")}</p>
                  ) : null}
                  {terminalIssue ? (
                    <div role="alert" className="rounded-md border border-rose-400/35 bg-rose-500/10 p-2.5 text-xs text-rose-200">
                      <strong>{issueHeading}</strong>
                      {displayedOperation.reason ? <p className="mt-1">{t(displayedOperation.reason)}</p> : null}
                      {displayedOperation.reasons?.length ? (
                        <ul className="mt-1 list-disc pl-4">
                          {displayedOperation.reasons.map(reason => <li key={reason}>{t(reason)}</li>)}
                        </ul>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            {intent ? (
              <p role="status" className="text-xs opacity-80">
                {t("Legacy new-topic intent does not refresh ordinary messages. Automatic refresh follows new task handoffs.")}{" "}
                <button type="button" className="underline" onClick={() => onIntent(undefined)}>{t("Cancel intent")}</button>
              </p>
            ) : null}
            {status.nextRequest ? (
              <p role="status" className="text-xs opacity-80">
                {t("An exact next-topic input is reserved. Inspect its send receipt; use Stop to cancel the reservation. Do not send a replacement blindly.")}
              </p>
            ) : null}

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="session-action-back"
                disabled={busy}
                onClick={() => { setBusy(true); void reload().finally(() => { if (alive.current) setBusy(false); }); }}
              >
                {t("Check status")}
              </button>
            </div>

            <details className="rounded-lg border border-current/15 p-3">
              <summary className="cursor-pointer font-medium">
                {t("Previous conversations · Read only")}{previousConversations.length ? ` (${previousConversations.length})` : ""}
              </summary>
              <div className="mt-2 space-y-3">
                {previousConversations.length ? (
                  <div className="flex flex-wrap gap-2">
                    {previousConversations.map(entry => (
                      <button
                        type="button"
                        className="session-action-back"
                        disabled={busy}
                        key={entry.version}
                        onClick={() => void read(entry.version)}
                      >
                        v{entry.version} · {entry.turnCount} {t("turns")}
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs opacity-75">{t("No previous conversations yet.")}</p>
                )}
                {history ? (
                  <div className="space-y-3">
                    <p className="text-xs opacity-80">{t("Read only")} · v{history.version}</p>
                    {history.nextCursor ? (
                      <button
                        type="button"
                        className="session-action-back"
                        disabled={busy}
                        onClick={() => void read(history.version, history.nextCursor!)}
                      >
                        {t("Load earlier messages")}
                      </button>
                    ) : null}
                    <SessionTranscript messages={history.messages} />
                  </div>
                ) : null}
              </div>
            </details>

            <details className="rounded-lg border border-current/15 p-3">
              <summary className="cursor-pointer font-medium">{t("Automatic refresh · new task handoffs")}</summary>
              <div className="mt-2 space-y-2">
                <p>
                  {t("A new task can start a clean session when safety checks pass. Task assignments stay in place. Follow-ups on the same task and ordinary messages keep the current session.")}
                </p>
                {automaticBlockers.length ? (
                  <ul className="list-disc pl-5">
                    {automaticBlockers.map(reason => <li key={reason}>{t(reason)}</li>)}
                  </ul>
                ) : null}
                {taskCodes.length ? (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {taskCodes.map(code => openTask ? (
                      <button
                        type="button"
                        key={code}
                        className="session-action-back"
                        disabled={busy}
                        onClick={() => { onClose(); openTask(code); }}
                      >
                        {t("View task")} {code}
                      </button>
                    ) : (
                      <span key={code}>{t("View task")} {code} · {t("Task board")}</span>
                    ))}
                  </div>
                ) : null}
              </div>
            </details>
          </>
        )}
      </div>
    </section>
  );
}
