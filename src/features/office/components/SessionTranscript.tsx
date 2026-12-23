"use client";
import { memo, useContext, useState } from "react";
import { GitFork } from "lucide-react";
import type { LiveSessionItem, ReplyContext, WorkActivity } from "./SessionControls";
import { SessionTaskContext } from "./SessionTaskContext";
import { SessionMarkdown } from "./SessionMarkdown";
import { formatEscalationBadgeLabel, parseEscalationHeader } from "./escalationHeader";
import { useUiText } from "@/lib/i18n/ui-language";
import { latestProgress } from "@/lib/office/work-progress";
import { visibleUserText } from "@/lib/text/codex-visible-text";

const MessageTime = memo(function MessageTime({ timestamp }: { timestamp?: number }) {
  if (timestamp === undefined || !Number.isFinite(timestamp)) return null;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  return <time className="session-message-time" dateTime={date.toISOString()} title={date.toLocaleString(undefined, { dateStyle: "full", timeStyle: "long" })}>
    {date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
  </time>;
});

function replyTask(context?: ReplyContext) {
  if (context?.taskId) return context;
  // Handoff replies can carry the task only on the delivery notice.
  const notices = context?.deliveries;
  const task = notices?.find(notice => notice.taskId);
  if (task && !notices?.some(notice => notice.taskId && notice.taskId !== task.taskId)) return task;
}

function ReplyTaskLink({ task }: { task?: Pick<ReplyContext, "taskId" | "taskCode" | "taskTitle"> }) {
  const t = useUiText(), openTask = useContext(SessionTaskContext);
  const id = task?.taskId;
  if (!id || !openTask) return null;
  return <button type="button" onClick={() => openTask(id)} title={t("Open task details")}
    className="mb-1 block max-w-full truncate text-left text-xs text-sky-200 underline underline-offset-2 hover:text-sky-100">
    {[task.taskCode, task.taskTitle?.trim()].filter(Boolean).join(" · ") || t("Open task details")}
  </button>;
}

const MessageBody = memo(function MessageBody({ message, truncatedLabel, onRunShell }: { onRunShell?: (command: string) => void; message: LiveSessionItem; truncatedLabel: string }) {
  const t = useUiText();
  return <>
    <SessionMarkdown onRunShell={message.role === "assistant" ? onRunShell : undefined} content={message.content} assets={message.assets} user={message.role === "user"} />
    {message.attachmentNames?.length ? <div className="mt-1 flex flex-wrap gap-2 text-xs text-white/65">{message.attachmentNames.map((name, index) => <span key={index}>{name}</span>)}</div> : null}
    {message.role === "user" && message.clientId && message.turnId && !message.delivery ? <p className="mt-1 text-xs text-white/55">{t("Processing started · Turn linked")}</p> : null}
    {message.delivery ? <p role={message.delivery === "failed" || message.delivery === "unknown" ? "alert" : "status"} className={`mt-1 text-xs ${message.delivery === "failed" || message.delivery === "unknown" ? "text-amber-200" : "text-white/55"}`}>
      {t(({ sending: "Waiting for receipt…", queued: "Queued", accepted: "Turn linked · History not confirmed", failed: "Message rejected · Draft and attachments kept", unknown: "Delivery not confirmed · Check the conversation before sending again" })[message.delivery])}{message.deliveryError ? ` · ${message.deliveryError}` : ""}
    </p> : null}
    {message.truncated ? <p className="mt-2 text-[10px] text-amber-200/70">{truncatedLabel}</p> : null}
  </>;
});

function toolSummaryText(message: LiveSessionItem, t: ReturnType<typeof useUiText>): { text: string; mono: boolean } {
  const ws = message.workSummary;
  if (ws) {
    const key = message.status === "completed" && completedAction[ws.key] ? completedAction[ws.key] : ws.key;
    const base = ws.text || t(key);
    return { text: ws.target ? `${base} · ${ws.target}` : base, mono: false };
  }
  const firstLine = message.content.trimStart().split(/\r?\n/, 1)[0].replace(/\s+/g, " ");
  const summary = firstLine.length > 120 ? `${firstLine.slice(0, 119)}…` : firstLine || t("Tool");
  return { text: summary, mono: Boolean(firstLine) };
}

const ToolCallItem = memo(function ToolCallItem({ message }: { message: LiveSessionItem }) {
  const t = useUiText();
  const [open, setOpen] = useState(false);
  const { text, mono } = toolSummaryText(message, t);
  const trimmed = message.content.trim();
  const hasDetails = Boolean(message.content.includes("\n") || message.content.length > 120 || message.truncated || (trimmed && trimmed !== text));
  const line = <>
    <span aria-hidden="true" className="shrink-0 text-white/30">›</span>
    <span className={`min-w-0 truncate${mono ? " font-mono" : ""}`}>{text}</span>
    {message.status === "inProgress" || message.status === "failed" ? <span className={`shrink-0 text-[10px] ${message.status === "failed" ? "text-rose-300" : "text-white/40"}`}>{t(message.status === "inProgress" ? " · In progress" : " · Failed")}</span> : null}
  </>;
  if (!hasDetails) {
    return <p className="flex min-w-0 items-center gap-2 text-xs text-white/55">{line}</p>;
  }
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)} className="min-w-0">
    <summary className="flex min-w-0 cursor-pointer list-none items-center gap-2 text-xs text-white/55 [&::-webkit-details-marker]:hidden">
      {line}
      <span className="ml-auto shrink-0 text-[10px] text-white/35">{t(open ? "Hide details" : "Details")}</span>
    </summary>
    {open ? <>
      {message.content ? <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-all rounded border border-white/10 bg-black/20 p-2 text-xs text-white/50">{message.content}</pre> : null}
      {message.truncated ? <p className="mt-1 text-[10px] text-amber-200/70">{t("This message is long. View the rest in the desktop app.")}</p> : null}
    </> : null}
  </details>;
});

