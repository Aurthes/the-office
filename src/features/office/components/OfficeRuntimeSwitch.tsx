"use client";

import { useEffect, useState } from "react";
import { useUiText } from "@/lib/i18n/ui-language";
import type { SessionClient } from "./SessionControls";

type Provider = "codex" | "antigravity";
type RuntimeStatus = { target: { id: Provider; ready: boolean }; draining: { id: Provider }[]; error?: string; waiting?: "nativeQueue" };
function isStatus(value: unknown): value is RuntimeStatus {
  if (!value || typeof value !== "object" || !("target" in value)) return false;
  const status = value as RuntimeStatus;
  return (status.target?.id === "codex" || status.target?.id === "antigravity") &&
    typeof status.target.ready === "boolean" && Array.isArray(status.draining);
}
const labels: Record<Provider, string> = { codex: "Codex", antigravity: "Antigravity" };

export function OfficeRuntimeSwitch({ client, disabled }: { client: SessionClient; disabled: boolean }) {
  const t = useUiText();
  const [status, setStatus] = useState<RuntimeStatus>(), [error, setError] = useState(""), [pending, setPending] = useState(false);
  useEffect(() => {
    let open = true, notified = false;
    const off = client.onEvent?.(event => {
      if (event.event === "office.runtime.changed" && isStatus(event.payload)) { notified = true; setStatus(event.payload); }
    });
    const load = () => {
      notified = false;
      void client.call("office.runtime.status", {}).then(result => {
        if (open && !notified && isStatus(result)) setStatus(result);
      }).catch(() => {});
    };
    const offStatus = client.onStatus?.(state => { if (state === "connected") load(); });
    load();
    return () => { open = false; off?.(); offStatus?.(); };
  }, [client]);
  if (!status) return null;
  const next = status.target.id === "codex" ? "antigravity" : "codex";
  const change = async (provider: Provider) => {
    setError(""); setPending(true);
    try { await client.call("office.runtime.select", { provider }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setPending(false); }
  };
  return <section className="mb-2 flex flex-wrap items-center gap-2 text-xs" aria-label={t("Agent runtime")}>
    <span>{t("Agent runtime")} · {labels[status.target.id]}</span>
    <button className="min-h-10 rounded border border-white/20 px-2 disabled:opacity-40"
      disabled={disabled || pending || status.draining.some(backend => backend.id === next)} onClick={() => void change(next)}>
      {t("Switch backend")} · {labels[next]}
    </button>
    {status.error ? <button disabled={disabled || pending} onClick={() => void change(status.target.id)}>{t("Retry")}</button> : null}
    <span role="status">{status.waiting === "nativeQueue" ? t("Waiting for native queued input") :
      status.error ? t("Backend unavailable") : status.target.ready ? t("Ready") : t("Starting")}
      {status.draining.map(backend => <span key={backend.id}> · {labels[backend.id]} {t("finishing existing work")}</span>)}
    </span>
    {error || status.error ? <span role="alert">{error || status.error}</span> : null}
  </section>;
}
