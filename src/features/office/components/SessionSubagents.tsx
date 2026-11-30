"use client";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { X, Users, Bot, RefreshCw } from "lucide-react";
import type { LiveSessionItem, SessionClient } from "./SessionControls";
import { SessionMarkdown } from "./SessionMarkdown";
import { useUiText } from "@/lib/i18n/ui-language";

export type Collaboration = { parentThreadId: string; itemId: string; tool: string; source?: "activity"; activityKind?: "started" | "interacted" | "interrupted" | "completed"; callStatus?: string; prompt: string; agents: { threadId: string; status: string }[]; truncated?: boolean };
type Target = { parentThreadId: string; turnId: string; itemId: string; childThreadId: string; title: string; sourceLabel?: string };
type Observation = { parentThreadId: string; childThreadId: string; status: string; observedAt: number };
type Page = Observation & { threadId: string; readOnly: boolean; messages: LiveSessionItem[]; nextCursor: string | null };
const Context = createContext<{ open: (target: Target) => void; observations: Map<string, Observation> } | null>(null);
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
const labels: Record<string, string> = { pendingInit: "Starting", running: "Running", completed: "Completed", errored: "Failed", interrupted: "Interrupted", shutdown: "Closed", notFound: "Unavailable", unknown: "Unknown" };

