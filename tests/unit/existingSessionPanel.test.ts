import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExistingSessionPanel } from "../../src/features/office/components/ExistingSessionPanel";

// Transcript/history fixtures isolate the inbox subscription, whose contract is
// covered by sessionInbox.test.ts. Their generic RPC fallbacks are page queues.
vi.mock("../../src/features/office/components/SessionInbox", () => ({ SessionInbox: () => null }));

const deferred = () => { let resolve!: (value: unknown) => void; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const metadata = (id = "original") => ({ id, name: `Name ${id}`, workspace: "/repo", project: "Project", status: "idle" });
const page = (text: string, nextCursor: string | null, threadId = "original") => ({ threadId, nextCursor, messages: [{ id: text, content: text, role: "assistant" }] });
beforeEach(() => { vi.stubGlobal("ResizeObserver",class { observe() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function sessionEvents() {
  // Match the real client: account, roster and transcript observers coexist.
  const handlers = new Set<(event: { event: string; payload?: unknown }) => void>();
  return {
    emit: (event: { event: string; payload?: unknown }) => { handlers.forEach(handler => handler(event)); },
    onEvent: (handler: (event: { event: string; payload?: unknown }) => void) => { handlers.add(handler); return () => { handlers.delete(handler); }; },
  };
}

it("offers Fork agent through the cloning scene without archiving or sending to the source",async()=>{
  const call=vi.fn(async(method:string)=>method==="session.inspect"?{...metadata(),controlsAvailable:true}:page("History",null));
  const onFork=vi.fn(),view=render(React.createElement(ExistingSessionPanel,{client:{call},threadId:"original",onFork}));
  const button=await screen.findByRole("button",{name:"Fork agent"});await waitFor(()=>expect(button).toBeEnabled());
  fireEvent.click(button);expect(onFork).toHaveBeenCalledOnce();
  expect(call.mock.calls.some(([method])=>["session.fork","session.send","session.archive"].includes(method))).toBe(false);
  view.rerender(React.createElement(ExistingSessionPanel,{client:{call},threadId:"original",onFork,forkDisabled:true}));
  expect(screen.getByRole("button",{name:"Fork agent"})).toBeDisabled();
});

it("passes the chosen historical turn from a reply into the shared cloning workflow",async()=>{
  const messages=[{id:"a",turnId:"turn-a",role:"assistant",phase:"final_answer",content:"Earlier reply"},{id:"b",turnId:"turn-b",role:"assistant",phase:"final_answer",content:"Later reply"}];
  const call=vi.fn(async(method:string)=>method==="session.inspect"?{...metadata(),controlsAvailable:true}:{threadId:"original",messages,nextCursor:null});
  const onFork=vi.fn();render(React.createElement(ExistingSessionPanel,{client:{call},threadId:"original",onFork}));
  const buttons=await screen.findAllByRole("button",{name:"Fork from here"});fireEvent.click(buttons[0]);
  expect(onFork).toHaveBeenCalledWith(undefined,"turn-a");expect(call.mock.calls.some(([method])=>method==="session.fork")).toBe(false);
});

it("uses live turn state to open work and folds it as the official response begins", async () => {
  const events = sessionEvents();
  let subscriptionId = "";
  const messages = [
    { id: "c", turnId: "working", role: "assistant", phase: "commentary", content: "Live progress update" },
    { id: "tool", turnId: "working", role: "tool", content: "command\nTOOL_RESULT" },
  ];
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === "session.inspect") return { ...metadata(), controlsAvailable: true };
    if (method === "session.history") return { threadId: "original", messages, nextCursor: null };
    if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
    return {};
  });
  const client = { call, onEvent: events.onEvent };
  render(React.createElement(ExistingSessionPanel, { client, threadId: "original" }));
  await waitFor(() => expect(subscriptionId).not.toBe(""));
  const push = async (version: number, items: unknown[]) => act(async () => {
    const event = { event: "session.stream", payload: { connected: true, version, threadId: "original", subscriptionId, activeTurnId: "working", approvals: [], items, features: { dictation: false, voice: false, prediction: false } } };
    events.emit(event);
  });
  await push(1, []);
  await screen.findByText("Live progress update");
  expect((screen.getByLabelText("Work process") as HTMLDetailsElement).open).toBe(true);
  expect(screen.queryByText("TOOL_RESULT")).toBeNull();
  const final = { id: "f", turnId: "working", role: "assistant", phase: "final_answer", content: "" };
  await push(2, [final]);
  expect((screen.getByLabelText("Work process") as HTMLDetailsElement).open).toBe(false);
  expect(screen.queryByText("Live progress update")).toBeNull();
  await push(3, [{ ...final, content: "The official response" }]);
  expect(screen.getByText("The official response")).toBeVisible();
});

it("keeps streamed work below the steer message in the same turn and preserves that order after reload", async () => {
  const events = sessionEvents(); let subscriptionId = "";
  let messages = [
    { id: "before", turnId: "working", role: "assistant", phase: "commentary", content: "Before steering" },
    { id: "call", turnId: "working", role: "tool", content: "Original call" },
  ];
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === "session.inspect") return { ...metadata(), controlsAvailable: true };
    if (method === "session.history") return { threadId: "original", messages, nextCursor: null };
    if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
    return {};
  });
  const props = { client: { call, onEvent: events.onEvent }, threadId: "original" };
  const push = (version: number, items: unknown[]) => act(async () => events.emit({ event: "session.stream", payload: { connected: true, version, threadId: "original", subscriptionId, activeTurnId: "working", approvals: [], items, features: { dictation: false, voice: false, prediction: false } } }));
  const view = render(React.createElement(ExistingSessionPanel, props));
  await waitFor(() => expect(subscriptionId).not.toBe("")); await push(0, []);
  await screen.findByText("Before steering");
  const steered = [
    { id: "steer", turnId: "working", role: "user", content: "Use the mobile layout" },
    { id: "after", turnId: "working", role: "assistant", phase: "commentary", content: "After steering" },
    { id: "call-2", turnId: "working", role: "tool", content: "Mobile check" },
  ];
  await push(1, steered);
  const assertOrder = () => {
    const groups = screen.getAllByLabelText("Work process") as HTMLDetailsElement[];
    expect(groups.map(group => group.open)).toEqual([false, true]);
    expect(screen.getByText("Use the mobile layout").closest("article")?.nextElementSibling).toBe(groups[1]);
    expect(screen.getByText("After steering").closest("details")).toBe(groups[1]);
  };
  assertOrder();
  messages = [...messages, ...steered]; view.unmount(); subscriptionId = "";
  render(React.createElement(ExistingSessionPanel, props));
  await waitFor(() => expect(subscriptionId).not.toBe("")); await push(0, []);
  await screen.findByText("After steering"); assertOrder();
});

