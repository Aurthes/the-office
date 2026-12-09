import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionRunTimer } from "../../src/features/office/components/SessionRunTimer";
import { SessionControls } from "../../src/features/office/components/SessionControls";
const snapshot = { connected: true, version: 1, activeTurnId: "turn", items: [], approvals: [] };
afterEach(() => { cleanup(); vi.useRealTimers(); });
it("clears cached predictions on disable, rejects late results and stays off across reopen/reconnect/new turns", async () => {
  const events = new Set<(event: { event: string; payload?: unknown }) => void>();
  let subscriptionId = "", status: (value: "connected" | "disconnected") => void = () => {};
  let resolveLate!: (value: unknown) => void;
  const pending = new Promise(resolve => { resolveLate = resolve; });
  let predictionCalls = 0;
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
    if (method === "session.prediction") return ++predictionCalls === 1 ? { text: "Cached next step" } : pending;
    if (method === "session.send") return { status: "started", turnId: "sent" };
    return {};
  });
  const client = { call, onEvent: (handler: (event: { event: string; payload?: unknown }) => void) => { events.add(handler); return () => { events.delete(handler); }; }, onStatus: (handler: typeof status) => { status = handler; return () => {}; } };
  const props = { client, threadId: "prediction-disable", onItems: vi.fn() };
  const view = render(React.createElement(SessionControls, props));
  await waitFor(() => expect(subscriptionId).not.toBe(""));
  let version = 1;
  const push = (prediction: boolean, activeTurnId: string | null = null) => events.forEach(handler => handler({ event: "session.stream", payload: { ...snapshot, threadId: props.threadId, subscriptionId, version: version++, activeTurnId, turnStatus: activeTurnId ? "inProgress" : "completed", features: { prediction, voice: false, dictation: false } } }));
  await act(async () => push(true));
  await waitFor(() => expect(screen.getByPlaceholderText("Cached next step")).toBeVisible());
  await act(async () => { push(true, "new-turn"); });
  await act(async () => { push(true); });
  await waitFor(() => expect(predictionCalls).toBe(2));
  await act(async () => push(false));
  await act(async () => resolveLate({ text: "Late next step" }));
  expect(screen.queryByPlaceholderText("Cached next step")).toBeNull(); expect(screen.queryByPlaceholderText("Late next step")).toBeNull();
  expect(screen.queryByRole("button", { name: "Apply suggestion" })).toBeNull();
  const input = screen.getByRole("textbox", { name: "Send to session" });
  fireEvent.change(input, { target: { value: "Keep this draft" } });
  view.rerender(React.createElement(SessionControls, { ...props, active: false }));
  view.rerender(React.createElement(SessionControls, props));
  await act(async () => { status("disconnected"); status("connected"); });
  await act(async () => { push(false, "later-turn"); push(false); });
  expect(input).toHaveValue("Keep this draft"); expect(predictionCalls).toBe(2);
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(call).toHaveBeenCalledWith("session.send", expect.objectContaining({ message: "Keep this draft" })));
});
describe("shared-session composer", () => {
  it("keeps the cached work state while hidden or disconnected and clears it only on an authoritative idle snapshot", async () => {
    let subscriptionId = "";
    const events = new Set<(event: { event: string; payload?: unknown }) => void>();
    let status: (value: "connected" | "disconnected") => void = () => {};
    const call = vi.fn(async (method: string, params: unknown) => { if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId; return {}; });
    const client = { call, onEvent: (handler: (event: { event: string; payload?: unknown }) => void) => { events.add(handler); return () => { events.delete(handler); }; }, onStatus: (handler: typeof status) => { status = handler; return () => {}; } };
    const props = { client, threadId: "cached-work-layout", onItems: vi.fn(), onActiveTurnChange: vi.fn() };
    const view = render(React.createElement(SessionControls, props)); await waitFor(() => expect(subscriptionId).not.toBe(""));
    const push = (activeTurnId: string | null) => events.forEach(handler => handler({ event: "session.stream", payload: { ...snapshot, threadId: props.threadId, subscriptionId, version: 1, activeTurnId, features: { prediction: false, voice: false, dictation: false } } }));
    await act(async () => push("working")); expect(props.onActiveTurnChange).toHaveBeenLastCalledWith("working");
    view.rerender(React.createElement(SessionControls, { ...props, active: false }));
    expect(props.onActiveTurnChange).toHaveBeenCalledTimes(1);
    view.rerender(React.createElement(SessionControls, props)); await act(async () => push("working"));
    await act(async () => status("disconnected")); expect(props.onActiveTurnChange).not.toHaveBeenCalledWith(null);
    await act(async () => status("connected")); await act(async () => push(null));
    expect(props.onActiveTurnChange).toHaveBeenLastCalledWith(null);
  });
  it.each([false, true])("only autofocuses desktop composers on open and after sending (touch=%s)", async touch => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)" && touch }));
    try {
      const call = vi.fn(async (method: string) => method === "session.send" ? { status: "started", turnId: "sent-turn" } : { ...snapshot, activeTurnId: null });
      render(React.createElement(SessionControls, { client: { call }, threadId: `device-focus-${touch}`, onItems: vi.fn() }));
      const input = screen.getByRole("textbox", { name: "Send to session" });
      await waitFor(() => expect(input).toBeEnabled());
      expect(document.activeElement === input).toBe(!touch);
      input.focus(); // Touch users can still choose to type.
      fireEvent.change(input, { target: { value: "hello" } });
      const send = screen.getByRole("button", { name: "Send" });
      send.focus(); fireEvent.click(send);
      await waitFor(() => expect(input).toHaveValue(""));
      expect(call).toHaveBeenCalledWith("session.send", expect.objectContaining({ message: "hello" }));
      expect(document.activeElement === input).toBe(!touch);
    } finally { vi.unstubAllGlobals(); }
  });
  it("inserts repeated paste-event text even when the clipboard disappears before default paste", async () => {
    const call = vi.fn(async () => ({ ...snapshot, activeTurnId: null, features: { dictation: false, voice: false, prediction: false } }));
    const client = { call }, threadId = "transient-dictation-clipboard";
    const view = render(React.createElement(SessionControls, { client, threadId, onItems: vi.fn() }));
    const input = screen.getByRole("textbox", { name: "Send to session" }) as HTMLTextAreaElement;
    await waitFor(() => expect(input).toBeEnabled());
    const original = Object.getOwnPropertyDescriptor(document, "execCommand");
    const insert = vi.fn((_command: string, _ui: boolean, text: string) => {
      input.setRangeText(text, input.selectionStart, input.selectionEnd, "end"); return true;
    });
    Object.defineProperty(document, "execCommand", { configurable: true, value: insert });
    try {
      input.focus();
      for (const text of ["第一段。", " 第二段。", "\n第三段。"])
        expect(fireEvent.paste(input, { clipboardData: { files: [], getData: () => text } })).toBe(false);
      input.setSelectionRange(0, 4);
      fireEvent.paste(input, { clipboardData: { files: [], getData: () => "替换段。" } });
      view.rerender(React.createElement(SessionControls, { client, threadId, onItems: vi.fn() }));
      expect(input).toHaveValue("替换段。 第二段。\n第三段。");
      expect(input.selectionStart).toBe(4); expect(input).toHaveFocus();
      expect(insert).toHaveBeenLastCalledWith("insertText", false, "替换段。");
      await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
      expect(call).not.toHaveBeenCalledWith("session.send", expect.anything());
    } finally {
      if (original) Object.defineProperty(document, "execCommand", original); else Reflect.deleteProperty(document, "execCommand");
    }
  });
  it("leaves default paste available when native insertion is unavailable", async () => {
    const call = vi.fn(async () => ({ ...snapshot, activeTurnId: null }));
    render(React.createElement(SessionControls, { client: { call }, threadId: "default-paste-fallback", onItems: vi.fn() }));
    const input = screen.getByRole("textbox", { name: "Send to session" });
    await waitFor(() => expect(input).toBeEnabled());
    const original = Object.getOwnPropertyDescriptor(document, "execCommand");
    Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
    try {
      expect(fireEvent.paste(input, { clipboardData: { files: [], getData: () => "ordinary paste" } })).toBe(true);
      expect(input).toHaveValue("");
    } finally {
      if (original) Object.defineProperty(document, "execCommand", original); else Reflect.deleteProperty(document, "execCommand");
    }
  });
  it("keeps text inserted by an external tool's value write and native input event", async () => {
    const call = vi.fn(async () => ({ ...snapshot, activeTurnId: null, features: { dictation: false, voice: false, prediction: false } }));
    const client = { call }, threadId = "external-value-and-input";
    const view = render(React.createElement(SessionControls, { client, threadId, onItems: vi.fn() }));
    const input = screen.getByRole("textbox", { name: "Send to session" }) as HTMLTextAreaElement;
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.input(input, { target: { value: "第一段。" } });
    // Some external editors write the DOM value before emitting input. React's
    // change tracker can suppress onChange even though a native input occurred.
    input.value += " 第二段。";
    fireEvent.input(input);
    view.rerender(React.createElement(SessionControls, { client, threadId, onItems: vi.fn() }));
    await act(async () => {});
    expect(input).toHaveValue("第一段。 第二段。");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });
  it("keeps one editable target and its draft across repeated external text insertions", async () => {
    const call = vi.fn(async () => ({ ...snapshot, activeTurnId: null, features: { dictation: false, voice: false, prediction: false } }));
    const view = render(React.createElement(SessionControls, { client: { call }, threadId: "external-dictation-target", onItems: vi.fn() }));
    const input = screen.getByRole("textbox", { name: "Send to session" }) as HTMLTextAreaElement;
    await waitFor(() => expect(input).toBeEnabled());
    Object.defineProperty(input, "clientWidth", { value: 600 });
    const extraInputs: HTMLTextAreaElement[] = [];
    const observer = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node instanceof HTMLTextAreaElement && !node.disabled && !node.readOnly) extraInputs.push(node);
      }
    });
    observer.observe(view.container, { childList: true, subtree: true });
    try {
      input.focus();
      for (const value of ["第一段。", "第一段。 第二段。", "第一段。 第二段。 第三段。\n"]) {
        fireEvent.input(input, { target: { value } });
        await act(async () => {});
        expect(screen.getByRole("textbox", { name: "Send to session" })).toBe(input);
        expect(input).toHaveValue(value); expect(input).toHaveFocus();
      }
      expect(extraInputs).toEqual([]);
      expect(call).not.toHaveBeenCalledWith("session.send", expect.anything());
    } finally { observer.disconnect(); }
  });
  it("shows Play for an empty interrupted task and continues the same conversation once", async () => {
    let resolve!: (value: unknown) => void;
    const pending = new Promise(r => { resolve = r; });
    const call = vi.fn((method: string) => method === "session.continue" ? pending : Promise.resolve({ ...snapshot, activeTurnId: null, turnStatus: "interrupted" }));
    render(React.createElement(SessionControls, { client: { call }, threadId: "interrupted-play", onItems: vi.fn() }));
    const play = await screen.findByRole("button", { name: "Continue interrupted task" });
    expect(screen.getByRole("status")).toHaveTextContent("Interrupted");
    expect(screen.getByRole("status")).toHaveClass("text-rose-300");
    expect(play.querySelector("svg")).not.toBeNull();
    fireEvent.click(play); fireEvent.click(play);
    expect(call.mock.calls.filter(([method]) => method === "session.continue")).toHaveLength(1);
    expect(call).toHaveBeenCalledWith("session.continue", { threadId: "interrupted-play", requestId: expect.any(String) });
    await act(async () => resolve({ status: "started" }));
  });
  it("restores Play and the interruption warning after a backend reconnect resets stream versions", async () => {
    let subscriptionId = "";
    let eventHandler: (event: { event: string; payload?: unknown }) => void = () => {};
    let statusHandler: (status: "connected" | "connecting" | "disconnected") => void = () => {};
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
      return {};
    });
    const client = { call, onEvent: (handler: typeof eventHandler) => { eventHandler = handler; return () => {}; },
      onStatus: (handler: typeof statusHandler) => { statusHandler = handler; return () => {}; } };
    render(React.createElement(SessionControls, { client, threadId: "restart-stream", onItems: vi.fn() }));
    await waitFor(() => expect(subscriptionId).not.toBe(""));
    const push = (version: number, turnStatus: string, activeTurnId: string | null) => eventHandler({ event: "session.stream", payload: {
      ...snapshot, threadId: "restart-stream", subscriptionId, version, turnStatus, activeTurnId,
      features: { dictation: false, voice: false, prediction: false },
    } });
    act(() => push(100, "inProgress", "old"));
    await screen.findByRole("button", { name: "Stop" });
    act(() => statusHandler("disconnected"));
    expect(screen.getByRole("textbox", { name: "Send to session" })).toBeDisabled();
    const previous = subscriptionId;
    act(() => statusHandler("connected"));
    await waitFor(() => expect(subscriptionId).not.toBe(previous));
    act(() => push(1, "interrupted", null));
    const play = await screen.findByRole("button", { name: "Continue interrupted task" });
    expect(screen.getByRole("status")).toHaveTextContent("Interrupted");
    fireEvent.click(play);
    await waitFor(() => expect(call).toHaveBeenCalledWith("session.continue", expect.objectContaining({ threadId: "restart-stream" })));
    act(() => push(2, "inProgress", "new"));
    await screen.findByRole("button", { name: "Stop" });
    expect(screen.queryByText("Interrupted")).toBeNull();
  });
  it("keeps Send when an interrupted task has a typed follow-up", async () => {
    const call = vi.fn<(method: string) => Promise<unknown>>(async method => method === "session.send" ? { status: "started", turnId: "sent-turn" } : { ...snapshot, activeTurnId: null, turnStatus: "interrupted" });
    render(React.createElement(SessionControls, { client: { call }, threadId: "interrupted-draft", onItems: vi.fn() }));
    await screen.findByRole("button", { name: "Continue interrupted task" });
    fireEvent.change(screen.getByLabelText("Send to session"), { target: { value: "Use this new direction" } });
    const send = screen.getByRole("button", { name: "Send" });
    send.focus(); fireEvent.click(send);
    await waitFor(() => expect(call).toHaveBeenCalledWith("session.send", expect.objectContaining({ threadId: "interrupted-draft", message: "Use this new direction" })));
    expect(call.mock.calls.some(([method]) => method === "session.continue")).toBe(false);
    await waitFor(() => expect(screen.getByLabelText("Send to session")).toHaveFocus());
  });
  it("keeps unavailable Antigravity speech buttons disabled while text chat remains usable", async () => {
    const call = vi.fn().mockResolvedValue({ ...snapshot, activeTurnId: null,
      features: { dictation: false, voice: false, prediction: false } });
    render(React.createElement(SessionControls, { client: { call }, threadId: "no-speech", runtimeLabel: "Antigravity", onItems: vi.fn() }));
    const dictation = await screen.findByRole("button", { name: "Dictation" });
    const voice = screen.getByRole("button", { name: "Voice chat" });
    expect(dictation).toBeDisabled();
    expect(voice).toBeDisabled();
    fireEvent.click(dictation);
    fireEvent.click(voice);
    expect(call.mock.calls.map(([method]) => method)).toEqual(["session.attach"]);
    const input = screen.getByLabelText("Send to session");
    expect(input).not.toBeDisabled();
    fireEvent.change(input, { target: { value: "Text still works" } });
    expect(input).toHaveValue("Text still works");
  });
  it("shows a session open failure and enables the same composer after retrying", async () => {
    const call = vi.fn().mockRejectedValueOnce(new Error("Required MCP unavailable")).mockResolvedValue(snapshot);
    render(React.createElement(SessionControls, { client: { call }, threadId: "cold-original", onItems: vi.fn() }));
    await screen.findAllByText("Could not open the session");
    expect(screen.queryByText("Office connection problem")).toBeNull();
    expect(screen.getByText("Required MCP unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Connecting to Codex…")).toBeNull();
    expect((screen.getByLabelText("Send to session") as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry opening session" }));
    await waitFor(() => expect((screen.getByLabelText("Send to session") as HTMLTextAreaElement).disabled).toBe(false));
    expect(screen.queryByText("Required MCP unavailable")).toBeNull();
    expect(call.mock.calls.map(([method]) => method)).toEqual(["session.attach", "session.attach"]);
  });
  it("receives token appends directly over its subscription without live reads or polling", async () => {
    let listener!: (event: { event: string; payload?: unknown }) => void;
    const onItems = vi.fn();
    const call = vi.fn<(method: string, params: unknown) => Promise<{ subscribed: boolean }>>(async () => ({ subscribed: true }));
    const unsubscribe = vi.fn();
    const onEvent = vi.fn(handler => { listener = handler; return unsubscribe; });
    const view = render(React.createElement(SessionControls, { client: { call, onEvent }, threadId: "original", onItems }));
    await waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    const params = call.mock.calls[0][1] as { subscriptionId: string };
    expect(call.mock.calls[0][0]).toBe("session.subscribe");
    const push = (version: number, items: unknown[], extra = {}) => listener({ event: "session.stream", payload: { ...snapshot, threadId: "original", subscriptionId: params.subscriptionId, version, items, ...extra } });
    await act(async () => push(1, [{ id: "m", role: "assistant", content: "Hello", version: 1 }]));
    await act(async () => push(2, [{ id: "m", role: "assistant", append: " world", baseVersion: 1, version: 2 }]));
    expect(onItems).toHaveBeenLastCalledWith([expect.objectContaining({ content: "Hello world", version: 2 })]);
    await act(async () => push(3, [{ id: "m", role: "assistant", content: "Final", status: "completed", version: 3 }]));
    expect(onItems).toHaveBeenLastCalledWith([expect.objectContaining({ content: "Final", status: "completed" })]);
    await act(async () => push(4, [], { threadId: "other" }));
    await act(async () => listener({ event: "session.updated", payload: { threadId: "original" } }));
    expect(onItems).toHaveBeenCalledTimes(3); expect(call).toHaveBeenCalledTimes(1);
    vi.useFakeTimers(); await act(async () => vi.advanceTimersByTime(60000)); vi.useRealTimers();
    expect(call).toHaveBeenCalledTimes(1);
    view.unmount(); expect(unsubscribe).toHaveBeenCalledTimes(onEvent.mock.calls.length);
    expect(call).toHaveBeenLastCalledWith("session.unsubscribe", { threadId: "original", subscriptionId: params.subscriptionId });
  });
  it("resubscribes on reconnection and ignores frames from a replaced subscription", async () => {
    let listener!: (event: { event: string; payload?: unknown }) => void;
    let status!: (value: "connected" | "disconnected") => void;
    const call = vi.fn<(method: string, params: unknown) => Promise<{ subscribed: boolean }>>(async () => ({ subscribed: true })), onItems = vi.fn();
    const client = { call, onEvent: (h: typeof listener) => { listener = h; return () => {}; }, onStatus: (h: typeof status) => { status = h; h("connected"); return () => {}; } };
    render(React.createElement(SessionControls, { client, threadId: "original", onItems }));
    await act(async () => {}); const first = (call.mock.calls[0][1] as { subscriptionId: string }).subscriptionId;
    await act(async () => status("disconnected")); await act(async () => status("connected"));
    const second = (call.mock.calls[1][1] as { subscriptionId: string }).subscriptionId;
    expect(second).not.toBe(first);
    await act(async () => listener({ event: "session.stream", payload: { ...snapshot, threadId: "original", subscriptionId: first, items: [{ id: "stale", content: "stale" }] } }));
    expect(onItems).not.toHaveBeenCalled();
    await act(async () => listener({ event: "session.stream", payload: { ...snapshot, version: 0, threadId: "original", subscriptionId: second } }));
    expect((screen.getByLabelText("Send to session") as HTMLTextAreaElement).disabled).toBe(false);
  });
  it("resynchronizes a missing append base with one new subscription instead of guessing or pulling", async () => {
    let listener!: (event: { event: string; payload?: unknown }) => void;
    const call = vi.fn<(method: string, params: unknown) => Promise<{ subscribed: boolean }>>(async () => ({ subscribed: true })), onItems = vi.fn();
    render(React.createElement(SessionControls, { client: { call, onEvent: h => { listener = h; return () => {}; } }, threadId: "original", onItems }));
    await act(async () => {});const id = (call.mock.calls[0][1] as { subscriptionId: string }).subscriptionId;
    await act(async () => listener({ event: "session.stream", payload: { ...snapshot, threadId: "original", subscriptionId: id, items: [{ id: "missing", append: "tail", baseVersion: 1, version: 2 }] } }));
    expect(onItems).not.toHaveBeenCalled(); expect(call.mock.calls.map(([method]) => method)).toEqual(["session.subscribe", "session.subscribe"]);
  });
  it("updates model and access labels from the native stream without polling or repeated catalog reads", async () => {
    let listener!: (event: { event: string; payload?: unknown }) => void, subscriptionId = "";
    const choices = { models: [{ id: "a", name: "Native A", efforts: ["high"], defaultEffort: "high" }, { id: "b", name: "Native B", efforts: ["high"], defaultEffort: "high" }], accessModes: [{ id: ":workspace", name: "Default permissions", allowed: true }, { id: ":danger-full-access", name: "Full access", allowed: true }] };
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
      return method === "session.settings.choices" ? choices : { subscribed: true };
    });
    const client = { call, onEvent: (h: typeof listener) => { listener = h; return () => {}; } };
    render(React.createElement(SessionControls, { client, threadId: "original", onItems: vi.fn() }));
    await act(async () => {});
    const push = (version: number, model: string, accessMode: string) => listener({ event: "session.stream", payload: { ...snapshot, version, threadId: "original", subscriptionId, settings: { model, effort: "high", accessMode } } });
    await act(async () => push(1, "a", ":workspace"));
    expect(screen.getByRole("button", { name: "Model settings" }).textContent).toContain("Native A");
    await act(async () => push(2, "b", ":danger-full-access"));
    expect(screen.getByRole("button", { name: "Model settings" }).textContent).toContain("Native B");
    expect((screen.getByLabelText("Select access mode") as HTMLSelectElement).value).toBe(":danger-full-access");
    expect(call.mock.calls.map(([method]) => method)).toEqual(["session.subscribe", "session.settings.choices"]);
  });
  it("sends to the original thread once while a submission is pending", async () => {
    let resolve!: (value: unknown) => void;
    const pending = new Promise(r => { resolve = r; });
    const call = vi.fn((method: string) => method === "session.send" ? pending : Promise.resolve(snapshot));
    render(React.createElement(SessionControls, { client: { call }, threadId: "original", onItems: vi.fn() }));
    const input = screen.getByLabelText("Send to session");
    await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "hello" } });
    const button = screen.getByRole("button", { name: "Steer" });
    button.focus();
    fireEvent.click(button); fireEvent.click(button);
    expect(call.mock.calls.filter(([method]) => method === "session.send")).toHaveLength(1);
    expect(call).toHaveBeenCalledWith("session.send", expect.objectContaining({ threadId: "original", message: "hello", requestId: expect.any(String) }));
    await act(async () => resolve({ status: "steered", turnId: "turn" }));
    expect((input as HTMLTextAreaElement).value).toBe("");
    expect(input).toHaveFocus();
  });
  it("uses the exact cancel decision offered by the original server", async () => {
    const call = vi.fn(async () => ({ ...snapshot, approvals: [{ requestId: "approval", kind: "command", summary: { command: "echo fixture" }, decisions: ["accept", "cancel"], supported: true }] }));
    render(React.createElement(SessionControls, { client: { call }, threadId: "original", onItems: vi.fn() }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel turn" }));
    await waitFor(() => expect(call).toHaveBeenCalledWith("session.approval.reply", { threadId: "original", requestId: "approval", decision: "cancel" }));
  });
  it("disables unavailable runtime operations without sending a typed draft", async () => {
    const call = vi.fn(async (method: string) => method === "session.attach" ? ({
      ...snapshot, capabilities: { send: false, stop: false, approvals: false },
      approvals: [{ requestId: "approval", kind: "command", summary: { command: "echo fixture" },
        decisions: ["accept", "decline"], supported: true }],
    }) : {});
    render(React.createElement(SessionControls, { client: { call }, threadId: "unavailable-runtime", onItems: vi.fn() }));
    expect(await screen.findByRole("button", { name: "Stop" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Decline" })).toBeDisabled();
    const input = screen.getByRole("textbox", { name: "Send to session" });
    fireEvent.change(input, { target: { value: "keep this draft" } });
    expect(screen.getByRole("button", { name: "Steer" })).toBeDisabled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("keep this draft");
    expect(call.mock.calls.some(([method]) => ["session.send", "session.stop", "session.approval.reply"].includes(method))).toBe(false);
  });
  it("stops the original thread and leaves uncertain send text available for reconciliation", async () => {
    const call = vi.fn(async (method: string) => { if (method === "session.send") throw new Error("结果未确认"); return snapshot; });
    render(React.createElement(SessionControls, { client: { call }, threadId: "original", onItems: vi.fn() }));
    const stop = await screen.findByRole("button", { name: "Stop" });
    expect(stop.textContent).toBe("");
    expect(stop.querySelector("svg")).not.toBeNull();
    fireEvent.click(stop);
    await waitFor(() => expect(call).toHaveBeenCalledWith("session.stop", { threadId: "original" }));
    const input = screen.getByLabelText("Send to session");
    await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
    fireEvent.change(input, { target: { value: "keep draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Steer" }));
    await screen.findByRole("alert");
    expect((input as HTMLTextAreaElement).value).toBe("keep draft");
  });
});

it("uses canonical history after all bootstrap chunks and emits only subsequent live changes", async () => {
  let listener!: (event: { event: string; payload?: unknown }) => void, subscriptionId = "";
  const onItems = vi.fn(), onHistorySync = vi.fn();
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
    return { subscribed: true };
  });
  render(React.createElement(SessionControls, { client: { call, onEvent: h => { listener = h; return () => {}; } }, threadId: "bootstrap-history", onItems, onHistorySync }));
  await act(async () => {});
  const push = (version: number, hasMore: boolean, content: string) => listener({ event: "session.stream", payload: { ...snapshot, version, hasMore, threadId: "bootstrap-history", subscriptionId, items: [{ id: String(version), role: "assistant", content, version }] } });
  await act(async () => push(1, true, "old cached answer"));
  expect(onItems).not.toHaveBeenCalled(); expect(onHistorySync).not.toHaveBeenCalled();
  await act(async () => push(2, false, "another cached answer"));
  expect(onItems).not.toHaveBeenCalled(); expect(onHistorySync).toHaveBeenCalledTimes(1);
  await act(async () => push(3, false, "genuinely new answer"));
  expect(onItems).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ content: "genuinely new answer" })]);
  expect(onHistorySync).toHaveBeenCalledTimes(1);
});

