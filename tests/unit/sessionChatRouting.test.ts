import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionControls, type SessionClient } from "@/features/office/components/SessionControls";
import { encodeReference } from "@/features/office/components/inlineReferences";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const providers = ["codex", "antigravity", "deepseek"].map(id => ({ id, revision: id + "-1", ready: true, enabled: true }));
const status = { providers, target: { id: "deepseek", ready: true }, draining: [] };
function route(provider: string, routeRevision: string) {
  const native = provider === "codex";
  return {
    runtimeProvider: "codex", routeRevision, settingsTarget: { provider, ready: true, revision: provider + "-1" },
    capabilities: { send: true, stop: true, approvals: true, nativeConversationTools: true },
    features: { dictation: native, voice: native, prediction: false, attachments: native, composer: native, chatReferences: native },
  };
}
function choices(provider: string, name = "Shared") {
  return { provider, ready: true, modelAvailable: true, accessAvailable: false, accessModes: [],
    models: [{ id: "same", name, efforts: provider === "codex" ? ["high"] : [], defaultEffort: null }],
    current: { model: "same" }, effective: { model: "same" }, defaults: {} };
}
function setup(threadId: string, override?: (method: string, params: Record<string, string>) => unknown, voice?: React.ComponentProps<typeof SessionControls>["voice"]) {
  const listeners = new Set<Parameters<NonNullable<SessionClient["onEvent"]>>[0]>();
  let subscriptionId = "", version = 0;
  const call = vi.fn(async (method: string, data: unknown) => {
    const params = data as Record<string, string>;
    if (method === "session.subscribe") subscriptionId = params.subscriptionId;
    const result = override?.(method, params);
    if (result !== undefined) return result;
    if (method === "office.runtime.status") return status;
    if (method === "session.settings.choices") return choices(params.provider);
    if (method === "session.settings.update") return route(params.provider, params.routeRevision + "x");
    if (method === "session.send") return { status: "started", turnId: "new" };
    return {};
  });
  const client: SessionClient = { call, onEvent(handler) { listeners.add(handler); return () => { listeners.delete(handler); }; } };
  render(React.createElement(SessionControls, { threadId, client, voice, settingsTarget: { provider: "deepseek", ready: true }, onItems: vi.fn() }));
  const emit = (event: string, payload: unknown) => act(async () => { listeners.forEach(handler => handler({ event, payload })); });
  return { call, emit, id: () => subscriptionId,
    stream: (patch: object = {}) => emit("session.stream", { subscriptionId, threadId, version: ++version, connected: true,
      activeTurnId: null, items: [], approvals: [], ...route("codex", "r1"), ...patch }) };
}
const input = () => screen.getByLabelText("Send to session");
const button = (name: string) => screen.getByRole("button", { name });
const select = () => screen.getByLabelText("Select model");
const choose = (provider: string) => fireEvent.change(select(), { target: { value: JSON.stringify([provider, "same"]) } });

