import React from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeCanvasFrameloop, useRenderActivity } from "../../src/features/ring-ship/useRenderActivity";
import {
  ExistingSessionPanel,
  MAX_SYNC_PAGES,
  trimLiveMessages,
  trimRetiredSegments,
} from "../../src/features/office/components/ExistingSessionPanel";
import {
  MAX_RETAINED_INACTIVE_PANELS,
  RetainedSessionPanels,
} from "../../src/features/office/components/RetainedSessionPanels";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("3D canvas render activity & multi-tab governance", () => {
  it("computes frameloop as never when hidden/occluded, demand when non-leader, always when active leader", () => {
    expect(computeCanvasFrameloop({ hidden: true, occluded: false, isLeader: true })).toBe("never");
    expect(computeCanvasFrameloop({ hidden: false, occluded: true, isLeader: true })).toBe("never");
    expect(computeCanvasFrameloop({ hidden: false, occluded: false, isLeader: false })).toBe("demand");
    expect(computeCanvasFrameloop({ hidden: false, occluded: false, isLeader: true })).toBe("always");
  });

  it("elects latest visible tab via BroadcastChannel and demotes older tabs", () => {
    const channels = new Set<{ name: string; onmessage: ((event: MessageEvent) => void) | null }>();
    class FakeBroadcastChannel {
      name: string;
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(name: string) {
        this.name = name;
        channels.add(this);
      }
      postMessage(data: unknown) {
        for (const peer of channels) {
          if (peer !== this && peer.name === this.name) {
            peer.onmessage?.({ data } as MessageEvent);
          }
        }
      }
      close() {
        channels.delete(this);
      }
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);

    function Probe({ label }: { label: string }) {
      const { hidden, isLeader } = useRenderActivity("test-channel");
      return React.createElement("div", { "data-testid": label }, `${hidden ? "hidden" : "visible"}:${isLeader ? "leader" : "follower"}`);
    }

    const tab1 = render(React.createElement(Probe, { label: "tab1" }));
    expect(screen.getByTestId("tab1")).toHaveTextContent("visible:leader");

    const tab2 = render(React.createElement(Probe, { label: "tab2" }));
    expect(screen.getByTestId("tab2")).toHaveTextContent("visible:leader");
    expect(screen.getByTestId("tab1")).toHaveTextContent("visible:follower");

    // Closing tab2 releases leadership back to tab1 immediately.
    act(() => tab2.unmount());
    expect(screen.getByTestId("tab1")).toHaveTextContent("visible:leader");
    tab1.unmount();
  });
});

