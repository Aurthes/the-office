"use client";
import { useContext } from "react";
import { SessionTaskContext } from "./SessionTaskContext";
import { useUiText } from "@/lib/i18n/ui-language";
export type TaskContinuation = { version: 1; historySource?: {employeeId: string; conversationVersion: number; turnId: string | null}; tasks: { taskId: string; code: string; title: string; revision: number; source: string; next: string; phases: {id: string; title: string; status: string; notes: string}[]; waitingFor: {employeeId: string; employeeName?: string; phaseId: string | null; kind: string}[] }[] };
export function AgentTaskContinuation({ value }: { value?: TaskContinuation }) {
  const t = useUiText(), openTask = useContext(SessionTaskContext);
  if (!value?.tasks.length) return null;
  return <details className="min-w-0 rounded border border-current/20 p-3">
    <summary>{t("Saved task continuation")}</summary>
    <p className="mt-2 text-xs">{t("Saved task facts and source links accompany your notes. No business conclusions are generated.")}</p>
    {value.historySource ? <p className="mt-2 text-xs break-words">{t("Previous conversations · Read only")} · v{value.historySource.conversationVersion} · {value.historySource.turnId}</p> : null}
    {value.tasks.map(task => <div key={task.taskId} className="mt-3 min-w-0 space-y-1 break-words [overflow-wrap:anywhere]">
      {openTask ? <button type="button" className="underline" onClick={() => openTask(task.taskId)}>{task.code} · {task.title}</button> : <strong>{task.code} · {task.title}</strong>}
      {task.phases.map(phase => <p key={phase.id}>{phase.title} · {t(phase.status)}{phase.notes ? ` — ${phase.notes}` : ""}</p>)}
      {task.waitingFor.map((wait, i) => <p key={i}>{t(wait.kind)} · {wait.employeeName || wait.employeeId}</p>)}
      <p className="text-xs">{t(task.next)}</p><p className="text-xs">{task.source} · r{task.revision}</p>
    </div>)}
  </details>;
}