describe("existing session history pagination", () => {
  it("keeps a received steer and its work in place when resubscription reads history before it is persisted", async () => {
    const events = sessionEvents(); let subscriptionId = "";
    const original = { id: "original", turnId: "t", role: "user", content: "Original request" };
    const steer = { id: "steer", turnId: "t", role: "user", content: "Visible steer request", status: "completed" };
    const work = { id: "work", turnId: "t", role: "assistant", phase: "commentary", content: "Work after steer" };
    let persisted = [original];
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "session.inspect") return { ...metadata(), controlsAvailable: true };
      if (method === "session.history") return { threadId: "original", messages: persisted, nextCursor: null };
      if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
      return {};
    });
    render(React.createElement(ExistingSessionPanel, { client: { call, onEvent: events.onEvent }, threadId: "original" }));
    await screen.findByText("Original request");
    const push = (version: number, items: unknown[]) => act(async () => events.emit({ event: "session.stream", payload: { connected: true, version, threadId: "original", subscriptionId, activeTurnId: "t", approvals: [], items, features: { prediction: false, voice: false, dictation: false } } }));
    await push(0, []); await push(1, [steer, work]); await screen.findByText("Visible steer request");
    await act(async () => fireEvent(document, new Event("visibilitychange")));
    await push(1, [steer, work]);
    await waitFor(() => expect(call.mock.calls.filter(([method]) => method === "session.history")).toHaveLength(2));
    expect(screen.getByText("Visible steer request")).toBeVisible();
    expect(screen.getByText("Work after steer")).toBeVisible();
    expect(screen.getByText("Visible steer request").closest("article")?.nextElementSibling).toHaveAttribute("aria-label", "Work process");
    const bubble = screen.getByText("Visible steer request").closest("article");
    persisted = [original, steer, work];
    await act(async () => fireEvent(document, new Event("visibilitychange"))); await push(1, [steer, work]);
    await waitFor(() => expect(call.mock.calls.filter(([method]) => method === "session.history")).toHaveLength(3));
    expect(screen.getAllByText("Visible steer request")).toHaveLength(1);
    expect(screen.getByText("Visible steer request").closest("article")).toBe(bubble);
  });

  it.each([true, false])("reconciles accepted steer from history without an item notification; success=%s", async success => {
    const events = sessionEvents(); let subscriptionId = ""; const threadId = `steer-ack-${success}`;
    const messages: { id: string; turnId: string; role: string; content: string; clientId?: string }[] = [{ id: "original", turnId: "t", role: "user", content: "Initial prompt" }];
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "session.inspect") return { ...metadata(threadId), controlsAvailable: true };
      if (method === "session.history") return { threadId, messages: [...messages], nextCursor: null };
      if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
      if (method === "session.send") {
        if (!success) throw new Error("Send outcome uncertain");
        messages.push({ id: "native-steer-id", clientId: (params as { requestId: string }).requestId, turnId: "t", role: "user", content: "My steered prompt" });
        return { status: "steered", turnId: "t" };
      }
      return {};
    });
    render(React.createElement(ExistingSessionPanel, { client: { call, onEvent: events.onEvent }, threadId }));
    await screen.findByText("Initial prompt");
    await act(async () => events.emit({ event: "session.stream", payload: { connected: true, version: 0, threadId, subscriptionId, activeTurnId: "t", approvals: [], items: [], features: { prediction: false, voice: false, dictation: false } } }));
    const input = screen.getByRole("textbox", { name: "Send to session" });
    fireEvent.change(input, { target: { value: "My steered prompt" } }); fireEvent.click(screen.getByRole("button", { name: "Steer" }));
    if (success) { await screen.findByText("My steered prompt"); expect(input).toHaveValue(""); }
    else { await screen.findByText(/Delivery not confirmed/); expect(input).toHaveValue("My steered prompt"); expect(screen.getByText("My steered prompt", { selector: "p" })).toBeInTheDocument(); }
    expect(call.mock.calls.filter(([method]) => method === "session.send")).toHaveLength(1);
    expect(call.mock.calls.filter(([method]) => method === "session.history")).toHaveLength(2);
  });

  it("exposes return-to-Earth for an interactive original session and disables it while busy", async () => {
    const call=vi.fn(async(method:string)=>method==="session.inspect"?{...metadata(),controlsAvailable:true}:method==="session.history"?page("latest",null):{connected:true,version:1,activeTurnId:null,items:[],approvals:[]});
    const onReturnToEarth=vi.fn(), client={call};
    const view=render(React.createElement(ExistingSessionPanel,{client,threadId:"original",onReturnToEarth}));
    await screen.findByRole("heading",{name:"Name original"});
    fireEvent.click(screen.getByRole("button",{name:/Return to Earth/}));expect(onReturnToEarth).toHaveBeenCalledTimes(1);
    view.rerender(React.createElement(ExistingSessionPanel,{client,threadId:"original",onReturnToEarth,returnDisabled:true}));
    expect((screen.getByRole("button",{name:/Return to Earth/}) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button",{name:/Return to Earth/}));expect(onReturnToEarth).toHaveBeenCalledTimes(1);
  });
  it("does not append old bootstrap cache after the latest page, and catches up from canonical history", async () => {
    const second = deferred(); const events = sessionEvents(); let subscriptionId = "", reads = 0;
    const latest = { threadId: "original", nextCursor: "older", messages: [{ id: "apk", role: "assistant", content: "APK download is ready" }] };
    const call = vi.fn((method: string, params: unknown) => {
      if (method === "session.inspect") return Promise.resolve({ ...metadata(), controlsAvailable: true });
      if (method === "session.subscribe") { subscriptionId = (params as { subscriptionId: string }).subscriptionId; return Promise.resolve({}); }
      if (method === "session.history") return ++reads === 1 ? Promise.resolve(latest) : second.promise;
      return Promise.resolve({});
    });
    render(React.createElement(ExistingSessionPanel, { client: { call, onEvent: events.onEvent }, threadId: "original" }));
    await screen.findByText("APK download is ready");
    await act(async () => events.emit({ event: "session.stream", payload: { connected: true, version: 10, threadId: "original", subscriptionId, activeTurnId: null, items: [
      { id: "old", role: "assistant", content: "Old wrapper discussion", status: "completed" },
      { id: "start", role: "user", content: "Build it", status: "completed" },
      { ...latest.messages[0], status: "completed" },
    ], approvals: [] } }));
    expect(screen.getByText("APK download is ready")).toBeTruthy();
    expect(screen.queryByText("Old wrapper discussion")).toBeNull();
    expect(screen.queryByText("Build it")).toBeNull();
    expect(reads).toBe(2);
    await act(async () => second.resolve(latest));
    expect(screen.getAllByRole("article").at(-1)?.textContent).toContain("APK download is ready");
  });
  it("keeps genuinely new live messages while canonical history is still loading", async () => {
    const history = deferred(); const events = sessionEvents(); let subscriptionId = "";
    const call = vi.fn((method: string, params: unknown) => {
      if (method === "session.inspect") return Promise.resolve({ ...metadata(), controlsAvailable: true });
      if (method === "session.subscribe") { subscriptionId = (params as { subscriptionId: string }).subscriptionId; return Promise.resolve({}); }
      return history.promise;
    });
    render(React.createElement(ExistingSessionPanel, { client: { call, onEvent: events.onEvent }, threadId: "original" }));
    await screen.findByRole("heading", { name: "Name original" });
    const push = (version: number, items: unknown[]) => events.emit({ event: "session.stream", payload: { connected: true, version, threadId: "original", subscriptionId, activeTurnId: null, approvals: [], items } });
    await act(async () => push(1, []));
    await act(async () => push(2, [{ id: "live", role: "assistant", content: "live reply" }]));
    await screen.findByText("live reply");
    await act(async () => history.resolve(page("earlier reply", null)));
    expect(screen.getByText("live reply")).toBeTruthy();
    expect(screen.getByText("earlier reply")).toBeTruthy();
  });
  it("keeps an existing live message that completes during history catch-up", async () => {
    const catchUp = deferred(); const events = sessionEvents(); let subscriptionId = "", reads = 0;
    const call = vi.fn((method: string, params: unknown) => {
      if (method === "session.inspect") return Promise.resolve({ ...metadata(), controlsAvailable: true });
      if (method === "session.subscribe") { subscriptionId = (params as { subscriptionId: string }).subscriptionId; return Promise.resolve({}); }
      if (method === "session.history") return ++reads === 1 ? Promise.resolve(page("earlier reply", null)) : catchUp.promise;
      return Promise.resolve({});
    });
    render(React.createElement(ExistingSessionPanel, { client: { call, onEvent: events.onEvent }, threadId: "original" }));
    await screen.findByText("earlier reply");
    const push = (version: number, items: unknown[]) => events.emit({ event: "session.stream", payload: { connected: true, version, threadId: "original", subscriptionId, activeTurnId: null, approvals: [], items } });
    const draft = { id: "live", role: "assistant", content: "draft reply", status: "inProgress" };
    const older = { id: "old", role: "assistant", content: "older live reply", status: "completed" };
    await act(async () => push(0, []));
    await act(async () => push(1, [older, draft]));
    await screen.findByText("draft reply");
    const previousSubscription = subscriptionId;
    await act(async () => fireEvent(document, new Event("visibilitychange")));
    expect(subscriptionId).not.toBe(previousSubscription);
    await act(async () => push(2, [older, draft]));
    expect(reads).toBe(2);
    await act(async () => push(3, [{ ...draft, content: "final reply", status: "completed" }]));
    expect(screen.getByText("final reply")).toBeTruthy();
    // The read started before this reply was persisted, so its page lacks the ID.
    await act(async () => catchUp.resolve(page("earlier reply", null)));
    expect(screen.getAllByText("final reply")).toHaveLength(1);
    expect(screen.getAllByRole("article").at(-1)?.textContent).toContain("final reply");
    expect(screen.queryByText("draft reply")).toBeNull();
    // An older persisted page cannot revoke a genuinely received live item.
    expect(screen.getByText("older live reply")).toBeVisible();
  });
  it("shows metadata before history finishes and never polls metadata or history", async () => {
    const first = deferred();
    const call = vi.fn((method: string) => method === "session.inspect" ? Promise.resolve(metadata()) : first.promise);
    render(React.createElement(ExistingSessionPanel, { client: { call }, threadId: "original" }));
    await screen.findByRole("heading", { name: "Name original" });
    expect(call).toHaveBeenCalledWith("session.inspect", { threadId: "original", includeHistory: false });
    expect(screen.getByRole("status").textContent).toContain("Loading messages");
    await act(async () => first.resolve(page("latest", "older")));
    expect(screen.getByText("latest")).toBeTruthy();
    vi.useFakeTimers();
    // Re-mount under fake timers to prove no background polling is scheduled.
    cleanup(); call.mockClear();
    render(React.createElement(ExistingSessionPanel, { client: { call }, threadId: "original" }));
    await act(async () => {});
    await act(async () => vi.advanceTimersByTime(15000));
    expect(call.mock.calls.filter(([method]) => method === "session.history")).toHaveLength(1);
    expect(call.mock.calls.filter(([method]) => method === "session.inspect")).toHaveLength(1);
  });
  it("recovers once after reconnect, queues catch-up behind an in-flight page and never overlaps chunks", async () => {
    const initial = deferred(); let status!: (value: "connected" | "disconnected") => void, reads = 0;
    const call = vi.fn((method: string) => method === "session.inspect" ? Promise.resolve(metadata()) : ++reads === 1 ? initial.promise : Promise.resolve(page("caught up", null)));
    const client = { call, onStatus: (handler: typeof status) => { status = handler; handler("connected"); return () => {}; } };
    render(React.createElement(ExistingSessionPanel, { client, threadId: "original" }));
    await act(async () => {}); expect(reads).toBe(1);
    await act(async () => status("disconnected")); await act(async () => status("connected")); expect(reads).toBe(1);
    await act(async () => initial.resolve(page("before reconnect", null)));
    await screen.findByText("caught up"); expect(reads).toBe(2);
    expect(call.mock.calls.filter(([method]) => method === "session.inspect")).toHaveLength(2);
  });
  it("keeps a shorter authoritative live completion when stale history finishes later", async () => {
    const history = deferred(); const events = sessionEvents(); let subscriptionId = "";
    const call = vi.fn((method: string, params: unknown) => {
      if (method === "session.inspect") return Promise.resolve({ ...metadata(), controlsAvailable: true });
      if (method === "session.subscribe") { subscriptionId = (params as { subscriptionId: string }).subscriptionId; return Promise.resolve({}); }
      return history.promise;
    });
    render(React.createElement(ExistingSessionPanel, { client: { call, onEvent: events.onEvent }, threadId: "original" }));
    await screen.findByRole("heading", { name: "Name original" });
    const push = (version: number, items: unknown[]) => events.emit({ event: "session.stream", payload: { connected: true, version, threadId: "original", subscriptionId, activeTurnId: null, approvals: [], items } });
    await act(async () => push(0, []));
    await act(async () => push(1, [{ id: "m", role: "assistant", status: "completed", content: "final" }]));
    await screen.findByText("final");
    await act(async () => history.resolve({ threadId: "original", nextCursor: null, messages: [{ id: "m", role: "assistant", content: "older longer intermediate text" }] }));
    expect(screen.getByText("final")).toBeTruthy();expect(screen.queryByText("older longer intermediate text")).toBeNull();
  });
  it("loads one older chunk on upward scroll, blocks overlapping requests, and preserves the viewport when prepending", async () => {
    const older = deferred(); let pages = 0;
    const call = vi.fn((method: string) => {
      if (method === "session.inspect") return Promise.resolve(metadata());
      if (method === "session.history") return ++pages === 1 ? Promise.resolve(page("latest", "older")) : older.promise;
      return Promise.resolve({});
    });
    render(React.createElement(ExistingSessionPanel, { client: { call }, threadId: "original" }));
    await screen.findByText("latest");
    const scroller = screen.getByLabelText("Session history"); let height = 1000;
    Object.defineProperty(scroller, "scrollHeight", { get: () => height });
    Object.defineProperty(scroller, "clientHeight", { value: 400 });
    fireEvent.wheel(scroller, { deltaY: -100 });
    fireEvent.wheel(scroller, { deltaY: -100 });
    expect(pages).toBe(2);
    height = 1300;
    await act(async () => older.resolve(page("previous", null)));
    expect(scroller.scrollTop).toBe(300);
    expect(screen.getByText("previous").compareDocumentPosition(screen.getByText("latest")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(call).toHaveBeenLastCalledWith("session.history", { threadId: "original", continuous: true, cursor: "older" });
  });
  it("offers a jump back to latest while reading history and resumes following without another history read", async () => {
    const events = sessionEvents(); let subscriptionId = "", height = 1400;
    const call = vi.fn((method: string, params: unknown) => {
      if (method === "session.inspect") return Promise.resolve({ ...metadata(), controlsAvailable: true });
      if (method === "session.subscribe") { subscriptionId = (params as { subscriptionId: string }).subscriptionId; return Promise.resolve({ subscribed: true }); }
      return Promise.resolve(page("latest", null));
    });
    const client = { call, onEvent: events.onEvent };
    render(React.createElement(ExistingSessionPanel, { client, threadId: "original" }));
    await screen.findByText("latest");
    await act(async () => events.emit({ event: "session.stream", payload: { connected: true, version: 0, threadId: "original", subscriptionId, activeTurnId: null, approvals: [], items: [] } }));
    const scroller = screen.getByLabelText("Session history");
    Object.defineProperty(scroller, "scrollHeight", { get: () => height });Object.defineProperty(scroller, "clientHeight", { value: 400 });
    const push = (version: number) => events.emit({ event: "session.stream", payload: { connected: true, version, threadId: "original", subscriptionId, activeTurnId: null, approvals: [], items: [{ id: "live", content: `live ${version}`, role: "assistant", phase: "final_answer", status: "inProgress" }] } });
    await act(async () => push(1));expect(scroller.scrollTop).toBe(1000);
    scroller.scrollTop = 400;fireEvent.scroll(scroller);
    await act(async () => push(2));expect(scroller.scrollTop).toBe(400);
    expect(screen.getByRole("button", { name: "Go to latest message" })).toBeTruthy();
    const reads = call.mock.calls.filter(([method]) => method === "session.history").length;
    fireEvent.click(screen.getByRole("button", { name: "Go to latest message" }));
    expect(scroller.scrollTop).toBe(1000);expect(screen.queryByRole("button", { name: "Go to latest message" })).toBeNull();
    height = 1600;await act(async () => push(3));expect(scroller.scrollTop).toBe(1200);
    expect(call.mock.calls.filter(([method]) => method === "session.history")).toHaveLength(reads);
  });
  it("keeps following after Enter and layout changes, and resumes after scrolling back", async () => {
    const events = sessionEvents();
    let subscriptionId = "", height = 1200, viewport = 400;
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "session.inspect") return { ...metadata(), controlsAvailable: true };
      if (method === "session.history") return page("latest", null);
      if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
      if (method === "session.send") return { status: "started", turnId: "reply-turn" };
      return {};
    });
    render(React.createElement(ExistingSessionPanel, { client: { call, onEvent: events.onEvent }, threadId: "original" }));
    await screen.findByText("latest");
    const scroller = screen.getByLabelText("Session history");
    Object.defineProperty(scroller, "scrollHeight", { get: () => height });
    Object.defineProperty(scroller, "clientHeight", { get: () => viewport });
    const push = (version: number, content: string, activeTurnId: string | null = "reply-turn") =>
      act(async () => events.emit({ event: "session.stream", payload: { connected: true, version, threadId: "original",
        subscriptionId, activeTurnId, approvals: [], items: [{ id: "live", turnId: "reply-turn", content,
          role: "assistant", phase: "final_answer", status: "inProgress" }] } }));
    await push(0, "Earlier reply", null);
    expect(scroller.scrollTop).toBe(800);

    const input = screen.getByRole("textbox", { name: "Send to session" });
    fireEvent.change(input, { target: { value: "New request" } });
    await act(async () => fireEvent.keyDown(input, { key: "Enter", code: "Enter" }));
    expect(call.mock.calls.filter(([method]) => method === "session.send")).toHaveLength(1);

    // The browser clamps the offset as the composer shrinks. A queued scroll
    // event can arrive after the transcript grows, before its resize callback.
    viewport = 460;
    scroller.scrollTop = 740;
    fireEvent.scroll(scroller);
    height = 1500;
    fireEvent.scroll(scroller);
    await push(1, "Streaming reply");
    expect(scroller.scrollTop).toBe(1040);
    expect(screen.queryByRole("button", { name: "Go to latest message" })).toBeNull();

    scroller.scrollTop = 1020;
    fireEvent.scroll(scroller);
    height = 1600;
    await push(2, "Longer streamed reply");
    expect(scroller.scrollTop).toBe(1020);

    scroller.scrollTop = 1140;
    fireEvent.scroll(scroller);
    height = 1700;
    await push(3, "Complete reply");
    expect(scroller.scrollTop).toBe(1240);
  });
  it("ignores a previous session's late history response", async () => {
    const late = deferred(); const call = vi.fn((method: string, p: unknown) => {
      const { threadId } = p as { threadId: string };
      return method === "session.inspect" ? Promise.resolve(metadata(threadId)) : threadId === "original" ? late.promise : Promise.resolve(page("new session", null, threadId));
    });
    const client = { call };
    const view = render(React.createElement(ExistingSessionPanel, { client, threadId: "original" }));
    view.rerender(React.createElement(ExistingSessionPanel, { client, threadId: "other" }));
    await screen.findByText("new session");
    await act(async () => late.resolve(page("stale", "older")));
    expect(screen.queryByText("stale")).toBeNull();
    expect(screen.getByRole("heading").textContent).toBe("Name other");
  });
  it("does not auto-scan tool-only pages and supports deliberate loading and retry", async () => {
    let pages = 0;
    const call = vi.fn((method: string) => method === "session.inspect" ? Promise.resolve(metadata()) : ++pages === 1 ? Promise.resolve({ threadId: "original", messages: [], nextCursor: "older" }) : pages === 2 ? Promise.reject(new Error("temporary failure")) : Promise.resolve(page("recovered", null)));
    render(React.createElement(ExistingSessionPanel, { client: { call }, threadId: "original" }));
    await screen.findByText(/No chat text on this page/);
    expect(pages).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: /Load older messages/ }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByText("recovered")).toBeTruthy());
    expect(pages).toBe(3);
  });
});

