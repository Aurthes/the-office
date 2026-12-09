import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionControls, type SessionClient } from "../../src/features/office/components/SessionControls";
import { recoveryLabel } from "../../src/features/office/components/SessionRecovery";
import { SessionTranscript } from "../../src/features/office/components/SessionTranscript";
afterEach(() => { cleanup(); vi.useRealTimers(); });
const modelRecovery = { layer: "model" as const, turnId: "current", phase: "reconnecting" as const, message: "Connection failed", code: "responseStreamConnectionFailed", willRetry: true, attempt: null, maxAttempts: null, nextRetryAt: null };
function fixture(threadId = "faulty") {
  let subscriptionId = "", version = 0, currentThread = threadId;
  const events = new Set<(event: { event: string; payload?: unknown }) => void>();
  const statuses = new Set<(status: "connected" | "connecting" | "disconnected") => void>();
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === "session.subscribe") { const p = params as { subscriptionId: string; threadId: string }; subscriptionId = p.subscriptionId; currentThread = p.threadId; }
    return {};
  });
  const client: SessionClient = { call, onEvent: handler => { events.add(handler); return () => { events.delete(handler); }; }, onStatus: handler => { statuses.add(handler); return () => { statuses.delete(handler); }; } };
  const props = { client, threadId, onItems: vi.fn(), onRecoveryChange: vi.fn(), onActiveTurnChange: vi.fn() };
  const view = render(React.createElement(SessionControls, props));
  const push = (extra = {}, scope = { threadId: currentThread, subscriptionId }) => events.forEach(handler => handler({ event: "session.stream", payload: { connected: true, version: ++version, activeTurnId: "current", turnStatus: "inProgress", items: [], approvals: [], features: { prediction: false, voice: false, dictation: false }, ...extra, ...scope } }));
  return { props, view, call, push, statuses, scope: () => ({ threadId: currentThread, subscriptionId }) };
}
it("replaces Working on native failure, preserves Stop and draft, and only a recovery snapshot clears it", async () => {
  const f = fixture(); await act(async () => f.push());
  expect(screen.getByText("Codex is working…")).toBeInTheDocument();
  fireEvent.change(screen.getByRole("textbox", { name: "Send to session" }), { target: { value: "Keep my draft" } });
  await act(async () => f.push({ modelRecovery }));
  expect(screen.queryByText("Codex is working…")).toBeNull();
  expect(screen.getByText("Native retry count and next retry time are not available.")).toBeInTheDocument();
  expect(f.props.onActiveTurnChange).toHaveBeenLastCalledWith("current");
  expect(f.props.onRecoveryChange).toHaveBeenLastCalledWith("Model connection problem · Reconnecting…");
  expect(screen.getByRole("textbox", { name: "Send to session" })).toHaveValue("Keep my draft");
  fireEvent.change(screen.getByRole("textbox", { name: "Send to session" }), { target: { value: "" } });
  expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
  expect(f.call.mock.calls.some(([method]) => method === "session.send")).toBe(false);
  await act(async () => f.push({ modelRecovery: null }));
  expect(screen.getByText("Codex is working…")).toBeInTheDocument();
});
it("shows true outer countdown and bounded attempt without a second request timer", async () => {
  vi.useFakeTimers(); const f = fixture("outer");
  await act(async () => f.push({ activeTurnId: null, turnStatus: "failed", modelRecovery, retryAt: Date.now() + 15000, retryAttempt: 2, retryMaxAttempts: 3 }));
  expect(screen.getByText(/Attempt 2 of 3/)).toBeInTheDocument();
  expect(screen.queryByText("Codex is working…")).toBeNull();
  await act(async () => vi.advanceTimersByTime(4000));
  expect(screen.getByText(/Retrying in 11 seconds/)).toBeInTheDocument();
  expect(f.call.mock.calls.map(([method]) => method)).toEqual(["session.subscribe"]);
});
it("distinguishes browser/Office disconnection and ignores stale snapshots when switching/reconnecting", async () => {
  const f = fixture("first"); await act(async () => f.push({ modelRecovery })); const old = f.scope();
  await act(async () => f.statuses.forEach(handler => handler("disconnected")));
  expect(screen.getByText("Browser → Office disconnected. Reconnecting…")).toBeInTheDocument();
  expect(f.props.onRecoveryChange).toHaveBeenLastCalledWith("Office connection problem");
  expect(screen.queryByText("Codex is working…")).toBeNull();
  f.view.rerender(React.createElement(SessionControls, { ...f.props, threadId: "second" }));
  await waitFor(() => expect(f.scope().threadId).toBe("second"));
  await act(async () => { f.push({ modelRecovery }, old); f.push({ modelRecovery: null }); });
  expect(screen.queryByText("Connection failed")).toBeNull();
  expect(screen.getByText("Codex is working…")).toBeInTheDocument();
});
it("does not call access/limit errors normal connection recovery and keeps explicit Stop visible", () => {
  expect(recoveryLabel({ modelRecovery: { ...modelRecovery, phase: "action_required" } })).toMatch(/Sign-in/);
  expect(recoveryLabel({ modelRecovery: { ...modelRecovery, phase: "rate_limited" } })).toMatch(/Rate or usage/);
  expect(recoveryLabel({ modelRecovery, retryStopped: true })).toBe("Model · Recovery stopped");
});
it("adds the same recovery label to current work process while retaining canonical turn identity", () => {
  render(React.createElement(SessionTranscript, { activeTurnId: "current", recoveryStatus: "Model connection problem · Reconnecting…", messages: [{ id: "current:item", turnId: "current", role: "assistant", phase: "commentary", content: "Work already done" }] }));
  expect(screen.getByText("Model connection problem · Reconnecting…")).toBeInTheDocument();
  expect(screen.getByText("Work already done")).toBeInTheDocument();
});
it("shows the first observed native retry count and actual reason instead of Working without inventing a countdown", async () => {
  const f = fixture("first-native");
  await act(async () => f.push({ modelRecovery: { ...modelRecovery, phase: "retrying", source: "native-diagnostic", message: "Native model request is retrying", additionalDetails: "Selected model is at capacity. Please try a different model", attempt: 1, maxAttempts: 5 } }));
  expect(screen.queryByText("Codex is working…")).toBeNull();
  expect(screen.getByText(/Native retry 1 of 5/)).toBeInTheDocument();
  expect(screen.getByText(/Next native retry time is not available/)).toBeInTheDocument();
  expect(screen.getByText(/Selected model is at capacity/)).toBeInTheDocument();
  expect(screen.queryByText(/Retrying in \d+ seconds/)).toBeNull();
  expect(f.call.mock.calls.map(([method]) => method)).toEqual(["session.subscribe"]);
});