it("groups identical model IDs and changes only the input route, preserving an incompatible attachment and draft until cancellation", async () => {
  const { call, stream, id } = setup("attachments");
  await stream();
  const old = id();
  fireEvent.change(input(), { target: { value: "keep this" } });
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ ref: "note-ref" }) })));
  fireEvent.change(screen.getByLabelText("Choose attachments"), { target: { files: [new File(["file"], "note.md")] } });
  await waitFor(() => expect(button("Send")).toBeEnabled());
  fireEvent.click(button("Model settings"));
  expect(screen.getAllByRole("group").map(group => group.getAttribute("label")).filter(Boolean)).toEqual(["Codex", "Antigravity", "Claude Code · DeepSeek"]);
  expect(screen.getByLabelText("Reasoning effort")).toBeEnabled();
  choose("deepseek");
  await screen.findByText(/24 recent messages/);
  expect(call).toHaveBeenCalledWith("session.settings.update", { threadId: "attachments", provider: "deepseek", targetRevision: "deepseek-1", routeRevision: "r1", settings: { model: "same" } });
  expect(screen.queryByLabelText("Reasoning effort")).toBeNull();
  expect(input()).toHaveValue("keep this");
  expect(screen.getByText(/cannot use all attachments/)).toBeVisible();
  for (const name of ["Voice chat", "Dictation", "Add attachments", "Send"]) expect(button(name)).toBeDisabled();
  fireEvent.keyDown(input(), { key: "Enter" });
  await stream({ subscriptionId: old, version: 100 });
  expect(button("Model settings")).toHaveTextContent("DeepSeek");
  choose("codex");
  await waitFor(() => expect(button("Send")).toBeEnabled());
  expect(screen.queryByText(/24 recent messages/)).toBeNull();
  expect(call.mock.calls.some(([method]) => method === "session.send")).toBe(false);
  fireEvent.click(button("Send"));
  expect(call).toHaveBeenCalledWith("session.send", expect.objectContaining({ provider: "codex", routeRevision: "r1xx", attachments: ["note-ref"], message: "keep this" }));
});

it("keeps references intact, ignores global defaults and stale settings replies", async () => {
  let resolve!: (value: unknown) => void;
  const pending = new Promise(done => { resolve = done; });
  const { stream, emit, id } = setup("reference", method => {
    if (method === "session.settings.update") return pending;
  });
  await stream();
  const old = id();
  await emit("office.runtime.changed", status);
  expect(id()).not.toBe(old);
  await stream({ subscriptionId: old, ...route("deepseek", "old") });
  expect(button("Model settings")).toHaveTextContent("Codex");
  fireEvent.paste(input(), { clipboardData: { getData: (type: string) => type === "text/react-mentions" ? encodeReference({ kind: "chat", id: "abc", name: "Team" }) : "", files: [] } });
  fireEvent.click(button("Model settings"));
  choose("deepseek");
  await stream(route("antigravity", "remote"));
  await act(async () => resolve(route("deepseek", "obsolete")));
  expect(button("Model settings")).toHaveTextContent("Antigravity");
  expect(input()).toHaveValue("@Team");
  expect(button("Send")).toBeDisabled();
});

it("includes the selected instance and route in sends and never retries a stale selection", async () => {
  const { stream, call } = setup("stale", method => {
    if (method === "session.send") throw Object.assign(new Error("Stale selection"), { code: "SESSION_VERSION_CHANGED" });
  });
  await stream(route("antigravity", "remote"));
  fireEvent.change(input(), { target: { value: "guard this" } });
  fireEvent.click(button("Send"));
  await screen.findByText("Stale selection");
  expect(call).toHaveBeenCalledWith("session.send", expect.objectContaining({ threadId: "stale", provider: "antigravity", targetRevision: "antigravity-1", routeRevision: "remote" }));
  expect(input()).toHaveValue("guard this");
  expect(call.mock.calls.filter(([method]) => method === "session.send")).toHaveLength(1);
});

it("keeps stop and approval on the executing session and locks other groups while requests or inputs remain", async () => {
  const { stream, call } = setup("owner");
  await stream({ activeTurnId: "turn", approvals: [{ requestId: "req", kind: "command", summary: { command: "echo test" }, decisions: ["cancel"], supported: true }] });
  fireEvent.click(button("Model settings"));
  expect(screen.getByText(/Resolve pending requests/)).toBeVisible();
  choose("antigravity");
  fireEvent.click(button("Cancel turn"));
  await waitFor(() => expect(button("Stop")).toBeEnabled());
  fireEvent.click(button("Stop"));
  expect(call).toHaveBeenCalledWith("session.approval.reply", { threadId: "owner", requestId: "req", decision: "cancel" });
  expect(call).toHaveBeenCalledWith("session.stop", { threadId: "owner" });
  await stream({ userSends: { version: 1, count: 1, queuedCount: 1 } });
  expect(screen.getByText(/Resolve queued inputs/)).toBeVisible();
  choose("deepseek");
  expect(call.mock.calls.some(([method]) => method === "session.settings.update")).toBe(false);
});