it("keeps the running elapsed time across reopening and removes it after completion", async () => {
  vi.useFakeTimers();vi.setSystemTime(new Date("2026-11-02T08:14:00Z"));
  let active = true;
  const call = vi.fn(async (method: string) => {
    if (method === "session.stop") active = false;
    return { ...snapshot, activeTurnId: active ? "timed-turn" : null, activeTurnStartedAt: active ? Date.parse("2026-11-02T08:12:55Z") : null,
      features: { dictation: false, voice: false, prediction: false } };
  });
  const props = { client: { call }, threadId: "timed-reopen", onItems: vi.fn() };
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(React.createElement(SessionControls, props)); });
  expect(screen.getByRole("timer")).toHaveTextContent("1:05");
  expect(screen.getByRole("timer").closest(".session-composer-status")).toHaveTextContent("Codex is working…·1:05");
  const input = screen.getByRole("textbox", { name: "Send to session" });
  const reads = call.mock.calls.length;
  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(screen.getByRole("timer")).toHaveTextContent("1:07");expect(call.mock.calls).toHaveLength(reads);
  expect(screen.getByRole("textbox", { name: "Send to session" })).toBe(input);
  view.unmount();vi.advanceTimersByTime(30000);
  await act(async () => { render(React.createElement(SessionControls, props)); });
  expect(screen.getByRole("timer")).toHaveTextContent("1:37");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Stop" })); });
  expect(screen.queryByRole("timer")).toBeNull();
});
it("shows hour-long elapsed time without wrapping back to minutes", async () => {
  vi.useFakeTimers();vi.setSystemTime(new Date("2026-11-02T10:00:00Z"));
  render(React.createElement(SessionRunTimer, { startedAt: Date.parse("2026-11-02T08:00:01Z") }));
  expect(screen.getByRole("timer")).toHaveTextContent("1:59:59");
  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(screen.getByRole("timer")).toHaveTextContent("2:00:00");
});