it("uses a confirmed interface preset for shared header actions and keeps failed selections local", async () => {
  const call = vi.fn(async (method: string) => method === "session.inspect" ? metadata() : { threadId: "original", messages: [], nextCursor: null });
  const onOpen = vi.fn(), save = deferred(), onSave = vi.fn(async () => { await save.promise; });
  const props = { client: { call }, threadId: "original", interfacePreset: "standard" as const, onOpenTeaserBoard: onOpen, onSaveInterfacePreset: onSave };
  const view = render(React.createElement(ExistingSessionPanel, props)); await screen.findByRole("heading", { name: "Name original" });
  fireEvent.click(screen.getByRole("group", { name: "Session information" }).querySelector("summary")!);
  fireEvent.change(screen.getByRole("combobox", { name: "Interface preset" }), { target: { value: "teaser" } });
  expect(screen.queryByRole("button", { name: "Teaser board" })).toBeNull(); fireEvent.click(screen.getByRole("button", { name: "Save interface preset" }));
  expect(onSave).toHaveBeenCalledExactlyOnceWith("teaser"); expect(screen.getByRole("combobox", { name: "Interface preset" })).toBeDisabled();
  await act(async () => save.resolve(undefined));
  view.rerender(React.createElement(ExistingSessionPanel, { ...props, interfacePreset: "teaser" }));
  const actions = screen.getAllByRole("button", { name: "Teaser board" }); expect(actions).toHaveLength(2); fireEvent.click(actions[0]); expect(onOpen).toHaveBeenCalledOnce();
  expect(call.mock.calls.some(([method]) => method === "session.send")).toBe(false);
});

