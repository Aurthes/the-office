"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { deliveryLabel } from "@/lib/office/receiptLabels";
import type { SessionClient } from "./SessionControls";
import { SessionMarkdown } from "./SessionMarkdown";
import { useUiText } from "@/lib/i18n/ui-language";

type InboxEscalation = {
  reason?: string;
  summary?: string;
  taskId?: string;
  phaseId?: string;
  managerId?: string;
};
type InboxMessage = {
  uid: string;
  message: string;
  sender?: { source?: string; id?: string; name?: string };
  context?: { escalation?: InboxEscalation } | null;
  state: string;
  result?: { turnId?: string };
  timestamp?: number;
  taskId?: string;
  batchId?: string;
  deliveryBatchId?: string;
  lastWait?: { reasons: string[] };
  error?: string;
};
type InboxPage = { settled?: { uid: string; state: string; batchId?: string; result?: { turnId?: string } }[]; recipient: string; messages: InboxMessage[]; nextCursor?: string | null };

const DELIVERY_BATCH_ID_RE = /^delivery-[0-9a-f-]{36}$/;
const ESCALATION_REASON_LABELS: Record<string, string> = {
  decision: "Decision",
  blocker: "Blocker",
  risk: "Risk",
  conflict: "Conflict",
  scope: "Scope",
};
const ESCALATION_HEADER_RE = /^\*\*\[Escalation\s*·\s*(decision|blocker|risk|conflict|scope)\][^\n]*\*\*/i;

function escalationReasonFor(message: InboxMessage): string | null {
  const fromContext = typeof message.context?.escalation?.reason === "string"
    ? message.context.escalation.reason.trim().toLowerCase()
    : "";
  if (fromContext) return fromContext;
  if (message.sender?.source === "user") return null;
  const match = typeof message.message === "string" ? ESCALATION_HEADER_RE.exec(message.message.trimStart()) : null;
  return match?.[1] ? match[1].toLowerCase() : null;
}

function dismissBatchIdFor(message: InboxMessage): string | null {
  if (message.state !== "uncertain" || message.taskId) return null;
  const candidate = message.deliveryBatchId || message.batchId;
  return typeof candidate === "string" && DELIVERY_BATCH_ID_RE.test(candidate) ? candidate : null;
}

function formatInboxTime(timestamp?: number): { iso: string; full: string; short: string } | null {
  if (timestamp === undefined || !Number.isFinite(timestamp)) return null;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;
  const sameDay = date.toDateString() === new Date().toDateString();
  return {
    iso: date.toISOString(),
    full: date.toLocaleString(undefined, { dateStyle: "full", timeStyle: "long" }),
    short: sameDay
      ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" })
      : date.toLocaleString(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }),
  };
}

function messageMatchKeys(message: InboxMessage): string[] {
  if (message.sender?.source === "user") {
    return [...new Set([message.uid, message.batchId].filter((value): value is string => Boolean(value)))];
  }
  return message.batchId ? [message.batchId] : [];
}

function inboxStatus(message: InboxMessage): { label: string; warn: boolean } {
  const warn = message.state === "uncertain" || (message.sender?.source !== "user" && message.state !== "sending");
  return { label: deliveryLabel(message), warn };
}