describe("ExistingSessionPanel & RetainedSessionPanels memory bounds", () => {
  it("trimLiveMessages trims oldest unprotected messages while preserving delivery and activeTurnId items", () => {
    const msgs = [
      { id: "m1", role: "user" as const, content: "old 1", turnId: "t1" },
      { id: "m2", role: "user" as const, content: "pending send", delivery: "sending" as const },
      { id: "m3", role: "assistant" as const, content: "active turn", turnId: "t-active" },
      { id: "m4", role: "assistant" as const, content: "old 2", turnId: "t2" },
      { id: "m5", role: "assistant" as const, content: "latest", turnId: "t3" },
    ];
    const res = trimLiveMessages(msgs, "t-active", 3);
    expect(res.trimmed).toBe(true);
    expect(res.messages.map(m => m.id)).toEqual(["m2", "m3", "m5"]);
  });

  it("trimRetiredSegments bounds segment count and total retired messages", () => {
    const segments = [
      { key: "0:1", runtimeIndex: 0, version: 1, messages: [{ id: "a", role: "assistant" as const, content: "a" }] },
      { key: "0:2", runtimeIndex: 0, version: 2, messages: [{ id: "b1", role: "assistant" as const, content: "b1" }, { id: "b2", role: "assistant" as const, content: "b2" }] },
      { key: "0:3", runtimeIndex: 0, version: 3, messages: [{ id: "c1", role: "assistant" as const, content: "c1" }, { id: "c2", role: "assistant" as const, content: "c2" }] },
    ];
    const kept = trimRetiredSegments(segments, 2, 3);
    expect(kept.map(s => s.key)).toEqual(["0:2", "0:3"]);
    expect(kept.flatMap(s => s.messages.map(m => m.id))).toEqual(["b2", "c1", "c2"]);
  });

  it("defers readMetadata on roster.updated while hidden and flushes once when reactivated", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const listeners = new Set<(event: { event: string; payload?: unknown }) => void>();
    const inspectCalls: string[] = [];
    const client = {
      call: vi.fn(async (method: string, params: unknown) => {
        const p = params as { threadId: string };
        if (method === "session.inspect") {
          inspectCalls.push(p.threadId);
          return { id: p.threadId, name: "Agent A", project: "P", workspace: "/repo", controlsAvailable: false, capabilities: { subagents: false, queue: false } };
        }
        if (method === "session.history") {
          return { threadId: p.threadId, messages: [{ id: "m1", role: "assistant", content: "hi" }], nextCursor: null };
        }
        return {};
      }),
      onEvent: (fn: (event: { event: string; payload?: unknown }) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };

    const view = render(React.createElement(ExistingSessionPanel, { client, threadId: "A", active: true }));
    await waitFor(() => expect(inspectCalls).toHaveLength(1));

    // Switch panel to hidden: roster updates must NOT trigger session.inspect.
    view.rerender(React.createElement(ExistingSessionPanel, { client, threadId: "A", active: false }));
    act(() => {
      for (const fn of listeners) fn({ event: "roster.updated" });
      for (const fn of listeners) fn({ event: "office.runtime.changed" });
    });
    expect(inspectCalls).toHaveLength(1);

    // Reactivate panel: dirty metadata flushes exactly once.
    view.rerender(React.createElement(ExistingSessionPanel, { client, threadId: "A", active: true }));
    await waitFor(() => expect(inspectCalls).toHaveLength(2));
  });

  it("caps sync pagination to MAX_SYNC_PAGES on reconnect without looping forever", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const statusListeners = new Set<(status: "disconnected" | "connecting" | "connected") => void>();
    let historyCalls = 0;
    const client = {
      call: vi.fn(async (method: string, params: unknown) => {
        const p = params as { threadId: string; cursor?: string };
        if (method === "session.inspect") {
          return { id: p.threadId, name: "Agent A", project: "P", workspace: "/repo", controlsAvailable: false, capabilities: { subagents: false, queue: false } };
        }
        if (method === "session.history") {
          historyCalls++;
          const id = `page-${historyCalls}`;
          return {
            threadId: p.threadId,
            messages: [{ id, role: "assistant", content: id }],
            nextCursor: `cursor-${historyCalls}`,
          };
        }
        return {};
      }),
      onStatus: (fn: (status: "disconnected" | "connecting" | "connected") => void) => {
        statusListeners.add(fn);
        return () => { statusListeners.delete(fn); };
      },
    };

    render(React.createElement(ExistingSessionPanel, { client, threadId: "A", active: true }));
    await waitFor(() => expect(historyCalls).toBe(1));

    // Simulate disconnect -> reconnect where server returns disjoint pages indefinitely.
    act(() => {
      for (const fn of statusListeners) fn("disconnected");
      for (const fn of statusListeners) fn("connected");
    });

    await waitFor(() => expect(historyCalls).toBe(1 + MAX_SYNC_PAGES));
  });

  it("RetainedSessionPanels caps non-focused inactive panels to MAX_RETAINED_INACTIVE_PANELS", () => {
    const ids = ["A", "B", "C", "D", "E", "F", "G"];
    const make = (activeId: string | null) => React.createElement(RetainedSessionPanels, {
      activeId,
      sessionIds: ids,
      renderPanel: (id) => React.createElement("div", { "data-testid": `panel-${id}` }, id),
    });

    const view = render(make("A"));
    for (const id of ids.slice(1)) {
      view.rerender(make(id));
    }
    // Active panel ("G") + at most MAX_RETAINED_INACTIVE_PANELS inactive panels remain mounted.
    const mounted = ids.filter(id => screen.queryByTestId(`panel-${id}`) !== null);
    expect(mounted.length).toBe(1 + MAX_RETAINED_INACTIVE_PANELS);
    expect(mounted).toContain("G");
    expect(mounted).not.toContain("A");
    expect(mounted).not.toContain("B");
  });
});
