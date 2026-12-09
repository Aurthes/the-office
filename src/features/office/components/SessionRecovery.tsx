import { useUiText } from "@/lib/i18n/ui-language";

export type ModelRecovery = {
  layer: "model"; turnId: string; phase: "reconnecting" | "retrying" | "retry_observed" | "failed" | "action_required" | "rate_limited";
  code: string | null; message: string; willRetry: boolean;
  additionalDetails?: string | null; source?: "native-error" | "native-diagnostic" | "acp-warning" | "agy-db";
  attempt: number | null; maxAttempts: number | null; nextRetryAt: number | null;
};
export type RecoveryState = {
  modelRecovery?: ModelRecovery | null; retryAt?: number | null; retrying?: boolean; retryExhausted?: boolean;
  retryAttempt?: number; retryMaxAttempts?: number; retryStopped?: boolean; error?: string | null;
};
export type SessionStreamError = { kind: "transport" | "subscription"; message: string };

export function recoveryLabel(state: RecoveryState | null, streamError: SessionStreamError | null = null) {
  if (streamError) return streamError.kind === "transport" ? "Office connection problem" : "Could not open the session";
  if (state?.retryAt) return state.retrying ? "Office · Retrying the session…" : "Office · Waiting to retry";
  if (state?.retryExhausted) return "Office · Automatic retry failed";
  if (state?.modelRecovery) {
    if (state.retryStopped) return "Model · Recovery stopped";
    if (state.modelRecovery.phase === "retry_observed") return "Native retry observed · Current wait unconfirmed";
    if (state.modelRecovery.phase === "action_required") {
      return state.modelRecovery.code === "invalid_argument" || state.modelRecovery.code === "request_rejected"
        ? "Model request failed"
        : "Model · Sign-in or access needs attention";
    }
    if (state.modelRecovery.phase === "rate_limited") return "Model · Rate or usage limit";
    if (state.modelRecovery.phase === "retrying") return "Model request problem · Retrying…";
    return state.modelRecovery.phase === "reconnecting" ? "Model connection problem · Reconnecting…" : "Model request failed";
  }
  return null;
}
export function recoveryWaiting(state: RecoveryState | null, streamError: SessionStreamError | null = null) {
  return !streamError && Boolean(state?.retryAt || state?.modelRecovery?.willRetry && !state.retryStopped);
}
export function SessionRecoveryDetails({ state, streamError, seconds }: { state: RecoveryState | null; streamError: SessionStreamError | null; seconds: number }) {
  const t = useUiText();
  const label = recoveryLabel(state, streamError);
  const issue = state?.modelRecovery;
  const message = streamError?.message || issue?.message || state?.error;
  const details = !streamError && issue?.additionalDetails !== message ? issue?.additionalDetails : null;
  if (!label && !state?.error) return null;
  const waiting = recoveryWaiting(state, streamError);
  return <div role={waiting ? "status" : "alert"} className={`mt-2 min-w-0 space-y-1 rounded-lg border p-2 text-xs ${waiting ? "border-amber-400/30 bg-amber-400/10 text-amber-100" : "border-rose-400/30 bg-rose-400/10 text-rose-200"}`} data-session-recovery>
    {label ? <p className="font-semibold break-words">{t(label)}</p> : null}
    {state?.retryAt ? <p>{state.retrying ? t("Retrying the session…") : t("Retrying in {seconds} seconds…", { seconds })}
      {state.retryAttempt !== undefined && state.retryMaxAttempts !== undefined ? <> · {t("Attempt {attempt} of {max}", { attempt: state.retryAttempt, max: state.retryMaxAttempts })}</> : null}</p> : null}
    {state?.retryExhausted ? <p>{t("Automatic retry stopped after 3 attempts.")}</p> : null}
    {state?.modelRecovery && !state.retryAt && !state.retryStopped && state.modelRecovery.willRetry ? <p>{state.modelRecovery.attempt != null && state.modelRecovery.maxAttempts != null ? <>{t("Native retry {attempt} of {max}", { attempt: state.modelRecovery.attempt, max: state.modelRecovery.maxAttempts })} · {t("Next native retry time is not available.")}</> : t("Native retry count and next retry time are not available.")}</p> : null}
    {message ? <p className="break-words [overflow-wrap:anywhere]">{message}</p> : null}
    {details ? <p className="break-words [overflow-wrap:anywhere]">{details}</p> : null}
  </div>;
}
