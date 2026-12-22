"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, BrainCircuit, CalendarClock, RefreshCw, X } from "lucide-react";
import { useUiText } from "@/lib/i18n/ui-language";
import { AiCenterDashboard } from "./AiCenterDashboard";
import type { AiUsageClient, useAiCenterTarget } from "./useAiCenterTarget";
import { runtimeLabels, type OfficeRuntimeProvider } from "../office/components/OfficeRuntimeSwitch";
import "./ai-center.css";

type Bucket = { id: string | null; name: string | null; description: string | null; window: string | null; remainingFraction: number | null; resetTime: string | null };
type ProviderUsage = { balances?: string[]; status: "available" | "unavailable" | "sign_in_required" | "failed"; groups?: { name: string | null; description: string | null; buckets: Bucket[] | null }[]; fetchedAt?: string };

function TargetUsagePage({ picker, open, close, client, provider, connected, failed, retry }: {
  picker?: React.ReactNode; open: boolean; close: () => void; client?: AiUsageClient; provider?: "codex" | "antigravity" | "deepseek"; connected: boolean; failed: boolean; retry: () => void;
}) {
  const t = useUiText(), dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<ProviderUsage | null>(null), [loading, setLoading] = useState(false), [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const node = dialog.current;
    if (open && !node?.open) node?.showModal();
    if (!open && node?.open) node.close();
  }, [open]);
  useEffect(() => {
    if (!open || !client || (provider !== "antigravity" && provider !== "deepseek")) return;
    const active = client;
    let stopped = false, pending = false;
    async function load() {
      if (pending || document.visibilityState === "hidden") return;
      pending = true; setLoading(true);
      try {
        const result = await active.call<ProviderUsage>("office.usage", {});
        if (!stopped) setData(result);
      } catch { if (!stopped) setData({ status: "failed" }); }
      finally { pending = false; if (!stopped) setLoading(false); }
    }
    void load();
    const timer = setInterval(() => void load(), 60_000);
    document.addEventListener("visibilitychange", load);
    return () => { stopped = true; clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [open, client, provider, refresh]);
  if (typeof document === "undefined") return null;
  const label = provider === "codex" ? "Codex" : provider === "antigravity" ? "Antigravity" : provider === "deepseek" ? "Claude Code · DeepSeek" : t("AI CENTER");
  const status = !connected ? "Connect your AI gateway to view usage." : !client ?
    failed ? "Backend unavailable" : "Waiting for the target backend…" :
    provider === "deepseek" ? (loading || !data ? "Loading usage…" : data.status === "available" ? "API balance" : "DeepSeek balance unavailable") :
    loading || !data ? "Loading usage…" : data.status === "available" ? "Provider quota" :
      data.status === "sign_in_required" ? "Sign in to Antigravity to view quota." :
        data.status === "unavailable" ? "Antigravity did not provide quota data." : "Could not refresh Antigravity quota.";
  const groups = provider === "antigravity" && data?.status === "available" ? data.groups : null;
  return createPortal(<dialog ref={dialog} className="ai-dialog" aria-labelledby="ai-center-title"
    onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="ai-frame" aria-busy={loading}>
      <header className="ai-header">
        <button type="button" className="ai-icon-button" aria-label={t("Back to ship")} onClick={close}><ArrowLeft size={18} /></button>
        <span className="ai-header-title"><BrainCircuit size={17} />{t("AI CENTER")}</span>
        <span className="ai-connection" role="status">{t(status)}</span>
        <button type="button" className="ai-icon-button" disabled={loading || !connected} aria-label={t("Refresh AI usage")}
          onClick={() => client ? setRefresh(n => n + 1) : retry()}><RefreshCw size={16} className={loading ? "ai-spinning" : ""} /></button>
        <button type="button" className="ai-icon-button" aria-label={t("Close AI Center")} onClick={close}><X size={19} /></button>
      </header>
      {picker}
      <div className="ai-content">
        <div className="ai-hero"><div><h1 id="ai-center-title">{label}</h1>{provider === "antigravity" ? <p>{t("Quota reported by the Antigravity CLI.")}</p> : null}</div></div>
        {provider === "deepseek" && data?.balances?.map(value => <section className="ai-card" key={value}>DeepSeek · {value}</section>)}
        {groups?.map((group, i) => <section className="ai-card ai-agy-group" key={i}>
          <div className="ai-card-heading"><span>{group.name || t("Provider group not named")}</span></div>
          {group.description ? <p className="ai-card-caption">{group.description}</p> : null}
          {group.buckets?.length ? group.buckets.map((bucket, j) => {
            const format = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
            const fraction = bucket.remainingFraction;
            const percent = fraction === null ? null : fraction > 0 && fraction < 0.001 ? `<${format.format(0.001)}` : format.format(fraction);
            return <div className="ai-usage-window" key={j}>
              <div className="ai-usage-heading"><b>{bucket.name || bucket.id || t("Quota window")}</b><strong>{percent === null ? t("Remaining quota not provided") : t("Remaining: {percent}", { percent })}</strong></div>
              {bucket.description ? <p className="ai-card-caption">{bucket.description}</p> : null}
              <div className="ai-usage-detail"><span>{bucket.window || t("Usage window not provided")}</span>
                <span><CalendarClock size={12} />{bucket.resetTime ? <time dateTime={bucket.resetTime}>{t("Resets {time}", { time: new Date(bucket.resetTime).toLocaleString() })}</time> : t("Reset time not provided")}</span></div>
            </div>;
          }) : <p className="ai-unavailable">{t("Usage window not provided")}</p>}
        </section>)}
        {provider === "antigravity" ? <section className="ai-card ai-agy-group">
          <div className="ai-card-heading"><span>{t("Office session usage")}</span></div>
          <p className="ai-unavailable">{t("Office has not recorded Antigravity session usage.")}</p>
        </section> : null}
      </div>
      <footer className="ai-footer"><span>{t("AI CENTER")}</span><span>{groups && data?.fetchedAt ?
        t("Updated {time}", { time: new Date(data.fetchedAt).toLocaleString() }) : status === "Provider quota" ? null : t(status)}</span></footer>
    </div>
  </dialog>, document.body);
}

export function BackendAiCenter({ open, onClose, connected, usage, onOpenSession, owner }: {
  open: boolean; onClose: () => void; connected: boolean; usage: ReturnType<typeof useAiCenterTarget>;
  onOpenSession?: (id: string) => void; owner?: AiUsageClient;
}) {
  const t = useUiText();
  const { target, scoped, failed, retry, providers, select } = usage;
  const picker = providers.length > 1 ? <select className="m-2 min-h-10 rounded border border-white/20 bg-[#10232c] px-3 text-sm text-white"
    aria-label={t("Agent runtime")} value={target?.provider} onChange={event => select(event.target.value as OfficeRuntimeProvider)}>
    {providers.map(p => <option key={p.id} value={p.id}>{runtimeLabels[p.id]}</option>)}
  </select> : null;
  const resetAttempts = useMemo(() => new Map<string, string>(), [owner]);
  const key = JSON.stringify([target?.provider, target?.revision, target?.ready, connected]);
  if (target?.provider === "codex" && scoped) return <AiCenterDashboard key={key} picker={picker} open={open} onClose={onClose}
    client={scoped} connected={connected} resetAttemptIds={resetAttempts} onOpenSession={onOpenSession} />;
  return <TargetUsagePage key={key} picker={picker} open={open} close={onClose} client={scoped} provider={target?.provider}
    connected={connected} failed={!!failed} retry={retry} />;
}
