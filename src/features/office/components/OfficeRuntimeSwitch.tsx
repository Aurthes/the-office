"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { useUiText } from "@/lib/i18n/ui-language";
import type { SessionClient } from "./SessionControls";

export type OfficeRuntimeProvider = "codex" | "antigravity" | "deepseek";
type Provider = OfficeRuntimeProvider;
export type RuntimeEntry = { id: Provider; enabled: boolean; ready: boolean; revision?: string; error?: string };
export type OfficeRuntimeStatus = { providers?: RuntimeEntry[]; target: { id: Provider; ready: boolean }; draining: { id: Provider }[]; error?: string };
function isStatus(value: unknown): value is OfficeRuntimeStatus {
  if (!value || typeof value !== "object" || !("target" in value)) return false;
  const status = value as OfficeRuntimeStatus;
  return (status.target?.id === "codex" || status.target?.id === "antigravity" || status.target?.id === "deepseek") &&
    typeof status.target.ready === "boolean" && Array.isArray(status.draining) &&
    (status.providers === undefined || (Array.isArray(status.providers) && status.providers.every(p =>
      p && Object.hasOwn(runtimeLabels, p.id) && typeof p.ready === "boolean" && typeof p.enabled === "boolean")));
}
export const runtimeLabels: Record<Provider, string> = { codex: "Codex", antigravity: "Antigravity", deepseek: "Claude Code · DeepSeek" };

function useRuntime(client?: SessionClient, enabled = true) {
  const generation = useRef(0);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [state, setState] = useState<{ client: SessionClient; status: OfficeRuntimeStatus } | null>(null);
  useEffect(() => {
    if (!client || !enabled) return;
    let open = true;
    const invalidate = () => { generation.current++; };
    const apply = (next: OfficeRuntimeStatus) => {
      setFailed(false);
      setState({ client, status: next });
    };
    const off = client.onEvent?.(event => {
      if (event.event === "office.runtime.changed" && isStatus(event.payload)) { invalidate(); apply(event.payload); }
    });
    const load = () => {
      const request = ++generation.current;
      setState(null);
      setFailed(false);
      void client.call("office.runtime.status", {}).then(result => {
        if (!open || request !== generation.current) return;
        if (isStatus(result)) apply(result);
        else setFailed(true);
      }).catch(() => { if (open && request === generation.current) setFailed(true); });
    };
    const before = generation.current;
    const offStatus = client.onStatus?.(status => {
      if (status === "connected") load();
      else invalidate();
    });
    const offGap = client.onGap?.(load);
    if (generation.current === before) load();
    return () => { open = false; invalidate(); off?.(); offStatus?.(); offGap?.(); };
  }, [client, enabled, attempt]);
  const status = enabled && state?.client === client ? state?.status : undefined;
  const change = async (params: { provider: Provider; targetRevision?: string; enabled?: boolean; makeDefault?: boolean; retry?: boolean }) => {
    if (!client || !status) return;
    const request = ++generation.current;
    const result = await client.call(status.providers ? "office.runtime.configure" : "office.runtime.select", params);
    if (!isStatus(result)) return;
    if (request === generation.current) setState({ client, status: result });
    return result;
  };
  return { status, change, failed, retry: () => setAttempt(n => n + 1) };
}

export function useOfficeRuntimeStatus(client?: SessionClient, enabled = true): OfficeRuntimeStatus | undefined {
  return useRuntime(client, enabled).status;
}

export function useOfficeRuntimeProvider(client?: SessionClient, enabled = true): OfficeRuntimeProvider {
  return useOfficeRuntimeStatus(client, enabled)?.target.id ?? "codex";
}