it("shows a 15 second recovery countdown and lets Stop cancel the backend retry", async () => {
  vi.useFakeTimers(); let stopped = false;
  const call = vi.fn(async (method: string) => {
    if (method === "session.stop") stopped = true;
    return { ...snapshot, version: stopped ? 2 : 1, activeTurnId: null, turnStatus: "failed", error: "Selected model is at capacity. Please try a different model.", retryAt: stopped ? null : Date.now() + 15000, features: { dictation: false, voice: false, prediction: false } };
  });
  render(React.createElement(SessionControls, { client: { call }, threadId: "capacity-countdown", onItems: vi.fn() }));
  await act(async () => {});
  expect(screen.getByText("Retrying in 15 seconds…")).toBeInTheDocument();
  expect(screen.queryByRole("timer")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(screen.getByText("Retrying in 11 seconds…")).toBeInTheDocument();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Stop" })); });
  expect(call).toHaveBeenCalledWith("session.stop", { threadId: "capacity-countdown" });
  expect(screen.queryByText(/Retrying in/)).toBeNull();
  expect(call.mock.calls.some(([m]) => m === "session.send" || m === "session.continue")).toBe(false);
});

it("shows the retry limit for an interrupted turn even without a provider error message", async () => {
  const call = vi.fn<(method: string) => Promise<unknown>>(async () => ({ ...snapshot, activeTurnId: null, turnStatus: "interrupted", error: null, retryAt: null, retryExhausted: true,
    features: { dictation: false, voice: false, prediction: false } }));
  render(React.createElement(SessionControls, { client: { call }, threadId: "recovery-exhausted", onItems: vi.fn() }));
  await act(async () => {});
  expect(screen.getByRole("alert")).toHaveTextContent("Automatic retry stopped after 3 attempts.");
  expect(screen.getByRole("button", { name: "Continue interrupted task" })).toBeEnabled();
  expect(call.mock.calls.some(([m]) => m === "session.send" || m === "session.continue")).toBe(false);
});

it("renders an Antigravity session error once in recovery details while keeping action errors visible", async () => {
  const sessionError = "Office restarted before the previous turn was confirmed. It was not resent.";
  const call = vi.fn(async (method: string) => {
    if (method === "session.continue") throw new Error("Continue request failed");
    return {
      ...snapshot, activeTurnId: null, turnStatus: "failed", stopped: true, error: sessionError,
      capabilities: { send: true, stop: true, approvals: true, nativeConversationTools: false },
      features: { dictation: false, voice: false, prediction: false },
    };
  });
  const view = render(React.createElement(SessionControls, { client: { call }, threadId: "agy-single-error", runtimeLabel: "Antigravity", onItems: vi.fn() }));
  const play = await screen.findByRole("button", { name: "Continue interrupted task" });
  expect(screen.getAllByText(sessionError)).toHaveLength(1);
  expect(view.container.querySelectorAll("[data-session-recovery]")).toHaveLength(1);
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  fireEvent.click(play);
  await screen.findByText("Continue request failed");
  expect(screen.getAllByText(sessionError)).toHaveLength(1);
  expect(screen.getAllByRole("alert")).toHaveLength(2);
});

it("enables empty-input Play/Continue for a stopped Antigravity restart turn without auto-resending or affecting Codex failed turns", async () => {
  let subscriptionId = "";
  let eventHandler: (event: { event: string; payload?: unknown }) => void = () => {};
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
    return {};
  });
  const client = { call, onEvent: (handler: typeof eventHandler) => { eventHandler = handler; return () => {}; } };
  render(React.createElement(SessionControls, { client, threadId: "agy-restart-continue", runtimeLabel: "Antigravity", onItems: vi.fn() }));
  await waitFor(() => expect(subscriptionId).not.toBe(""));
  const push = (version: number, extra: Record<string, unknown>) => eventHandler({
    event: "session.stream",
    payload: {
      ...snapshot, threadId: "agy-restart-continue", subscriptionId, version,
      features: { dictation: false, voice: false, prediction: false }, ...extra,
    },
  });
  const restartError = "Office restarted before the previous turn was confirmed. It was not resent.";
  act(() => push(1, {
    activeTurnId: null, turnStatus: "failed", stopped: true, error: restartError,
    capabilities: { send: true, stop: true, approvals: true, nativeConversationTools: false },
  }));
  const play = await screen.findByRole("button", { name: "Continue interrupted task" });
  expect(play).toBeEnabled();
  expect(call.mock.calls.some(([m]) => m === "session.continue" || m === "session.send")).toBe(false);
  const input = screen.getByRole("textbox", { name: "Send to session" });
  fireEvent.change(input, { target: { value: "New instructions" } });
  expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue interrupted task" }));
  await waitFor(() => expect(call).toHaveBeenCalledWith("session.continue", { threadId: "agy-restart-continue", requestId: expect.any(String) }));
  act(() => push(2, {
    activeTurnId: "resumed", turnStatus: "inProgress", stopped: false, error: null,
    capabilities: { send: true, stop: true, approvals: true, nativeConversationTools: false },
  }));
  await screen.findByRole("button", { name: "Stop" });
  expect(screen.queryByText(restartError)).toBeNull();
  act(() => push(3, {
    activeTurnId: null, turnStatus: "failed", stopped: true, error: restartError,
    capabilities: { send: false, stop: false, approvals: false, nativeConversationTools: false },
  }));
  expect(await screen.findByRole("button", { name: "Continue interrupted task" })).toBeDisabled();
  act(() => push(4, {
    activeTurnId: null, turnStatus: "failed", stopped: true, error: "Provider failed",
    capabilities: { send: true, stop: true, approvals: true, nativeConversationTools: true },
  }));
  expect(screen.queryByRole("button", { name: "Continue interrupted task" })).toBeNull();
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
});