function ToolCalls({ items }: { items: LiveSessionItem[] }) {
  const t = useUiText();
  const [open, setOpen] = useState(false);
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)} aria-label={t("Tool calls")}>
    <summary className="cursor-pointer text-xs text-white/45">{t("Tool calls · {count} items", { count: items.length })}</summary>
    {open ? <div className="mt-2 space-y-1.5">{items.map(message => <ToolCallItem key={message.id} message={message} />)}</div> : null}
  </details>;
}

const completedAction: Record<string, string> = {
  "Checking working directory": "Checked working directory",
  "Checking types": "Checked types", "Checking code style": "Checked code style", "Inspecting files": "Inspected files", "Reading a web page": "Read web pages",
  "Updating task phase": "Updated task phase", "Updating phase notes": "Updated phase notes", "Updating task documentation": "Updated task documentation", "Updating task plan": "Updated task plan", "Renaming task": "Renamed task",
  "Updating task priority": "Updated task priority", "Updating task assignment": "Updated task assignment", "Updating task watchers": "Updated task watchers", "Reading question context": "Read question context",
  "Checking source changes": "Checked source changes", "Inspecting source history": "Inspected source history", "Managing worktrees": "Managed worktrees", "Staging source changes": "Staged source changes", "Committing source changes": "Committed source changes", "Publishing source changes": "Published source changes", "Fetching source updates": "Fetched source updates", "Merging source updates": "Merged source updates",
  "Reading files": "Read files", "Searching files": "Searched files", "Listing files": "Listed files", "Editing files": "Edited files",
  "Running checks": "Ran checks", "Building the app": "Built the app", "Running a command": "Ran commands", "Running a script": "Ran scripts",
  "Searching the web": "Searched the web", "Viewing an image": "Viewed an image", "Compacting context": "Compacted context",
  "Updating task": "Updated task", "Reading task": "Read task", "Finding tasks": "Found tasks", "Creating task": "Created task",
  "Starting task": "Started task", "Pausing task": "Paused task", "Submitting task result": "Submitted task result",
  "Reviewing task result": "Reviewed task result", "Assigning task": "Assigned task", "Contacting a colleague": "Contacted a colleague",
  "Checking scheduled tasks": "Checked scheduled tasks", "Scheduling follow-up": "Scheduled follow-up", "Updating follow-up": "Updated follow-up",
  "Working with another agent": "Worked with another agent",
  "Updating question context": "Updated question context", "Using a tool": "Used tools", "Using an Office tool": "Used Office tools", "Running Office tool": "Ran Office tools",
};