export function OfficeRuntimeSwitch({ client, disabled, onProviderChange, renderSettings }: {
  client: SessionClient;
  disabled: boolean;
  onProviderChange?: (provider: OfficeRuntimeProvider) => void;
  renderSettings?: (provider: Provider, revision?: string) => ReactNode;
}) {
  const t = useUiText();
  const { status, change, failed, retry } = useRuntime(client);
  const [error, setError] = useState<{ id: Provider; message: string }>();
  const [pending, setPending] = useState(false);
  const onProviderChangeRef = useRef(onProviderChange);
  useEffect(() => { onProviderChangeRef.current = onProviderChange; });
  useEffect(() => { if (status) onProviderChangeRef.current?.(status.target.id); }, [status]);
  if (!status) return failed ? <p role="alert">{t("Backend unavailable")} <button disabled={disabled} onClick={retry}>{t("Retry")}</button></p>
    : <p role="status">{t(disabled ? "Backend not ready" : "Loading options…")}</p>;
  const configure = async (provider: Provider, options: { enabled?: boolean; makeDefault?: boolean; retry?: boolean } = {}) => {
    setError(undefined); setPending(true);
    try { await change({ provider, ...options }); }
    catch (cause) { setError({ id: provider, message: cause instanceof Error ? cause.message : String(cause) }); }
    finally { setPending(false); }
  };
  const button = "min-h-10 rounded border border-white/20 px-2 disabled:opacity-40";
  if (status.providers) {
    const enabledProviders = status.providers.filter(item => item.enabled);
    const ready = enabledProviders.filter(item => item.ready);
    return <section className="space-y-3 text-xs" aria-label={t("Agent runtime")}>
      {renderSettings && <BulkBackendSwitch client={client} change={change} providers={status.providers} disabled={disabled || pending} />}
      {status.providers.map(({ id, ready: available, enabled, revision, error: failure }) => {
        const draining = status.draining.some(item => item.id === id);
        const last = enabled && (available ? ready.length === 1 : enabledProviders.length === 1);
        return <section key={id} aria-label={runtimeLabels[id]} className="space-y-2 rounded-lg border border-white/15 p-2">
          <h3 className="font-medium">{runtimeLabels[id]} {status.target.id === id && <span className="text-cyan-200">· {t("Default for new sessions")}</span>}</h3>
          <div role="status">{t(draining ? "Pending Close" : !enabled ? "Disabled" : failure ? "Backend unavailable" : available ? "Ready" : "Starting")}</div>
          <div className="flex flex-wrap gap-2">
            <button className={button} disabled={disabled || pending || last} onClick={() => void configure(id, { enabled: !enabled })}>{t(enabled ? "Disable" : "Enable")}</button>
            {enabled && available && status.target.id !== id && <button className={button} disabled={disabled || pending} onClick={() => void configure(id, { makeDefault: true })}>{t("Make default")}</button>}
            {enabled && failure && <button className={button} disabled={disabled || pending} onClick={() => void configure(id, { retry: true })}>{t("Retry")}</button>}
          </div>
          {last && <p className="text-white/60">{t("Enable another backend before disabling this one.")}</p>}
          {failure && <p role="alert">{failure}</p>}
          {error?.id === id && <p role="alert">{error.message}</p>}
          {enabled && available && <div key={JSON.stringify([revision, disabled])}>{renderSettings?.(id, revision)}</div>}
        </section>;
      })}
    </section>;
  }
  const alternatives = (Object.keys(runtimeLabels) as Provider[]).filter(id => id !== status.target.id);
  return <section className="mb-2 flex flex-wrap items-center gap-2 text-xs" aria-label={t("Agent runtime")}>
    <span>{t("Agent runtime")} · {runtimeLabels[status.target.id]}</span>
    {alternatives.map(next => <button key={next} className="min-h-10 rounded border border-white/20 px-2 disabled:opacity-40"
      disabled={disabled || pending} onClick={() => void configure(next)}>
      {t("Switch backend")} · {runtimeLabels[next]}
    </button>)}
    {status.error ? <button disabled={disabled || pending} onClick={() => void configure(status.target.id)}>{t("Retry")}</button> : null}
    <span role="status">{status.error ? t("Backend unavailable") : status.target.ready ? t("Ready") : t("Starting")}
      {status.draining.map(backend => <span key={backend.id}> · {runtimeLabels[backend.id]} {t("Pending Close")}</span>)}
    </span>
    {error || status.error ? <span role="alert">{error?.message || status.error}</span> : null}
    <div key={status.target.id}>{renderSettings?.(status.target.id)}</div>
  </section>;
}

type AgentRoute = { threadId: string; name: string; routeRevision: string };
type SwitchResult = { status: "switched" | "already" | "skipped" | "failed"; reason?: string };
const resultLabels = { switched: "Switched", already: "Already on target", skipped: "Skipped", failed: "Failed" } as const;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