it("skips SessionSettings choices while disconnected and reloads to clear stale load errors on reconnect", async () => {
  const settingsTarget = { provider: "antigravity", ready: true };
  let failChoices = true;
  const call = vi.fn(async (method: string) => {
    if (method === "session.settings.choices") {
      if (failChoices) throw new Error("Gateway is not connected.");
      return {
        ...settingsTarget,
        modelAvailable: true, accessAvailable: true,
        models: [{ id: "neon", name: "Gemini Neon", efforts: [], defaultEffort: null }],
        accessModes: [{ id: "auto", name: "Auto", allowed: true }],
        current: { model: "neon", effort: null, accessMode: "auto" },
        effective: { model: "neon", effort: null, accessMode: "auto" },
        defaults: { model: "neon", accessMode: "auto" },
      };
    }
    return { ...snapshot, activeTurnId: null, settingsTarget, features: { dictation: false, voice: false, prediction: false } };
  });
  const props = { client: { call }, threadId: "settings-reconnect", settingsTarget, onItems: vi.fn() };
  const view = render(React.createElement(SessionControls, { ...props, connected: false }));
  await act(async () => {});
  expect(call.mock.calls.filter(([method]) => method === "session.settings.choices")).toHaveLength(0);

  view.rerender(React.createElement(SessionControls, { ...props, connected: true }));
  await screen.findByText("Gateway is not connected.");
  expect(call.mock.calls.filter(([method]) => method === "session.settings.choices")).toHaveLength(1);

  view.rerender(React.createElement(SessionControls, { ...props, connected: false }));
  await act(async () => {});
  expect(call.mock.calls.filter(([method]) => method === "session.settings.choices")).toHaveLength(1);

  failChoices = false;
  view.rerender(React.createElement(SessionControls, { ...props, connected: true }));
  await waitFor(() => expect(screen.queryByText("Gateway is not connected.")).toBeNull());
  expect(call.mock.calls.filter(([method]) => method === "session.settings.choices")).toHaveLength(2);
  expect(screen.getByRole("button", { name: "Model settings" })).toHaveTextContent("Gemini Neon");
});

