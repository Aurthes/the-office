import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HighContextRefreshCue, SessionRefresh } from "../../src/features/office/components/SessionRefresh";
import { ExistingSessionPanel } from "../../src/features/office/components/ExistingSessionPanel";
import type { SessionClient } from "../../src/features/office/components/SessionControls";
import { setUiLanguage } from "../../src/lib/i18n/ui-language";

afterEach(() => {
  cleanup();
  setUiLanguage("en");
  vi.restoreAllMocks();
});

type MockStatus = {
  threadId: string;
  conversationVersion: number;
  stateRevision: number | null;
  lastTurnId: string | null;
  preparing: boolean;
  blockers: string[];
  automaticBlockers?: string[];
  checkpoint: null;
  operation: Record<string, unknown> | null;
  nextRequest?: { id: string } | null;
  totalContextTokens?: number | null;
  highContextThreshold?: number;
  highContext?: boolean;
  conversations: Array<{ version: number; current: boolean; retiredAt?: number; turnCount?: number }>;
};

function setup(options: {
  threadId?: string;
  status?: Partial<MockStatus>;
  saved?: { id?: string; revision?: number; sections?: Record<string, string>; continuation?: unknown };
  guidedImpl?: (params: { threadId: string; requestId: string }) => Promise<unknown>;
  historyPages?: Record<string, { messages: Array<{ id: string; role: string; content: string }>; nextCursor: string | null }>;
  onOpenAgentState?: () => void;
} = {}) {
  const threadId = options.threadId ?? "emp-1";
  const events = new Set<(event: { event: string; payload?: unknown }) => void>();
  let currentStatus: MockStatus = {
    threadId,
    conversationVersion: 2,
    stateRevision: 4,
    lastTurnId: "turn-9",
    preparing: false,
    blockers: [],
    automaticBlockers: [],
    checkpoint: null,
    operation: null,
    conversations: [
      { version: 1, current: false, turnCount: 12 },
      { version: 2, current: true, turnCount: 5 },
    ],
    ...options.status,
  };
  let currentState = {
    id: threadId,
    revision: 4,
    sections: {
      focus: "Ship guided refresh",
      decisions: "Keep UI minimal",
      followUp: "Verify live steps",
      links: "task://T502",
    },
    ...options.saved,
  };

  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === "session.refresh.status") return currentStatus;
    if (method === "agent.state.get") return currentState;
    if (method === "session.refresh.guided") {
      if (options.guidedImpl) return options.guidedImpl(params as { threadId: string; requestId: string });
      return {
        id: (params as { requestId: string }).requestId,
        guided: true,
        status: "completed",
        phase: "completed",
        conversationVersion: currentStatus.conversationVersion + 1,
        stateRevision: currentState.revision,
        stateUpdate: { status: "unchanged", beforeRevision: currentState.revision, afterRevision: currentState.revision },
        injection: { status: "sent", mode: "prime", turnId: "t-prime" },
      };
    }
    if (method === "session.history") {
      const p = params as { conversationVersion: number; cursor?: string };
      const key = `${p.conversationVersion}:${p.cursor ?? ""}`;
      return options.historyPages?.[key] ?? { messages: [], nextCursor: null };
    }
    return {};
  });

  const client: SessionClient = {
    call,
    onEvent: handler => {
      events.add(handler);
      return () => { events.delete(handler); };
    },
  };
  const onClose = vi.fn();
  const onIntent = vi.fn();
  const view = render(
    React.createElement(SessionRefresh, {
      client,
      threadId,
      onClose,
      onIntent,
      onOpenAgentState: options.onOpenAgentState,
    }),
  );

  const pushRefresh = (operation: Record<string, unknown>, targetThreadId = threadId) => {
    events.forEach(handler => handler({ event: "session.refresh", payload: { threadId: targetThreadId, operation } }));
  };

  return {
    view,
    call,
    onClose,
    onIntent,
    pushRefresh,
    setStatus: (patch: Partial<MockStatus>) => { currentStatus = { ...currentStatus, ...patch }; },
    setState: (patch: Partial<typeof currentState>) => { currentState = { ...currentState, ...patch }; },
  };
}

