"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowUpRight, Check, Monitor, Plus, Settings2, Trash2, X } from "lucide-react";
import { useUiText } from "@/lib/i18n/ui-language";
import type { MonitorLink } from "@/lib/monitoring/types";
import type { FirefightHandler } from "@/lib/monitoring/firefighter";
import { openStrategyMonitor, strategyMonitorUrl } from "./strategyMonitor";
import { MonitorIllustration } from "./MonitorIllustration";
import type { ServerFleetState } from "./useServerSnapshot";
import { ServerDashboard } from "./ServerDashboard";
import { BackgroundProcessDashboard } from "./BackgroundProcessDashboard";
import { ParticipationDashboard } from "@/features/participation/ParticipationDashboard";
import { CapacityDashboard } from "@/features/rate-limit-capacity/CapacityDashboard";
import { FillProbabilityDashboard } from "@/features/fill-probability/FillProbabilityDashboard";
import { MakerMarkoutDashboard } from "@/features/maker-markout/MakerMarkoutDashboard";
import { DagResourcesDashboard } from "@/features/dag-resources/DagResourcesDashboard";
import "./monitor-dashboard.css";

type MonitorEmbeddedView = "participation" | "capacity" | "fill-probability" | "maker-markout" | "dag-resources";
type MonitorConsoleView = "hub" | "configure" | MonitorEmbeddedView;

const embedsParticipation = (link: MonitorLink) => link.url === "/market-participation/";
const embedsCapacity = (link: MonitorLink) => link.url === "/rate-limit-capacity/";
const embedsFillProbability = (link: MonitorLink) => link.url === "/fill-probability/";
const embedsMarkout = (link: MonitorLink) => link.url === "/maker-markout/";
const embedsDagResources = (link: MonitorLink) => link.url === "/dag-resources/";

function embeddedMonitorView(link: MonitorLink): MonitorEmbeddedView | null {
  if (embedsDagResources(link)) return "dag-resources";
  if (embedsMarkout(link)) return "maker-markout";
  if (embedsFillProbability(link)) return "fill-probability";
  if (embedsCapacity(link)) return "capacity";
  if (embedsParticipation(link)) return "participation";
  return null;
}

const embedsMonitor = (link: MonitorLink) => embeddedMonitorView(link) !== null;

function renderEmbeddedDashboard(view: MonitorEmbeddedView) {
  if (view === "participation") return <ParticipationDashboard />;
  if (view === "capacity") return <CapacityDashboard />;
  if (view === "fill-probability") return <FillProbabilityDashboard />;
  if (view === "maker-markout") return <MakerMarkoutDashboard />;
  return <DagResourcesDashboard />;
}

