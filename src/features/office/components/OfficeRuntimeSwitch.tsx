"use client";

import { useEffect, useRef, useState } from "react";
import { useUiText } from "@/lib/i18n/ui-language";
import type { SessionClient } from "./SessionControls";

export type OfficeRuntimeProvider = "codex" | "antigravity" | "deepseek";
type Provider = OfficeRuntimeProvider;
export type OfficeRuntimeStatus = { target: { id: Provider; ready: boolean }; draining: { id: Provider }[]; error?: string };
function isStatus(value: unknown): value is OfficeRuntimeStatus {
  if (!value || typeof value !== "object" || !("target" in value)) return false;
  const status = value as OfficeRuntimeStatus;
  return (status.target?.id === "codex" || status.target?.id === "antigravity" || status.target?.id === "deepseek") &&
    typeof status.target.ready === "boolean" && Array.isArray(status.draining);
}
const labels: Record<Provider, string> = { codex: "Codex", antigravity: "Antigravity", deepseek: "Claude Code · DeepSeek" };

export function useOfficeRuntimeStatus(client?: SessionClient, enabled = true): OfficeRuntimeStatus | undefined {
  const [state, setState] = useState<{ client: SessionClient; status: OfficeRuntimeStatus } | null>(null);
  useEffect(() => {
    if (!client || !enabled) return;
    let open = true, notified = false;
    const apply = (next: OfficeRuntimeStatus) => setState({ client, status: next });
    const off = client.onEvent?.(event => {
      if (event.event === "office.runtime.changed" && isStatus(event.payload)) { notified = true; apply(event.payload); }
    });
    const load = () => {
      notified = false;
      void client.call("office.runtime.status", {}).then(result => {
        if (open && !notified && isStatus(result)) apply(result);
      }).catch(() => {});
    };
    const offStatus = client.onStatus?.(status => { if (status === "connected") load(); });
    const offGap = client.onGap?.(() => load());
    load();
    return () => { open = false; off?.(); offStatus?.(); offGap?.(); };
  }, [client, enabled]);
  return enabled && state && state.client === client ? state.status : undefined;
}

export function useOfficeRuntimeProvider(client?: SessionClient, enabled = true): OfficeRuntimeProvider {
  return useOfficeRuntimeStatus(client, enabled)?.target.id ?? "codex";
}

export function OfficeRuntimeSwitch({ client, disabled, onProviderChange }: {
  client: SessionClient;
  disabled: boolean;
  onProviderChange?: (provider: OfficeRuntimeProvider) => void;
}) {
  const t = useUiText();
  const [status, setStatus] = useState<OfficeRuntimeStatus>(), [error, setError] = useState(""), [pending, setPending] = useState(false);
  const onProviderChangeRef = useRef(onProviderChange);
  useEffect(() => { onProviderChangeRef.current = onProviderChange; });
  useEffect(() => {
    let open = true, notified = false;
    const apply = (next: OfficeRuntimeStatus) => { setStatus(next); onProviderChangeRef.current?.(next.target.id); };
    const off = client.onEvent?.(event => {
      if (event.event === "office.runtime.changed" && isStatus(event.payload)) { notified = true; apply(event.payload); }
    });
    const load = () => {
      notified = false;
      void client.call("office.runtime.status", {}).then(result => {
        if (open && !notified && isStatus(result)) apply(result);
      }).catch(() => {});
    };
    const offStatus = client.onStatus?.(state => { if (state === "connected") load(); });
    const offGap = client.onGap?.(() => load());
    load();
    return () => { open = false; off?.(); offStatus?.(); offGap?.(); };
  }, [client]);
  if (!status) return null;
  const alternatives = (Object.keys(labels) as Provider[]).filter(id => id !== status.target.id);
  const change = async (provider: Provider) => {
    setError(""); setPending(true);
    try {
      const result = await client.call("office.runtime.select", { provider });
      if (isStatus(result)) { setStatus(result); onProviderChangeRef.current?.(result.target.id); }
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setPending(false); }
  };
  return <section className="mb-2 flex flex-wrap items-center gap-2 text-xs" aria-label={t("Agent runtime")}>
    <span>{t("Agent runtime")} · {labels[status.target.id]}</span>
    {alternatives.map(next => <button key={next} className="min-h-10 rounded border border-white/20 px-2 disabled:opacity-40"
      disabled={disabled || pending} onClick={() => void change(next)}>
      {t("Switch backend")} · {labels[next]}
    </button>)}
    {status.error ? <button disabled={disabled || pending} onClick={() => void change(status.target.id)}>{t("Retry")}</button> : null}
    <span role="status">{status.error ? t("Backend unavailable") : status.target.ready ? t("Ready") : t("Starting")}
      {status.draining.map(backend => <span key={backend.id}> · {labels[backend.id]} {t("Pending Close")}</span>)}
    </span>
    {error || status.error ? <span role="alert">{error || status.error}</span> : null}
  </section>;
}
