"use client";

import { useEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Check, ChevronDown, ClipboardList, List, ListTree, MessageSquare, Pause, Play, Plus, RefreshCw, Users, X } from "lucide-react";
import { deliveryLabel, handoffLabel } from "@/lib/office/receiptLabels";
import { ChatMarkdown } from "@/components/chat-markdown";
import { GatewayResponseError } from "@/lib/gateway/errors";
import type { GatewayClient } from "@/lib/gateway/GatewayClient";
import { departmentButtonLabel } from "@/lib/office/departments";
import { taskWatcherIds } from "@/features/office/operations/agentDirectory";
import { useUiText } from "@/lib/i18n/ui-language";
import { normalizeLiteralNewlines } from "@/lib/text/literal-newlines";
import "./task-board.css";

type Execution = { agentId: string; turnId: string; role: string };
type Phase = { execution?: Execution | null; pauseContext?: PauseContext; assigneeId?: string | null; assigneeName?: string | null; assigneeAvailable?: boolean; handlingAgentId?: string | null; reviewerId?: string | null; handoffId?: string | null; status?: "queued" | "running" | "paused" | "review" | "done"; id: string; title: string; notes?: string; elapsedMs: number; startedAt: number | null; completedAt: number | null };
type Delegation = { phaseId?: string; id: string; managerId: string; workerId: string; state: "working" | "review" | "accepted" | "recalled"; instructions: string; acceptanceCriteria: string; report?: string; review?: { accepted: boolean; notes: string }; delivery?: { state: string; error?: string } };
type PauseContext = { at: number; needsUserDecision: boolean | null; reason: string | null };
export type TaskLink = { id: string; code?: string; title: string; status: "queued" | "running" | "paused" | "done" };
export type OfficeTodo = { execution?: Execution | null; pauseContext?: PauseContext; executionMode?: "phases"; id: string; code?: string; revision: number; priority?: number | null; title: string; documentation?: string; departmentId: string | null; departmentName: string; ownerId?: string | null; watcherIds?: string[]; ownerName?: string | null; assigneeId: string | null; assigneeName: string | null; assigneeAvailable: boolean; handlingAgentId?: string | null; handlingAgentName?: string | null; handlingAgentAvailable?: boolean; reviewerId?: string | null; status: "queued" | "running" | "paused" | "done"; archived: boolean; completedAt?: number | null; phases: Phase[]; progress: number; delegations?: Delegation[]; events?: { at: number; message: string; actor: { name?: string } }[]; parentTaskId?: string | null; parentTask?: TaskLink | null; childTasks?: TaskLink[] };
type Snapshot = { todos: OfficeTodo[]; total: number; departments: { id: string | null; name: string; total: number; running: number; unassigned: number }[]; agents: { id: string; name: string; projectId: string | null }[]; serverTime: number };
type Draft = { removedPhaseIds?: string[]; executionMode?: "phases"; id?: string; revision?: number; priority: string; title: string; documentation: string; departmentId: string; ownerId: string; assigneeId: string; phases: { id?: string; title: string; notes: string; assigneeId?: string | null }[] };
const ALL = "__all__", OPEN = "__open__", UNASSIGNED = "__unassigned__";
const labels = { queued: "Queued", running: "Active", paused: "Paused", done: "Completed" };
export const taskDuration = (ms: number) => { const seconds = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(seconds / 3600).toString().padStart(2, "0")}:${Math.floor(seconds / 60) % 60 < 10 ? "0" : ""}${Math.floor(seconds / 60) % 60}:${(seconds % 60).toString().padStart(2, "0")}`; };
const phaseTime = (phase: Phase, now: number) => phase.elapsedMs + (phase.startedAt == null ? 0 : Math.max(0, now - phase.startedAt));
const totalTime = (todo: OfficeTodo, now: number) => todo.phases.reduce((sum, phase) => sum + phaseTime(phase, now), 0);
const openDelegation = (todo: OfficeTodo, phaseId?: string) => todo.delegations?.findLast(entry => entry.phaseId === phaseId && !["accepted", "recalled"].includes(entry.state));
const pendingReview = (todo: OfficeTodo) => !(todo.executionMode === "phases" && todo.status === "running") && todo.delegations?.some(entry => entry.state === "review");
const anyHandoff = (todo: OfficeTodo) => todo.delegations?.some(entry => !["accepted", "recalled"].includes(entry.state));

const taskCompletionTime = (todo: OfficeTodo) => {
  if (todo.status !== "done") return null;
  if (Number.isFinite(todo.completedAt)) return todo.completedAt!;
  const times = todo.phases.map(phase => phase.completedAt);
  return times.length && times.every(time => typeof time === "number" && Number.isFinite(time)) ? Math.max(...times as number[]) : null;
};
function CompletionTime({ at, kind }: { at: number | null; kind: "task" | "phase" }) {
  const t = useUiText();
  return <span className="todo-completed-at" data-completion-kind={kind}>{at == null ? t("Completion time not recorded") : <>{t("Completed at")}: <time dateTime={new Date(at).toISOString()} title={new Date(at).toISOString()}>{new Date(at).toLocaleString(undefined, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}</time></>}</span>;
}

function TaskPhases({ phases, className, children }: { phases: Phase[]; className: string; children: (phase: Phase) => ReactNode }) {
  const t = useUiText(), completed = phases.filter(phase => phase.completedAt != null), unfinished = phases.filter(phase => phase.completedAt == null);
  return <>
    {completed.length ? <details className="todo-completed-phases"><summary>{t("Completed phases ({count})", { count: completed.length })}</summary><ol className={className}>{completed.map(children)}</ol></details> : null}
    {unfinished.length ? <ol className={className}>{unfinished.map(children)}</ol> : null}
  </>;
}

const taskMarkdownComponents = {
  a: (props: ComponentPropsWithoutRef<"a">) => (
    <a {...props} target="_blank" rel="noopener noreferrer" />
  ),
};

function TaskMarkdown({ text, className = "todo-markdown" }: { text: string; className?: string }) {
  const normalized = useMemo(() => normalizeLiteralNewlines(text), [text]);
  return (
    <div className={className}>
      <ChatMarkdown components={taskMarkdownComponents}>{normalized}</ChatMarkdown>
    </div>
  );
}

function computeWatchersPopoverPos(trigger: HTMLButtonElement | null): { top: number; left: number; maxHeight: number } | null {
  const rect = trigger?.getBoundingClientRect();
  if (!rect) return null;
  const vw = window.innerWidth || 1024;
  const vh = window.innerHeight || 768;
  const panelWidth = Math.min(340, Math.max(240, vw - 24));
  const spaceBelow = vh - rect.bottom - 16;
  const spaceAbove = rect.top - 16;
  const placeAbove = spaceBelow < 220 && spaceAbove > spaceBelow;
  const maxHeight = Math.max(160, Math.min(340, (placeAbove ? spaceAbove : spaceBelow) - 8));
  const top = placeAbove ? Math.max(12, rect.top - maxHeight - 6) : Math.min(vh - 12 - maxHeight, rect.bottom + 6);
  const left = Math.max(12, Math.min(rect.left, vw - panelWidth - 12));
  return { top, left, maxHeight };
}

function TaskWatchers({ todo, agents, disabled, save }: { todo: OfficeTodo; agents: Snapshot["agents"]; disabled: boolean; save: (revision: number, ids: string[]) => Promise<unknown> }) {
  const t = useUiText();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<{ revision: number; ids: string[] } | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const readOnly = disabled || (todo.archived && todo.status !== "done");
  const explicit = draft?.ids ?? todo.watcherIds ?? [];
  const ids = taskWatcherIds({ ownerId: todo.ownerId, watcherIds: explicit });
  const knownIds = [...new Set([...(todo.watcherIds ?? []), ...ids])];
  const options = [...new Map([...agents, ...knownIds.filter(id => !agents.some(a => a.id === id)).map(id => ({ id, name: id === todo.ownerId ? todo.ownerName || id : id, projectId: null }))].map(agent => [agent.id, agent])).values()];
  const summaryNames = ids.map(id => options.find(agent => agent.id === id)?.name || id);

  useEffect(() => {
    if (!open) return;
    const updatePosition = () => setPos(computeWatchersPopoverPos(triggerRef.current));
    const onOutside = (event: MouseEvent) => {
      const path = event.composedPath?.();
      if (path && ((rootRef.current && path.includes(rootRef.current)) || (popoverRef.current && path.includes(popoverRef.current)))) return;
      const target = event.target as Node | null;
      if (!target || !target.isConnected || rootRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
      setDraft(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      setDraft(null);
      triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("click", onOutside);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("click", onOutside);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open]);

  return <div ref={rootRef} className="todo-watchers">
    <button
      ref={triggerRef}
      type="button"
      className="todo-watchers-trigger"
      aria-expanded={open}
      aria-haspopup="dialog"
      title={summaryNames.length ? summaryNames.join(", ") : undefined}
      onClick={() => {
        if (open) { setOpen(false); setDraft(null); }
        else { setPos(computeWatchersPopoverPos(triggerRef.current)); setOpen(true); }
      }}
    >
      <Users size={14} aria-hidden="true" />
      <span>{t("Watchers")}</span>
      <span className="todo-watchers-count">{ids.length}</span>
      <ChevronDown size={14} aria-hidden="true" className={open ? "todo-watchers-chevron open" : "todo-watchers-chevron"} />
    </button>
    {open ? <div
      ref={popoverRef}
      className="todo-watchers-popover"
      style={pos ? { top: `${pos.top}px`, left: `${pos.left}px`, maxHeight: `${pos.maxHeight}px` } : undefined}
    >
      <fieldset className="todo-watchers-fieldset" disabled={readOnly}>
        <legend>{t("Watchers")}</legend>
        <div className="todo-watcher-choices">{options.map(agent => <label key={agent.id}>
          <input type="checkbox" checked={ids.includes(agent.id)} disabled={agent.id === todo.ownerId} onChange={event => setDraft({ revision: draft?.revision ?? todo.revision, ids: event.target.checked ? [...explicit, agent.id] : explicit.filter(id => id !== agent.id) })} />
          <span>{agent.name}{agent.id === todo.ownerId ? <small>{t("Automatic watcher (Owner)")}</small> : !agents.some(a => a.id === agent.id) ? <small>{t("Unavailable")}</small> : null}</span>
        </label>)}</div>
        <div className="todo-watchers-actions">
          <button type="button" className="todo-primary" disabled={!draft} onClick={async () => { if (!draft) return; if (await save(draft.revision, draft.ids)) { setDraft(null); setOpen(false); } }}>{t("Save watchers")}</button>
          <button type="button" onClick={() => { setDraft(null); setOpen(false); }}>{t("Cancel")}</button>
        </div>
      </fieldset>
    </div> : null}
  </div>;
}

export function TaskBoard({ open, departmentId, taskId, phaseId, onClose, onOpenSession, client, connected }: {
  open: boolean; departmentId?: string | null; taskId?: string; phaseId?: string; onClose: () => void; onOpenSession: (id: string) => void;
  client?: Pick<GatewayClient, "call" | "onEvent">; connected: boolean;
}) {
  const t = useUiText(), dialog = useRef<HTMLDialogElement>(null);
  const [portal, setPortal] = useState<HTMLElement | null>(null), [snapshot, setSnapshot] = useState<Snapshot>(() => ({ todos: [], total: 0, departments: [], agents: [], serverTime: Date.now() }));
  const [scope, setScope] = useState(ALL), [status, setStatus] = useState("all"), [owner, setOwner] = useState(ALL), [assignee, setAssignee] = useState(ALL), [query, setQuery] = useState(""), [offset, setOffset] = useState(0), [tree, setTree] = useState(true);
  const [selected, setSelected] = useState<string | null>(null), [detail, setDetail] = useState<OfficeTodo | null>(null), [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState(""), [loading, setLoading] = useState(false), [saving, setSaving] = useState(false), [pulse, setPulse] = useState(0), [clock, setClock] = useState(Date.now);
  const [timeOffset, setTimeOffset] = useState(0);
  const mutation = useRef(new Set<string>()), request = useRef(new Map<string, { key: string; id: string; params: object }>()), active = useRef(false);
  const [phaseBusy, setPhaseBusy] = useState(new Set<string>()), [phaseErrors, setPhaseErrors] = useState<Record<string, string>>({});
  useEffect(() => { const frame = requestAnimationFrame(() => setPortal(document.body)); return () => cancelAnimationFrame(frame); }, []);
  useEffect(() => {
    if (!portal) return;
    active.current = open;
    const frame = requestAnimationFrame(() => {
    if (open) { if (!dialog.current?.open) dialog.current?.showModal(); setScope(departmentId === undefined ? ALL : departmentId === null ? OPEN : departmentId); setOffset(0); setStatus("all"); setSelected(taskId || null); setDetail(null); setDraft(null); setError(""); setPulse(value => value + 1); }
    else dialog.current?.close();
    });
    return () => { active.current = false; cancelAnimationFrame(frame); };
  }, [open, departmentId, taskId, portal]);
  useEffect(() => {
    if (!open || !phaseId || detail?.id !== taskId) return;
    const row = [...(dialog.current?.querySelectorAll<HTMLElement>("[data-phase-id]") || [])].find(node => node.dataset.phaseId === phaseId);
    row?.closest("details")?.setAttribute("open", "");
    row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: "nearest" });
  }, [open, phaseId, taskId, detail?.id]);
  useEffect(() => { if (!open) return; const timer = setInterval(() => setClock(Date.now()), 1000); return () => clearInterval(timer); }, [open]);
  useEffect(() => {
    if (!open || !client || !connected) return;
    let stopped = false;
    void Promise.resolve().then(() => { if (!stopped) setLoading(true); });
    void client.call<Snapshot>("todo.list", { ...(scope === ALL ? {} : { departmentId: scope === OPEN ? null : scope }), ...(owner === ALL ? {} : { ownerId: owner === UNASSIGNED ? null : owner }), ...(assignee === ALL ? {} : { assigneeId: assignee === UNASSIGNED ? null : assignee }), status, ...(query.trim() ? { query: query.trim() } : {}), offset, limit: 25 }).then(data => {
      if (stopped) return;
      if (!Array.isArray(data.todos)) throw new Error("Task board is not available on this gateway.");
      setTimeOffset(data.serverTime - Date.now()); setClock(Date.now()); setSnapshot(data);
    }).catch(cause => { if (!stopped) setError(cause instanceof Error ? cause.message : "Could not load task board."); }).finally(() => { if (!stopped) setLoading(false); });
    return () => { stopped = true; };
  }, [open, client, connected, scope, owner, assignee, status, query, offset, pulse]);
  useEffect(() => {
    if (!open || !client || !connected) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = client.onEvent(event => { if (["todos.updated", "roster.updated", "project.updated"].includes(event.event) && !timer) timer = setTimeout(() => { timer = undefined; setPulse(value => value + 1); }, 150); });
    return () => { off(); clearTimeout(timer); };
  }, [open, client, connected]);
  useEffect(() => {
    if (!open || !selected || !client || !connected) return;
    let stopped = false;
    void client.call<{ todo: OfficeTodo; serverTime: number }>("todo.get", { id: selected }).then(data => { if (!stopped) { setDetail(data.todo); setTimeOffset(data.serverTime - Date.now()); } }).catch(cause => { if (!stopped) setError(String(cause.message || cause)); });
    return () => { stopped = true; };
  }, [open, selected, pulse, client, connected]);
  const online = !!client && connected, disabled = !online || saving;
  const now = clock + timeOffset;
  const mutate = async (method: string, params: { id?: string; phaseId?: string; revision?: number; [key: string]: unknown }) => {
    const scopeKey = `${params.id || "new"}:${params.phaseId || "parent"}`;
    if (!client || !connected || mutation.current.has(scopeKey)) return null;
    const key = JSON.stringify({ method, params: { ...params, revision: undefined } });
    const previous = request.current.get(scopeKey);
    if (previous && previous.key !== key) {
      const message = t("Delivery outcome uncertain. Check the conversation before retrying.");
      if (params.phaseId) setPhaseErrors(old => ({ ...old, [scopeKey]: message })); else setError(message); return null;
    }
    const operation = previous || { key, id: crypto.randomUUID(), params }; request.current.set(scopeKey, operation);
    mutation.current.add(scopeKey);
    if (params.phaseId) { setPhaseBusy(new Set(mutation.current)); setPhaseErrors(old => ({ ...old, [scopeKey]: "" })); }
    else { setSaving(true); setError(""); }
    try {
      const result = await client.call<{ todo: OfficeTodo }>(method, { ...operation.params, requestId: operation.id });
      request.current.delete(scopeKey);
      if (active.current) { setPulse(value => value + 1); if (result.todo) { if (!params.phaseId) setSelected(result.todo.id); setDetail(old => !old || old.id !== result.todo.id || old.revision <= result.todo.revision ? result.todo : old); } }
      return result;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not save task. Refresh before retrying.";
      const uncertain = /timed?\s*out|timeout|disconnect|connection (?:closed|lost)|unknown|uncertain|operation (?:was submitted|ID conflict)/i.test(message);
      const refused = cause instanceof GatewayResponseError && cause.code === "INVALID_REQUEST"
        || /busy|Sign in|Assign (?:an agent|an Owner)|changed|Choose (?:an unfinished|an explicit|this agent)|Delegate only to an existing direct report|Only (?:the |this phase's )/.test(message);
      if (!uncertain && refused) request.current.delete(scopeKey);
      if (active.current) { if (params.phaseId) setPhaseErrors(old => ({ ...old, [scopeKey]: message })); else setError(message); setPulse(value => value + 1); } return null;
    } finally { mutation.current.delete(scopeKey); if (params.phaseId) setPhaseBusy(new Set(mutation.current)); else setSaving(false); }
  };
  const edit = (todo?: OfficeTodo, followup = false) => {
    setError("");
    setDraft({ executionMode: todo ? todo.executionMode : "phases", id: todo?.id, revision: todo?.revision, priority: todo?.priority == null ? "" : String(todo.priority), title: todo?.title || "", documentation: todo?.documentation || "", departmentId: todo ? todo.departmentId ?? OPEN : (scope !== ALL ? scope : OPEN), ownerId: todo?.ownerId || "", assigneeId: todo?.assigneeId || "", phases: todo ? [...todo.phases.map(phase => ({ id: phase.id, title: phase.title, notes: phase.notes || "", ...(phase.assigneeId !== undefined ? { assigneeId: phase.assigneeId } : {}) })), ...(followup ? [{ title: t("Follow-up"), notes: "" }] : [])] : [{ title: "Plan", notes: "" }, { title: "Execute", notes: "" }, { title: "Verify", notes: "" }] });
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault(); if (!draft) return;
    const priority = draft.priority === "" ? null : Number(draft.priority);
    const priorityOnly = draft.id && detail && draft.title === detail.title && draft.documentation === (detail.documentation || "")
      && draft.departmentId === (detail.departmentId ?? OPEN) && draft.ownerId === (detail.ownerId || "") && draft.assigneeId === (detail.assigneeId || "")
      && draft.executionMode === detail.executionMode && !draft.removedPhaseIds?.length
      && JSON.stringify(draft.phases) === JSON.stringify(detail.phases.map(phase => ({ id: phase.id, title: phase.title, notes: phase.notes || "", ...(phase.assigneeId !== undefined ? { assigneeId: phase.assigneeId } : {}) })));
    const result = await mutate(draft.id ? "todo.edit" : "todo.create", { ...(draft.id ? { id: draft.id, revision: draft.revision } : {}), priority, ...(priorityOnly ? {} : { ...(draft.executionMode ? { executionMode: draft.executionMode } : {}), title: draft.title, documentation: draft.documentation, departmentId: draft.departmentId === OPEN ? null : draft.departmentId, assigneeId: draft.assigneeId || null, ...(!draft.id || draft.ownerId !== (detail?.ownerId || "") ? { ownerId: draft.ownerId || null } : {}), phases: draft.phases, ...(draft.removedPhaseIds?.length ? { removedPhaseIds: draft.removedPhaseIds } : {}) }) });
    if (result && active.current) setDraft(null);
  };
  const stopExecution = async (execution: Execution) => {
    if (!client || !connected) return;
    setSaving(true); setError("");
    try { await client.call("session.stop", { threadId: execution.agentId, turnId: execution.turnId }); setPulse(value => value + 1); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not stop execution."); }
    finally { setSaving(false); }
  };
  const action = (action: string, extra = {}) => { if (detail) void mutate(`todo.${action}`, { id: detail.id, revision: detail.revision, ...extra }); };
  const openTodo = (id: string) => {
    const loaded = snapshot.todos.find(item => item.id === id) || null;
    setSelected(id); setDetail(loaded); setDraft(null); setError("");
  };
  const parentTargetId = detail?.parentTask?.id || (detail?.parentTaskId?.trim() || null);
  const groups = snapshot.departments.filter(dept => snapshot.todos.some(todo => todo.departmentId === dept.id));
  // Historical departments remain visible even after their workspace is removed.
  for (const todo of snapshot.todos) if (!groups.some(group => group.id === todo.departmentId)) groups.push({ id: todo.departmentId, name: todo.departmentName, total: 0, running: 0, unassigned: 0 });
  const phaseControls = (todo: OfficeTodo, phase: Phase) => {
    const key = `${todo.id}:${phase.id}`, entry = openDelegation(todo, phase.id), unavailable = !online || phaseBusy.has(key), recipient = phase.reviewerId || (entry ? phase.handlingAgentId : phase.assigneeId);
    const run = () => void mutate("todo.run", { id: todo.id, revision: todo.revision, phaseId: phase.id });
    return <><span className="todo-phase-summary">{t("Assignee")}: {phase.assigneeName || t(phase.assigneeId === undefined ? "Not recorded" : "Unassigned")} · {t(phase.status === "paused" && phase.pauseContext?.needsUserDecision === true ? "Needs user decision" : phase.status === "review" ? "Awaiting manager review" : labels[phase.status === "done" ? "done" : phase.status === "running" ? "running" : phase.status === "paused" ? "paused" : "queued"])}</span><span className="todo-phase-controls" data-testid={`phase-actions-${phase.id}`}>
      <span>{t(phase.status === "paused" && phase.pauseContext?.needsUserDecision === true ? "Needs user decision" : phase.status === "review" ? "Awaiting manager review" : labels[phase.status === "done" ? "done" : phase.status === "running" ? "running" : phase.status === "paused" ? "paused" : "queued"])}</span>
      <select aria-label={`${t("Assignee")}: ${phase.title}`} value={phase.assigneeId || ""} disabled={unavailable || todo.archived || phase.completedAt != null || phase.startedAt != null || !!entry} onChange={event => void mutate("todo.edit", { id: todo.id, revision: todo.revision, phaseId: phase.id, phases: todo.phases.map(p => ({ id: p.id, title: p.title, ...(p.id === phase.id ? { assigneeId: event.target.value || null } : {}) })) })}>
        <option value="">{t(phase.assigneeId === undefined ? "Not recorded" : "Unassigned")}</option>{phase.assigneeId && !snapshot.agents.some(a => a.id === phase.assigneeId) ? <option value={phase.assigneeId}>{phase.assigneeName || phase.assigneeId} ({t("Unavailable")})</option> : null}{snapshot.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
      </select>
      {phase.completedAt == null && !todo.archived ? <>
        {phase.execution ? <button type="button" disabled={unavailable || saving} onClick={() => void stopExecution(phase.execution!)}>{t("Stop execution")}</button> : null}
        {phase.startedAt != null ? <button type="button" disabled={unavailable} aria-label={`${t("Pause follow-up")}: ${phase.title}`} onClick={() => void mutate("todo.pause", { id: todo.id, revision: todo.revision, phaseId: phase.id })}><Pause size={13} />{t("Pause follow-up")}</button> : <button type="button" disabled={unavailable || !todo.ownerId || (!entry && (!phase.assigneeId || phase.assigneeAvailable === false))} aria-label={`${t(phase.reviewerId ? "Open review with manager" : "Start with agent")}: ${phase.title}`} onClick={run}><Play size={13} />{t(phase.reviewerId ? "Open review with manager" : "Start with agent")}</button>}
      </> : null}
      {recipient ? <button type="button" aria-label={`${t("Open conversation")}: ${phase.title}`} onClick={() => { onClose(); onOpenSession(recipient); }}><MessageSquare size={13} /></button> : null}
      {phaseErrors[key] ? <small role="alert">{t(phaseErrors[key])}</small> : null}
    </span></>;
  };
  const renderCard = (todo: OfficeTodo) => <article key={todo.id} className="todo-card" data-testid="todo-card">
    <button className="todo-card-open" type="button" onClick={() => { setSelected(todo.id); setDetail(null); setDraft(null); setError(""); }}>
      <span className="todo-card-heading"><strong>{todo.code ? <><span className="font-mono text-cyan-200">{todo.code}</span> · </> : null}<span>{todo.title}</span>{todo.priority != null ? <small className="todo-priority" title={t("Priority")}>P{todo.priority}</small> : null}</strong><span className="todo-status" data-status={todo.status}>{t(todo.status === "paused" && todo.pauseContext ? todo.pauseContext.needsUserDecision === true ? "Needs user decision" : "Paused" : pendingReview(todo) ? "Awaiting manager review" : labels[todo.status])}</span></span>
      <span className="todo-meta">{todo.departmentName} · {t("Owner")}: {todo.ownerName || t(todo.ownerId === undefined ? "Not recorded" : "Unassigned")} · {todo.executionMode !== "phases" ? <>{t("Assignee")}: {todo.assigneeName || t("Unassigned")}</> : null}{todo.reviewerId ? ` · ${t("Review by {name}", { name: todo.handlingAgentName || todo.reviewerId })}` : ""}</span>
      {todo.parentTask?.code || todo.childTasks?.length ? <span className="todo-relations">{todo.parentTask?.code ? <span className="todo-relation-badge" title={t("Parent task")}>↳ {todo.parentTask.code}</span> : null}{todo.childTasks?.length ? <span className="todo-relation-badge" title={t("Child tasks")}>{t("{count} sub", { count: todo.childTasks.length })}</span> : null}</span> : null}
      <span className="todo-progress"><progress max={todo.phases.length} value={todo.progress} /><span className={todo.executionMode === "phases" ? "todo-phase-total" : undefined}>{todo.progress}/{todo.phases.length} · {taskDuration(totalTime(todo, now))}{todo.executionMode === "phases" ? ` · ${t("Cumulative phase time")}` : ""}</span></span>
      {todo.status === "done" ? <CompletionTime at={taskCompletionTime(todo)} kind="task" /> : null}
      <span className="todo-current">{todo.phases.find(phase => phase.startedAt != null)?.title || todo.phases.find(phase => phase.completedAt == null)?.title || t("All phases completed")}</span>
    </button>
    {tree ? <TaskPhases phases={todo.phases} className="todo-phase-tree">{phase => <li key={phase.id} data-phase-id={phase.id} data-targeted={phase.id === phaseId || undefined} tabIndex={-1} data-current={phase.startedAt != null}><span>{phase.completedAt != null ? "✓" : phase.startedAt != null ? "●" : "○"} {phase.title}{phase.completedAt != null ? <CompletionTime at={phase.completedAt} kind="phase" /> : null}</span><time title={t("Cumulative phase time")}>{taskDuration(phaseTime(phase, now))}</time>{todo.executionMode === "phases" ? phaseControls(todo, phase) : null}</li>}</TaskPhases> : null}
  </article>;
  if (!portal) return null;
  return createPortal(<dialog ref={dialog} className="todo-dialog" aria-labelledby="todo-board-title" onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="todo-frame">
      <header className="todo-header"><ClipboardList size={20} /><div><h1 id="todo-board-title">{t("Task board")}</h1><p>{scope === ALL ? t("All departments") : snapshot.departments.find(dept => (dept.id || OPEN) === scope)?.name || t("Department tasks")}</p></div><button type="button" aria-label={t("Refresh task board")} disabled={disabled || loading} onClick={() => { setError(""); setPulse(value => value + 1); }}><RefreshCw size={16} /></button><button type="button" aria-label={t("Close task board")} onClick={onClose}><X size={20} /></button></header>
      <div className="todo-body">
        <aside className="todo-departments" aria-label={t("Departments")}>
          <button type="button" aria-pressed={scope === ALL} onClick={() => { setScope(ALL); setOffset(0); setSelected(null); setDraft(null); }}>{t("All departments")}<b>{snapshot.departments.reduce((sum, dept) => sum + dept.total, 0)}</b></button>
          {snapshot.departments.map(dept => <button key={dept.id || OPEN} type="button" title={dept.name} aria-pressed={scope === (dept.id || OPEN)} onClick={() => { setScope(dept.id || OPEN); setOffset(0); setSelected(null); setDraft(null); }}><span>{departmentButtonLabel(dept.id, dept.name)}<small>{t("{count} running", { count: dept.running })} · {t("{count} unassigned", { count: dept.unassigned })}</small></span><b>{dept.total}</b></button>)}
        </aside>
        <main className="todo-main" aria-busy={loading || saving}>
          {!online ? <p className="todo-notice">{t("Connect the Office gateway to manage tasks.")}</p> : null}
          {error ? <p className="todo-error" role="alert">{t(error)}</p> : null}
          {draft ? <form className="todo-editor" onSubmit={event => { void submit(event); }}>
            <div className="todo-section-heading"><button type="button" disabled={saving} onClick={() => setDraft(null)}><ArrowLeft size={14} />{t("Cancel")}</button><h2>{t(draft.id ? "Edit to-do" : "New to-do")}</h2></div>
            <fieldset disabled={disabled}>
              <label>{t("Priority")}<input type="number" aria-label={t("Priority")} min={1} max={999} step={1} placeholder={t("Not set")} value={draft.priority} onChange={event => setDraft({ ...draft, priority: event.target.value })} /><small>{t("Smaller number, higher priority")}</small></label>
              <label>{t("Task title")}<input required maxLength={200} value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
              <div className="todo-form-row"><label>{t("Department")}<select aria-label={t("Department")} value={draft.departmentId} onChange={event => setDraft({ ...draft, departmentId: event.target.value })}>{!snapshot.departments.some(dept => (dept.id || OPEN) === draft.departmentId) ? <option value={draft.departmentId}>{detail?.departmentName}</option> : null}{snapshot.departments.map(dept => <option key={dept.id || OPEN} value={dept.id || OPEN}>{dept.name}</option>)}</select></label>{draft.executionMode !== "phases" ? <label>{t("Assignee")}<select aria-label={t("Assignee")} value={draft.assigneeId} onChange={event => setDraft({ ...draft, assigneeId: event.target.value })}><option value="">{t("Unassigned")}</option>{draft.assigneeId && !snapshot.agents.some(agent => agent.id === draft.assigneeId) ? <option value={draft.assigneeId}>{detail?.assigneeName} ({t("Unavailable")})</option> : null}{snapshot.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select></label> : null}</div>
              <label>{t("Owner")}<select aria-label={t("Owner")} value={draft.ownerId} onChange={event => setDraft({ ...draft, ownerId: event.target.value })}><option value="">{t("Unassigned")}</option>{draft.ownerId && !snapshot.agents.some(agent => agent.id === draft.ownerId) ? <option value={draft.ownerId}>{detail?.ownerName} ({t("Unavailable")})</option> : null}{snapshot.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select></label>
              {!draft.executionMode ? <button type="button" disabled={!!detail && (detail.status === "running" || !!anyHandoff(detail))} onClick={() => setDraft({ ...draft, executionMode: "phases" })}>{t("Assign phases independently")}</button> : null}<label>{t("Documentation")}<textarea rows={5} maxLength={24000} value={draft.documentation} onChange={event => setDraft({ ...draft, documentation: event.target.value })} /></label>
              <div className="todo-section-heading"><h3>{t("Phases")}</h3><button type="button" onClick={() => setDraft({ ...draft, phases: [...draft.phases, { title: "", notes: "" }] })}><Plus size={14} />{t("Add phase")}</button></div>
              <ol className="todo-phase-editor">{draft.phases.map((phase, index) => <li key={phase.id || index}><span>{index + 1}</span><div><label>{t("Phase title")}<input required maxLength={160} value={phase.title} onChange={event => setDraft({ ...draft, phases: draft.phases.map((item, i) => i === index ? { ...item, title: event.target.value } : item) })} /></label>{draft.executionMode === "phases" ? <label>{t("Assignee")}<select aria-label={`${t("Assignee")}: ${phase.title || index + 1}`} disabled={!!detail?.phases.find(p => p.id === phase.id)?.completedAt} value={phase.assigneeId || ""} onChange={event => setDraft({ ...draft, phases: draft.phases.map((item, i) => i === index ? { ...item, assigneeId: event.target.value || null } : item) })}><option value="">{t(phase.id && phase.assigneeId === undefined ? "Not recorded" : "Unassigned")}</option>{snapshot.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select></label> : null}<label>{t("Phase notes")}<textarea rows={2} maxLength={3000} value={phase.notes} onChange={event => setDraft({ ...draft, phases: draft.phases.map((item, i) => i === index ? { ...item, notes: event.target.value } : item) })} /></label></div><button type="button" aria-label={t("Remove phase {number}", { number: index + 1 })} disabled={draft.phases.length <= 1} onClick={() => setDraft({ ...draft, removedPhaseIds: phase.id ? [...(draft.removedPhaseIds || []), phase.id] : draft.removedPhaseIds, phases: draft.phases.filter((_, i) => i !== index) })}><X size={14} /></button></li>)}</ol>
              <button className="todo-primary" type="submit"><Check size={15} />{t(saving ? "Saving…" : "Save to-do")}</button>
            </fieldset>
          </form> : selected ? <>
            <button type="button" onClick={() => { setSelected(null); setDetail(null); }}><ArrowLeft size={14} />{t("Task list")}</button>
            {!detail ? <p>{t("Loading…")}</p> : <article className="todo-detail">
              <span className="todo-status" data-status={detail.status}>{t(detail.status === "paused" && detail.pauseContext ? detail.pauseContext.needsUserDecision === true ? "Needs user decision" : "Paused" : pendingReview(detail) ? "Awaiting manager review" : labels[detail.status])}{detail.archived ? ` · ${t("Archived")}` : ""}</span><h2>{detail.code ? <><span className="font-mono text-cyan-200">{detail.code}</span> · </> : null}{detail.title}{detail.priority != null ? <small className="todo-priority"> · P{detail.priority}</small> : null}</h2><p className="todo-meta">{detail.departmentName} · {t("Owner")}: {detail.ownerName || t(detail.ownerId === undefined ? "Not recorded" : "Unassigned")} · {detail.executionMode !== "phases" ? <>{t("Assignee")}: {detail.assigneeName || t("Unassigned")}</> : null}{detail.reviewerId ? ` · ${t("Review by {name}", { name: detail.handlingAgentName || detail.reviewerId })}` : ""}</p>
              {parentTargetId ? <div className="todo-parent-link"><button type="button" className="todo-link-item todo-parent-button" onClick={() => openTodo(parentTargetId)}><span className="todo-link-label">{t("Parent task")}</span>{detail.parentTask ? <>{detail.parentTask.code ? <span className="font-mono text-cyan-200">{detail.parentTask.code}</span> : null}<span className="todo-link-title">{detail.parentTask.title}</span><span className="todo-status" data-status={detail.parentTask.status}>{t(labels[detail.parentTask.status])}</span></> : <span className="font-mono text-cyan-200">{parentTargetId}</span>}</button></div> : null}
              <TaskWatchers key={`watchers-${detail.id}`} todo={detail} agents={snapshot.agents} disabled={disabled} save={(revision, watcherIds) => mutate("todo.edit", { id: detail.id, revision, watcherIds })} />
              <div className="todo-progress"><progress max={detail.phases.length} value={detail.progress} /><span className={detail.executionMode === "phases" ? "todo-phase-total" : undefined}>{detail.progress}/{detail.phases.length} · {taskDuration(totalTime(detail, now))}{detail.executionMode === "phases" ? ` · ${t("Cumulative phase time")}` : ""}</span></div>
              {detail.status === "done" ? <CompletionTime at={taskCompletionTime(detail)} kind="task" /> : null}
              <div className="todo-actions">{!detail.archived ? <><button type="button" disabled={disabled} onClick={() => edit(detail)}>{t("Edit")}</button>{detail.executionMode !== "phases" ? <>{detail.execution ? <button type="button" disabled={disabled} onClick={() => void stopExecution(detail.execution!)}>{t("Stop execution")}</button> : null}<button type="button" disabled={disabled || detail.status === "done"} onClick={() => action(detail.status === "running" ? "pause" : "start")}>{detail.status === "running" ? <Pause size={14} /> : <Play size={14} />}{t(detail.status === "running" ? "Pause follow-up" : "Start timer")}</button><button className="todo-primary" type="button" disabled={disabled || !(detail.handlingAgentAvailable ?? detail.assigneeAvailable) || detail.status === "done"} onClick={() => action("run")}><Play size={14} />{t(detail.reviewerId ? "Open review with manager" : "Start with agent")}</button></> : null}<button type="button" disabled={disabled || !!anyHandoff(detail)} onClick={() => action("archive")}>{t("Archive")}</button></> : detail.status === "done" ? <><button type="button" disabled={disabled} onClick={() => edit(detail)}>{t("Edit")}</button><button type="button" className="todo-primary" disabled={disabled} onClick={() => edit(detail, true)}><Plus size={14} />{t("Add follow-up")}</button></> : <button type="button" disabled={disabled} onClick={() => action("restore")}>{t("Restore")}</button>}
                {detail.executionMode !== "phases" && detail.assigneeId ? <button type="button" disabled={!detail.assigneeAvailable} onClick={() => { onClose(); onOpenSession(detail.assigneeId!); }}><MessageSquare size={14} />{t("Open conversation")}</button> : null}</div>
              <h3>{t("Phases")}</h3><TaskPhases key={`phases-${detail.id}`} phases={detail.phases} className="todo-phase-list">{phase => <li key={phase.id} data-phase-id={phase.id} data-targeted={phase.id === phaseId || undefined} tabIndex={-1} data-current={phase.startedAt != null}><div className="todo-phase-main"><label><input type="checkbox" checked={phase.completedAt != null} disabled={(detail.executionMode === "phases" ? !online || phaseBusy.has(`${detail.id}:${phase.id}`) || !!openDelegation(detail, phase.id) : disabled) || (detail.archived && detail.status !== "done") || (detail.executionMode !== "phases" && !!openDelegation(detail) && phase.completedAt == null && detail.phases.filter(value => value.completedAt == null).length === 1)} onChange={() => action(phase.completedAt != null ? "reopen" : "complete", { phaseId: phase.id })} /><span>{phase.title}{phase.completedAt != null ? <CompletionTime at={phase.completedAt} kind="phase" /> : null}</span></label>{phase.notes ? <TaskMarkdown text={phase.notes} className="todo-markdown todo-phase-notes" /> : null}</div><time title={t("Cumulative phase time")}>{taskDuration(phaseTime(phase, now))}</time>{detail.executionMode === "phases" ? phaseControls(detail, phase) : null}</li>}</TaskPhases>
              {detail.childTasks?.length ? <section className="todo-child-tasks" aria-label={t("Child tasks")}><h3>{t("Child tasks")}</h3><ul className="todo-child-list">{detail.childTasks.map(child => <li key={child.id}><button type="button" className="todo-link-item" onClick={() => openTodo(child.id)}>{child.code ? <span className="font-mono text-cyan-200">{child.code}</span> : null}<span className="todo-link-title">{child.title}</span><span className="todo-status" data-status={child.status}>{t(labels[child.status])}</span></button></li>)}</ul></section> : null}
              <h3>{t("Documentation")}</h3>{detail.documentation ? <TaskMarkdown text={detail.documentation} className="todo-markdown todo-documentation" /> : <p className="todo-documentation">{t("No documentation yet.")}</p>}
              {detail.delegations?.length ? <section aria-label={t("Delegation and acceptance")}><h3>{t("Delegation and acceptance")}</h3>{detail.delegations.map(entry => <details key={entry.id} open={entry.state === "review"}><summary>{snapshot.agents.find(agent => agent.id === entry.managerId)?.name || entry.managerId} → {snapshot.agents.find(agent => agent.id === entry.workerId)?.name || entry.workerId} · {t(handoffLabel(entry, detail))}{entry.delivery ? ` · ${t(deliveryLabel(entry.delivery, entry, detail))}` : null}</summary><TaskMarkdown text={entry.instructions} className="todo-markdown todo-documentation" />{entry.acceptanceCriteria?.trim() ? <><h4>{t("Acceptance criteria")}</h4><TaskMarkdown text={entry.acceptanceCriteria} className="todo-markdown todo-documentation" /></> : null}{entry.report ? <><h4>{t("Delivery report")}</h4><TaskMarkdown text={entry.report} className="todo-markdown todo-documentation" /></> : null}{entry.review?.notes ? <TaskMarkdown text={entry.review.notes} className="todo-markdown todo-documentation" /> : null}{entry.delivery && entry.delivery.state === "uncertain" ? <p className="todo-error">{t("Delivery outcome uncertain. Check the conversation before retrying.")}</p> : null}</details>)}</section> : null}
              <details className="todo-history"><summary>{t("Activity history")}</summary>{detail.events?.slice().reverse().map((event, index) => <p key={index}><time>{new Date(event.at).toLocaleString()}</time> · {event.actor.name || "Office"}<br />{event.message}</p>)}</details>
            </article>}
          </> : <>
            <div className="todo-section-heading"><h2>{t("{count} to-dos", { count: snapshot.total })}</h2><button type="button" className="todo-primary" disabled={disabled} onClick={() => edit()}><Plus size={15} />{t("New to-do")}</button></div>
            <div className="todo-filters"><input aria-label={t("Search tasks")} placeholder={t("Search tasks")} maxLength={200} value={query} onChange={event => { setQuery(event.target.value); setOffset(0); }} /><select aria-label={t("Task status")} value={status} onChange={event => { setStatus(event.target.value); setOffset(0); }}>{["all", "queued", "running", "paused", "done", "archived"].map(value => <option key={value} value={value}>{t(value === "all" ? "Needs follow-up" : value === "archived" ? "Archived" : labels[value as keyof typeof labels])}</option>)}</select><select aria-label={t("Task assignee")} value={assignee} onChange={event => { setAssignee(event.target.value); setOffset(0); }}><option value={ALL}>{t("All agents")}</option><option value={UNASSIGNED}>{t("Unassigned")}</option>{snapshot.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select><select aria-label={t("Task owner")} value={owner} onChange={event => { setOwner(event.target.value); setOffset(0); }}><option value={ALL}>{t("All agents")}</option><option value={UNASSIGNED}>{t("Unassigned")}</option>{snapshot.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select><button type="button" aria-label={t(tree ? "Show task list" : "Show task tree")} onClick={() => setTree(!tree)}>{tree ? <List size={16} /> : <ListTree size={16} />}{t(tree ? "List view" : "Tree view")}</button></div>
            {!loading && !snapshot.todos.length ? <div className="todo-empty"><ClipboardList size={32} /><p>{t("No to-dos here yet.")}</p><p>{t("Create a to-do here, or give an agent a task in chat.")}</p></div> : null}
            {tree ? groups.map(group => <section className="todo-group" key={group.id || OPEN}><h3>{group.name}</h3>{snapshot.todos.filter(todo => todo.departmentId === group.id).map(renderCard)}</section>) : <div className="todo-cards">{snapshot.todos.map(renderCard)}</div>}
            <div className="todo-pagination"><button type="button" disabled={loading || offset === 0} onClick={() => setOffset(Math.max(0, offset - 25))}>{t("Previous")}</button><span>{snapshot.total ? `${offset + 1}–${Math.min(offset + 25, snapshot.total)} / ${snapshot.total}` : "0"}</span><button type="button" disabled={loading || offset + 25 >= snapshot.total} onClick={() => setOffset(offset + 25)}>{t("Next")}</button></div>
          </>}
        </main>
      </div>
      <footer className="todo-footer">{t("Completed tasks are archived automatically. Completion times use your local time zone.")}</footer>
    </div>
  </dialog>, portal);
}