function BulkBackendSwitch({ client, providers, disabled, change }: {
  change: ReturnType<typeof useRuntime>["change"];
  client: SessionClient; providers: RuntimeEntry[]; disabled: boolean;
}) {
  const t = useUiText();
  const [provider, select] = useState<Provider>();
  const [confirmedDefault, setConfirmedDefault] = useState<Provider>();
  const [plan, setPlan] = useState<{ agents: AgentRoute[]; revision: string }>();
  const [results, setResults] = useState<(SwitchResult & AgentRoute)[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, [client]);
  const revision = providers.find(p => p.id === provider && p.enabled && p.ready)?.revision;
  const confirm = provider && plan && plan.revision === revision;
  const run = async () => {
    if (!provider || !revision || busy || disabled) return;
    const request = ++generation.current;
    const target = { provider, targetRevision: revision };
    setBusy(true);
    setError(undefined);
    setResults([]);
    setConfirmedDefault(undefined);
    try {
      if (!confirm) {
        const agents = await client.call("office.runtime.previewSwitch", target) as AgentRoute[];
        if (request === generation.current) setPlan({ agents, revision });
        return;
      }
      for (const agent of plan.agents) {
        if (request !== generation.current) return;
        const { threadId, routeRevision } = agent;
        let result: SwitchResult;
        try {
          result = await client.call("office.runtime.switchAgent", { ...target, threadId, routeRevision }) as SwitchResult;
        } catch (cause) {
          result = { status: "failed", reason: errorMessage(cause) };
        }
        if (request !== generation.current) return;
        setResults(rows => [...rows, { ...agent, ...result }]);
      }
      const updated = await change({ ...target, makeDefault: true });
      setPlan(undefined);
      if (updated?.target.id === provider && updated.target.ready) setConfirmedDefault(provider);
      else setError(t("New session default not confirmed. Review again."));
    } catch (cause) {
      setPlan(undefined);
      setError(confirm ? t("New session default not confirmed. Review again.") + " " + t(errorMessage(cause)) : errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  const button = "min-h-10 rounded border border-white/20 px-2 disabled:opacity-40";
  return <section className="space-y-2 rounded-lg border border-cyan-200/30 p-3">
    <label className="flex flex-wrap items-center gap-2">{t("Switch all agents to")}
      <select className={button + " bg-black"} disabled={disabled || busy} value={provider ?? ""}
        onChange={event => {
          select(event.target.value as Provider);
          setPlan(undefined); setResults([]); setError(undefined); setConfirmedDefault(undefined);
        }}>
        <option value="" disabled>{t("Choose backend")}</option>
        {providers.map(p => <option key={p.id} value={p.id} disabled={!p.enabled || !p.ready || !p.revision}>
          {runtimeLabels[p.id]}
        </option>)}
      </select>
    </label>
    <p>{t("Includes hidden chats. Uses role defaults and skips busy chats. Pending inbox messages will resume delivery. Keep this panel open until finished.")}</p>
    {confirm && !busy && <p>{t("Switch eligible chats to {backend} and make it the default for new sessions? {count} chats will be checked.", { backend: runtimeLabels[provider], count: plan.agents.length })}</p>}
    <div className="flex gap-2">
      <button type="button" className={button} disabled={disabled || busy || !revision}
        onClick={run}>{t(confirm ? "Confirm switch" : error || confirmedDefault || results.length ? "Review again" : "Review switch")}</button>
      {plan && !busy && <button type="button" className={button} onClick={() => setPlan(undefined)}>{t("Cancel")}</button>}
    </div>
    {confirmedDefault && <p role="status">{t("Default for new sessions set to {backend}.", { backend: runtimeLabels[confirmedDefault] })}</p>}
    {error && <p role="alert">{t(error)}</p>}
    {busy && <p role="status">{plan ? t("Checked {done} of {total}", { done: results.length, total: plan.agents.length }) : t("Loading options…")}</p>}
    {results.length > 0 && <div aria-live="polite" className="max-h-60 overflow-auto">
      {(Object.keys(resultLabels) as (keyof typeof resultLabels)[]).map(status => {
        const rows = results.filter(row => row.status === status);
        return <details key={status}>
          <summary className="cursor-pointer py-1">{t(resultLabels[status])} ({rows.length})</summary>
          <ul>{rows.map(row => <li className="break-words" key={row.threadId}>{row.name || row.threadId}{row.reason && " · " + t(row.reason)}</li>)}</ul>
        </details>;
      })}
    </div>}
  </section>;
}
