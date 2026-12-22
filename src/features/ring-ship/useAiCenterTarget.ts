"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { GatewayClient } from "@/lib/gateway/GatewayClient";

import type { RuntimeEntry, OfficeRuntimeProvider } from "../office/components/OfficeRuntimeSwitch";

export type AiUsageClient = Pick<GatewayClient, "call">;
type RuntimeClient = Pick<GatewayClient, "call" | "onEvent" | "onGap">;
type UsageTarget = { provider: "codex" | "antigravity" | "deepseek"; ready: boolean; revision?: string };
type TargetSignal = { providers?: RuntimeEntry[]; usageTarget?: UsageTarget; error?: unknown };

export function useAiCenterTarget(client: RuntimeClient | undefined, connected: boolean) {
  const [providers, setProviders] = useState<RuntimeEntry[]>([]);
  const select = useRef<(id: OfficeRuntimeProvider) => void>(() => {});
  const current = useRef<{ client: RuntimeClient; target: UsageTarget; failed: boolean } | null>(null);
  const [view, setView] = useState<typeof current.current>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useLayoutEffect(() => {
    current.current = null;
    setView(null); setProviders([]); setFailed(false);
    if (!client || !connected) return;
    let closed = false, generation = 0;
    let latest: TargetSignal | null = null;
    const update = (signal: unknown, requested?: OfficeRuntimeProvider) => {
      const payload = signal as TargetSignal | null;
      const options = payload?.providers?.filter(p => p.enabled);
      const selected = options?.find(p => p.id === (requested ?? current.current?.target.provider))
        ?? options?.find(p => p.ready && p.id === "codex") ?? options?.find(p => p.ready) ?? options?.[0];
      latest = payload;
      setProviders(options ?? []);
      if (options && !selected) { current.current = null; setView(null); setFailed(true); return true; }
      const target = selected ? { provider: selected.id, ready: selected.ready, revision: selected.revision } : payload?.usageTarget;
      if (!target || (target.provider !== "codex" && target.provider !== "antigravity" && target.provider !== "deepseek") ||
          typeof target.ready !== "boolean" || !selected && target.ready && typeof target.revision !== "string") return false;
      const last = current.current, failure = selected ? !!selected.error : !!payload?.error;
      if (last?.client === client && last.target.provider === target.provider && last.target.ready === target.ready &&
          last.target.revision === target.revision && last.failed === failure) return true;
      current.current = { client, target, failed: failure };
      setView(current.current); setFailed(false);
      return true;
    };
    select.current = id => { if (latest?.providers?.some(p => p.enabled && p.id === id)) update(latest, id); };
    const read = () => {
      const seq = ++generation;
      void client.call("office.runtime.status", {}).then(value => {
        if (!closed && seq === generation && !update(value)) setFailed(true);
      }).catch(() => { if (!closed && seq === generation) setFailed(true); });
    };
    const unsubscribe = client.onEvent(frame => {
      if (frame.event === "office.runtime.changed" && update(frame.payload)) generation++;
    });
    const unsubscribeGap = client.onGap(() => {
      latest = null; current.current = null; setView(null); setProviders([]); setFailed(false); read();
    });
    read();
    return () => { closed = true; select.current = () => {}; current.current = null; unsubscribe(); unsubscribeGap(); };
  }, [client, connected, attempt]);
  const signal = connected && view?.client === client ? view : null;
  const target = signal?.target;
  const scoped = useMemo<AiUsageClient | undefined>(() => {
    if (!client || !target?.ready) return undefined;
    const guard = () => {
      if (current.current?.client !== client || current.current.target !== target) throw new Error("AI Center backend changed");
    };
    return { async call<T>(method: string, params?: unknown) {
      guard();
      const input = method === "office.usage" || method === "office.usage.detail" || method === "office.resetCredit.consume"
        ? { ...(params as object), provider: target.provider, targetRevision: target.revision } : params;
      const result = await client.call<T>(method, input);
      guard();
      return result;
    } };
  }, [client, target]);
  return { target, scoped, providers, select: (id: OfficeRuntimeProvider) => select.current(id), failed: connected && (signal?.failed || !signal && failed), retry: () => setAttempt(n => n + 1) };
}
