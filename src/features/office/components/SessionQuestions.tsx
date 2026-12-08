"use client";
import { useRef, useState } from "react";
import type { SessionClient } from "./SessionControls";
import { useUiText } from "@/lib/i18n/ui-language";
export type SessionQuestionRequest = { requestId: string; submitted?: boolean; questions: { id: string; header?: string; question: string; defaultAnswer?: string; isOther?: boolean; isSecret?: boolean; isMultiSelect?: boolean; options?: { label: string; description?: string }[] | null }[] };
export function SessionQuestions({ client, threadId, request }: { client: SessionClient; threadId: string; request: SessionQuestionRequest }) {
  const t = useUiText();
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [multi, setMulti] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false), [submitted, setSubmitted] = useState(false), [error, setError] = useState("");
  const sending = useRef(false), nonce = useRef(crypto.randomUUID());
  const disabled = busy || submitted || request.submitted;
  const complete = (values: Record<string, string>, multiValues: Record<string, string[]> = multi, otherValues: Record<string, boolean> = other) =>
    request.questions.every(q => q.isMultiSelect
      ? (multiValues[q.id]?.length ?? 0) > 0 || (Boolean(otherValues[q.id]) && Boolean(values[q.id]?.trim()))
      : Boolean(values[q.id]?.trim()));
  const requiresSubmit = request.questions.some(q => !q.options?.length || q.isMultiSelect || other[q.id]);
  const submit = async (values: Record<string, string>, multiValues: Record<string, string[]> = multi, otherValues: Record<string, boolean> = other) => {
    if (sending.current || disabled || !complete(values, multiValues, otherValues)) return;
    sending.current = true; setBusy(true); setError("");
    try {
      const payload = Object.fromEntries(request.questions.map(q => {
        if (!q.isMultiSelect) return [q.id, values[q.id]];
        const picked = [...(multiValues[q.id] || [])];
        const custom = otherValues[q.id] ? (values[q.id] || "").trim() : "";
        if (custom && !picked.includes(custom)) picked.push(custom);
        return [q.id, picked];
      }));
      await client.call("session.question.reply", { threadId, promptId: request.requestId, requestId: nonce.current, answers: payload });
      setSubmitted(true);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Answer not confirmed. Check before retrying."); }
    finally { sending.current = false; setBusy(false); }
  };
  const choose = (id: string, value: string, isMultiSelect?: boolean) => {
    if (sending.current || disabled) return;
    if (isMultiSelect) {
      const current = multi[id] || [];
      const nextMulti = { ...multi, [id]: current.includes(value) ? current.filter(item => item !== value) : [...current, value] };
      setMulti(nextMulti);
      return;
    }
    const next = { ...answers, [id]: value }, custom = { ...other, [id]: false };
    setAnswers(next); setOther(custom);
    // Native requests accept one answer batch. Never send an untouched default
    // or custom text that the user has not explicitly submitted.
    if (request.questions.every(q => q.options?.length && !q.isMultiSelect && !custom[q.id]) && complete(next, multi, custom)) void submit(next, multi, custom);
  };
  return <form aria-label={t("Waiting for your answer")} aria-busy={busy} className="mb-3 rounded-lg border border-amber-300/30 bg-amber-300/5 p-3" onSubmit={event => {
    event.preventDefault(); if (requiresSubmit) void submit(answers, multi, other);
  }}>
    <p className="mb-2 text-xs font-semibold text-amber-200">{t("! Waiting for your answer")}</p>
    <fieldset disabled={disabled} className="space-y-3">
      {request.questions.map(q => <fieldset key={q.id} className="min-w-0 space-y-1.5">
        <legend className="mb-1 whitespace-pre-wrap text-sm text-white">
          {q.question}
          {q.isMultiSelect ? <span className="ml-1.5 text-xs font-normal text-amber-200/80">({t("Select all that apply")})</span> : null}
        </legend>
        {q.options?.map(option => {
          const selected = q.isMultiSelect ? Boolean(multi[q.id]?.includes(option.label)) : (!other[q.id] && answers[q.id] === option.label);
          return <button key={option.label} type="button" aria-pressed={selected} onClick={() => choose(q.id, option.label, q.isMultiSelect)} className={"flex w-full items-start gap-2 rounded border p-2 text-left text-sm hover:bg-white/5 disabled:opacity-50 " + (selected ? "border-amber-300/50 bg-amber-300/10" : "border-white/10")}>
            {q.isMultiSelect ? <span aria-hidden="true" className={"mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[11px] leading-none " + (selected ? "border-amber-300 bg-amber-300 text-black" : "border-white/30 text-transparent")}>✓</span> : null}
            <span className="min-w-0 break-words">{option.label}{option.description ? <span className="mt-1 block text-xs text-white/50">{option.description}</span> : null}</span>
          </button>;
        })}
        {q.isOther && q.options?.length ? <button type="button" aria-pressed={Boolean(other[q.id])} onClick={() => {
          if (q.isMultiSelect) {
            const nextOpen = !other[q.id];
            setOther(v => ({ ...v, [q.id]: nextOpen }));
            if (!nextOpen) setAnswers(v => ({ ...v, [q.id]: "" }));
          } else {
            setOther(v => ({ ...v, [q.id]: true }));
            if (!other[q.id]) setAnswers(v => ({ ...v, [q.id]: "" }));
          }
        }} className="flex min-h-9 items-center gap-2 p-2 text-sm text-white/70 hover:text-white">{t("Custom answer")}</button> : null}
        {!q.options?.length || other[q.id] ? <input aria-label={q.question} type={q.isSecret ? "password" : "text"} autoComplete="off" required={!q.isMultiSelect || !(multi[q.id]?.length)} maxLength={8000} value={answers[q.id] || ""} onChange={event => setAnswers(v => ({ ...v, [q.id]: event.target.value }))} className="min-h-10 w-full rounded border border-white/20 bg-black/20 px-2 text-sm" /> : null}
      </fieldset>)}
      {requiresSubmit ? <button type="submit" disabled={!complete(answers, multi, other)} className="min-h-9 rounded bg-amber-300 px-3 text-xs text-black disabled:opacity-40">{busy ? t("Submitting…") : t("Submit answer")}</button> : null}
    </fieldset>
    {busy || submitted || request.submitted ? <p role="status" className="mt-2 text-xs text-white/60">{busy ? t("Submitting…") : t("Answer submitted. Waiting for the session to confirm.")}</p> : null}
    {error ? <p role="alert" className="mt-2 break-words text-xs text-amber-100">{t(error)}</p> : null}
  </form>;
}
