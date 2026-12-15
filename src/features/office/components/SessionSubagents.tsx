"use client";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { X, Users, Bot, RefreshCw } from "lucide-react";
import type { LiveSessionItem, SessionClient } from "./SessionControls";
import { SessionMarkdown } from "./SessionMarkdown";
import { useUiText } from "@/lib/i18n/ui-language";

export type Collaboration = { parentThreadId: string; itemId: string; tool: string; source?: "activity"; activityKind?: "started" | "interacted" | "interrupted" | "completed"; callStatus?: string; prompt: string; agents: { threadId: string; status: string }[]; truncated?: boolean };
type Target = { parentThreadId: string; turnId?: string; itemId?: string; proof?: "native-parent"; childThreadId: string; title: string; sourceLabel?: string };
type Observation = { parentThreadId: string; childThreadId: string; status: string; observedAt: number };
type Member = Observation & { title?: string; historyAvailable?: boolean };
type Activity = { id: string; title?: string; phase: "requested" | "callFinished" | "callFailed" };
const activityLabels: Record<Activity["phase"], string> = {
  requested: "Delegation observed", callFinished: "Delegation call finished", callFailed: "Delegation call failed",
};
function recentActivities(activities: Map<string, Activity>) {
  return new Map([...activities].slice(-20));
}
type Page = Observation & { threadId: string; readOnly: boolean; messages: LiveSessionItem[]; nextCursor: string | null };
const Context = createContext<{ open: (target: Target) => void; observations: Map<string, Observation>; members: Map<string, Member>; activities: Map<string, Activity> } | null>(null);
const key = (parent: string, child: string) => `${parent}:${child}`;
const displayLabel = (value: string) => {
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (/^(?:\/|[A-Za-z]:[\\/])/.test(text)) {
    const leaf = text.split(/[\\/]/).filter(Boolean).at(-1) || "";
    // A readable path-derived label, not an invented native nickname.
    return leaf.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, c => c.toUpperCase()).slice(0, 80);
  }
  return text.replace(/(?:\/|[A-Za-z]:[\\/])[^\s]+/g, "…").replace(/\s+/g, " ").slice(0, 120);
};
const labels: Record<string, string> = { pendingInit: "Starting", running: "Running", completed: "Completed", errored: "Failed", interrupted: "Interrupted", shutdown: "Closed", notFound: "Unavailable", unknown: "Unknown", idle: "Idle", notLoaded: "Not loaded" };