it("shows a rose ! Failed indicator for failed turns without faultLabel and enables Play/Continue for idle failed or interrupted Antigravity turns only", async () => {
  let subscriptionId = "";
  let eventHandler: (event: { event: string; payload?: unknown }) => void = () => {};
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
    return {};
  });
  const client = { call, onEvent: (handler: typeof eventHandler) => { eventHandler = handler; return () => {}; } };
  const view = render(React.createElement(SessionControls, { client, threadId: "failed-badge", runtimeLabel: "Antigravity", onItems: vi.fn() }));
  await waitFor(() => expect(subscriptionId).not.toBe(""));
  const push = (version: number, extra: Record<string, unknown>) => eventHandler({
    event: "session.stream",
    payload: {
      ...snapshot, threadId: "failed-badge", subscriptionId, version,
      features: { dictation: false, voice: false, prediction: false }, ...extra,
    },
  });

  // Idle failed Antigravity turn without modelRecovery (stopped: false) -> rose "! Failed", single alert, Play enabled.
  act(() => push(1, {
    activeTurnId: null, turnStatus: "failed", stopped: false, error: "Antigravity ended the turn: max_tokens.",
    capabilities: { send: true, stop: true, approvals: true, nativeConversationTools: false },
  }));
  const failedStatus = screen.getByRole("status");
  expect(failedStatus).toHaveTextContent("!Failed");
  expect(failedStatus).toHaveClass("text-rose-300");
  expect(screen.queryByText("Antigravity · Connected")).toBeNull();
  expect(view.container.querySelectorAll("[data-session-recovery]")).toHaveLength(1);
  expect(screen.getAllByText("Antigravity ended the turn: max_tokens.")).toHaveLength(1);
  const playFailed = screen.getByRole("button", { name: "Continue interrupted task" });
  expect(playFailed).toBeEnabled();
  fireEvent.click(playFailed);
  await waitFor(() => expect(call).toHaveBeenCalledWith("session.continue", { threadId: "failed-badge", requestId: expect.any(String) }));

  // Idle interrupted Antigravity turn (stopped: false) -> rose "! Interrupted", Play enabled.
  act(() => push(2, {
    activeTurnId: null, turnStatus: "interrupted", stopped: false, error: "Antigravity disconnected.",
    capabilities: { send: true, stop: true, approvals: true, nativeConversationTools: false },
  }));
  const interruptedStatus = view.container.querySelector(".session-composer-status [role='status']");
  expect(interruptedStatus).toHaveTextContent("!Interrupted");
  expect(interruptedStatus).toHaveClass("text-rose-300");
  expect(screen.getByRole("button", { name: "Continue interrupted task" })).toBeEnabled();

  // Failed Codex turn without faultLabel -> rose "! Failed", empty-input Play remains disabled/absent.
  act(() => push(3, {
    activeTurnId: null, turnStatus: "failed", stopped: false, error: "Provider failed",
    capabilities: { send: true, stop: true, approvals: true, nativeConversationTools: true },
  }));
  const codexFailedStatus = view.container.querySelector(".session-composer-status [role='status']");
  expect(codexFailedStatus).toHaveTextContent("!Failed");
  expect(codexFailedStatus).toHaveClass("text-rose-300");
  expect(screen.queryByRole("button", { name: "Continue interrupted task" })).toBeNull();
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
});