it("shows a cross-fd retry observation honestly without calling it confirmed current waiting or Working", async () => {
 const f = fixture("observed"); await act(async () => f.push({ modelRecovery: { ...modelRecovery, phase: "retry_observed", source: "native-diagnostic", additionalDetails: "HTTP 429", attempt: 1, maxAttempts: 5 } }));
 expect(screen.getAllByText("Native retry observed · Current wait unconfirmed").length).toBeGreaterThan(0); expect(screen.queryByText("Codex is working…")).toBeNull(); expect(screen.getByText("HTTP 429")).toBeInTheDocument();
});

it("shows the original Codex policy error even when the core supplies additional details", async () => {
  const f = fixture("policy-failure");
  const message = "The response was blocked by a misalignment policy violation.";
  const additionalDetails = "The model request ended before completion.";
  await act(async () => f.push({ modelRecovery: {
    ...modelRecovery, phase: "failed", code: "other", source: "native-error", message, additionalDetails, willRetry: false,
  } }));
  expect(screen.getByRole("alert")).toHaveTextContent(message);
  expect(screen.getByRole("alert")).toHaveTextContent(additionalDetails);
  expect(f.props.onRecoveryChange).toHaveBeenLastCalledWith("Model request failed");
  expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
});

it("renders Antigravity rate_limited and action_required modelRecovery once in a red alert with rose ! status", async () => {
  const f = fixture("agy-non-retryable");
  const quotaMessage = "Antigravity quota limit reached. Try again later.";
  await act(async () => f.push({
    activeTurnId: null,
    turnStatus: "failed",
    stopped: false,
    error: quotaMessage,
    capabilities: { send: true, stop: true, approvals: true, nativeConversationTools: false },
    modelRecovery: {
      layer: "model",
      turnId: "t-quota",
      phase: "rate_limited",
      code: "rate_limited",
      message: quotaMessage,
      willRetry: false,
      attempt: null,
      maxAttempts: null,
      nextRetryAt: null,
    },
  }));
  const status = screen.getByRole("status");
  expect(status).toHaveTextContent("!Model · Rate or usage limit");
  expect(status).toHaveClass("text-rose-300");
  expect(f.view.container.querySelectorAll("[data-session-recovery]")).toHaveLength(1);
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByRole("alert")).toHaveClass("text-rose-200");
  expect(screen.getAllByText(quotaMessage)).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Continue interrupted task" })).toBeEnabled();

  const authMessage = "Sign in to Antigravity before sending.";
  await act(async () => f.push({
    activeTurnId: null,
    turnStatus: "failed",
    stopped: false,
    error: authMessage,
    capabilities: { send: true, stop: true, approvals: true, nativeConversationTools: false },
    modelRecovery: {
      layer: "model",
      turnId: "t-auth",
      phase: "action_required",
      code: "unauthorized",
      message: authMessage,
      willRetry: false,
      attempt: null,
      maxAttempts: null,
      nextRetryAt: null,
    },
  }));
  const authStatus = screen.getByRole("status");
  expect(authStatus).toHaveTextContent("!Model · Sign-in or access needs attention");
  expect(authStatus).toHaveClass("text-rose-300");
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getAllByText(authMessage)).toHaveLength(1);
});