export function SessionSubagents({ client, threadId, children }: { client: SessionClient; threadId: string; children?: ReactNode }) {
  const t = useUiText();
  const sequence = useRef(0);
  const observationRevisions = useRef(new Map<string, number>()), connectionRevision = useRef(0), closeButton = useRef<HTMLButtonElement>(null);
  const [target, setTarget] = useState<Target | null>(null), [observations, setObservations] = useState(new Map<string, Observation>());
  const [page, setPage] = useState<Page | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false), [revision, setRevision] = useState(0);
  useEffect(() => {
    // A gap invalidates in-flight freshness, not the last useful observation.
    const stale = () => { connectionRevision.current++; };
    const off = client.onEvent?.(event => {
      if (event.event !== "session.subagent.status") return;
      const p = event.payload as Observation & { threadId: string };
      if (p?.threadId !== threadId || !p.parentThreadId || !p.childThreadId || !labels[p.status]) return;
      const id = key(p.parentThreadId, p.childThreadId), revisions = observationRevisions.current;
      revisions.set(id, (revisions.get(id) || 0) + 1);
      if (revisions.size > 1024) revisions.delete(revisions.keys().next().value!);
      setObservations(previous => { const next = new Map(previous); next.set(key(p.parentThreadId, p.childThreadId), p); if (next.size > 1024) next.delete(next.keys().next().value!); return next; });
    });
    const status = client.onStatus?.(stale), gap = client.onGap?.(stale);
    return () => { off?.(); status?.(); gap?.(); };
  }, [client, threadId]);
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
  const context = useMemo(() => ({ open: (selected: Target) => { sequence.current++; setBusy(true); setPage(null); setError(""); setTarget(selected); }, observations }), [observations]);
  return <Context.Provider value={context}><div className="relative flex min-h-0 min-w-0 flex-1">{children}{target ? <aside role="dialog" aria-modal="false" aria-label={t("Subagent details")} className="absolute inset-y-0 right-0 z-50 flex w-full min-w-0 flex-col border-l border-white/15 bg-[#111b27] text-slate-100 shadow-2xl sm:static sm:w-[min(40vw,32rem)] sm:shrink-0">
    <header className="flex items-start gap-2 border-b border-white/10 p-3"><div className="min-w-0 flex-1"><strong className="block break-words text-sm">{target.title || t("Subagent")}</strong><p className="text-xs text-slate-400">{t("Read only")} · {t("Last known status")}: {t(labels[observations.get(key(target.parentThreadId, target.childThreadId))?.status || "unknown"] || "Unknown")}</p></div>
      <button type="button" aria-label={t("Refresh subagent details")} disabled={busy} onClick={() => { sequence.current++; setBusy(true); setPage(null); setError(""); setRevision(n => n + 1); }} className="min-h-11 min-w-11 rounded hover:bg-white/10 disabled:opacity-40"><RefreshCw size={16} className="mx-auto" /></button>
      <button ref={closeButton} type="button" aria-label={t("Close subagent details")} onClick={() => { sequence.current++; setTarget(null); }} className="min-h-11 min-w-11 rounded hover:bg-white/10"><X size={18} className="mx-auto" /></button></header>
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden p-3 [overflow-wrap:anywhere]">
      <details className="rounded border border-white/10 p-2 text-xs text-slate-400"><summary className="cursor-pointer">{t("Source identity")}</summary>{target.sourceLabel ? <p className="mt-2 whitespace-pre-wrap break-all">{target.sourceLabel}</p> : null}<p className="mt-1 break-all">{t("Native thread ID")}: {target.childThreadId}</p></details>
      {busy ? <p role="status" className="text-xs text-slate-400">{t("Loading subagent history…")}</p> : null}
      {error ? <p role="alert" className="text-xs text-amber-200">{t("Could not load subagent history")} · {error}</p> : null}
      {page?.nextCursor ? <button type="button" disabled={busy} className="min-h-10 text-xs text-cyan-200" onClick={() => void more()}>{t("Load earlier messages")}</button> : null}
      {page && !page.messages.length ? <p className="text-xs text-slate-400">{t("No public messages on this page")}</p> : null}
      {page?.messages.map(message => <div key={message.id} className="min-w-0 rounded border border-white/10 p-2 text-xs"><p className="mb-1 text-[10px] text-slate-400">{t(message.role === "user" ? "Task" : message.role === "tool" ? "Tool" : ["commentary", "partial_answer"].includes(message.phase || "") ? "Progress" : "Result")}</p>{message.role === "tool" ? <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all">{message.content || t(message.workSummary?.key || "Tool")}</pre> : <SessionMarkdown content={message.content} />}{message.truncated ? <p className="text-amber-200">{t("Message shortened for this view")}</p> : null}</div>)}
    </div>
  </aside> : null}</div></Context.Provider>;
}

export function SubagentCard({ items }: { items: LiveSessionItem[] }) {
  const t = useUiText(), context = useContext(Context);
  const calls = items.filter(item => item.collaboration);
  const agents = new Map<string, { target: Target; status: string }>();
  for (const item of calls) {
    const c = item.collaboration!;
    for (const agent of c.agents) {
      const id = key(c.parentThreadId, agent.threadId);
      if (!agents.has(id)) agents.set(id, { target: { parentThreadId: c.parentThreadId, turnId: item.turnId!, itemId: c.itemId, childThreadId: agent.threadId, title: displayLabel(c.prompt), sourceLabel: c.prompt }, status: agent.status });
    }
  }
  for (const item of calls) for (const agent of item.collaboration!.agents) {
    const id = key(item.collaboration!.parentThreadId, agent.threadId), row = agents.get(id);
    if (row && agent.status !== "unknown") row.status = agent.status;
  }
  for (const [id, row] of agents) row.status = context?.observations.get(id)?.status || row.status;
  if (!calls.length) return null;
  const rows = [...agents.values()];
  const names = rows.map(({ target }, i) => target.title || `${t("Subagent")} ${i + 1}`);
  const occurrences = new Map<string, number>();
  rows.forEach((row, i) => {
    const name = names[i], ordinal = (occurrences.get(name) || 0) + 1;
    occurrences.set(name, ordinal);
    row.target.title = names.filter(other => other === name).length > 1 ? `${name} · ${ordinal}` : name;
  });
  const count = (states: string[]) => rows.filter(row => states.includes(row.status)).length;
  const c = calls[0].collaboration!;
  const eventLabel = c.activityKind === "completed" || c.activityKind === "interrupted" ? "Subagent status update" : c.tool === "spawnAgent" ? "Subagent call" : "Subagent collaboration";
  const receipt = c.callStatus === "failed" ? "Call failed" : c.callStatus === "completed" ? "Call received" : c.callStatus === "inProgress" ? "Calling…" : "Receipt unknown";
  return <details open className="mt-2 min-w-0 rounded-lg border border-cyan-400/20 bg-cyan-400/[0.035] px-3 py-2" aria-label={t("Subagent collaboration")}>
    <summary className="cursor-pointer text-xs text-cyan-100"><span className="inline-flex items-center gap-2"><Users size={14} />{t(eventLabel)} · {t("Subagents · {count}", { count: rows.length })} · {c.source !== "activity" ? t(receipt) : null}</span><span className="mt-1 block text-[10px] text-slate-400">{t("{running} running · {completed} completed · {failed} failed", { running: count(["running", "pendingInit"]), completed: count(["completed"]), failed: count(["errored"]) })} · {t("Last known status")}</span></summary>
    <div className="mt-2 space-y-1">{rows.map(({ target, status }) => <button key={key(target.parentThreadId, target.childThreadId)} type="button" disabled={!context || !target.turnId} onClick={() => context?.open(target)} className="flex min-h-11 w-full min-w-0 items-start gap-2 rounded px-2 py-2 text-left hover:bg-white/5 disabled:opacity-50"><span aria-hidden="true" className="flex size-7 shrink-0 items-center justify-center rounded-md border border-cyan-300/15 bg-cyan-300/10 text-cyan-200"><Bot size={16} /></span><span className="min-w-0 flex-1 truncate pt-1 text-xs" title={target.title}>{target.title}</span><span className={`shrink-0 text-[10px] ${status === "errored" ? "text-rose-300" : "text-slate-400"}`}>{t(labels[status] || "Unknown")}</span></button>)}</div>
    {calls.some(item => item.collaboration?.truncated) ? <p className="mt-1 text-xs text-amber-200">{t("More subagents omitted from this page")}</p> : null}
    {calls.some(item => item.collaboration?.callStatus === "failed") ? <p className="mt-1 text-xs text-rose-300">{t("Call failed")}</p> : null}
    {!rows.length ? <p className="mt-2 text-xs text-slate-400">{t("No child identity available yet")}</p> : null}
  </details>;
}