it("loads groups independently and discards choices from a replaced backend", async () => {
  let resolve!: (result: unknown) => void;
  const slow = new Promise(done => { resolve = done; });
  const { stream, emit, call } = setup("catalog", (method, params) => {
    if (method !== "session.settings.choices") return;
    if (params.provider === "deepseek") throw new Error("DeepSeek unavailable");
    if (params.targetRevision === "antigravity-1") return slow;
    if (params.targetRevision === "antigravity-2") return choices("antigravity", "Replacement");
  });
  await stream();
  fireEvent.click(button("Model settings"));
  expect(select()).toBeEnabled();
  expect(screen.getByRole("option", { name: "Shared" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Retry options" })).toBeVisible();
  await emit("office.runtime.changed", { ...status, providers: providers.map(item =>
    item.id === "antigravity" ? { ...item, revision: "antigravity-2" } : item) });
  await act(async () => resolve(choices("antigravity", "Outdated")));
  expect(screen.queryByText("Outdated")).toBeNull();
  expect(screen.getByRole("option", { name: "Replacement" })).toBeVisible();
  expect(call).toHaveBeenCalledWith("session.settings.choices", { threadId: "catalog", provider: "antigravity", targetRevision: "antigravity-2" });
  expect(call.mock.calls.some(([method]) => method === "session.settings.update")).toBe(false);
});

it("does not switch during a voice call or send while the chosen instance is offline", async () => {
  const voice = { status: "connected", threadId: "voice-owner", visible: false } as React.ComponentProps<typeof SessionControls>["voice"];
  const { stream, emit, call } = setup("voice-owner", undefined, voice);
  await stream();
  fireEvent.click(button("Model settings"));
  expect(select()).toBeDisabled();
  expect(screen.getByText(/Finish voice input/)).toBeVisible();
  choose("deepseek");
  await emit("office.runtime.changed", { ...status, providers: providers.map(item => item.id === "codex" ? { ...item, ready: false } : item) });
  fireEvent.change(input(), { target: { value: "offline draft" } });
  expect(button("Send")).toBeDisabled();
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(call.mock.calls.some(([method]) => ["session.settings.update", "session.send"].includes(method))).toBe(false);
});

it("blocks commands before takeover and enables target tools only on the new execution snapshot", async () => {
  const { call, stream } = setup("commands");
  await stream(route("deepseek", "pending"));
  fireEvent.change(input(), { target: { value: "/help" } });
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(button("Send")).toBeDisabled();
  expect(input()).toHaveValue("/help");
  const next = route("deepseek", "executing");
  await stream({ ...next, runtimeProvider: "deepseek", capabilities: { ...next.capabilities, claudeTools: true } });
  expect(button("Send")).toBeEnabled();
  fireEvent.click(button("Send"));
  expect(input()).toHaveValue("/");
  expect(call.mock.calls.some(([method]) => method === "session.send")).toBe(false);
});

it("refreshes the input route and execution label even if no new history items arrived", async () => {
  const { stream } = setup("metadata");
  await stream({ version: 8 });
  fireEvent.change(input(), { target: { value: "keep draft" } });
  await stream({ ...route("deepseek", "next"), version: 8 });
  expect(button("Model settings")).toHaveTextContent("DeepSeek");
  expect(screen.getByText(/24 recent messages/)).toBeVisible();
  await stream({ ...route("deepseek", "committed"), runtimeProvider: "deepseek", version: 8 });
  expect(screen.queryByText(/24 recent messages/)).toBeNull();
  expect(screen.getByText(/DeepSeek .* Connected/)).toBeVisible();
  await stream({ ...route("codex", "stale"), version: 7 });
  expect(button("Model settings")).toHaveTextContent("DeepSeek");
  expect(input()).toHaveValue("keep draft");
});