it("keeps a failed preset edit visible without granting header capability", async () => {
  const call = vi.fn(async (method: string) => method === "session.inspect" ? metadata() : { threadId: "original", messages: [], nextCursor: null });
  render(React.createElement(ExistingSessionPanel, { client: { call }, threadId: "original", interfacePreset: "standard", onSaveInterfacePreset: async () => { throw Error("offline"); } }));
  await screen.findByRole("heading", { name: "Name original" }); fireEvent.click(screen.getByRole("group", { name: "Session information" }).querySelector("summary")!);
  fireEvent.change(screen.getByRole("combobox", { name: "Interface preset" }), { target: { value: "teaser" } }); fireEvent.click(screen.getByRole("button", { name: "Save interface preset" }));
  await screen.findByText("Interface preset could not be saved. Your selection is kept."); expect(screen.getByRole("combobox", { name: "Interface preset" })).toHaveValue("teaser"); expect(screen.queryByRole("button", { name: "Teaser board" })).toBeNull();
});

it("merges external echoes only on exact clientId and reports a matching native receipt once", async () => {
  let history: { id: string; role: string; content: string; clientId?: string }[] = [];
  const call = vi.fn(async (method: string) => method === "session.inspect" ? metadata() : { threadId: "original", messages: [...history], nextCursor: null });
  const onReceipt = vi.fn(), sending = { id: "local-send:external-id", clientId: "external-id", role: "user", content: "External solution", delivery: "sending" as const };
  const props = { client: { call }, threadId: "original", externalSends: [sending], onExternalReceipt: onReceipt };
  const view = render(React.createElement(ExistingSessionPanel, props)); await screen.findByText("External solution");
  history = [{ id: "other-id", role: "user", content: "External solution", clientId: "not-the-request" }];
  view.rerender(React.createElement(ExistingSessionPanel, { ...props, externalSends: [{ ...sending, delivery: "unknown" }] }));
  await waitFor(() => expect(screen.getAllByText("External solution")).toHaveLength(2)); expect(onReceipt).not.toHaveBeenCalledWith("original", "external-id");
  history.push({ id: "native-id", role: "user", content: "External solution", clientId: "external-id" });
  view.rerender(React.createElement(ExistingSessionPanel, { ...props, externalSends: [{ ...sending, delivery: "accepted" }] }));
  await waitFor(() => expect(onReceipt).toHaveBeenCalledWith("original", "external-id"));
  expect(screen.getAllByText("External solution")).toHaveLength(2); expect(screen.queryByText(/Delivery not confirmed/)).toBeNull();
});

