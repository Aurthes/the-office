"use client";

import { useEffect, useState } from "react";

export type CanvasFrameloop = "always" | "demand" | "never";

const LEADER_CHANNEL_NAME = "claw3d:3d-canvas-leader";
const HEARTBEAT_MS = 4_000;
const LEASE_TTL_MS = 10_000;

type LeaderMessage =
  | { type: "claim"; id: string; at: number }
  | { type: "heartbeat"; id: string; at: number }
  | { type: "release"; id: string };

export function computeCanvasFrameloop({
  hidden,
  occluded,
  isLeader,
}: {
  hidden: boolean;
  occluded: boolean;
  isLeader: boolean;
}): CanvasFrameloop {
  if (hidden || occluded) return "never";
  if (!isLeader) return "demand";
  return "always";
}

function createTabId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`;
}

export function useRenderActivity(channelName = LEADER_CHANNEL_NAME): {
  hidden: boolean;
  isLeader: boolean;
} {
  const [hidden, setHidden] = useState(() =>
    typeof document !== "undefined" ? document.visibilityState === "hidden" : false,
  );
  const [isLeader, setIsLeader] = useState(true);

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const tabId = createTabId();
    let leaderId: string | null = document.visibilityState === "hidden" ? null : tabId;
    let leaderAt = Date.now();
    let channel: BroadcastChannel | null = null;

    const syncLeader = (nextLeaderId: string | null) => {
      leaderId = nextLeaderId;
      setIsLeader(nextLeaderId === null || nextLeaderId === tabId);
    };

    const post = (message: LeaderMessage) => {
      try {
        channel?.postMessage(message);
      } catch {
        // Ignore closed or unavailable BroadcastChannel errors.
      }
    };

    const claim = () => {
      if (document.visibilityState === "hidden") return;
      leaderAt = Date.now();
      syncLeader(tabId);
      post({ type: "claim", id: tabId, at: leaderAt });
    };

    const release = () => {
      if (leaderId === tabId) {
        leaderId = null;
        post({ type: "release", id: tabId });
      }
    };

    if (typeof BroadcastChannel !== "undefined") {
      try {
        channel = new BroadcastChannel(channelName);
        channel.onmessage = (event: MessageEvent<LeaderMessage>) => {
          const msg = event.data;
          if (!msg || typeof msg !== "object" || msg.id === tabId) return;
          if (msg.type === "claim" || msg.type === "heartbeat") {
            leaderAt = Date.now();
            syncLeader(msg.id);
          } else if (msg.type === "release" && leaderId === msg.id) {
            leaderId = null;
            if (document.visibilityState !== "hidden") claim();
            else setIsLeader(false);
          }
        };
      } catch {
        channel = null;
      }
    }

    const onVisibility = () => {
      const nextHidden = document.visibilityState === "hidden";
      setHidden(nextHidden);
      if (nextHidden) release();
      else claim();
    };

    const onInteract = () => {
      if (document.visibilityState !== "hidden" && leaderId !== tabId) claim();
    };

    const onPageHide = () => release();

    const heartbeat = window.setInterval(() => {
      const now = Date.now();
      if (document.visibilityState === "hidden") return;
      if (leaderId === tabId) {
        leaderAt = now;
        post({ type: "heartbeat", id: tabId, at: now });
      } else if (leaderId === null || now - leaderAt >= LEASE_TTL_MS) {
        claim();
      }
    }, HEARTBEAT_MS);

    if (document.visibilityState !== "hidden") claim();
    else setIsLeader(false);

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onInteract);
    window.addEventListener("pointerdown", onInteract, { passive: true });
    window.addEventListener("keydown", onInteract, { passive: true });
    window.addEventListener("wheel", onInteract, { passive: true });
    window.addEventListener("pagehide", onPageHide);

    return () => {
      window.clearInterval(heartbeat);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onInteract);
      window.removeEventListener("pointerdown", onInteract);
      window.removeEventListener("keydown", onInteract);
      window.removeEventListener("wheel", onInteract);
      window.removeEventListener("pagehide", onPageHide);
      release();
      try {
        channel?.close();
      } catch {
        // Ignore close errors.
      }
    };
  }, [channelName]);

  return { hidden, isLeader };
}