export function SessionSubagents({ client, threadId, children, enabled = true }: { client: SessionClient; threadId: string; children?: ReactNode; enabled?: boolean }) {
  const t = useUiText();
  const sequence = useRef(0);
  const observationRevisions = useRef(new Map<string, number>()), connectionRevision = useRef(0), closeButton = useRef<HTMLButtonElement>(null);
  const [target, setTarget] = useState<Target | null>(null), [observations, setObservations] = useState(new Map<string, Observation>());
  const [members, setMembers] = useState(new Map<string, Member>());
  const [activities, setActivities] = useState(new Map<string, Activity>());
  const [listError, setListError] = useState("");
  const [page, setPage] = useState<Page | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false), [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false, request = 0, statusSeen = false;
    let activityUpdates = new Map<string, Activity>();
    const invalidate = () => { connectionRevision.current++; request++; setMembers(new Map()); };
    const load = () => {
      invalidate(); setListError("");
      const selected = request, before = new Map(observationRevisions.current);
      const updates = activityUpdates = new Map();
      void client.call("session.subagent.list", { threadId }).then(value => {
        const result = value as { threadId: string; agents: Member[]; activities?: Activity[] };
        if (cancelled || selected !== request) return;
        if (result.threadId !== threadId || !Array.isArray(result.agents)) throw new Error("Subagent source changed");
        const currentActivities = new Map((result.activities || []).map(activity => [activity.id, activity]));
        for (const [id, activity] of updates) currentActivities.set(id, activity);
        setActivities(recentActivities(currentActivities));
        setMembers(previous => {
          const next = new Map(result.agents.map(row => [key(row.parentThreadId, row.childThreadId), row]));
          for (const [id, row] of previous) if ((observationRevisions.current.get(id) || 0) !== (before.get(id) || 0)) next.set(id, row);
          return next;
        });
      }).catch(cause => { if (!cancelled && selected === request) setListError(cause instanceof Error ? cause.message : "Could not load subagents"); });
    };
    const off = client.onEvent?.(event => {
      const p = event.payload as Member & { threadId: string; historicalCall?: boolean; reloadChildren?: boolean; activity?: Activity };
      if (p?.threadId !== threadId) return;
      if (event.event === "session.historyReset") { setTarget(null); setObservations(new Map()); setActivities(new Map()); load(); return; }
      if (event.event === "session.subagent.activity" && p.activity?.id && activityLabels[p.activity.phase]) {
        const activity = p.activity;
        activityUpdates.set(activity.id, activity);
        if (activityUpdates.size > 20) activityUpdates.delete(activityUpdates.keys().next().value!);
        setActivities(previous => recentActivities(new Map(previous).set(activity.id, activity)));
        if (p.reloadChildren) load();
        return;
      }
      if (event.event !== "session.subagent.status" || p.historicalCall || !p.parentThreadId || !p.childThreadId || !labels[p.status]) return;
      const id = key(p.parentThreadId, p.childThreadId), revisions = observationRevisions.current;
      revisions.set(id, (revisions.get(id) || 0) + 1);
      if (revisions.size > 1024) revisions.delete(revisions.keys().next().value!);
      setObservations(previous => new Map(previous).set(id, p));
      setMembers(previous => new Map(previous).set(id, { ...p, title: p.title || previous.get(id)?.title }));
    });
    const status = client.onStatus?.(value => { statusSeen = true; if (value === "connected") load(); else invalidate(); });
    const gap = client.onGap?.(load);
    if (!statusSeen) load();
    return () => { cancelled = true; request++; off?.(); status?.(); gap?.(); };
  }, [client, threadId, enabled]);
  useEffect(() => {
    if (!target) return;
    sequence.current++;
    const selectedKey = key(target.parentThreadId, target.childThreadId);
    const observedBeforeRead = observationRevisions.current.get(selectedKey) || 0, connectedBeforeRead = connectionRevision.current;
    let cancelled = false;
    void client.call("session.subagent.history", { threadId, ...target }).then(value => {
      const result = value as Page;
      if (result.threadId !== threadId || result.parentThreadId !== target.parentThreadId || result.childThreadId !== target.childThreadId || !result.readOnly) throw new Error("Subagent source changed");
      if (!cancelled) { setPage(result); if ((observationRevisions.current.get(selectedKey) || 0) === observedBeforeRead && connectionRevision.current === connectedBeforeRead) setObservations(previous => new Map(previous).set(selectedKey, result)); }
    }).catch(cause => { if (!cancelled) setError(cause instanceof Error ? cause.message : "Could not load subagent history"); }).finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, [client, threadId, target, revision]);
  useEffect(() => {
    if (!target) return;
    const previous = document.activeElement;
    closeButton.current?.focus();
    const close = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); sequence.current++; setTarget(null); } };
    window.addEventListener("keydown", close); return () => { window.removeEventListener("keydown", close); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, [target]);
  const more = async () => {
    if (!target || !page?.nextCursor || busy) return;
    const selected = target, request = sequence.current; setBusy(true); setError("");
    try {
      const result = await client.call("session.subagent.history", { threadId, ...selected, cursor: page.nextCursor }) as Page;
      if (result.threadId !== threadId || result.parentThreadId !== selected.parentThreadId || result.childThreadId !== selected.childThreadId || !result.readOnly) throw new Error("Subagent source changed");
      if (sequence.current === request) setPage(previous => previous?.childThreadId === selected.childThreadId && previous.parentThreadId === selected.parentThreadId ? { ...result, messages: [...new Map([...result.messages, ...previous.messages].map(m => [m.id, m])).values()] } : previous);
    } catch (cause) { if (sequence.current === request) setError(cause instanceof Error ? cause.message : "Could not load subagent history"); }
    finally { if (sequence.current === request) setBusy(false); }
  };
  const context = useMemo(() => ({ open: (selected: Target) => { sequence.current++; setBusy(true); setPage(null); setError(""); setTarget(selected); }, observations, members, activities }), [observations, members, activities]);
  return <Context.Provider value={context}><div className="relative flex min-h-0 min-w-0 flex-1">{children}{target ? <aside role="dialog" aria-modal="false" aria-label={t("Subagent details")} className="absolute inset-y-0 right-0 z-50 flex w-full min-w-0 flex-col border-l border-white/15 bg-[#111b27] text-slate-100 shadow-2xl sm:static sm:w-[min(40vw,32rem)] sm:shrink-0">
    <header className="flex items-start gap-2 border-b border-white/10 p-3"><div className="min-w-0 flex-1"><strong className="block break-words text-sm">{target.title || t("Subagent")}</strong><p className="text-xs text-slate-400">{t("Read only")} · {t("Last known status")}: {t(labels[observations.get(key(target.parentThreadId, target.childThreadId))?.status || "unknown"] || "Unknown")}</p></div>
      <button type="button" aria-label={t("Refresh subagent details")} disabled={busy} onClick={() => { sequence.current++; setBusy(true); setPage(null); setError(""); setRevision(n => n + 1); }} className="min-h-11 min-w-11 rounded hover:bg-white/10 disabled:opacity-40"><RefreshCw size={16} className="mx-auto" /></button>
      <button ref={closeButton} type="button" aria-label={t("Close subagent details")} onClick={() => { sequence.current++; setTarget(null); }} className="min-h-11 min-w-11 rounded hover:bg-white/10"><X size={18} className="mx-auto" /></button></header>
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden p-3 [overflow-wrap:anywhere]">
      <details className="rounded border border-white/10 p-2 text-xs text-slate-400"><summary className="cursor-pointer">{t("Source identity")}</summary>{target.sourceLabel ? <p className="mt-2 whitespace-pre-wrap break-all">{target.sourceLabel}</p> : null}<p className="mt-1 break-all">{t("Native thread ID")}: {target.childThreadId}</p></details>
      {busy ? <p role="status" className="text-xs text-slate-400">{t("Loading subagent history…")}</p> : null}
      {listError ? <p role="status" className="text-xs text-amber-200">{t("Could not load subagents")} · {listError}</p> : null}
      {error ? <p role="alert" className="text-xs text-amber-200">{t("Could not load subagent history")} · {error}</p> : null}
      {page?.nextCursor ? <button type="button" disabled={busy} className="min-h-10 text-xs text-cyan-200" onClick={() => void more()}>{t("Load earlier messages")}</button> : null}
      {page && !page.messages.length ? <p className="text-xs text-slate-400">{t("No public messages on this page")}</p> : null}
      {page?.messages.map(message => <div key={message.id} className="min-w-0 rounded border border-white/10 p-2 text-xs"><p className="mb-1 text-[10px] text-slate-400">{t(message.role === "user" ? "Task" : message.role === "tool" ? "Tool" : ["commentary", "partial_answer"].includes(message.phase || "") ? "Progress" : "Result")}</p>{message.role === "tool" ? <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all">{message.content || t(message.workSummary?.key || "Tool")}</pre> : <SessionMarkdown content={message.content} />}{message.truncated ? <p className="text-amber-200">{t("Message shortened for this view")}</p> : null}</div>)}
    </div>
  </aside> : null}</div></Context.Provider>;
}

export function SubagentMenu() {
  const t = useUiText(), context = useContext(Context);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null), menu = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const rows = [...(context?.members.values() || [])].filter(row => row.historyAvailable || ["running", "pendingInit"].includes(row.status));
  const activities = [...(context?.activities.values() || [])];
  const label = t(activities.length ? "Subagent activity" : rows.some(row => row.historyAvailable) ? "Subagent history" : "Active subagents");
  const visible = rows.length > 0 || activities.length > 0;
  const close = () => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };
  useLayoutEffect(() => {
    if (!open || !visible) return;
    const position = () => {
      const panel = menu.current; if (!panel) return;
      panel.style.translate = "0px";
      const bounds = panel.getBoundingClientRect();
      panel.style.translate = `${Math.max(8 - bounds.left, Math.min(0, window.innerWidth - 8 - bounds.right))}px`;
    };
    position(); window.addEventListener("resize", position);
    root.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => { document.removeEventListener("pointerdown", outside); window.removeEventListener("resize", position); };
  }, [open, visible]);
  if (!visible && open) setOpen(false);
  if (!visible) return null;
  return <div ref={root} className="session-actions relative" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false); }} onKeyDown={event => {
    if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    if (!open) { setOpen(true); return; }
    const items = Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') || []);
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }}>
    <button ref={trigger} type="button" className="session-action-back session-subagent-toggle" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <Users size={15} aria-hidden="true" /><span>{activities.length ? label : t("Subagents · {count}", { count: rows.length })}</span>
    </button>
    {open ? <div ref={menu} role="menu" aria-label={label} className="session-actions-popover session-actions-list max-h-80 overflow-y-auto">
      {rows.map((row, index) => <button key={key(row.parentThreadId, row.childThreadId)} type="button" role="menuitem" className="session-action" onClick={() => {
        close(); context?.open({ parentThreadId: row.parentThreadId, childThreadId: row.childThreadId, proof: "native-parent", title: displayLabel(row.title || "") || `${t("Subagent")} ${index + 1}` });
      }}><Bot size={15} aria-hidden="true" /><span className="session-action-label">{displayLabel(row.title || "") || `${t("Subagent")} ${index + 1}`}</span><span className="text-[10px] text-blue-200">{t(labels[row.status])}</span></button>)}
      {activities.map(activity => <button key={activity.id} type="button" role="menuitem" disabled className="session-action session-action--delegation">
        <Bot size={15} aria-hidden="true" /><span className="session-action-label">
          {displayLabel(activity.title || "") || t("Subagent delegation")}
          <span className="block text-[10px] text-slate-400">{t(activityLabels[activity.phase])}</span>
        </span><span className="text-[10px] text-slate-400">{t("Details unavailable")}</span>
      </button>)}
    </div> : null}
  </div>;
}
