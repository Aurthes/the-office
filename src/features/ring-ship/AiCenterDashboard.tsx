"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowUpRight, BrainCircuit, CalendarClock, Cpu, KeyRound, RefreshCw, Ticket, X } from "lucide-react";
import type { GatewayClient } from "@/lib/gateway/GatewayClient";
import { useUiText } from "@/lib/i18n/ui-language";
import type { AiCenterSnapshot, QuotaWindow, ResetCredit, ResetCreditResult, UsagePurpose, UsageDetail, UsageWindow } from "./ai-center";
import "./ai-center.css";
import { AiUsageDetail } from "./AiUsageDetail";
import { AiPurposePreview } from "./AiPurposeSummary";

const formatNumber = (value: number | null | undefined) => value == null ? "—" : new Intl.NumberFormat().format(value);

function UsageWindow({ value }: { value: QuotaWindow | null }) {
  const t = useUiText();
  if (!value) return <p className="ai-unavailable">{t("Usage window not provided")}</p>;
  const minutes = value.windowDurationMins;
  const label = minutes == null ? t("Usage window") : minutes % 1440 === 0 ? t("{count}-day window", { count: minutes / 1440 })
    : minutes % 60 === 0 ? t("{count}-hour window", { count: minutes / 60 }) : t("{count}-minute window", { count: minutes });
  const used = Math.round(value.usedPercent * 10) / 10;
  return <div className="ai-usage-window">
    <div className="ai-usage-heading"><b>{label}</b><span><strong>{used}%</strong> {t("used")}</span></div>
    <div className="ai-meter" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, used)} aria-valuetext={`${used}% ${t("used")}`}>
      <i style={{ width: `${Math.min(100, used)}%` }} data-high={used >= 90} />
    </div>
    <div className="ai-usage-detail"><span>{t("{percent}% remaining", { percent: Math.max(0, Math.round((100 - value.usedPercent) * 10) / 10) })}</span>
      <span><CalendarClock size={12} />{value.resetsAt ? t("Resets {time}", { time: new Date(value.resetsAt * 1000).toLocaleString() }) : t("Reset time not provided")}</span></div>
  </div>;
}