it("prioritizes faultLabel over turnStatus failed and uses amber ! only while actively waiting to retry", async () => {
  const f = fixture("fault-priority");
  await act(async () => f.push({
    activeTurnId: null,
    turnStatus: "failed",
    error: "Upstream error",
    retryAt: Date.now() + 15000,
    retrying: true,
    retryAttempt: 2,
    retryMaxAttempts: 3,
  }));
  const waitingStatuses = screen.getAllByRole("status");
  expect(waitingStatuses[0]).toHaveTextContent("!Office · Retrying the session…");
  expect(waitingStatuses[0]).toHaveClass("text-amber-200");
  expect(screen.getByText(/^Retrying the session…/)).toBeInTheDocument();
  expect(screen.getByText(/Attempt 2 of 3/)).toBeInTheDocument();

  await act(async () => f.push({
    activeTurnId: null,
    turnStatus: "failed",
    error: "Upstream error",
    retryAt: null,
    retrying: false,
    retryExhausted: true,
  }));
  const exhaustedStatus = screen.getByRole("status");
  expect(exhaustedStatus).toHaveTextContent("!Office · Automatic retry failed");
  expect(exhaustedStatus).toHaveClass("text-rose-300");
  expect(screen.getByRole("alert")).toHaveTextContent("Automatic retry stopped after 3 attempts.");
});

it("renders Antigravity HTTP 400 INVALID_ARGUMENT with Model request failed rose ! status and actionable hint", async () => {
  const f = fixture("agy-400-invalid-arg");
  const rawMessage = "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
  const hint = "Refresh this session or switch models before retrying.";
  await act(async () => f.push({
    activeTurnId: null,
    turnStatus: "failed",
    error: `${rawMessage} ${hint}`,
    retryAt: null,
    retrying: false,
    retryStopped: false,
    retryExhausted: false,
    modelRecovery: {
      layer: "model",
      turnId: "turn-400",
      phase: "action_required",
      code: "invalid_argument",
      source: "acp-warning",
      message: rawMessage,
      additionalDetails: hint,
      willRetry: false,
      attempt: null,
      maxAttempts: null,
      nextRetryAt: null,
    },
  }));
  const status = screen.getByRole("status");
  expect(status).toHaveTextContent("!Model request failed");
  expect(status).not.toHaveTextContent("Sign-in or access");
  expect(status).toHaveClass("text-rose-300");
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent(rawMessage);
  expect(alert).toHaveTextContent(hint);
});