function WorkProcess({ items, defaultOpen, highlightedMessageId, recoveryStatus, activity, isCurrent, onRunShell }: { onRunShell?: (command: string) => void; isCurrent: boolean; activity?: WorkActivity | null; items: LiveSessionItem[]; defaultOpen: boolean; recoveryStatus?: string | null; highlightedMessageId?: string }) {
  const t = useUiText();
  const [open, setOpen] = useState(defaultOpen);
  const latestFinished = [...items].reverse().find(item => item.status === "completed" && item.workSummary && completedAction[item.workSummary.key]);
  const completed = !isCurrent && !activity && !recoveryStatus && latestFinished
    ? t(completedAction[latestFinished.workSummary!.key]) + (latestFinished.workSummary?.target ? ` · ${latestFinished.workSummary.target}` : "")
    : null;
  const report = activity?.report || (!isCurrent ? latestProgress(items) : null);
  const sourceLabel = report ? ({ commentary: "Last update", plan: "Plan update", summary: "Public summary" })[report.source] : null;
  const lastAction = activity?.lastAction;
  const actionLabel = lastAction ? completedAction[lastAction.key] || "Finished action" : activity?.key;
  const actionTarget = lastAction?.target || activity?.target;
  const action = activity && (activity.key !== "Working on the response" || !report || lastAction) ? activity.text || `${t(actionLabel!)}${actionTarget ? ` · ${actionTarget}` : ""}` : null;
  const line = [report ? `${t(sourceLabel!)}: ${report.text}` : null, completed || action, (activity?.parallel || 0) > 1 ? t("{count} actions in progress", { count: activity!.parallel! }) : null].filter(Boolean).join(" · ");
  const blocks: ({ message: LiveSessionItem; task?: ReturnType<typeof replyTask> } | { tools: LiveSessionItem[] })[] = [];
  let previousTaskId: string | undefined;
  for (const message of items) {
    const previous = blocks.at(-1);
    if (message.collaboration) continue;
    if (message.role !== "tool") {
      const task = replyTask(message.replyContext);
      blocks.push({ message, task: task?.taskId === previousTaskId ? undefined : task });
      previousTaskId = task?.taskId;
    }
    else if (previous && "tools" in previous) previous.tools.push(message);
    else blocks.push({ tools: [message] });
  }
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)} className="rounded-lg border border-white/10 bg-white/[0.025] px-3 py-2" aria-label={t("Work process")}>
    <summary className="cursor-pointer text-xs text-white/50"><span>{items.length ? t("Work process · {count} items", { count: items.length }) : t("Work process")}</span>{recoveryStatus || line ? <span role="status" className={`mt-1 block break-words [overflow-wrap:anywhere] ${recoveryStatus ? "text-amber-200" : "text-white/75"}`}>{recoveryStatus || line}</span> : null}</summary>
    {/* Hidden work logs can contain hundreds of Markdown blocks and images. */}
    {open && blocks.length ? <div className="mt-2 space-y-2 border-l border-white/15 pl-3">{blocks.map(block => "tools" in block ? <ToolCalls key={block.tools[0].id} items={block.tools} /> : <div key={block.message.id} data-message-id={block.message.id} data-search-match={block.message.id === highlightedMessageId || undefined} tabIndex={block.message.id === highlightedMessageId ? -1 : undefined}>
      {block.task ? <ReplyTaskLink task={block.task} /> : null}
      <MessageBody onRunShell={onRunShell} message={block.message} truncatedLabel={t("This message is long. View the rest in the desktop app.")} />
      <MessageTime timestamp={block.message.timestamp} />
    </div>)}</div> : null}
  </details>;
}

