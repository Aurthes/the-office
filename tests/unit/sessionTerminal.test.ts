import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
// Load the full panel before any case starts so a timed-out import cannot
// resume later and mount a second panel after cleanup.
import { ExistingSessionPanel } from "@/features/office/components/ExistingSessionPanel";
import { SessionTerminal } from "@/features/office/components/SessionTerminal";
import { RetainedSessionPanels } from "@/features/office/components/RetainedSessionPanels";
import type { SessionClient } from "@/features/office/components/SessionControls";

const output = vi.hoisted(() => ({ reset: vi.fn(), write: vi.fn() }));

vi.mock("@xterm/xterm", () => ({ Terminal: class {
  textarea = document.createElement("textarea");
  cols = 80;
  rows = 24;
  options = {};
  open(host: HTMLElement) { host.append(this.textarea); }
  focus() { this.textarea.focus(); }
  loadAddon() {}
  reset = output.reset;
  write = output.write;
  onData() { return { dispose() {} }; }
  onBinary() { return { dispose() {} }; }
  dispose() { this.textarea.remove(); }
} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));

beforeEach(() => {
  output.reset.mockClear(); output.write.mockClear();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});

it("retains xterm while handing output subscriptions to the active session, including reconnect and hidden eviction", async () => {
  let owner: string | null = null;
  let textA = "old";
  const statuses = new Set<(status: "connected" | "disconnected") => void>();
  const call = vi.fn(async (method: string, params: unknown) => {
    const { threadId } = params as { threadId: string };
    if (method === "session.terminal.unsubscribe") { owner = null; return {}; }
    if (method === "session.terminal.subscribe") {
      owner = threadId;
      const text = threadId === "A" ? textA : "old";
      return { handle: threadId, running: true, exitCode: null, offset: text.length, dataBase64: btoa(text) };
    }
    return {};
  });
  const client: SessionClient = { call, onStatus: handler => { statuses.add(handler); handler("connected"); return () => { statuses.delete(handler); }; } };
  const panel = (activeId: string, sessionIds = ["A", "B"]) => createElement(RetainedSessionPanels, { activeId, sessionIds,
    renderPanel: (threadId, state) => createElement(SessionTerminal, { client, threadId, active: state.active }) });
  const view = render(panel("A")); await waitFor(() => expect(screen.getByRole("button", { name: "Tab" })).toBeEnabled());
  const input = screen.getByRole("textbox", { name: "Terminal input" }); expect(owner).toBe("A");
  view.rerender(panel("B")); await waitFor(() => expect(screen.getByRole("button", { name: "Tab" })).toBeEnabled());
  expect(owner).toBe("B"); expect(output.reset).toHaveBeenCalledTimes(2);
  view.rerender(panel("A")); await waitFor(() => expect(screen.getByRole("button", { name: "Tab" })).toBeEnabled());
  expect(owner).toBe("A"); expect(screen.getByRole("textbox", { name: "Terminal input" })).toBe(input);
  expect(output.reset).toHaveBeenCalledTimes(2); // Unchanged output keeps viewport/selection.
  view.rerender(panel("B")); await waitFor(() => expect(owner).toBe("B"));
  textA = "oldmissed"; output.write.mockClear();
  view.rerender(panel("A")); await waitFor(() => expect(screen.getByRole("button", { name: "Tab" })).toBeEnabled());
  expect(output.write).toHaveBeenCalledTimes(1);
  expect(Array.from(output.write.mock.calls[0][0])).toEqual(Array.from(new TextEncoder().encode("missed")));
  expect(output.reset).toHaveBeenCalledTimes(2);
  call.mockClear();
  await act(async () => { statuses.forEach(handler => handler("disconnected")); owner = null; statuses.forEach(handler => handler("connected")); });
  expect(owner).toBe("A");
  expect(call.mock.calls.filter(([method]) => method === "session.terminal.subscribe")).toHaveLength(1);
  call.mockClear(); view.rerender(panel("A", ["A"]));
  expect(owner).toBe("A"); expect(call).not.toHaveBeenCalledWith("session.terminal.unsubscribe", { threadId: "B" });
  view.unmount(); expect(owner).toBeNull();
});

it("reclaims the output stream after returning while an old subscription response is still pending", async () => {
  let owner: string | null = null, finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; }); let delayed = true;
  const client = { call: vi.fn(async (method: string, params: unknown) => {
    const { threadId } = params as { threadId: string };
    if (method === "session.terminal.unsubscribe") { owner = null; return {}; }
    if (method === "session.terminal.subscribe") {
      owner = threadId;
      if (threadId === "A" && delayed) { delayed = false; await pending; }
      return { handle: threadId, running: true, offset: 0, dataBase64: "", exitCode: null };
    }
    return {};
  }) };
  const panel = (activeId: string) => createElement(RetainedSessionPanels, { activeId, sessionIds: ["A", "B"],
    renderPanel: (threadId, state) => createElement(SessionTerminal, { client, threadId, active: state.active }) });
  const view = render(panel("A")); await waitFor(() => expect(owner).toBe("A"));
  view.rerender(panel("B")); await waitFor(() => expect(owner).toBe("B"));
  view.rerender(panel("A")); await act(async () => finish());
  await waitFor(() => expect(screen.getByRole("button", { name: "Tab" })).toBeEnabled());
  expect(owner).toBe("A");
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each([["Tab", "\t"], ["Esc", "\x1b"], ["Ctrl C", "\x03"]])(
  "returns focus to terminal input after tapping %s so the next paste reaches the terminal",
  async (label, value) => {
    const snapshot = { handle: "probe", running: true, exitCode: null, offset: 0, dataBase64: "" };
    const client = { call: vi.fn(async (method: string) => method === "session.terminal.subscribe" ? snapshot : {}) };
    render(createElement(SessionTerminal, { client, threadId: "probe-thread" }));
    const button = screen.getByRole("button", { name: label });
    await waitFor(() => expect(button).not.toBeDisabled());
    button.focus();
    fireEvent.click(button);
    expect(client.call).toHaveBeenCalledWith("session.terminal.write", { threadId: "probe-thread", handle: "probe", dataBase64: btoa(value) });
    expect(screen.getByRole("textbox", { name: "Terminal input" })).toHaveFocus();
  },
);

it("retries the connection without reloading when the terminal code loaded successfully", async () => {
  const snapshot = { handle: "probe", running: true, exitCode: null, offset: 0, dataBase64: "" };
  const client = { call: vi.fn().mockRejectedValueOnce(new Error("Connection unavailable")).mockResolvedValue(snapshot) };
  render(createElement(SessionTerminal, { client, threadId: "server-a" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Connection unavailable");
  expect(screen.queryByRole("button", { name: "Reload page" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Tab" })).toBeEnabled());
  expect(client.call).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("starts once on an empty opening, leaves stop/exit closed, and starts again only after reopening", async () => {
  let snapshot: { handle: string; running: boolean; exitCode: number | null; offset: number; dataBase64: string } | null = null;
  const statuses = new Set<(status: "connected" | "disconnected") => void>();
  let event!: NonNullable<SessionClient["onEvent"]> extends (handler: infer H) => unknown ? H : never;
  const call = vi.fn(async (method: string) => {
    if (method === "session.terminal.start") snapshot = { handle: `shell-${call.mock.calls.length}`, running: true, exitCode: null, offset: 0, dataBase64: "" };
    if (method === "session.terminal.stop" && snapshot) snapshot = { ...snapshot, running: false, exitCode: 0 };
    return snapshot;
  });
  const client: SessionClient = { call, onEvent: handler => { event = handler; return () => {}; }, onStatus: handler => { statuses.add(handler); return () => { statuses.delete(handler); }; } };
  const panel = (active: boolean) => createElement(SessionTerminal, { client, threadId: "probe", active });
  const view = render(panel(false));
  await act(async () => {}); expect(call).not.toHaveBeenCalled();
  view.rerender(panel(true));
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Close terminal" })).toBeEnabled();
  const starts = () => call.mock.calls.filter(([method]) => method === "session.terminal.start").length;
  expect(starts()).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "Close terminal" }));
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Start terminal" })).toBeEnabled();
  await act(async () => { statuses.forEach(handler => handler("connected")); });
  expect(starts()).toBe(1);
  view.rerender(panel(false)); view.rerender(panel(true)); await act(async () => {});
  expect(starts()).toBe(2);
  snapshot = { ...snapshot!, running: false, exitCode: 0 };
  await act(async () => event({ event: "session.terminal", payload: { ...snapshot, threadId: "probe" } }));
  expect(screen.getByRole("button", { name: "Start terminal" })).toBeEnabled();
  await act(async () => { statuses.forEach(handler => handler("connected")); });
  expect(starts()).toBe(2);
});

it("does not interpret a failed query as empty or retry auto-start after reconnect", async () => {
  let status!: (status: "connected" | "disconnected") => void;
  const call = vi.fn(async (method: string) => {
    if (method === "session.terminal.subscribe" && call.mock.calls.length === 1) throw new Error("Query failed");
    return null;
  });
  render(createElement(SessionTerminal, { client: { call, onStatus: handler => { status = handler; return () => {}; } }, threadId: "probe" }));
  await act(async () => {});
  expect(screen.getByRole("alert")).toHaveTextContent("Query failed");
  await act(async () => status("connected"));
  expect(call.mock.calls.filter(([method]) => method === "session.terminal.start")).toHaveLength(0);
});

it("uses a fresh query after hiding/reopening during subscription, and does not spawn while hidden", async () => {
  let finish!: (value: null) => void;
  const call = vi.fn().mockImplementation(async (method: string) => method === "session.terminal.subscribe" ? null : {});
  call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const client = { call };
  const panel = (active: boolean) => createElement(SessionTerminal, { client, threadId: "probe", active });
  const view = render(panel(true)); await act(async () => {});
  view.rerender(panel(false)); await act(async () => finish(null));
  expect(call.mock.calls.filter(([method]) => method === "session.terminal.start")).toHaveLength(0);
  // Keep the server running after start, as the real start contract does.
  call.mockImplementation(async (method: string) => method === "session.terminal.subscribe" ? { handle: "existing", running: true, exitCode: null, offset: 0, dataBase64: "" } : {});
  view.rerender(panel(true)); await act(async () => {});
  expect(screen.getByRole("button", { name: "Close terminal" })).toBeEnabled();
  expect(call.mock.calls.filter(([method]) => method === "session.terminal.start")).toHaveLength(0);
});


it.each([false, true])("resolves reopening against running=%s while Close is pending", async runningAtReopen => {
  let snapshot = { handle: "first", running: true, exitCode: null as number | null, offset: 0, dataBase64: "" };
  let finish!: () => void;
  const call = vi.fn(async (method: string) => {
    if (method === "session.terminal.stop") {
      if (!runningAtReopen) snapshot = { ...snapshot, running: false, exitCode: 0 };
      await new Promise<void>(resolve => { finish = resolve; });
      snapshot = { ...snapshot, running: false, exitCode: 0 };
    }
    if (method === "session.terminal.start") snapshot = { ...snapshot, handle: "second", running: true, exitCode: null };
    return snapshot;
  });
  const client = { call };
  const panel = (active: boolean) => createElement(SessionTerminal, { client, threadId: "probe", active });
  const view = render(panel(true)); await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name: "Close terminal" }));
  view.rerender(panel(false)); view.rerender(panel(true)); await act(async () => {});
  expect(call.mock.calls.filter(([method]) => method === "session.terminal.start")).toHaveLength(0);
  await act(async () => finish());
  expect(call.mock.calls.filter(([method]) => method === "session.terminal.start")).toHaveLength(runningAtReopen ? 0 : 1);
  expect(screen.getByRole("button", { name: runningAtReopen ? "Start terminal" : "Close terminal" })).toBeEnabled();
});

it("ignores an old empty response after reopening and starts once from the fresh empty query", async () => {
  let finish!: (value: null) => void;
  let snapshot: { handle: string; running: boolean; exitCode: null; offset: number; dataBase64: string } | null = null;
  const call = vi.fn(async (method: string) => {
    if (method === "session.terminal.start") snapshot = { handle: "fresh", running: true, exitCode: null, offset: 0, dataBase64: "" };
    return snapshot;
  });
  call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const client = { call };
  const panel = (active: boolean) => createElement(SessionTerminal, { client, threadId: "probe", active });
  const view = render(panel(true)); await act(async () => {});
  view.rerender(panel(false)); view.rerender(panel(true));
  await act(async () => finish(null));
  const methods = call.mock.calls.map(([method]) => method);
  const start = methods.indexOf("session.terminal.start");
  expect(methods.slice(0, start).filter(method => method === "session.terminal.subscribe")).toHaveLength(2);
  expect(methods.filter(method => method === "session.terminal.start")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Close terminal" })).toBeEnabled();
});

it.each([false, true])("consumes a clicked command once after running readiness, existing=%s", async existing => {
  let snapshot = existing ? { handle: 'existing', running: true, exitCode: null, offset: 0, dataBase64: '' } : null;
  let finish!: () => void;
  let status!: (value: 'connected' | 'disconnected') => void;
  const call = vi.fn(async (method: string) => {
    if (method === 'session.terminal.start') {
      await new Promise<void>(resolve => { finish = resolve; });
      snapshot = { handle: 'created', running: true, exitCode: null, offset: 0, dataBase64: '' };
    }
    return snapshot;
  });
  let pending = true;
  const request = { threadId: 'A', command: "  printf '你好'\nprintf '%s' '$x'  ", isPending: () => pending, claim: vi.fn(() => { const value = pending; pending = false; return value; }), cancel: () => { pending = false; } };
  render(createElement(SessionTerminal, { client: { call, onStatus: handler => { status = handler; return () => {}; } }, threadId: 'A', commandRequest: request }));
  await act(async () => {});
  if (!existing) {
    expect(call.mock.calls.filter(([m]) => m === 'session.terminal.write')).toHaveLength(0);
    await act(async () => finish());
  }
  const writes = call.mock.calls.filter(([m]) => m === 'session.terminal.write');
  expect(writes).toHaveLength(1);
  const params = (writes[0] as unknown as [string, { threadId: string; handle: string; dataBase64: string }])[1];
  expect(params.threadId).toBe('A'); expect(params.handle).toBe(existing ? 'existing' : 'created');
  expect(new TextDecoder().decode(Uint8Array.from(atob(params.dataBase64), c => c.charCodeAt(0)))).toBe(request.command + '\r');
  await act(async () => { status('connected'); status('connected'); });
  expect(call.mock.calls.filter(([m]) => m === 'session.terminal.write')).toHaveLength(1);
  expect(call.mock.calls.filter(([m]) => m === 'session.terminal.start')).toHaveLength(existing ? 0 : 1);
});

it.each(['switch', 'disconnect'])("cancels pending command on %s without reconnect replay", async mode => {
  let finish!: (value: { handle: string; running: boolean; exitCode: null; offset: number; dataBase64: string }) => void;
  let status!: (value: 'connected' | 'disconnected') => void;
  let pending = true;
  const snapshot = { handle: 'running', running: true, exitCode: null, offset: 0, dataBase64: '' };
  const call = vi.fn(async () => snapshot).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const client = { call, onStatus: (handler: typeof status) => { status = handler; return () => {}; } };
  const request = { threadId: 'A', command: 'echo never', isPending: () => pending, claim: () => { const result = pending; pending = false; return result; }, cancel: () => { pending = false; } };
  const view = render(createElement(SessionTerminal, { client, threadId: 'A', commandRequest: request }));
  await act(async () => {});
  if (mode === 'switch') view.rerender(createElement(SessionTerminal, { client, threadId: 'B', commandRequest: request }));
  if (mode === 'disconnect') await act(async () => status('disconnected'));
  await act(async () => finish(snapshot));
  await act(async () => status('connected'));
  expect(call.mock.calls.filter(args => (args as unknown[])[0] === 'session.terminal.write')).toHaveLength(0);
});

it("reopens an already visible exited terminal for a new click and never replays rejected writes", async () => {
  let snapshot = { handle: 'old', running: false, exitCode: 0 as number | null, offset: 0, dataBase64: '' };
  let status!: (value: 'connected' | 'disconnected') => void;
  const call = vi.fn(async (method: string) => {
    if (method === 'session.terminal.start') snapshot = { ...snapshot, handle: 'new', running: true, exitCode: null };
    if (method === 'session.terminal.write') throw new Error('Write outcome unknown');
    return snapshot;
  });
  const client = { call, onStatus: (handler: typeof status) => { status = handler; return () => {}; } };
  const view = render(createElement(SessionTerminal, { client, threadId: 'A' }));
  await act(async () => {});
  snapshot = { ...snapshot, running: false, exitCode: 0 };
  await act(async () => status('connected'));
  const before = call.mock.calls.filter(([m]) => m === 'session.terminal.start').length;
  let pending = true;
  const request = { threadId: 'A', command: 'printf ok', isPending: () => pending, claim: () => { const value = pending; pending = false; return value; }, cancel: () => { pending = false; } };
  view.rerender(createElement(SessionTerminal, { client, threadId: 'A', commandRequest: request }));
  await act(async () => {});
  expect(call.mock.calls.filter(([m]) => m === 'session.terminal.start')).toHaveLength(before + 1);
  expect(screen.getByRole('alert')).toHaveTextContent('Write outcome unknown');
  await act(async () => status('connected'));
  expect(call.mock.calls.filter(([m]) => m === 'session.terminal.write')).toHaveLength(1);
});

it("auto-starts localShell once on an empty opening without confirm, leaves stop closed, and restarts on reopen", async () => {
  const confirm = vi.spyOn(window, "confirm");
  let snapshot: { handle: string; running: boolean; exitCode: number | null; offset: number; dataBase64: string } | null = null;
  const statuses = new Set<(status: "connected" | "disconnected") => void>();
  const call = vi.fn(async (method: string) => {
    if (method === "session.terminal.start") snapshot = { handle: `mac-${call.mock.calls.length}`, running: true, exitCode: null, offset: 0, dataBase64: "" };
    if (method === "session.terminal.stop" && snapshot) snapshot = { ...snapshot, running: false, exitCode: 0 };
    return snapshot;
  });
  const client: SessionClient = { call, onStatus: handler => { statuses.add(handler); return () => { statuses.delete(handler); }; } };
  const panel = (active: boolean) => createElement(SessionTerminal, { client, threadId: "mac-probe", active, localShell: true });
  const view = render(panel(true));
  await act(async () => {});
  expect(confirm).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Close terminal" })).toBeEnabled();
  const starts = () => call.mock.calls.filter(([method]) => method === "session.terminal.start");
  expect(starts()).toEqual([["session.terminal.start", { threadId: "mac-probe", handle: undefined, confirmLocalShell: true }]]);
  fireEvent.click(screen.getByRole("button", { name: "Close terminal" }));
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Start terminal" })).toBeEnabled();
  await act(async () => { statuses.forEach(handler => handler("connected")); });
  expect(starts()).toHaveLength(1);
  view.rerender(panel(false)); view.rerender(panel(true));
  await act(async () => {});
  expect(starts()).toHaveLength(2);
  expect(confirm).not.toHaveBeenCalled();
});

it.each(["running", "empty"] as const)("Run from an assistant fence uses the workspace terminal exactly once (%s)", async mode => {
  const confirm = vi.spyOn(window, "confirm");
  let shell = mode === "running" ? { handle: "owned", running: true, exitCode: null, offset: 0, dataBase64: "" } : null;
  const content = "```sh\nprintf '你好'\n```";
  const call = vi.fn(async (method: string) => {
    if (method === 'session.inspect') return { id: 'A', name: 'Fixture', workspace: '/tmp', project: 'Fixture', status: 'idle', controlsAvailable: true, terminalAvailable: true };
    if (method === 'session.history') return { threadId: 'A', nextCursor: null, messages: [
      { id: 'u', role: 'user', content }, { id: 'a', role: 'assistant', phase: 'final_answer', content }, { id: 't', role: 'tool', content },
    ] };
    if (method === 'session.terminal.subscribe') return shell;
    if (method === 'session.terminal.start') shell = { handle: 'new-shell', running: true, exitCode: null, offset: 0, dataBase64: '' };
    return {};
  });
  const onOpenWorkspace = vi.fn();
  render(createElement(ExistingSessionPanel, { client: { call }, threadId: 'A', connected: true, onOpenWorkspace }));
  const button = await screen.findByRole('button', { name: 'Run in terminal' });
  expect(screen.getAllByRole('button', { name: 'Run in terminal' })).toHaveLength(1);
  expect(screen.getByRole('article', { name: 'Assistant' })).toContainElement(button);
  expect(call.mock.calls.filter(([m]) => m.startsWith('session.terminal.'))).toHaveLength(0);
  fireEvent.click(button);
  expect(onOpenWorkspace).toHaveBeenCalledOnce();
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Terminal' })).toHaveAttribute('aria-selected', 'true'));
  await waitFor(() => expect(call.mock.calls.filter(([m]) => m === 'session.terminal.write')).toHaveLength(1));
  expect(confirm).not.toHaveBeenCalled();
  const params = (call.mock.calls.find(([m]) => m === 'session.terminal.write') as unknown as [string, { threadId: string; handle: string; dataBase64: string }])[1];
  expect(params.threadId).toBe('A'); expect(params.handle).toBe(mode === "running" ? "owned" : "new-shell");
  expect(new TextDecoder().decode(Uint8Array.from(atob(params.dataBase64), c => c.charCodeAt(0)))).toBe("printf '你好'\r");
  const starts = call.mock.calls.filter(([m]) => m === 'session.terminal.start');
  if (mode === "running") expect(starts).toHaveLength(0);
  else expect(starts).toEqual([["session.terminal.start", { threadId: "A", handle: undefined, confirmLocalShell: true }]]);
});