it("keeps only the More progress action and Workspace tab while preserving the real composer draft and attachment",async()=>{
  const state={connected:true,version:1,activeTurnId:null,items:[],approvals:[],features:{prediction:false,dictation:false,voice:false}};
  const call=vi.fn(async(method:string)=>method==="session.inspect"?{...metadata("workspace-progress-head"),controlsAvailable:true}:method==="session.history"?page("Synthetic history",null,"workspace-progress-head"):method==="session.workspace.list"?{path:"",entries:[]}:state);
  vi.stubGlobal("fetch",vi.fn(async()=>({ok:true,json:async()=>({ref:"synthetic-attachment"})})));
  try{
    render(React.createElement(ExistingSessionPanel,{client:{call},threadId:"workspace-progress-head",taskProgress:React.createElement("p",null,"Actual progress content"),onOpenWorkspace:vi.fn()}));
    const input=await screen.findByRole("textbox",{name:"Send to session"});await waitFor(()=>expect(input).toBeEnabled());
    fireEvent.change(input,{target:{value:"Draft with @reference remains"}});
    fireEvent.change(screen.getByLabelText("Choose attachments"),{target:{files:[new File(["fixture"],"retained.txt",{type:"text/plain"})]}});
    await screen.findByRole("button",{name:"Remove attachment retained.txt"});
    const triggers=screen.getAllByRole("button",{name:"Task progress"});expect(triggers).toHaveLength(1);expect(triggers[0]).toHaveClass("session-interface-overflow");expect(document.querySelector(".session-interface-inline[data-interface-capability=task-progress]")).toBeNull();fireEvent.click(triggers[0]);
    expect(screen.getByRole("tab",{name:"Task progress"})).toHaveAttribute("aria-selected","true");
    expect(screen.getByRole("separator",{name:"Resize chat and workspace"})).toBeTruthy();
    expect(screen.getByText("Actual progress content")).toBeVisible();expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("textbox",{name:"Send to session"})).toBe(input);expect(input).toHaveValue("Draft with @reference remains");
    expect(screen.getByRole("button",{name:"Remove attachment retained.txt"})).toBeTruthy();
    fireEvent.click(screen.getByRole("tab",{name:"Files"}));fireEvent.click(triggers.at(-1)!);
    expect(screen.getByRole("tab",{name:"Task progress"})).toHaveAttribute("aria-selected","true");
    fireEvent.click(screen.getAllByRole("button",{name:"Close workspace"}).at(-1)!);
    expect(input).toHaveValue("Draft with @reference remains");expect(screen.queryByRole("tab",{name:"Task progress"})).toBeNull();
    expect(call.mock.calls.some(([method])=>method==="session.send")).toBe(false);
  }finally{vi.unstubAllGlobals()}
});
it("does not carry a previous Head's progress into a worker on thread switch or a late metadata result",async()=>{
  const pending=deferred();const call=vi.fn(async(method:string,params:unknown)=>{const id=(params as {threadId?:string}).threadId;if(method==="session.inspect")return id==="old-head"?pending.promise:{...metadata(id),controlsAvailable:true};if(method==="session.history")return page("New history",null,id);if(method==="session.workspace.list")return {path:"",entries:[]};return {connected:true,items:[],approvals:[],activeTurnId:null};});
  const view=render(React.createElement(ExistingSessionPanel,{client:{call},threadId:"old-head",taskProgress:React.createElement("p",null,"Old Head private progress")}));
  fireEvent.click(screen.getAllByRole("button",{name:"Task progress"})[0]);
  view.rerender(React.createElement(ExistingSessionPanel,{client:{call},threadId:"ordinary-worker"}));
  await act(async()=>pending.resolve({...metadata("old-head"),controlsAvailable:true}));
  await waitFor(()=>expect(screen.queryByText("Old Head private progress")).toBeNull());
  expect(screen.queryByRole("tab",{name:"Task progress"})).toBeNull();
  expect(screen.queryByRole("button",{name:"Task progress"})).toBeNull();
});