it("shows Antigravity 15s auto-retry countdown, lets Stop cancel it without turnId, and surfaces retryExhausted with rose !", async () => {
  vi.useFakeTimers();
  let stopped = false;
  let exhausted = false;
  const call = vi.fn(async (method: string) => {
    if (method === "session.stop") stopped = true;
    return {
      ...snapshot,
      version: exhausted ? 3 : stopped ? 2 : 1,
      activeTurnId: null,
      turnStatus: "failed",
      stopped,
      error: "Temporary Antigravity connection error",
      retryAt: stopped || exhausted ? null : Date.now() + 15000,
      retrying: false,
      retryAttempt: 1,
      retryMaxAttempts: 3,
      retryExhausted: exhausted,
      capabilities: { send: true, stop: true, approvals: true, nativeConversationTools: false },
      features: { dictation: false, voice: false, prediction: false },
    };
  });
  const props = { client: { call }, threadId: "agy-retry-countdown", runtimeLabel: "Antigravity", onItems: vi.fn() };
  const view = render(React.createElement(SessionControls, props));
  await act(async () => {});

  const statuses = screen.getAllByRole("status");
  expect(statuses[0]).toHaveTextContent("!Office · Waiting to retry");
  expect(statuses[0]).toHaveClass("text-amber-200");
  expect(screen.getByText(/Retrying in 15 seconds…/)).toBeInTheDocument();
  expect(screen.getByText(/Attempt 1 of 3/)).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Continue interrupted task" })).toBeNull();

  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(screen.getByText(/Retrying in 11 seconds…/)).toBeInTheDocument();

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Stop" })); });
  expect(call).toHaveBeenCalledWith("session.stop", { threadId: "agy-retry-countdown" });
  expect(screen.queryByText(/Retrying in/)).toBeNull();
  expect(screen.getByRole("button", { name: "Continue interrupted task" })).toBeEnabled();

  exhausted = true;
  stopped = false;
  view.unmount();
  render(React.createElement(SessionControls, { ...props, threadId: "agy-retry-exhausted" }));
  await act(async () => {});
  const exhaustedStatus = screen.getByRole("status");
  expect(exhaustedStatus).toHaveTextContent("!Office · Automatic retry failed");
  expect(exhaustedStatus).toHaveClass("text-rose-300");
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("Office · Automatic retry failed");
  expect(alert).toHaveTextContent("Automatic retry stopped after 3 attempts.");
  expect(screen.getAllByText("Temporary Antigravity connection error")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Continue interrupted task" })).toBeEnabled();
});

it("keeps active-turn turnId when stopping an active Antigravity turn", async () => {
  const call = vi.fn(async () => ({
    ...snapshot, activeTurnId: "agy-live-turn", turnStatus: "inProgress",
    capabilities: { send: true, stop: true, approvals: true, nativeConversationTools: false },
    features: { dictation: false, voice: false, prediction: false },
  }));
  render(React.createElement(SessionControls, { client: { call }, threadId: "agy-active-stop", runtimeLabel: "Antigravity", onItems: vi.fn() }));
  const stop = await screen.findByRole("button", { name: "Stop" });
  fireEvent.click(stop);
  await waitFor(() => expect(call).toHaveBeenCalledWith("session.stop", { threadId: "agy-active-stop", turnId: "agy-live-turn" }));
});

it("applies a refreshed historyEpoch stream frame even when its version resets below the prior version", async () => {
  let subscriptionId = "";
  const listeners = new Set<(event: { event: string; payload?: unknown }) => void>();
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
    return {};
  });
  const client = {
    call,
    onEvent: (handler: (event: { event: string; payload?: unknown }) => void) => {
      listeners.add(handler);
      return () => { listeners.delete(handler); };
    },
  };
  const onItems = vi.fn();
  const onHistoryReset = vi.fn();
  const onTokenUsageChange = vi.fn();
  const onActiveTurnChange = vi.fn();
  render(React.createElement(SessionControls, {
    client,
    threadId: "agy-refresh-epoch-reset",
    runtimeLabel: "Antigravity",
    onItems,
    onHistoryReset,
    onTokenUsageChange,
    onActiveTurnChange,
  }));
  await waitFor(() => expect(subscriptionId).not.toBe(""));
  const push = (payload: Record<string, unknown>) => listeners.forEach(listener => listener({
    event: "session.stream",
    payload: {
      ...snapshot,
      threadId: "agy-refresh-epoch-reset",
      subscriptionId,
      features: { dictation: false, voice: false, prediction: false },
      ...payload,
    },
  }));

  await act(async () => push({
    historyEpoch: "epoch-1",
    version: 200,
    activeTurnId: null,
    turnStatus: "completed",
    tokenUsage: { last: { inputTokens: 420_000, outputTokens: 1_200 }, modelContextWindow: 1_000_000 },
    items: [],
  }));
  expect(onTokenUsageChange).toHaveBeenLastCalledWith({ last: { inputTokens: 420_000, outputTokens: 1_200 }, modelContextWindow: 1_000_000 });

  // Simulate conversation refresh where the new epoch restarts at version 1 (< 200).
  await act(async () => push({
    historyEpoch: "epoch-2",
    version: 1,
    activeTurnId: "prime-turn",
    turnStatus: "inProgress",
    tokenUsage: { last: { inputTokens: 15_000, outputTokens: 20 }, modelContextWindow: 1_000_000 },
    items: [{ id: "prime-turn:a1", turnId: "prime-turn", role: "assistant", content: "Ready.", status: "completed", version: 1 }],
  }));
  expect(onHistoryReset).toHaveBeenLastCalledWith("epoch-2");
  expect(onTokenUsageChange).toHaveBeenLastCalledWith({ last: { inputTokens: 15_000, outputTokens: 20 }, modelContextWindow: 1_000_000 });
  expect(onActiveTurnChange).toHaveBeenLastCalledWith("prime-turn");
  expect(onItems).toHaveBeenLastCalledWith([expect.objectContaining({ id: "prime-turn:a1", content: "Ready." })]);

  // Subsequent frame in the new epoch applies, while stale duplicate version in the same epoch is dropped.
  await act(async () => push({
    historyEpoch: "epoch-2",
    version: 2,
    activeTurnId: null,
    turnStatus: "completed",
    tokenUsage: { last: { inputTokens: 16_000, outputTokens: 30 }, modelContextWindow: 1_000_000 },
    items: [],
  }));
  expect(onActiveTurnChange).toHaveBeenLastCalledWith(null);
  expect(onTokenUsageChange).toHaveBeenLastCalledWith({ last: { inputTokens: 16_000, outputTokens: 30 }, modelContextWindow: 1_000_000 });

  onItems.mockClear();
  await act(async () => push({
    historyEpoch: "epoch-2",
    version: 1,
    items: [{ id: "stale", role: "assistant", content: "Stale", version: 1 }],
  }));
  expect(onItems).not.toHaveBeenCalled();
});
