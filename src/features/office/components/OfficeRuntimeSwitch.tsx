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
  const change = async (params: { provider: Provider; enabled?: boolean; makeDefault?: boolean; retry?: boolean }) => {
    if (!client || !status) return;
    const request = ++generation.current;
    const result = await client.call(status.providers ? "office.runtime.configure" : "office.runtime.select", params);
    if (request === generation.current && isStatus(result)) setState({ client, status: result });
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
