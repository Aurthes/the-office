"use client";
import { useEffect } from "react";
import type { SessionClient } from "../components/SessionControls";

export function useCompanyRosterSync(client: SessionClient, enabled: boolean,
  load: (options: { silent: boolean }) => Promise<void>, onRosterUpdated?: () => void) {
  useEffect(() => {
    if (!enabled) return;
    let stopped = false, busy = false, dirty = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      dirty = true;
      if (busy || stopped) return;
      clearTimeout(retry);
      busy = true;
      try {
        // Attention markers and their sound must arrive before the user
        // returns to this tab. Keep push reads active; chat deltas stay ignored.
        while (dirty && !stopped) {
          dirty = false;
          await load({ silent: true });
        }
      } catch {
        // Only reads are retried. A temporary read failure must not leave a
        // connected page stale just because the roster did not change again.
        if (!stopped) retry = setTimeout(() => void refresh(), 30000);
      }
      finally { busy = false; }
    };
    const unsubscribe = client.onEvent?.(event => {
      if (event.event === "roster.updated") {
        onRosterUpdated?.();
        void refresh();
      } else if (event.event === "office.runtime.changed") {
        void refresh();
      }
    });
    const offGap = client.onGap?.(() => void refresh());
    const visible = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    // Covers an event received between the initial snapshot and subscription.
    void refresh();
    return () => {
      stopped = true; clearTimeout(retry); unsubscribe?.(); offGap?.();
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [client, enabled, load, onRosterUpdated]);
}