describe("continuous read-only version history", () => {
  const versionPage = (version: number, text: string, nextCursor: string | null, root = 2) => ({ ...page(text,nextCursor), conversationVersion: root, pageVersion: version, historyEpoch: `e${root}`, readOnly: version < root, nextPageVersion: nextCursor ? version-1 : null });
  it("starts at the current tail and loads an old version only on demand, without offering old forks", async () => {
    const call=vi.fn(async(method:string,p:unknown)=>method==="session.inspect"?metadata():versionPage((p as {cursor?:string}).cursor?1:2,(p as {cursor?:string}).cursor?"Old context":"New context",(p as {cursor?:string}).cursor?null:"v1"));
    render(React.createElement(ExistingSessionPanel,{client:{call},threadId:"original",onFork:vi.fn()}));
    await screen.findByText("New context");expect(call.mock.calls.filter(([m])=>m==="session.history")).toHaveLength(1);expect(screen.queryByText("Old context")).toBeNull();
    fireEvent.click(screen.getByText("↑ Load older messages"));await screen.findByText("Old context");
    expect(screen.getByText("New context")).toBeVisible();expect(screen.getByLabelText("Context refreshed")).toHaveTextContent("v1 → v2");
    expect(document.querySelector('[data-history-version="1"] button[title*="Keep this turn"]')).toBeNull();
    expect(call.mock.calls.some(([m])=>["session.send","thread/inject_items","session.refresh"].includes(m))).toBe(false);
  });
  it("keeps current stream changes independent from a delayed old page, even for equal native message IDs", async () => {
    const events=sessionEvents(),old=deferred();let subscriptionId="";
    const call=vi.fn(async(method:string,p:unknown)=>{
      if(method==="session.inspect")return {...metadata(),controlsAvailable:true};
      if(method==="session.subscribe"){subscriptionId=(p as {subscriptionId:string}).subscriptionId;return {};}
      if(method==="session.history")return (p as {cursor?:string}).cursor?old.promise:{...versionPage(2,"Current tail","v1"),messages:[{id:"shared",role:"assistant",content:"Current tail"}]};
      return {};
    });
    render(React.createElement(ExistingSessionPanel,{client:{call,onEvent:events.onEvent},threadId:"original"}));await screen.findByText("Current tail");
    const push=(version:number,items:unknown[])=>act(async()=>events.emit({event:"session.stream",payload:{threadId:"original",subscriptionId,version,historyEpoch:"e2",connected:true,activeTurnId:null,approvals:[],items}}));
    await push(0,[]);fireEvent.click(screen.getByText("↑ Load older messages"));
    await push(1,[{id:"shared",role:"assistant",content:"Live current final",status:"completed"}]);
    await act(async()=>old.resolve({...versionPage(1,"Older reply",null),messages:[{id:"shared",role:"assistant",content:"Older reply"}]}));
    expect(screen.getByText("Live current final")).toBeVisible();expect(screen.getByText("Older reply")).toBeVisible();
  });
  it("keeps the draft and already visible old messages across a context refresh", async () => {
    const events=sessionEvents();let root=1, subscriptionId="";
    const call=vi.fn(async(method:string,p:unknown)=>{ if(method==="session.subscribe"){ subscriptionId=(p as {subscriptionId:string}).subscriptionId; return {}; } return method==="session.inspect"?{...metadata(),controlsAvailable:true}:method==="session.history"?versionPage(root,root===1?"Before refresh":"After refresh",null,root):{}; });
    render(React.createElement(ExistingSessionPanel,{client:{call,onEvent:events.onEvent},threadId:"original"}));await screen.findByText("Before refresh");
    await act(async()=>events.emit({event:"session.stream",payload:{threadId:"original",subscriptionId,version:0,historyEpoch:"e1",connected:true,activeTurnId:null,approvals:[],items:[]}}));
    fireEvent.change(screen.getByRole("textbox",{name:"Send to session"}),{target:{value:"Keep this draft"}});
    expect(screen.getByRole("textbox",{name:"Send to session"})).toHaveValue("Keep this draft");
    root=2;await act(async()=>events.emit({event:"session.historyReset",payload:{threadId:"original",historyEpoch:"e2"}}));
    await screen.findByText("After refresh");expect(screen.getByText("Before refresh")).toBeVisible();expect(screen.getByRole("textbox",{name:"Send to session"})).toHaveValue("Keep this draft");expect(screen.getByLabelText("Context refreshed")).toBeVisible();
  });
  it("still discards invalidated content for a rewind within the same version", async () => {
    const events=sessionEvents();let epoch="e1";
    const call=vi.fn(async(method:string)=>method==="session.inspect"?metadata():{...versionPage(1,epoch==="e1"?"Rewound away":"Replacement",null,1),historyEpoch:epoch});
    render(React.createElement(ExistingSessionPanel,{client:{call,onEvent:events.onEvent},threadId:"original"}));await screen.findByText("Rewound away");
    epoch="e1-rewind";await act(async()=>events.emit({event:"session.historyReset",payload:{threadId:"original",historyEpoch:epoch}}));await screen.findByText("Replacement");expect(screen.queryByText("Rewound away")).toBeNull();
  });
  it("retains the current tail and explains an unavailable old-version terminal",async()=>{
    const call=vi.fn(async(method:string,p:unknown)=>method==="session.inspect"?metadata():(p as {cursor?:string}).cursor?{...versionPage(1,"",null),messages:[],historyEnd:"unavailable"}:versionPage(2,"Still current","old"));
    render(React.createElement(ExistingSessionPanel,{client:{call},threadId:"original"}));await screen.findByText("Still current");fireEvent.click(screen.getByText("↑ Load older messages"));await screen.findByText("Earlier history is unavailable. It may have expired or been removed.");expect(screen.getByText("Still current")).toBeVisible();expect(screen.queryByText("↑ Load older messages")).toBeNull();
  });
  it("orders retired segments chronologically without version collisions across runtimes and labels backend transitions", async () => {
    const pages: Record<string, unknown> = {
      initial: {
        ...page("AGY v11 tail", "c-agy-10"),
        conversationVersion: 11, pageVersion: 11, nextPageVersion: 10,
        runtimeIndex: 1, runtimeProvider: "antigravity", runtimeLabel: "Antigravity",
        historyEpoch: "e11", readOnly: false,
      },
      "c-agy-10": {
        ...page("AGY v10 msg", "c-agy-1"),
        conversationVersion: 11, pageVersion: 10, nextPageVersion: 1,
        runtimeIndex: 1, runtimeProvider: "antigravity", runtimeLabel: "Antigravity",
        historyEpoch: "e11", readOnly: true,
      },
      "c-agy-1": {
        ...page("AGY v1 msg", "c-codex-41"),
        conversationVersion: 11, pageVersion: 1, nextPageVersion: null,
        runtimeIndex: 1, runtimeProvider: "antigravity", runtimeLabel: "Antigravity",
        historyEpoch: "e11", readOnly: true,
      },
      "c-codex-41": {
        ...page("Codex v41 msg", "c-codex-10"),
        conversationVersion: 11, pageVersion: 41, nextPageVersion: 10,
        runtimeIndex: 0, runtimeProvider: "codex", runtimeLabel: "Codex",
        historyEpoch: "e11", readOnly: true,
      },
      "c-codex-10": {
        ...page("Codex v10 msg", "c-codex-1"),
        conversationVersion: 11, pageVersion: 10, nextPageVersion: 1,
        runtimeIndex: 0, runtimeProvider: "codex", runtimeLabel: "Codex",
        historyEpoch: "e11", readOnly: true,
      },
      "c-codex-1": {
        ...page("Codex v1 msg", null),
        conversationVersion: 11, pageVersion: 1, nextPageVersion: null,
        runtimeIndex: 0, runtimeProvider: "codex", runtimeLabel: "Codex",
        historyEpoch: "e11", readOnly: true, historyEnd: "start",
      },
    };
    const call = vi.fn(async (method: string, p: unknown) =>
      method === "session.inspect" ? { ...metadata(), runtimeLabel: "Antigravity" } : pages[(p as { cursor?: string }).cursor || "initial"],
    );
    render(React.createElement(ExistingSessionPanel, { client: { call }, threadId: "original" }));
    await screen.findByText("AGY v11 tail");
    for (const expected of ["AGY v10 msg", "AGY v1 msg", "Codex v41 msg", "Codex v10 msg", "Codex v1 msg"]) {
      fireEvent.click(screen.getByText("↑ Load older messages"));
      await screen.findByText(expected);
    }

    // Both runtime v10 segments exist independently with no collision
    const segments = Array.from(document.querySelectorAll("[data-history-runtime]"));
    expect(segments.map(el => `${el.getAttribute("data-history-runtime")}:${el.getAttribute("data-history-version")}`))
      .toEqual(["0:1", "0:10", "0:41", "1:1", "1:10"]);

    // Chronological dividers including cross-runtime Codex v41 -> Antigravity v1
    const dividers = screen.getAllByLabelText("Context refreshed").map(el => el.textContent);
    expect(dividers[0]).toContain("v1 → v10");
    expect(dividers[1]).toContain("v10 → v41");
    expect(dividers[2]).toContain("Codex v41 → Antigravity v1");
    expect(dividers[3]).toContain("v1 → v10");
    expect(dividers[4]).toContain("v10 → v11");

    // Chronological DOM order from oldest to newest
    const orderedTexts = ["Codex v1 msg", "Codex v10 msg", "Codex v41 msg", "AGY v1 msg", "AGY v10 msg", "AGY v11 tail"];
    for (let i = 0; i < orderedTexts.length - 1; i++) {
      expect(screen.getByText(orderedTexts[i]).compareDocumentPosition(screen.getByText(orderedTexts[i + 1])) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });
  it("retains prior runtime messages with a cross-backend divider after a live backend handoff reset", async () => {
    const events = sessionEvents();
    let handedOff = false;
    const call = vi.fn(async (method: string) => {
      if (method === "session.inspect") return { ...metadata(), runtimeLabel: handedOff ? "Antigravity" : "Codex" };
      if (method === "session.history") {
        return handedOff
          ? { ...page("After handoff", null), conversationVersion: 1, pageVersion: 1, runtimeIndex: 1, runtimeProvider: "antigravity", runtimeLabel: "Antigravity", historyEpoch: "e-agy-1", readOnly: false }
          : { ...page("Before handoff", null), conversationVersion: 41, pageVersion: 41, runtimeIndex: 0, runtimeProvider: "codex", runtimeLabel: "Codex", historyEpoch: "e-codex-41", readOnly: false };
      }
      return {};
    });
    render(React.createElement(ExistingSessionPanel, { client: { call, onEvent: events.onEvent }, threadId: "original" }));
    await screen.findByText("Before handoff");
    handedOff = true;
    await act(async () => events.emit({ event: "session.historyReset", payload: { threadId: "original", historyEpoch: "e-agy-1" } }));
    await screen.findByText("After handoff");
    expect(screen.getByText("Before handoff")).toBeVisible();
    expect(screen.getByLabelText("Context refreshed")).toHaveTextContent("Codex v41 → Antigravity v1");
  });
});


it("chooses Workspace views before mounting a panel, keeps drafts and supports repeated choices", async () => {
  const call = vi.fn(async (method: string) => method === "session.inspect" ? { ...metadata(), controlsAvailable: true, terminalAvailable: false } : method === "session.history" ? page("History", null) : { connected: true, items: [], approvals: [], activeTurnId: null });
  const opened = vi.fn();
  render(React.createElement(ExistingSessionPanel, { client: { call }, threadId: "original", onOpenWorkspace: opened, taskProgress: React.createElement("p", null, "Bound progress") }));
  const trigger = await screen.findByRole("button", { name: "Workspace" });
  await waitFor(() => expect(trigger).toBeEnabled());
  const input = screen.getByRole("textbox", { name: "Send to session" });
  fireEvent.change(input, { target: { value: "Keep this draft" } });
  fireEvent.click(trigger);
  expect(screen.getByRole("menu", { name: "Workspace views" })).toBeTruthy();
  expect(screen.queryByLabelText("Session workspace")).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "Terminal" })).toBeNull();
  expect(screen.getAllByRole("menuitem")).toHaveLength(9);
  expect(opened).not.toHaveBeenCalled();
  expect(call.mock.calls.some(([method]) => method.startsWith("session.workspace."))).toBe(false);
  fireEvent.click(screen.getByRole("menuitem", { name: "Browser" }));
  expect(screen.getByRole("tab", { name: "Browser" })).toHaveAttribute("aria-selected", "true");
  expect(opened).toHaveBeenCalledOnce();
  const panel = screen.getByLabelText("Session workspace");
  fireEvent.click(trigger);
  expect(screen.getByLabelText("Session workspace")).toBe(panel);
  fireEvent.click(screen.getByRole("menuitem", { name: "Task progress" }));
  expect(screen.getByRole("tab", { name: "Task progress" })).toHaveAttribute("aria-selected", "true");
  fireEvent.click(screen.getByRole("tab", { name: "Browser" }));
  fireEvent.click(trigger); fireEvent.click(screen.getByRole("menuitem", { name: "Task progress" }));
  expect(screen.getByRole("tab", { name: "Task progress" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("textbox", { name: "Send to session" })).toBe(input);
  expect(input).toHaveValue("Keep this draft");
  expect(call.mock.calls.some(([method]) => method.startsWith("session.workspace.") || method === "session.send")).toBe(false);
});

it("places the active subagent menu beside Workspace, removes only Focus entry and retains header content", async () => {
  const call = vi.fn(async (method: string) => method === "session.inspect" ? { ...metadata(), controlsAvailable: true } : method === "session.subagent.list" ? { threadId: "original", agents: [{ parentThreadId: "parent", childThreadId: "child", title: "Ada", status: "running" }] } : method === "session.history" ? page("History", null) : { connected: true, items: [], approvals: [], activeTurnId: null });
  await act(async () => { render(React.createElement(ExistingSessionPanel, { client: { call }, threadId: "original", focusMode: true, onToggleFocus: vi.fn(), headerEnd: React.createElement("span", null, "Extra header") })); });
  const workspace = screen.getByRole("button", { name: "Workspace" }), subagents = screen.getByRole("button", { name: "Active subagents" });
  expect(workspace.compareDocumentPosition(subagents) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Focus mode" })).toBeNull(); expect(screen.getByText("Extra header")).toBeTruthy();
});

it("replaces live receipt state for the same message and reconciles only its exact local send", async () => {
  const events = sessionEvents();
  let subscriptionId = "", clientId = "";
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === "session.inspect") return { ...metadata(), controlsAvailable: true };
    if (method === "session.history") return { threadId: "original", messages: [], nextCursor: null };
    if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
    if (method === "session.send") {
      clientId = (params as { requestId: string }).requestId;
      return { status: "submitted", turnId: "turn-1" };
    }
    return {};
  });
  const onExternalReceipt = vi.fn();
  render(React.createElement(ExistingSessionPanel, { client: { call, onEvent: events.onEvent }, threadId: "original", onExternalReceipt }));
  await waitFor(() => expect(subscriptionId).not.toBe(""));
  const push = (version: number, items: unknown[]) => act(async () => events.emit({ event: "session.stream",
    payload: { connected: true, version, threadId: "original", subscriptionId, activeTurnId: null, approvals: [], items } }));
  await push(1, []);
  fireEvent.change(screen.getByRole("textbox", { name: "Send to session" }), { target: { value: "Recall the marker" } });
  fireEvent.click(screen.getByRole("button", { name: /^Send$/ }));
  await waitFor(() => expect(clientId).not.toBe(""));
  const input = { id: "turn-1:user-1", clientId, turnId: "turn-1", content: "Recall the marker", role: "user" };
  const failed = { ...input, id: "turn-1:other", clientId: "other-send", delivery: "failed", deliveryError: "Explicit rejection" };
  const unknown = { ...input, id: "turn-1:unknown", clientId: "unknown-send", content: "Uncertain request", delivery: "unknown" };
  await push(2, [{ ...input, delivery: "sending", status: "inProgress" }, failed, unknown]);
  expect(screen.getAllByText("Waiting for receipt…")).toHaveLength(1);
  expect(screen.getAllByText("Recall the marker", { exact: true })).toHaveLength(2); // One server echo and an independent rejected request.
  expect(document.querySelector(`[data-message-id="local-send:${clientId}"]`)).toBeNull();
  expect(onExternalReceipt).not.toHaveBeenCalled();

  await push(3, [{ ...input, status: "completed" }, { id: "turn-1:answer", turnId: "turn-1", role: "assistant", content: "MARKER" }]);
  expect(screen.getByText("MARKER")).toBeVisible();
  expect(screen.getByText("Processing started · Turn linked", { exact: true }).closest("article")).toHaveAttribute("data-message-id", input.id);
  expect(screen.queryByText("Waiting for receipt…")).toBeNull();
  expect(screen.getAllByText("Recall the marker", { exact: true })).toHaveLength(2); // Accepted input and independent rejection.
  expect(screen.getByText(/Explicit rejection/)).toBeVisible();
  expect(screen.getByText(/Delivery not confirmed/)).toBeVisible();
  expect(onExternalReceipt).toHaveBeenCalledExactlyOnceWith("original", clientId);
  expect(call.mock.calls.filter(([method]) => method === "session.send")).toHaveLength(1);
});

