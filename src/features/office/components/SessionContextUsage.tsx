"use client";
import { useEffect, useId, useRef, useState } from "react";
import { useUiText } from "@/lib/i18n/ui-language";
import type { SessionClient } from "./SessionControls";
import { computeTotalContextTokens, DEFAULT_HIGH_CONTEXT_TOKENS, type SessionTokenUsage } from "./SessionRefresh";

const IN_PROGRESS_STATUSES = new Set(["preparing", "waiting", "running", "interrupting", "updating_state", "refreshing", "injecting"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "blocked", "cancelled", "uncertain"]);

export function SessionContextUsage({
  usage,
  above = false,
  client,
  threadId,
  canRefresh = false,
  disabled = false,
}: {
  usage: SessionTokenUsage & { last: { inputTokens: number }; modelContextWindow?: number | null };
  above?: boolean;
  client?: SessionClient;
  threadId?: string;
  canRefresh?: boolean;
  disabled?: boolean;
}) {
  const t = useUiText();
  const descriptionId = useId();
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
    if (!client?.onEvent || !threadId) return;
    return client.onEvent(event => {
      if (event.event !== "session.refresh") return;
      const payload = event.payload as { threadId?: string; operation?: { status?: string } } | undefined;
      if (!payload || payload.threadId !== threadId || !alive.current || owner.current !== threadId) return;
      const status = payload.operation?.status;
      if (!status) return;
      if (IN_PROGRESS_STATUSES.has(status)) {
        setExternalRefreshingThread(threadId);
      } else if (TERMINAL_STATUSES.has(status)) {
        setExternalRefreshingThread(prev => (prev === threadId ? null : prev));
      }
    });
  }, [client, threadId]);

  const limit = usage.modelContextWindow;
  const totalTokens = computeTotalContextTokens(usage) ?? usage.last.inputTokens;
  const threshold = usage.highContextThreshold ?? DEFAULT_HIGH_CONTEXT_TOKENS;
  const isHigh = usage.highContext ?? totalTokens >= threshold;
  const isSevere = totalTokens >= threshold * 2;
  const percent = limit && limit > 0 ? Math.min(100, Math.max(0, totalTokens / limit * 100)) : null;
  const tokens = `${totalTokens.toLocaleString()} ${t("input tokens")}${limit && limit > 0 ? ` / ${limit.toLocaleString()}` : ""}`;
  const description = percent === null ? tokens : `${t("{percent}% used", { percent: Math.round(percent) })} · ${tokens}`;
  const interactive = Boolean(canRefresh && client && threadId);
  const isRefreshing = Boolean(threadId && (refreshingThread === threadId || externalRefreshingThread === threadId));

  const triggerRefresh = async () => {
    if (!interactive || !client || !threadId || disabled || isRefreshing) return;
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

  const colorClass = isSevere
    ? "text-rose-300 hover:bg-rose-400/15"
    : isHigh
      ? "text-amber-300 hover:bg-amber-400/15"
      : "text-white/60 hover:bg-white/5";
  const label = interactive
    ? isRefreshing
      ? t("Refreshing conversation…")
      : t("Context usage — click to refresh conversation")
    : t("Context usage");

  return (
    <div className="group relative ml-auto shrink-0">
      <button
        type="button"
        aria-label={label}
        aria-describedby={descriptionId}
        disabled={interactive ? (disabled || isRefreshing) : false}
        onClick={interactive ? () => void triggerRefresh() : undefined}
        className={`grid h-10 w-10 place-items-center rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-200 disabled:opacity-50 ${interactive ? "cursor-pointer" : "cursor-default"} ${colorClass}`}
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 20 20"
          role={percent === null ? "img" : "progressbar"}
          aria-label={t("Context usage")}
          aria-valuemin={percent === null ? undefined : 0}
          aria-valuemax={percent === null ? undefined : 100}
          aria-valuenow={percent === null ? undefined : Math.round(percent)}
          aria-valuetext={percent === null ? undefined : description}
          className={isRefreshing ? "animate-spin" : undefined}
        >
          <circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2.5" />
          {percent !== null ? <circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" strokeWidth="2.5" pathLength="100" strokeDasharray={`${percent} 100`} transform="rotate(-90 10 10)" /> : null}
        </svg>
      </button>
      <div
        id={descriptionId}
        role="tooltip"
        className={`pointer-events-none absolute right-0 ${above ? "bottom-full mb-1" : "top-full mt-1"} z-20 hidden w-max max-w-[min(18rem,75vw)] rounded-lg border border-white/15 bg-[#172330] px-3 py-2 text-[11px] text-white/80 shadow-lg group-hover:block group-focus-within:block`}
      >
        <p className="font-medium">{t("Context usage")}{percent === null ? "" : ` · ${t("{percent}% used", { percent: Math.round(percent) })}`}</p>
        <p className="mt-1 text-white/55">{tokens}</p>
        {interactive ? (
          <p className="mt-1 text-cyan-200/80">
            {isRefreshing ? t("Refreshing conversation…") : t("Click to save state & refresh")}
          </p>
        ) : null}
      </div>
    </div>
  );
}