describe("SessionRefresh simplified one-click guided UI", () => {
  it("keeps Refresh session enabled despite busy execution, stale receipts, active tasks, terminals, schedules, and questions", async () => {
    const f = setup({
      status: {
        conversationVersion: 4,
        stateRevision: 3, // Even differs from saved.revision=4; must not lock guided refresh
        blockers: [
          "Current execution is active or unconfirmed",
          "A native delivery receipt is unconfirmed",
          "An inbox message or task report is pending or unconfirmed",
          "Current task responsibility in T462",
          "A workspace terminal is starting or active",
          "An enabled future schedule has no verified conversation-dependency boundary; keep the schedule unchanged",
          "An approval or question is unresolved",
        ],
      },
      saved: { revision: 4 },
    });

    await waitFor(() => expect(screen.getByText("Conversation v4 · Agent State r4")).toBeInTheDocument());
    const button = screen.getByRole("button", { name: "Refresh session" });
    expect(button).toBeEnabled();
    expect(screen.queryByText("Refresh unavailable until system blockers clear")).toBeNull();
    expect(f.call).toHaveBeenCalledWith("session.refresh.status", { threadId: "emp-1", requestId: undefined });
  });

  it("invokes session.refresh.guided, renders live 3-step WS progress transitions, clears intent, and reloads", async () => {
    let resolveGuided!: (op: Record<string, unknown>) => void;
    let guidedRequestId = "";
    const f = setup({
      guidedImpl: params => {
        guidedRequestId = params.requestId;
        return new Promise(resolve => { resolveGuided = resolve; });
      },
    });

    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh session" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Refresh session" }));

    await waitFor(() => expect(f.call).toHaveBeenCalledWith("session.refresh.guided", { threadId: "emp-1", requestId: expect.any(String) }));
    expect(f.call.mock.calls.some(([method]) => method === "session.refresh")).toBe(false);
    expect(screen.getByRole("button", { name: "Refreshing…" })).toBeDisabled();

    // 1. Interrupting active turn
    await act(async () => {
      f.pushRefresh({ id: guidedRequestId, guided: true, status: "preparing", phase: "interrupting", wasBusy: true });
    });
    expect(screen.getByText("Stopping active turn before saving Agent State…")).toBeInTheDocument();
    expect(f.view.container.querySelector('[data-step-key="state"]')).toHaveAttribute("data-step-state", "active");

    // 2. Updating Agent State
    await act(async () => {
      f.pushRefresh({ id: guidedRequestId, guided: true, status: "preparing", phase: "updating_state", wasBusy: true });
    });
    expect(screen.queryByText("Stopping active turn before saving Agent State…")).toBeNull();
    expect(f.view.container.querySelector('[data-step-key="state"]')).toHaveAttribute("data-step-state", "active");

    // 3. Refreshing conversation with updated state revision
    await act(async () => {
      f.pushRefresh({
        id: guidedRequestId,
        guided: true,
        status: "preparing",
        phase: "refreshing",
        stateUpdate: { status: "updated", beforeRevision: 4, afterRevision: 5 },
      });
    });
    expect(f.view.container.querySelector('[data-step-key="state"]')).toHaveAttribute("data-step-state", "done");
    expect(screen.getByText("r4 -> r5")).toBeInTheDocument();
    expect(f.view.container.querySelector('[data-step-key="refresh"]')).toHaveAttribute("data-step-state", "active");

    // 4. Injecting into fresh session
    await act(async () => {
      f.pushRefresh({
        id: guidedRequestId,
        guided: true,
        status: "preparing",
        phase: "injecting",
        conversationVersion: 3,
        stateUpdate: { status: "updated", beforeRevision: 4, afterRevision: 5 },
      });
    });
    expect(f.view.container.querySelector('[data-step-key="refresh"]')).toHaveAttribute("data-step-state", "done");
    expect(screen.getByText("v3")).toBeInTheDocument();
    expect(f.view.container.querySelector('[data-step-key="inject"]')).toHaveAttribute("data-step-state", "active");

    // 5. Completed with continued work
    const finalOp = {
      id: guidedRequestId,
      guided: true,
      status: "completed",
      phase: "completed",
      conversationVersion: 3,
      stateRevision: 5,
      stateUpdate: { status: "updated", beforeRevision: 4, afterRevision: 5 },
      injection: { status: "sent", mode: "continue", turnId: "turn-continued" },
    };
    f.setStatus({ conversationVersion: 3, stateRevision: 5, operation: finalOp });
    f.setState({ revision: 5 });

    await act(async () => {
      f.pushRefresh(finalOp);
      resolveGuided(finalOp);
    });

    await waitFor(() => expect(screen.getByText("Conversation v3 · Agent State r5")).toBeInTheDocument());
    expect(f.view.container.querySelector('[data-step-key="inject"]')).toHaveAttribute("data-step-state", "done");
    expect(screen.getByText("Resumed interrupted work")).toBeInTheDocument();
    expect(f.onIntent).toHaveBeenCalledWith(undefined);
    expect(screen.getByRole("button", { name: "Refresh session" })).toBeEnabled();
  });

  it("renders a non-blocking amber warning when stateUpdate.status is skipped and still completes refresh/prime", async () => {
    const f = setup({
      guidedImpl: async ({ requestId }) => ({
        id: requestId,
        guided: true,
        status: "completed",
        phase: "completed",
        conversationVersion: 3,
        stateRevision: 4,
        stateUpdate: { status: "skipped", beforeRevision: 4, afterRevision: 4, reason: "HTTP 400 from model" },
        injection: { status: "sent", mode: "prime", turnId: "turn-primed" },
      }),
    });

    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh session" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Refresh session" }));

    await waitFor(() => expect(screen.getByText("Primed and ready")).toBeInTheDocument());
    expect(f.view.container.querySelector('[data-step-key="state"]')).toHaveAttribute("data-step-state", "warn");
    const notice = screen.getByText(/State update skipped — refreshed using saved Agent State/);
    expect(notice).toHaveTextContent("HTTP 400 from model");
    expect(notice).toHaveClass("text-amber-300");
    expect(f.view.container.querySelector('[data-step-key="refresh"]')).toHaveAttribute("data-step-state", "done");
    expect(f.view.container.querySelector('[data-step-key="inject"]')).toHaveAttribute("data-step-state", "done");
  });

  it.each([
    "Native backend is not ready",
    "Office is stopping or the backend is reserved",
    "A voice call is starting or active",
    "Agent State is unavailable or invalid",
  ])("locks Refresh session on genuine system hard blocker: %s", async blocker => {
    const f = setup({
      status: { blockers: [blocker, "Current execution is active or unconfirmed"] },
    });

    await waitFor(() => expect(screen.getByText("Refresh unavailable until system blockers clear")).toBeInTheDocument());
    const button = screen.getByRole("button", { name: "Refresh session" });
    expect(button).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(blocker);
    expect(screen.getByRole("alert")).not.toHaveTextContent("Current execution is active or unconfirmed");
    fireEvent.click(button);
    expect(f.call.mock.calls.some(([method]) => method === "session.refresh.guided")).toBe(false);
  });

  it("displays clear reasons when a guided refresh ends blocked, cancelled, or uncertain", async () => {
    setup({
      guidedImpl: async ({ requestId }) => ({
        id: requestId,
        guided: true,
        status: "blocked",
        phase: "failed",
        reason: "Refresh could not start",
        reasons: ["Native backend is not ready"],
      }),
    });

    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh session" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Refresh session" }));

    await waitFor(() => expect(screen.getByText("Refresh blocked")).toBeInTheDocument());
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Refresh could not start");
    expect(alert).toHaveTextContent("Native backend is not ready");
  });

  it("renders unchanged state revision and injection failure warning cleanly", async () => {
    setup({
      guidedImpl: async ({ requestId }) => ({
        id: requestId,
        guided: true,
        status: "completed",
        phase: "completed",
        conversationVersion: 3,
        stateRevision: 4,
        stateUpdate: { status: "unchanged", beforeRevision: 4, afterRevision: 4 },
        injection: { status: "failed", mode: "prime", reason: "Backend disconnected after refresh" },
      }),
    });

    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh session" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Refresh session" }));

    await waitFor(() => expect(screen.getByText("r4")).toBeInTheDocument());
    expect(screen.getByText("v3")).toBeInTheDocument();
    expect(screen.getByText("Injection failed · Backend disconnected after refresh")).toBeInTheDocument();
  });

  it("preserves secondary controls, Agent State review, and read-only previous conversation pagination", async () => {
    const onOpenAgentState = vi.fn();
    const f = setup({
      onOpenAgentState,
      historyPages: {
        "1:": {
          messages: [{ id: "m2", role: "assistant", content: "Newer v1 message" }],
          nextCursor: "cursor-1",
        },
        "1:cursor-1": {
          messages: [{ id: "m1", role: "user", content: "Earlier v1 message" }],
          nextCursor: null,
        },
      },
    });

    await waitFor(() => expect(screen.getByRole("button", { name: "View or edit Agent State" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "View or edit Agent State" }));
    expect(onOpenAgentState).toHaveBeenCalledTimes(1);

    // Open collapsed Previous conversations and paginate
    fireEvent.click(screen.getByText(/Previous conversations · Read only/));
    fireEvent.click(screen.getByRole("button", { name: "v1 · 12 turns" }));

    await waitFor(() => expect(screen.getByText("Newer v1 message")).toBeInTheDocument());
    expect(f.call).toHaveBeenCalledWith("session.history", { threadId: "emp-1", conversationVersion: 1, limit: 40 });

    const loadEarlier = screen.getByRole("button", { name: "Load earlier messages" });
    fireEvent.click(loadEarlier);

    await waitFor(() => expect(screen.getByText("Earlier v1 message")).toBeInTheDocument());
    expect(screen.getByText("Newer v1 message")).toBeInTheDocument();
    expect(f.call).toHaveBeenCalledWith("session.history", { threadId: "emp-1", conversationVersion: 1, limit: 40, cursor: "cursor-1" });
    expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull();
  });

  it("renders Chinese translations when UI language is zh-CN", async () => {
    setUiLanguage("zh-CN");
    const f = setup({
      guidedImpl: async ({ requestId }) => ({
        id: requestId,
        guided: true,
        status: "completed",
        phase: "completed",
        conversationVersion: 3,
        stateRevision: 4,
        stateUpdate: { status: "skipped", beforeRevision: 4, afterRevision: 4 },
        injection: { status: "sent", mode: "prime", turnId: "t-zh" },
      }),
    });

    await waitFor(() => expect(screen.getByRole("button", { name: "刷新会话" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "刷新会话" }));
    await waitFor(() => expect(screen.getByText("已预热就绪")).toBeInTheDocument());
    expect(screen.getByText("更新员工状态")).toBeInTheDocument();
    expect(screen.getByText("注入到新会话")).toBeInTheDocument();
    expect(screen.getByText("已跳过状态更新 — 已使用既有员工状态完成刷新")).toBeInTheDocument();
    expect(f.call).toHaveBeenCalledWith("session.refresh.guided", { threadId: "emp-1", requestId: expect.any(String) });
  });

  it("renders a compact one-click high-context cue in SessionRefresh when highContext is true and invokes session.refresh.guided", async () => {
    const f = setup({
      status: {
        totalContextTokens: 185_000,
        highContextThreshold: 150_000,
        highContext: true,
      },
    });

    const cue = await screen.findByRole("button", { name: "185k · Refresh" });
    expect(cue).toHaveAttribute("data-high-context-cue", "true");
    expect(cue).toHaveAttribute("data-severity", "warn");

    fireEvent.click(cue);
    await waitFor(() => expect(f.call).toHaveBeenCalledWith("session.refresh.guided", { threadId: "emp-1", requestId: expect.any(String) }));
  });

  it("hides the high-context cue when highContext is false or preparing, and uses severe styling at >= 2x threshold", async () => {
    setup({
      status: {
        totalContextTokens: 120_000,
        highContextThreshold: 150_000,
        highContext: false,
      },
    });
    await waitFor(() => expect(screen.getByText("120k")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /120k · Refresh/ })).toBeNull();
    cleanup();

    setup({
      status: {
        totalContextTokens: 320_000,
        highContextThreshold: 150_000,
        highContext: true,
      },
    });
    const severeCue = await screen.findByRole("button", { name: "320k · Refresh" });
    expect(severeCue).toHaveAttribute("data-severity", "high");
    cleanup();

    setup({
      status: {
        totalContextTokens: 210_000,
        highContextThreshold: 150_000,
        highContext: true,
        preparing: true,
      },
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh session" })).toBeDisabled());
    expect(screen.queryByRole("button", { name: /210k · Refresh/ })).toBeNull();
  });

  it("renders HighContextRefreshCue for header usage without double-counting cachedInputTokens, hides during WS refresh, and triggers guided refresh", async () => {
    const events = new Set<(event: { event: string; payload?: unknown }) => void>();
    let resolveGuided!: (value: unknown) => void;
    const call = vi.fn((method: string) => {
      if (method === "session.refresh.guided") {
        return new Promise(resolve => { resolveGuided = resolve; });
      }
      return Promise.resolve({});
    });
    const client: SessionClient = {
      call,
      onEvent: handler => {
        events.add(handler);
        return () => { events.delete(handler); };
      },
    };

    // Below 150k with cachedInputTokens subset must NOT double-count or show cue.
    const low = render(React.createElement(HighContextRefreshCue, {
      client,
      threadId: "emp-1",
      tokenUsage: { last: { inputTokens: 110_000, cachedInputTokens: 90_000 } },
    }));
    expect(low.container.querySelector('[data-high-context-cue="true"]')).toBeNull();
    low.unmount();

    // At 210k -> renders compact "210k · Refresh" cue.
    render(React.createElement(HighContextRefreshCue, {
      client,
      threadId: "emp-1",
      tokenUsage: { last: { inputTokens: 210_000, cachedInputTokens: 160_000 } },
    }));
    const cue = screen.getByRole("button", { name: "210k · Refresh" });
    expect(cue).toBeInTheDocument();

    // Incoming WS refresh event hides the cue while refreshing, then restores on terminal failure.
    await act(async () => {
      events.forEach(handler => handler({ event: "session.refresh", payload: { threadId: "emp-1", operation: { id: "ext-1", status: "preparing" } } }));
    });
    expect(screen.queryByRole("button", { name: "210k · Refresh" })).toBeNull();

    await act(async () => {
      events.forEach(handler => handler({ event: "session.refresh", payload: { threadId: "emp-1", operation: { id: "ext-1", status: "failed" } } }));
    });
    const restored = screen.getByRole("button", { name: "210k · Refresh" });
    fireEvent.click(restored);
    await waitFor(() => expect(call).toHaveBeenCalledWith("session.refresh.guided", { threadId: "emp-1", requestId: expect.any(String) }));
    expect(screen.queryByRole("button", { name: "210k · Refresh" })).toBeNull();

    await act(async () => { resolveGuided({ status: "completed" }); });
  });

  it("shows usage on hover and triggers guided refresh on click from the context circle (without an extra header button next to Workspace)", async () => {
    const call = vi.fn(async (method: string) => {
      if (method === "session.inspect") {
        return {
          id: "agy-header-1",
          name: "AGY Worker",
          workspace: "/repo",
          project: "Office",
          status: "idle",
          runtime: "office",
          runtimeLabel: "Antigravity",
          controlsAvailable: true,
          capabilities: { nativeConversationTools: false, refresh: true, queue: true },
        };
      }
      if (method === "session.history") return { threadId: "agy-header-1", messages: [], nextCursor: null };
      if (method === "session.attach") {
        return {
          connected: true,
          version: 1,
          items: [],
          approvals: [],
          activeTurnId: null,
          tokenUsage: { last: { inputTokens: 210_000, outputTokens: 120 }, modelContextWindow: 1_048_576 },
        };
      }
      if (method === "session.refresh.guided") {
        return { status: "completed", phase: "completed" };
      }
      return { connected: true, items: [], approvals: [], activeTurnId: null };
    });

    render(React.createElement(ExistingSessionPanel, { client: { call }, threadId: "agy-header-1" }));
    const circleBtn = await screen.findByRole("button", { name: "Context usage — click to refresh conversation" });
    expect(screen.queryByRole("button", { name: "210k · Refresh" })).toBeNull();
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("210,000 input tokens / 1,048,576");
    expect(tooltip).toHaveTextContent("Click to save state & refresh");
    expect(circleBtn.className).toContain("text-amber-300");
    fireEvent.click(circleBtn);
    await waitFor(() => expect(call).toHaveBeenCalledWith("session.refresh.guided", { threadId: "agy-header-1", requestId: expect.any(String) }));
  });
});
