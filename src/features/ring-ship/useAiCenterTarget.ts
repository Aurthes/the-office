"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { GatewayClient } from "@/lib/gateway/GatewayClient";

export type AiUsageClient = Pick<GatewayClient, "call">;
type RuntimeClient = Pick<GatewayClient, "call" | "onEvent" | "onGap">;
type UsageTarget = { provider: "codex" | "antigravity" | "deepseek"; ready: boolean; revision?: string };
type TargetSignal = { usageTarget?: UsageTarget; error?: unknown };

export function useAiCenterTarget(client: RuntimeClient | undefined, connected: boolean) {
  const current = useRef<{ client: RuntimeClient; target: UsageTarget; failed: boolean } | null>(null);
  const [view, setView] = useState<typeof current.current>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useLayoutEffect(() => {
    current.current = null;
    setView(null); setFailed(false);
    if (!client || !connected) return;
    let closed = false, generation = 0;
    const update = (signal: unknown) => {
      const payload = signal as TargetSignal | null;
      const target = payload?.usageTarget;
      if (!target || (target.provider !== "codex" && target.provider !== "antigravity" && target.provider !== "deepseek") ||
          typeof target.ready !== "boolean" || target.ready && typeof target.revision !== "string") return false;
      const last = current.current, failure = !!payload?.error;
      if (last?.client === client && last.target.provider === target.provider && last.target.ready === target.ready &&
          last.target.revision === target.revision && last.failed === failure) return true;
      current.current = { client, target, failed: failure };
      setView(current.current); setFailed(false);
      return true;
    };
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
      current.current = null; setView(null); setFailed(false); read();
    });
    read();
    return () => { closed = true; current.current = null; unsubscribe(); unsubscribeGap(); };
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
  return { target, scoped, failed: connected && (signal?.failed || !signal && failed), retry: () => setAttempt(n => n + 1) };
}