it("keeps one pending server echo when a late browser send update has the same clientId", async () => {
  const pending = { id: "turn:user", turnId: "turn", clientId: "same-request", role: "user", content: "For real", delivery: "sending" as const };
  const call = vi.fn(async (method: string) => method === "session.inspect" ? metadata() :
    { threadId: "original", messages: [pending], nextCursor: null });
  const onExternalReceipt = vi.fn(), props = { client: { call }, threadId: "original", onExternalReceipt };
  const view = render(React.createElement(ExistingSessionPanel, props));
  await screen.findByText("For real");
  view.rerender(React.createElement(ExistingSessionPanel, { ...props, externalSends: [{ ...pending, id: "local-send:same-request" }] }));
  await act(async () => {});
  expect(screen.getAllByText("For real")).toHaveLength(1);
  expect(screen.getByText("Waiting for receipt…")).toBeVisible();
  expect(onExternalReceipt).not.toHaveBeenCalled();
});

function restartClient(inspect: () => unknown) {
  const events = sessionEvents(), statuses = new Set<(status: "connected" | "disconnected") => void>();
  let subscriptionId = "", version = 0;
  const settings = { model: "gemini-4-hydrogen", effort: "high", accessMode: "auto" };
  const call = vi.fn(async (method: string, params: unknown) => {
    if (method === "session.inspect") return inspect();
    if (method === "session.history") return { threadId: "original", messages: [], nextCursor: null };
    if (method === "session.subscribe") subscriptionId = (params as { subscriptionId: string }).subscriptionId;
    if (method === "session.settings.choices") return { provider: "antigravity", ready: true,
      current: settings, effective: settings, defaults: settings, modelAvailable: true, accessAvailable: true,
      models: [{ id: settings.model, name: "Gemini 4 Hydrogen", efforts: ["high"], effortNames: { high: "High" } }],
      accessModes: [{ id: "auto", name: "Auto", allowed: true }] };
    return {};
  });
  return { call, client: { call, onEvent: events.onEvent, onStatus: (handler: (status: "connected" | "disconnected") => void) => {
    statuses.add(handler); return () => { statuses.delete(handler); };
  } }, status: (status: "connected" | "disconnected") => statuses.forEach(handler => handler(status)),
  runtime: (ready: boolean) => events.emit({ event: "office.runtime.changed", payload: { target: { id: "antigravity", ready } } }),
  stream: (ready: boolean) => events.emit({ event: "session.stream", payload: { threadId: "original", subscriptionId, version: ++version,
    connected: ready, activeTurnId: null, items: [], approvals: [], capabilities: { send: ready, nativeConversationTools: false },
    features: { dictation: false, voice: false, prediction: false, composer: false } } }) };
}
const agyMetadata = (ready: boolean) => ({ ...metadata(), runtime: "office", runtimeLabel: "Antigravity", controlsAvailable: ready,
  capabilities: { nativeConversationTools: false, subagents: false }, settingsTarget: { provider: "antigravity", ready } });