export function AiCenterDashboard({ picker, open, onClose, client, connected, onOpenSession, resetAttemptIds }: {
  picker?: React.ReactNode; onOpenSession?: (id: string) => void; open: boolean; onClose: () => void; client?: Pick<GatewayClient, "call">; connected: boolean; resetAttemptIds?: Map<string, string>;
}) {
  const t = useUiText(), dialog = useRef<HTMLDialogElement>(null);
  const [snapshot, setSnapshot] = useState<AiCenterSnapshot | null>(null), [loading, setLoading] = useState(false);
  const [sampledAt, setSampledAt] = useState(0);
  const [providerId, setProviderId] = useState("");
  const [error, setError] = useState(false), [refresh, setRefresh] = useState(0);
  const [detailDate, setDetailDate] = useState<string | null>(null);
  const [purposeEntry, setPurposeEntry] = useState<{ purpose?: UsagePurpose; snapshot: string } | null>(null);
  const [selectedWindow, setSelectedWindow] = useState<UsageWindow | undefined>(undefined);
  const rollingValue = useRef<UsageDetail | null>(null), rollingGeneration = useRef(0);
  const [rollingEpoch, setRollingEpoch] = useState(0), [rollingClock, setRollingClock] = useState<{ end: string; serverNow: string } | null>(null);
  const advanceWindow = useCallback(() => { rollingGeneration.current++; rollingValue.current = null; setSelectedWindow(undefined); setRollingClock(null); setPurposeEntry(null); setRollingEpoch(value => value + 1); }, []);
  const acceptWindow = useCallback((value: UsageDetail) => { if (!value.window || !value.serverNow) return; rollingValue.current = value; setRollingClock({ end: value.window.end, serverNow: value.serverNow }); }, []);
  // A filtered detail has a different base snapshot. It advances the clock,
  // but must never replace the unfiltered Overview navigation seed.
  const acceptDetailWindow = useCallback((value: UsageDetail) => { if (value.window && value.serverNow) setRollingClock({ end: value.window.end, serverNow: value.serverNow }); }, []);
  useEffect(() => {
    if (!open || !rollingClock) return;
    const delay = Math.max(1, Date.parse(rollingClock.end) + 3600000 - Date.parse(rollingClock.serverNow));
    const timer = setTimeout(advanceWindow, delay);
    return () => clearTimeout(timer);
  }, [open, rollingClock, advanceWindow]);
  useEffect(() => {
    if (!open || !client || !connected) return;
    let stopped = false;
    const visible = () => {
      if (document.visibilityState !== "visible") return;
      const generation = rollingGeneration.current;
      void client.call<UsageDetail>("office.usage.detail", { schemaVersion: 2, window: "rolling24h", includeRecords: false, refresh: false }).then(value => {
        if (stopped || generation !== rollingGeneration.current || !value.window) return;
        if (rollingValue.current?.window?.end !== value.window.end) advanceWindow();
        else acceptWindow(value);
      }).catch(() => {});
    };
    document.addEventListener("visibilitychange", visible);
    return () => { stopped = true; document.removeEventListener("visibilitychange", visible); };
  }, [open, client, connected, advanceWindow, acceptWindow]);
  const dayButton = useRef<HTMLButtonElement | null>(null);
  const close = () => { setDetailDate(null); setPurposeEntry(null); onClose(); };
  const localResetAttempts = useRef(new Map<string, string>()), resetInFlight = useRef(false);
  const resetAttempts = resetAttemptIds ?? localResetAttempts.current;
  const [pendingReset, setPendingReset] = useState<string | null>(null);
  const [resetFeedback, setResetFeedback] = useState<{ text: string; error: boolean } | null>(null);
  useEffect(() => {
    const node = dialog.current;
    if (open && !node?.open) node?.showModal();
    if (!open && node?.open) node.close();
  }, [open]);
  useEffect(() => {
    setSnapshot(null); setError(false);
    if (!open || !client || !connected) { setLoading(false); return; }
    let stopped = false, pending = false;
    const load = async () => {
      if (pending) return;
      pending = true; setLoading(true);
      try {
        const result = await client.call<AiCenterSnapshot>("office.usage", {});
        if (!Array.isArray(result?.providers)) throw new Error("Usage unavailable");
        if (!stopped) { setSnapshot(result); setSampledAt(Date.now()); setError(false); }
      } catch { if (!stopped) setError(true); }
      finally { pending = false; if (!stopped) setLoading(false); }
    };
    void load();
    const visible = () => { if (document.visibilityState === "visible") void load(); };
    const timer = setInterval(visible, 60_000);
    document.addEventListener("visibilitychange", visible);
    return () => { stopped = true; clearInterval(timer); document.removeEventListener("visibilitychange", visible); };
  }, [open, client, connected, refresh]);
  const data = snapshot?.providers.find(provider => provider.id === providerId) || snapshot?.providers[0];
  const plan = data?.account?.plan || data?.limits?.find(bucket => bucket.plan)?.plan;
  const daily = data?.usage?.daily, peak = Math.max(1, ...(daily?.map(day => day.tokens) || []));
  const available = !!data && !error && !!(data.account || data.limits || data.usage || data.api.status === "available");
  const credit = data?.limits?.find(bucket => bucket.credits)?.credits;
  const coupons = data?.resetCredits;
  const applyReset = async (coupon: ResetCredit, clickedAt: number) => {
    if (!open || !client || !connected || loading || error || data?.id !== "openai" || resetInFlight.current || coupon.resetType !== "codexRateLimits") return;
    if (typeof coupon.expiresAt === "number" && coupon.expiresAt * 1000 <= clickedAt) {
      setResetFeedback({ text: "This coupon has expired. Refreshing inventory.", error: false });
      setRefresh(value => value + 1); return;
    }
    const idempotencyKey = resetAttempts.get(coupon.id) || crypto.randomUUID();
    resetAttempts.set(coupon.id, idempotencyKey);
    resetInFlight.current = true; setPendingReset(coupon.id); setResetFeedback(null);
    try {
      const result = await client.call<ResetCreditResult>("office.resetCredit.consume", { creditId: coupon.id, idempotencyKey });
      const messages = { reset: "Quota reset applied.", alreadyRedeemed: "This reset was already applied.",
        nothingToReset: "No quota window is eligible for a reset. No coupon was used.", noCredit: "No reset coupon is available. Refreshing inventory." };
      if (!Object.hasOwn(messages, result?.outcome)) throw new Error("Unknown reset result");
      resetAttempts.delete(coupon.id);
      setResetFeedback({ text: messages[result.outcome], error: false });
      // Read the provider's new limits and inventory; never invent a new balance.
      setRefresh(value => value + 1);
    } catch {
      setResetFeedback({ text: "Could not confirm the reset. Refresh usage or retry the same coupon.", error: true });
    } finally { resetInFlight.current = false; setPendingReset(null); }
  };
  if (typeof document === "undefined") return null;
  return createPortal(<dialog ref={dialog} className="ai-dialog" aria-labelledby="ai-center-title"
    onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="ai-frame" aria-busy={loading}>
      <header className="ai-header">
        <button type="button" className="ai-icon-button" aria-label={t("Back to ship")} onClick={close}><ArrowLeft size={18} /></button>
        <span className="ai-header-title"><BrainCircuit size={17} />{t("AI CENTER")}</span>
        <span className="ai-connection" data-available={available}><i />{loading ? t("Refreshing…") : error ? t("Could not refresh") : available ? t("Connected account") : t("No usage data")}</span>
        <button type="button" className="ai-icon-button" disabled={loading || !connected || !client} aria-label={t("Refresh AI usage")} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={16} className={loading ? "ai-spinning" : ""} /></button>
        <button type="button" className="ai-icon-button" aria-label={t("Close AI Center")} onClick={close}><X size={19} /></button>
      </header>
      {picker}
      <nav className="ai-page-tabs" aria-label={t("AI Center pages")}>
        <button type="button" aria-current={!detailDate ? "page" : undefined} onClick={() => { setDetailDate(null); setPurposeEntry(null); }}>{t("Overview")}</button>
        <button type="button" data-breakdown-tab aria-current={detailDate === "rolling24h" ? "page" : undefined} disabled={!client || !connected} onClick={() => { if (detailDate === "rolling24h") return; const value = rollingValue.current; setSelectedWindow(value?.window || undefined); setPurposeEntry(value ? { snapshot: value.snapshot } : null); setDetailDate("rolling24h"); }}>{t("Token breakdown")}</button>
      </nav>
      <div className="ai-content">
        {open && detailDate && client ? <AiUsageDetail onOpenSession={onOpenSession ? id => { close(); onOpenSession(id); } : undefined} key={detailDate === "rolling24h" ? `rolling:${rollingEpoch}` : detailDate} date={detailDate} rolling={detailDate === "rolling24h"} initialWindow={detailDate === "rolling24h" ? selectedWindow : undefined} onWindow={acceptDetailWindow} accountTokens={daily?.find(day => day.date === detailDate)?.tokens ?? null} client={client}
          initialPurpose={purposeEntry?.purpose} initialSnapshot={purposeEntry?.snapshot}
          onDateChange={date => { setDetailDate(date); setPurposeEntry(null); }} onBack={() => { setDetailDate(null); setPurposeEntry(null); requestAnimationFrame(() => detailDate === "rolling24h" ? (dialog.current?.querySelector<HTMLButtonElement>("[data-breakdown-entry]") || dialog.current?.querySelector<HTMLButtonElement>("[data-breakdown-tab]"))?.focus() : dayButton.current?.focus()); }} /> : null}
        <div hidden={!!detailDate}>
        <div className="ai-hero">
          <div><div className="ai-provider-picker"><span className="ai-eyebrow">{t("COMPUTATION CORE")}</span>{snapshot?.providers.length ? snapshot.providers.length > 1 ? <select aria-label={t("AI provider")} value={data?.id} onChange={event => setProviderId(event.target.value)}>{snapshot.providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}</select> : <span className="ai-provider-name">{data?.name}</span> : null}</div><h1 id="ai-center-title">{t("Your AI, at a glance.")}</h1><p>{t("Subscriptions, tokens, and API capacity.")}</p></div>
          <div className="ai-core-art" aria-hidden="true"><div className="ai-art-orbit" /><div className="ai-art-orbit ai-art-orbit-two" /><div className="ai-art-crystal"><Cpu size={34} strokeWidth={1} /></div><div className="ai-art-plinth" /></div>
        </div>
        {open && !detailDate && client && connected && (!data || data.id === "openai") ? <AiPurposePreview key={rollingEpoch} onWindow={acceptWindow} client={client} refresh={refresh} onSelect={(date, _purpose, snapshot, window) => { setSelectedWindow(window); setPurposeEntry({ snapshot }); setDetailDate(window ? "rolling24h" : date); }} /> : null}
        {!client || !connected ? <p className="ai-notice" role="status">{t("Connect your AI gateway to view usage.")}</p> : null}
        {error ? <p className="ai-notice" role="alert">{t("Usage could not be refreshed. Try again or check the provider dashboard.")}</p> : null}
        <div className="ai-stats">
          <div><span>{t("Subscription plan")}</span><strong className="ai-plan">{plan?.replaceAll("_", " ") || "—"}</strong><small>{t(data?.accountLabel || "Provider account")}</small></div>
          <div><span>{t("Account tokens")}</span><strong>{formatNumber(data?.usage?.lifetimeTokens)}</strong><small>{t("Lifetime usage reported by provider")}</small></div>
          <div><span>{t("Additional credits")}</span><strong>{credit?.unlimited ? t("Unlimited") : credit?.balance ?? "—"}</strong><small>{t("Provider-reported balance")}</small></div>
        </div>
        <div className="ai-panels">
          <section className="ai-card ai-subscription">
            <div className="ai-card-heading"><span><BrainCircuit size={17} />{t("Subscription limits")}</span><small>{data?.name || "—"}</small></div>
            <p className="ai-card-caption">{t("Usage and reset times for the selected account.")}</p>
            {data?.limits?.length ? data.limits.map(bucket => <div className="ai-bucket" key={bucket.id}>
              <h3>{bucket.name}</h3>{bucket.windows.length ? bucket.windows.map((window, index) => <UsageWindow key={index} value={window} />) : <UsageWindow value={null} />}
            </div>) : <p className="ai-unavailable">{loading ? t("Loading usage…") : t("Subscription limits are not available for this account.")}</p>}
            <p className="ai-card-note">{t("Token usage and subscription limits use different units.")}</p>
            {data?.id === "openai" ? <section className="ai-reset-coupons" aria-label={t("Quota reset coupons")}>
              <div className="ai-card-heading"><span><Ticket size={16} />{t("Quota reset coupons")}</span><small>{coupons ? t("{count} available", { count: coupons.availableCount }) : "—"}</small></div>
              <p className="ai-card-caption">{t("Use one coupon to reset eligible Codex limits.")}</p>
              {coupons ? coupons.availableCount === 0 ? <p className="ai-unavailable">{t("No available reset coupons.")}</p>
                : coupons.credits?.length ? <>
                  <ul className="ai-coupon-list">{coupons.credits.map(coupon => {
                    const expired = typeof coupon.expiresAt === "number" && coupon.expiresAt * 1000 <= sampledAt;
                    const expiry = coupon.expiresAt === null ? t("No expiration") : coupon.expiresAt === undefined ? t("Expiration not provided")
                      : t("Expires {time}", { time: new Date(coupon.expiresAt * 1000).toLocaleString() });
                    return <li className="ai-coupon" key={coupon.id}>
                      <div><b>{coupon.title || t("Reset coupon")}</b><small>{expiry}{expired ? ` · ${t("Expired")}` : ""}</small>
                        {coupon.resetType !== "codexRateLimits" ? <small>{t("This coupon type is not supported.")}</small> : null}</div>
                      <button type="button" className="ai-coupon-apply" disabled={!connected || loading || error || pendingReset !== null || expired || coupon.resetType !== "codexRateLimits"}
                        onClick={() => void applyReset(coupon, Date.now())}>{t(pendingReset === coupon.id ? "Applying…" : "Apply reset")}</button>
                    </li>;
                  })}</ul>
                  {coupons.credits.length < coupons.availableCount ? <p className="ai-card-note">{t("Showing {shown} of {total} available coupons; the provider returned partial details.", { shown: coupons.credits.length, total: coupons.availableCount })}</p> : null}
                </> : <p className="ai-unavailable">{t("Coupon details are not available. Refresh to load expiration dates.")}</p>
                : <p className="ai-unavailable">{t("Reset coupon inventory is unavailable. Try refreshing usage.")}</p>}
            </section> : null}
            {resetFeedback && (!data || data.id === "openai") ? <p className="ai-reset-feedback" role={resetFeedback.error ? "alert" : "status"}>{t(resetFeedback.text)}</p> : null}
          </section>
          <section className="ai-card">
            <div className="ai-card-heading"><span><Cpu size={17} />{t("Token activity")}</span><small>{t("ACCOUNT")}</small></div>
            <p className="ai-card-caption">{t("Across the selected provider account")}</p>
            <p className="ai-card-note">{t("Provider account days are an independent reference. Office rolling totals use their own window.")}</p>
            <div className="ai-token-peak"><span>{t("Peak daily tokens")}</span><strong>{formatNumber(data?.usage?.peakDailyTokens)}</strong></div>
            {daily?.length ? <>
              <div className="ai-token-chart" aria-label={t("Recent daily token usage")}>{daily.map(day => <button key={day.date} type="button" aria-label={`${day.date}: ${formatNumber(day.tokens)} tokens`} onClick={event => { dayButton.current = event.currentTarget; setPurposeEntry(null); setDetailDate(day.date); }}>
                <span className="ai-token-tooltip" role="tooltip"><span>{day.date}</span><strong>{formatNumber(day.tokens)} tokens</strong></span><i style={{ height: `${day.tokens / peak * 100}%` }} />
              </button>)}</div>
              <div className="ai-chart-dates"><span>{daily[0].date}</span><span>{daily[daily.length - 1].date}</span></div>
            </> : <p className="ai-unavailable">{loading ? t("Loading usage…") : t("Daily token history is not available.")}</p>}
          </section>
        </div>
        <section className="ai-card ai-api-card">
          <div className="ai-card-heading"><span><KeyRound size={17} />{t("API quota")}</span>{data?.links.limits ? <a href={data.links.limits} target="_blank" rel="noreferrer">{t("{provider} limits", { provider: data.name })}<ArrowUpRight size={14} /></a> : null}</div>
          <p className="ai-card-caption">{t("API rate limits are separate from subscription limits.")}</p>
          {data?.api.status === "available" ? data.api.models.length ? <div className="ai-table-scroll"><table>
            <thead><tr><th>{t("Model")}</th><th>{t("Requests / min")}</th><th>{t("Tokens / min")}</th><th>{t("Requests / day")}</th></tr></thead>
            <tbody>{data.api.models.map((model, index) => <tr key={`${model.model}:${index}`}><td>{model.model}</td><td>{formatNumber(model.rpm)}</td><td>{formatNumber(model.tpm)}</td><td>{formatNumber(model.rpd)}</td></tr>)}</tbody>
          </table></div> : <p className="ai-unavailable">{t("No model quotas were returned for this API project.")}</p>
            : <div className="ai-api-empty"><KeyRound size={24} /><div><b>{loading ? t("Loading usage…") : data?.api.status === "not_configured" ? t("API quota is not connected") : t("API quota is temporarily unavailable")}</b><p>{t("Your administrator can connect API project quotas. You can also check the provider website.")}</p></div></div>}
          <div className="ai-api-links">{data?.links.usage ? <a href={data.links.usage} target="_blank" rel="noreferrer">{t("API usage & billing")}<ArrowUpRight size={13} /></a> : null}<span>{t("Unavailable values appear as —.")}</span></div>
        </section>
        </div>
      </div>
      <footer className="ai-footer"><span>{t("AI CENTER")} / {t("RESOURCE TELEMETRY")}</span><span>{snapshot ? t("Updated {time}", { time: new Date(snapshot.fetchedAt).toLocaleTimeString() }) : t("Waiting for usage data")}</span><span>{t("ESC TO RETURN")}</span></footer>
    </div>
  </dialog>, document.body);
}