function useMonitorConsole({ active, openBacktestInNewTab }: { active: boolean; openBacktestInNewTab: boolean }) {
  const t = useUiText();
  const [view, setView] = useState<MonitorConsoleView>("hub");
  const [embedded, setEmbedded] = useState<MonitorLink | null>(null);
  const [links, setLinks] = useState<MonitorLink[]>(() => {
    const url = strategyMonitorUrl();
    return url ? [{ id: "grafana", label: "Grafana", url, visual: "chart" }] : [];
  });
  const [draft, setDraft] = useState<MonitorLink[]>([]), [error, setError] = useState("");
  const [loading, setLoading] = useState(false), [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setLoading(true);
    fetch("/api/monitoring", { cache: "no-store", signal: controller.signal }).then(async response => {
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Could not load monitor links.");
      if (!controller.signal.aborted) { setLinks(body.links); setError(""); }
    }).catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load monitor links."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [active]);

  const configure = () => { setDraft(links.map(link => ({ ...link }))); setError(""); setView("configure"); };
  const launch = (link: MonitorLink) => {
    if (link.url === "/mm-backtest/" && !openBacktestInNewTab) { window.location.assign(link.url); return; }
    const embeddedView = embeddedMonitorView(link);
    if (embeddedView) { setEmbedded(link); setView(embeddedView); setError(""); return; }
    setError(openStrategyMonitor(link.url, Date.now(), link.id) ? "" : "Allow pop-ups for this site, then try again.");
  };
  const save = async () => {
    setSaving(true); setError("");
    try {
      const response = await fetch("/api/monitoring", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ links: draft }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Could not save monitor links.");
      setLinks(body.links); setView("hub");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save monitor links."); }
    finally { setSaving(false); }
  };
  const edit = (index: number, patch: Partial<MonitorLink>) => setDraft(current => current.map((link, i) => i === index ? { ...link, ...patch } : link));
  const remove = (id: string) => setDraft(current => current.filter(item => item.id !== id));
  const addDraft = () => setDraft(current => [...current, { id: crypto.randomUUID(), label: "", url: "", visual: "chart" }]);
  const back = () => { setEmbedded(null); setView("hub"); setError(""); };

  const monitors: MonitorLink[] = [...links];
  if (process.env.NEXT_PUBLIC_CLAW3D_WEB_ACCESS === "1" && !links.some(link => link.url === "/mm-backtest/")) {
    monitors.push({ id: "builtin:mm-backtest", label: t("Interactive backtest"), url: "/mm-backtest/", visual: "chart" });
  }
  if (!links.some(embedsCapacity)) monitors.push({ id: "builtin:capacity", label: t("Order capacity"), url: "/rate-limit-capacity/", visual: "chart" });
  if (!links.some(embedsFillProbability)) monitors.push({ id: "builtin:fill-probability", label: t("Fill probability"), url: "/fill-probability/", visual: "chart" });
  if (!links.some(embedsMarkout)) monitors.push({ id: "builtin:maker-markout", label: t("Maker markout"), url: "/maker-markout/", visual: "chart" });
  if (!links.some(embedsDagResources)) monitors.push({ id: "builtin:dag-resources", label: t("DAG resource monitor"), url: "/dag-resources/", visual: "chart" });

  const embeddedMonitors = monitors.filter(embedsMonitor);
  return { t, view, embedded, monitors, embeddedMonitors, draft, error, loading, saving, configure, launch, save, edit, remove, addDraft, back };
}

export function MonitorDashboard({ open, onClose }: { open: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { t, view, embedded, monitors, draft, error, loading, saving, configure, launch, save, edit, remove, addDraft, back } = useMonitorConsole({ active: open, openBacktestInNewTab: false });
  useEffect(() => {
    const node = dialog.current;
    if (open && !node?.open) node?.showModal();
    if (!open && node?.open) node.close();
  }, [open]);
  const close = () => { back(); onClose(); };
  if (typeof document === "undefined") return null;
  const isEmbeddedView = view !== "hub" && view !== "configure";
  return createPortal(<dialog ref={dialog} className="monitor-dialog" aria-label={t("Monitor room")} onCancel={event => { event.preventDefault(); close(); }}>
    <div className="monitor-frame" data-view={view}>
      <header className="monitor-header">
        <button className="monitor-icon-button" type="button" aria-label={view === "hub" ? t("Back to ship") : t("Back to monitors")} onClick={() => { if (view === "hub") close(); else back(); }}><ArrowLeft size={18} /></button>
        <div className="monitor-title"><span><Monitor size={14} />{t("MONITOR ROOM")}</span><h1>{isEmbeddedView ? embedded?.label : view === "configure" ? t("Configure monitors") : t("Operations console")}</h1></div>
        <span className="monitor-header-detail">{t("SHIP SYSTEMS")}</span>
        {view === "hub" ? <button className="monitor-action" type="button" onClick={configure} disabled={loading}><Settings2 size={15} /><span>{t("Configure")}</span></button> : null}
        <button className="monitor-icon-button" type="button" onClick={close} aria-label={t("Close monitoring dashboard")}><X size={19} /></button>
      </header>
      <div className="monitor-content">
        {error ? <p role="alert" className="monitor-error">{t(error)}</p> : null}
        {view === "hub" ? <>
          <div className="monitor-intro"><div><h2>{t("Choose a monitor")}</h2><p>{t("Open a dashboard from the ship’s control screen.")}</p></div><small>{t("Illustrated shortcuts")}</small></div>
          <div className="monitor-tiles">
            {monitors.map(link => <button key={link.id} type="button" className="monitor-tile" onClick={() => launch(link)} aria-label={t("Open monitor: {name}", { name: link.label })}>
              <div className="monitor-tile-graphic" data-visual={link.visual}><div className="monitor-window-bar"><i /><i /><i /><span>{link.id === "grafana" ? t("Strategy performance") : t("Dashboard")}</span><small>{t("Illustration")}</small></div><MonitorIllustration visual={link.visual} /></div>
              <div className="monitor-tile-caption"><div><h3>{link.label}</h3><p>{t(link.url === "/mm-backtest/" ? "Opens in this tab" : embedsMonitor(link) ? "Opens inside this console" : "Opens in a reusable browser tab")}</p></div>{embedsMonitor(link) ? <Monitor size={21} /> : <ArrowUpRight size={21} />}</div>
            </button>)}
            <button className="monitor-add-tile" type="button" onClick={configure} disabled={loading}><Plus size={22} /><span>{t("Add a monitor")}</span><small>{t("Connect another dashboard")}</small></button>
          </div>
          <p className="monitor-footnote">{t("The illustrations are shortcuts. Live data appears in the dashboards you open.")}</p>
        </> : null}
        {open && isEmbeddedView ? renderEmbeddedDashboard(view) : null}
        {view === "configure" ? <form className="monitor-config" onSubmit={event => { event.preventDefault(); void save(); }}>
          <div className="monitor-intro"><div><h2>{t("Your dashboard shortcuts")}</h2><p>{t("Names, links, and illustrations are shared across your devices.")}</p></div></div>
          {draft.map((link, index) => <fieldset className="monitor-config-link" key={link.id} disabled={saving}>
            <label>{t("Monitor name")}<input required maxLength={60} value={link.label} onChange={event => edit(index, { label: event.target.value })} /></label>
            <label className="monitor-config-url">{t("Dashboard URL")}<input required type="text" inputMode="url" maxLength={4096} value={link.url} placeholder="https://… or /dashboard/" onChange={event => edit(index, { url: event.target.value })} /></label>
            <label>{t("Illustration")}<select value={link.visual} onChange={event => edit(index, { visual: event.target.value as MonitorLink["visual"] })}><option value="chart">{t("Time series")}</option><option value="servers">{t("Server racks")}</option><option value="globe">{t("Network globe")}</option></select></label>
            <button type="button" className="monitor-icon-button" aria-label={t("Remove monitor: {name}", { name: link.label })} onClick={() => remove(link.id)}><Trash2 size={16} /></button>
          </fieldset>)}
          <div className="monitor-config-footer"><button className="monitor-action" type="button" disabled={draft.length >= 8 || saving} onClick={addDraft}><Plus size={15} />{t("Add a monitor")}</button><button type="submit" className="monitor-primary" disabled={saving}><Check size={16} />{saving ? t("Saving…") : t("Save monitors")}</button></div>
        </form> : null}
      </div>
      <footer className="monitor-frame-footer"><span>{t("MONITOR ROOM")}</span><span>{view === "capacity" || view === "fill-probability" || view === "maker-markout" || view === "dag-resources" ? t("Dashboard") : t("DASHBOARD LAUNCHER")}</span><span>{t("ESC TO RETURN")}</span></footer>
    </div>
  </dialog>, document.body);
}

export function WorkspaceMonitorPanel() {
  const { t, view, embedded, monitors, embeddedMonitors, draft, error, loading, saving, configure, launch, save, edit, remove, addDraft, back } = useMonitorConsole({ active: true, openBacktestInNewTab: true });
  const isEmbeddedView = view !== "hub" && view !== "configure";
  return <div className="monitor-sidebar flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-view={view}>
    <div className="monitor-sidebar-toolbar">
      {view === "hub" ? <>
        <span className="monitor-sidebar-heading"><Monitor size={14} aria-hidden="true" /><span>{t("Central Monitor")}</span></span>
        <button className="monitor-sidebar-btn" type="button" onClick={configure} disabled={loading}><Settings2 size={14} aria-hidden="true" /><span>{t("Configure")}</span></button>
      </> : isEmbeddedView ? <>
        <button className="monitor-sidebar-icon-btn" type="button" aria-label={t("Back to monitors")} title={t("Back to monitors")} onClick={back}><ArrowLeft size={15} aria-hidden="true" /></button>
        <select className="monitor-sidebar-select" aria-label={t("Switch monitor")} value={embedded?.id || ""} onChange={event => {
          const next = embeddedMonitors.find(item => item.id === event.target.value);
          if (next) launch(next);
        }}>
          {embeddedMonitors.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </> : <>
        <button className="monitor-sidebar-icon-btn" type="button" aria-label={t("Back to monitors")} title={t("Back to monitors")} onClick={back}><ArrowLeft size={15} aria-hidden="true" /></button>
        <span className="monitor-sidebar-heading"><span>{t("Configure monitors")}</span></span>
      </>}
    </div>
    <div className="monitor-sidebar-body min-h-0 flex-1 overflow-auto">
      {error ? <p role="alert" className="monitor-error">{t(error)}</p> : null}
      {view === "hub" ? <div className="monitor-sidebar-list">
        {monitors.map(link => <button key={link.id} type="button" className="monitor-sidebar-card" onClick={() => launch(link)} aria-label={t("Open monitor: {name}", { name: link.label })}>
          <div className="monitor-sidebar-card-text">
            <h3>{link.label}</h3>
            <p>{t(embedsMonitor(link) ? "Opens in sidebar" : "Opens in a reusable browser tab")}</p>
          </div>
          {embedsMonitor(link) ? <Monitor size={17} className="shrink-0" aria-hidden="true" /> : <ArrowUpRight size={17} className="shrink-0" aria-hidden="true" />}
        </button>)}
        <button className="monitor-sidebar-add" type="button" onClick={configure} disabled={loading}><Plus size={16} aria-hidden="true" /><span>{t("Add a monitor")}</span></button>
      </div> : null}
      {isEmbeddedView ? renderEmbeddedDashboard(view) : null}
      {view === "configure" ? <form className="monitor-sidebar-config" onSubmit={event => { event.preventDefault(); void save(); }}>
        {draft.map((link, index) => <fieldset className="monitor-sidebar-config-card" key={link.id} disabled={saving}>
          <label>{t("Monitor name")}<input required maxLength={60} value={link.label} onChange={event => edit(index, { label: event.target.value })} /></label>
          <label>{t("Dashboard URL")}<input required type="text" inputMode="url" maxLength={4096} value={link.url} placeholder="https://… or /dashboard/" onChange={event => edit(index, { url: event.target.value })} /></label>
          <div className="monitor-sidebar-config-row">
            <label>{t("Illustration")}<select value={link.visual} onChange={event => edit(index, { visual: event.target.value as MonitorLink["visual"] })}><option value="chart">{t("Time series")}</option><option value="servers">{t("Server racks")}</option><option value="globe">{t("Network globe")}</option></select></label>
            <button type="button" className="monitor-sidebar-icon-btn" aria-label={t("Remove monitor: {name}", { name: link.label })} onClick={() => remove(link.id)}><Trash2 size={15} aria-hidden="true" /></button>
          </div>
        </fieldset>)}
        <div className="monitor-sidebar-config-footer">
          <button className="monitor-sidebar-btn" type="button" disabled={draft.length >= 8 || saving} onClick={addDraft}><Plus size={14} aria-hidden="true" /><span>{t("Add a monitor")}</span></button>
          <button type="submit" className="monitor-primary monitor-sidebar-save" disabled={saving}><Check size={15} aria-hidden="true" /><span>{saving ? t("Saving…") : t("Save monitors")}</span></button>
        </div>
      </form> : null}
    </div>
  </div>;
}


export function ServerRoomDashboard({ open, onClose, onFirefight, fleet, initialView = "servers" }: { open: boolean; onClose: () => void; onFirefight?: FirefightHandler; fleet?: ServerFleetState; initialView?: "servers" | "local" }) {
  const t = useUiText(), dialog = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState(initialView);
  useEffect(() => {
    const node = dialog.current;
    if (open && !node?.open) node?.showModal();
    if (!open && node?.open) node.close();
  }, [open]);
  if (typeof document === "undefined") return null;
  return createPortal(<dialog ref={dialog} className="monitor-dialog" aria-label={t("Server room")} onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="monitor-frame" data-view="servers">
      <header className="monitor-header">
        <button className="monitor-icon-button" type="button" aria-label={t("Back to ship")} onClick={onClose}><ArrowLeft size={18} /></button>
        <div className="monitor-title"><span><Monitor size={14} />{t("Server room")}</span><h1>{t(view === "local" ? "Local background tasks" : "Fleet status")}</h1></div>
        <span className="monitor-header-detail">{t("SHIP SYSTEMS")}</span>
        <button className="monitor-icon-button" type="button" onClick={onClose} aria-label={t("Close monitoring dashboard")}><X size={19} /></button>
      </header>
      <nav className="monitor-server-tabs" aria-label={t("Server room views")}><button type="button" aria-pressed={view === "servers"} onClick={() => setView("servers")}>{t("Machine status")}</button><button type="button" aria-pressed={view === "local"} onClick={() => setView("local")}>{t("Local machine")} · {t("Background tasks")}</button></nav>
      <div className="monitor-content">{view === "local" ? <BackgroundProcessDashboard active={open} /> : <ServerDashboard active={open} fleet={fleet} onBackgroundProcesses={() => setView("local")} onFirefight={onFirefight ? async (alert, id) => { await onFirefight(alert, id); onClose(); } : undefined} />}</div>
      <footer className="monitor-frame-footer"><span>{t("Server room")}</span><span>{t(view === "local" ? "Local background tasks" : "HOST RESOURCE OVERVIEW")}</span><span>{t("ESC TO RETURN")}</span></footer>
    </div>
  </dialog>, document.body);
}