// Reception is a read-only projection of the existing durable inbox. Loading it
// never submits native input, clears Stop, or changes Q/source ownership.
export function SessionInbox({ client, threadId, nativeClientIds, onOwnedIds, onSwitchBlockedChange }: {
  client: SessionClient;
  threadId: string;
  nativeClientIds: string[];
  onSwitchBlockedChange?: (pending: boolean) => void;
  onOwnedIds?: (threadId: string, ids: string[]) => void;
}) {
  const t = useUiText();
  const [page, setPage] = useState<InboxPage | null>(null);
  const [error, setError] = useState("");
  const known = useRef<InboxMessage[]>([]);
  const readRef = useRef<(() => Promise<void>) | null>(null);
  const [matchedBatches, setMatchedBatches] = useState(() => new Set<string>());
  const [dismissingBatches, setDismissingBatches] = useState(() => new Set<string>());
  const [limit, setLimit] = useState(1);
  useEffect(() => {
    let stopped = false, busy = false, dirty = false;
    const read = async () => {
      if (busy) { dirty = true; return; }
      busy = true;
      try {
        let result = await client.call("session.inbox", { threadId, known: known.current.map(message => message.uid).slice(0, 40) }) as InboxPage;
        for (let i = 1; i < limit && result.nextCursor; i++) {
          const older = await client.call("session.inbox", { threadId, cursor: result.nextCursor }) as InboxPage;
          result = { ...older, settled: [...(result.settled || []), ...(older.settled || [])], messages: [...result.messages, ...older.messages] };
        }
        if (!stopped && result.recipient === threadId) {
          const accepted = (result.settled || []).flatMap(receipt => {
            const previous = known.current.find(message => message.uid === receipt.uid);
            if (!previous) return [];
            // A confirmed agent turn can already be on an older page or in a retired conversation.
            if (previous.sender?.source !== "user" && receipt.state === "sent" && receipt.result?.turnId) return [];
            return [{ ...previous, ...receipt }];
          });
          const seen = new Set(result.messages.map(message => message.uid));
          result.messages = [...result.messages, ...accepted.filter(message => !seen.has(message.uid))];
          known.current = result.messages; setPage(result); setError("");
        }
      } catch (cause) { if (!stopped) setError(cause instanceof Error ? cause.message : "Could not load received messages"); }
      finally { busy = false; if (!stopped && dirty) { dirty = false; void read(); } }
    };
    readRef.current = read;
    void read();
    const off = client.onEvent?.(event => {
      if (event.event === "office.delivery" && (event.payload as { recipientId?: string })?.recipientId === threadId) void read();
    });
    const status = client.onStatus?.(value => { if (value === "connected") void read(); });
    const gap = client.onGap?.(() => void read());
    return () => { stopped = true; if (readRef.current === read) readRef.current = null; off?.(); status?.(); gap?.(); };
  }, [client, threadId, limit]);
  const handleDismiss = async (batchId: string) => {
    setDismissingBatches(prev => {
      const next = new Set(prev);
      next.add(batchId);
      return next;
    });
    try {
      await client.call("session.inbox.dismiss", { threadId, batchId });
      setError("");
      await readRef.current?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("Could not dismiss unconfirmed message"));
    } finally {
      setDismissingBatches(prev => {
        if (!prev.has(batchId)) return prev;
        const next = new Set(prev);
        next.delete(batchId);
        return next;
      });
    }
  };
  const inboxMessages = page?.recipient === threadId ? page.messages : [];
  const newMatches = inboxMessages.flatMap(message => {
    const keys = messageMatchKeys(message);
    return keys.some(key => nativeClientIds.includes(key))
      ? keys.filter(key => !matchedBatches.has(key))
      : [];
  });
  // A later transcript page can omit an item that already replaced its inbox card.
  const effectiveMatched = newMatches.length ? new Set([...matchedBatches, ...newMatches]) : matchedBatches;
  if (newMatches.length) setMatchedBatches(effectiveMatched);
  const messages = inboxMessages.filter(message => !messageMatchKeys(message).some(key => effectiveMatched.has(key)));
  const blocksSwitch = messages.some(message => ["queued", "sending", "uncertain"].includes(message.state));
  useLayoutEffect(() => {
    onSwitchBlockedChange?.(blocksSwitch);
    return () => onSwitchBlockedChange?.(false);
  }, [blocksSwitch, onSwitchBlockedChange]);
  const ownedIdsKey = [...new Set(messages.flatMap(message => messageMatchKeys(message)))].join("\0");
  useLayoutEffect(() => {
    onOwnedIds?.(threadId, ownedIdsKey ? ownedIdsKey.split("\0") : []);
  }, [onOwnedIds, threadId, ownedIdsKey]);
  useLayoutEffect(() => () => { onOwnedIds?.(threadId, []); }, [onOwnedIds, threadId]);
  if (!messages.length && !error) return null;
  return <section aria-label={t("Received messages")} className="space-y-2" data-session-inbox={threadId}>
    {error ? <p role="alert" className="text-xs text-amber-200">{t("Could not load received messages")} · {error}</p> : null}
    {[...messages].reverse().map(message => {
      const human = message.sender?.source === "user";
      const status = inboxStatus(message);
      const time = formatInboxTime(message.timestamp);
      const dismissBatchId = dismissBatchIdFor(message);
      const dismissing = Boolean(dismissBatchId && dismissingBatches.has(dismissBatchId));
      const detailError = typeof message.error === "string" && message.error.trim() ? message.error.trim() : null;
      const escalationReason = escalationReasonFor(message);
      const escalationLabel = escalationReason
        ? `${t("Escalation")} · ${ESCALATION_REASON_LABELS[escalationReason] ? t(ESCALATION_REASON_LABELS[escalationReason]) : escalationReason}`
        : null;
      return <article key={message.uid} data-inbox-uid={message.uid} data-inbox-escalation={escalationReason || undefined} className={`session-user-message${escalationReason ? " border-amber-400/60 bg-amber-950/30" : ""}`}>
        {(!human || escalationLabel) ? <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-white/65">
          {escalationLabel ? <span className="inline-flex items-center rounded border border-amber-400/60 bg-amber-500/20 px-1.5 py-0.5 font-medium text-amber-200" data-escalation-badge={escalationReason}>{escalationLabel}</span> : null}
          {!human ? <span>{message.sender?.name || t("Colleague")} · {t("Conversation inbox")}</span> : null}
        </div> : null}
        <SessionMarkdown content={message.message} user />
        <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
          <p role="status" className={`text-xs ${status.warn ? "text-amber-200" : "text-white/55"}`}>{t(status.label)}</p>
          <div className="flex items-center gap-2">
            {time ? <time className="session-message-time text-xs text-white/50" dateTime={time.iso} title={time.full}>{time.short}</time> : null}
            {dismissBatchId ? <button type="button" className="text-xs text-amber-200 underline decoration-amber-200/50 underline-offset-2 hover:text-amber-100 disabled:opacity-50" disabled={dismissing} onClick={() => void handleDismiss(dismissBatchId)}>{t(dismissing ? "Dismissing…" : "Dismiss")}</button> : null}
          </div>
        </div>
        {detailError ? <p className="mt-1 break-words text-xs text-amber-200/80" data-inbox-error="true">{detailError}</p> : null}
        {message.lastWait?.reasons.length ? <details className="mt-1 text-xs text-white/55"><summary>{t("Waiting reason")}</summary>{message.lastWait.reasons.join(" · ")}</details> : null}
      </article>;
    })}
    {page?.nextCursor ? <button className="text-xs text-cyan-200" onClick={() => setLimit(value => value + 1)}>{t("Load earlier received messages")}</button> : null}
  </section>;
}