it("keeps the Office composer and draft through backend unavailable and reconnect, then restores the agy model", async () => {
  let ready = true;
  const fixture = restartClient(() => agyMetadata(ready));
  render(React.createElement(ExistingSessionPanel, { client: fixture.client, threadId: "original" }));
  const input = await screen.findByRole("textbox", { name: "Send to session" });
  await act(async () => fixture.stream(true));
  expect(input).toBeEnabled();
  fireEvent.change(input, { target: { value: "Preserve my restart draft" } });
  ready = false;
  await act(async () => { fixture.runtime(false); fixture.stream(false); });
  expect(screen.getByRole("textbox", { name: "Send to session" })).toBe(input);
  expect(input).toBeDisabled(); expect(input).toHaveValue("Preserve my restart draft");
  await act(async () => fixture.status("disconnected"));
  ready = true;
  await act(async () => fixture.status("connected"));
  await act(async () => fixture.stream(true));
  expect(screen.getByRole("textbox", { name: "Send to session" })).toBe(input);
  expect(input).toBeEnabled(); expect(input).toHaveValue("Preserve my restart draft");
  expect(screen.getByRole("button", { name: "Model settings" })).toHaveTextContent("Gemini 4 Hydrogen");
  expect(fixture.call.mock.calls.filter(([method]) => method === "session.settings.choices").every(([, params]) => (params as { provider: string }).provider === "antigravity")).toBe(true);
  expect(fixture.call.mock.calls.some(([method]) => method === "session.send")).toBe(false);
});

it("queues fresh metadata after reconnect and rejects a late response from the previous connection", async () => {
  const stale = deferred(); let reads = 0;
  const fixture = restartClient(() => ++reads === 1 ? stale.promise : agyMetadata(true));
  render(React.createElement(ExistingSessionPanel, { client: fixture.client, threadId: "original" }));
  await act(async () => { fixture.status("disconnected"); fixture.status("connected"); });
  expect(reads).toBe(1);
  await act(async () => stale.resolve({ ...agyMetadata(false), settingsTarget: { provider: "codex", ready: true } }));
  await screen.findByRole("textbox", { name: "Send to session" });
  expect(reads).toBe(2);
  expect(screen.getByRole("button", { name: "Model settings" })).toHaveTextContent("Gemini 4 Hydrogen");
  expect(fixture.call.mock.calls.filter(([method]) => method === "session.settings.choices").every(([, params]) => (params as { provider: string }).provider === "antigravity")).toBe(true);
  expect(fixture.call.mock.calls.some(([method]) => method === "session.send")).toBe(false);
});

it("keeps a non-Office preview read only when interactive controls are unavailable", async () => {
  const call = vi.fn(async (method: string) => method === "session.inspect" ? { ...metadata(), controlsAvailable: false } : page("Read only preview", null));
  render(React.createElement(ExistingSessionPanel, { client: { call }, threadId: "original" }));
  await screen.findByText("Read only preview");
  expect(screen.queryByRole("textbox", { name: "Send to session" })).toBeNull();
});
