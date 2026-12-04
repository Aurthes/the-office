"use client";
import { useEffect, useRef, useState } from "react";
import type { SessionClient } from "./SessionControls";
import { SessionMarkdown } from "./SessionMarkdown";
import { useUiText } from "@/lib/i18n/ui-language";

type InboxMessage = { uid: string; message: string; sender?: { name?: string }; state: string; timestamp?: number; batchId?: string; lastWait?: { reasons: string[] }; error?: string };
type InboxPage = { settled?: { uid: string; state: string; batchId?: string }[]; recipient: string; messages: InboxMessage[]; nextCursor?: string | null };

// Reception is a read-only projection of the existing durable inbox. Loading it
// never submits native input, clears Stop, or changes Q/source ownership.
export function SessionInbox({ client, threadId, nativeClientIds }: { client: SessionClient; threadId: string; nativeClientIds: string[] }) {
  const t = useUiText();
  const [page, setPage] = useState<InboxPage | null>(null);
  const [error, setError] = useState("");
  const known = useRef<InboxMessage[]>([]);
  const [matchedBatches, setMatchedBatches] = useState(() => new Set<string>());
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
            return previous ? [{ ...previous, ...receipt }] : [];
          });
          const seen = new Set(result.messages.map(message => message.uid));
          result.messages = [...result.messages, ...accepted.filter(message => !seen.has(message.uid))];
          known.current = result.messages; setPage(result); setError("");
        }
      } catch (cause) { if (!stopped) setError(cause instanceof Error ? cause.message : "Could not load received messages"); }
      finally { busy = false; if (!stopped && dirty) { dirty = false; void read(); } }
    };
    void read();
    const off = client.onEvent?.(event => {
      if (event.event === "office.delivery" && (event.payload as { recipientId?: string })?.recipientId === threadId) void read();
    });
    const status = client.onStatus?.(value => { if (value === "connected") void read(); });
    const gap = client.onGap?.(() => void read());
    return () => { stopped = true; off?.(); status?.(); gap?.(); };
  }, [client, threadId, limit]);
  const inboxMessages = page?.recipient === threadId ? page.messages : [];
  const newMatches = inboxMessages.flatMap(({ batchId }) =>
    batchId && !matchedBatches.has(batchId) && nativeClientIds.includes(batchId) ? [batchId] : []);
  // A later transcript page can omit an item that already replaced its inbox card.
  if (newMatches.length) setMatchedBatches(new Set([...matchedBatches, ...newMatches]));
  const messages = inboxMessages.filter(({ batchId }) => !batchId || !matchedBatches.has(batchId));
  if (!messages.length && !error) return null;
  return <section aria-label={t("Received messages")} className="space-y-2" data-session-inbox={threadId}>
    {error ? <p role="alert" className="text-xs text-amber-200">{t("Could not load received messages")} · {error}</p> : null}
    {[...messages].reverse().map(message => <article key={message.uid} data-inbox-uid={message.uid} className="session-user-message">
      <p className="mb-1 text-xs text-white/65">{message.sender?.name || t("Colleague")} · {t("Received in this conversation")}</p>
      <SessionMarkdown content={message.message} user />
      <p role="status" className="mt-1 text-xs text-amber-200">{t(message.state === "pending" ? "Not yet submitted to the model" : message.state === "queued" ? "Queued in Codex · Waiting to start" : message.state === "sent" ? "Native turn accepted" : "Model receipt not confirmed · Do not resend")}</p>
      {message.lastWait?.reasons.length ? <details className="mt-1 text-xs text-white/55"><summary>{t("Waiting reason")}</summary>{message.lastWait.reasons.join(" · ")}</details> : null}
    </article>)}
    {page?.nextCursor ? <button className="text-xs text-cyan-200" onClick={() => setLimit(value => value + 1)}>{t("Load earlier received messages")}</button> : null}
  </section>;
}