export const SessionTranscript = memo(function SessionTranscript({ messages, runtimeLabel, activeTurnId = null, recoveryStatus, workActivity, onForkFrom, forkDisabled = false, highlightedMessageId, onRunShell }: { onRunShell?: (command: string) => void; messages: LiveSessionItem[]; runtimeLabel?: string; activeTurnId?: string | null; recoveryStatus?: string | null; workActivity?: WorkActivity | null; onForkFrom?: (lastTurnId: string) => void; forkDisabled?: boolean; highlightedMessageId?: string }) {
  const t = useUiText();
  const visible = messages.filter(message => message.source !== "voice" && message.source !== "voice-delegation" && !message.collaboration);
  const answeredTurns = new Set(visible.filter(message => message.role === "assistant" && message.phase === "final_answer").map(message => message.turnId));
  const forkPoints = new Map<string, string>();
  for (const message of visible) {
    if (message.turnId && message.turnId !== activeTurnId && message.role === "assistant" && message.source !== "voice" && message.phase !== "commentary" && message.phase !== "partial_answer") forkPoints.set(message.turnId, message.id);
  }
  const blocks: ({ message: LiveSessionItem } | { group: { id: string; turnId?: string; items: LiveSessionItem[] } })[] = [];
  for (const message of visible) {
    if (message.role === "user" && !visibleUserText(message.content).trim() && !message.assets?.some(asset => asset.inline || asset.attached) && !message.attachmentNames?.length) continue;
    if (message.role === "tool" || message.phase === "commentary") {
      // Steers share a turn ID. Only adjacent work belongs in the same box,
      // otherwise new responses jump above the user message that prompted them.
      const previous = blocks.at(-1);
      if (message.turnId && previous && "group" in previous && previous.group.turnId === message.turnId) previous.group.items.push(message);
      else blocks.push({ group: { id: message.id, turnId: message.turnId, items: [message] } });
    } else blocks.push({ message });
  }
  // A turn may begin before its first public item. Do not reuse an earlier
  // completed group, including an earlier work run before a steer. Still-active
  // tools in the current steer segment surface in the bottom live WorkProcess
  // box so interim assistant progress messages do not hide them behind a 0-item box.
  if (activeTurnId && !answeredTurns.has(activeTurnId)) {
    let segmentStart = 0;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const block = blocks[i];
      if ("message" in block && block.message.role === "user" && (!block.message.turnId || block.message.turnId === activeTurnId)) {
        segmentStart = i + 1;
        break;
      }
    }
    const tail = blocks.at(-1);
    const tailIsActiveGroup = Boolean(tail && "group" in tail && tail.group.turnId === activeTurnId);
    const searchEnd = tailIsActiveGroup ? blocks.length - 1 : blocks.length;
    const surfaced: LiveSessionItem[] = [];
    for (let i = segmentStart; i < searchEnd; i++) {
      const block = blocks[i];
      if (!("group" in block) || block.group.turnId !== activeTurnId) continue;
      const remaining: LiveSessionItem[] = [];
      for (const item of block.group.items) {
        if (item.role === "tool" && item.status === "inProgress") surfaced.push(item);
        else remaining.push(item);
      }
      block.group.items = remaining;
    }
    if (surfaced.length) {
      for (let i = searchEnd - 1; i >= segmentStart; i--) {
        const block = blocks[i];
        if ("group" in block && !block.group.items.length) blocks.splice(i, 1);
      }
    }
    const updatedTail = blocks.at(-1);
    if (updatedTail && "group" in updatedTail && updatedTail.group.turnId === activeTurnId) {
      if (surfaced.length) updatedTail.group.items = [...surfaced, ...updatedTail.group.items];
    } else {
      blocks.push({ group: { id: `active:${activeTurnId}`, turnId: activeTurnId, items: surfaced } });
    }
  }
  return <>{blocks.map(block => {
    if ("group" in block) {
      const working = block === blocks.at(-1) && block.group.turnId === activeTurnId && !answeredTurns.has(block.group.turnId);
      // Reset the default only when work starts or the official answer begins.
      const highlight = block.group.items.some(item => item.id === highlightedMessageId) ? highlightedMessageId : undefined;
      return <WorkProcess onRunShell={onRunShell} key={`process:${block.group.id}:${working}:${highlight || ""}`} items={block.group.items} isCurrent={working} recoveryStatus={block === blocks.at(-1) ? recoveryStatus : null} activity={working && workActivity?.turnId === activeTurnId ? workActivity : null} defaultOpen={Boolean(highlight)} highlightedMessageId={highlight} />;
    }
    const author = block.message.role === "user" ? t("You") : runtimeLabel || t("Assistant");
    const escalation = block.message.role === "user" ? parseEscalationHeader(visibleUserText(block.message.content)) : null;
    const escalationLabel = escalation ? formatEscalationBadgeLabel(escalation.reason, t) : null;
    const articleClassName = block.message.role === "user"
      ? `session-user-message${escalation ? " rounded-xl border border-amber-400/50 bg-amber-950/25 p-2" : ""}`
      : "mr-2 rounded-lg border border-slate-500/40 bg-[#242932] px-3 py-2.5 text-slate-100";
    return <article key={block.message.id} data-message-id={block.message.id} data-escalation={escalation?.reason || undefined} data-search-match={block.message.id === highlightedMessageId || undefined} tabIndex={block.message.id === highlightedMessageId ? -1 : undefined} aria-label={author} className={articleClassName}>
    {block.message.role !== "user" || block.message.source === "voice" ? <div className="mb-1 text-[10px] font-semibold text-slate-300">{author}{block.message.source === "voice" ? ` · ${t("Voice")}` : ""}</div> : null}
    {escalationLabel && escalation ? <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs text-white/65">
      <span className="inline-flex items-center rounded border border-amber-400/60 bg-amber-500/20 px-1.5 py-0.5 font-medium text-amber-200" data-escalation-badge={escalation.reason}>{escalationLabel}</span>
    </div> : null}
    {block.message.role === "assistant" ? <ReplyTaskLink task={replyTask(block.message.replyContext)} /> : null}
    <MessageBody onRunShell={onRunShell} message={block.message} truncatedLabel={t("This message is long. View the rest in the desktop app.")} />
    <div className="session-message-footer">
      {onForkFrom && block.message.turnId && forkPoints.get(block.message.turnId) === block.message.id ? <button type="button" disabled={forkDisabled} onClick={() => onForkFrom(block.message.turnId!)} className="inline-flex min-h-8 min-w-0 items-center gap-1.5 rounded-md px-2 text-[11px] whitespace-nowrap text-slate-400 hover:bg-white/5 hover:text-teal-200 disabled:opacity-40" title={t("Keep this turn and earlier context; later messages are excluded.")}><GitFork size={13} className="shrink-0" aria-hidden="true" /><span className="truncate">{t("Fork from here")}</span></button> : null}
      <MessageTime timestamp={block.message.timestamp} />
    </div>
  </article>;
  })}</>;
});
