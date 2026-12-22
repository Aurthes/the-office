import { createElement, Fragment } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BackendAiCenter } from "@/features/ring-ship/BackendAiCenter";
import { ResetCouponNotice } from "@/features/ring-ship/ResetCouponNotice";
import { useAiCenterTarget } from "@/features/ring-ship/useAiCenterTarget";
import type { GatewayClient } from "@/lib/gateway/GatewayClient";

vi.mock("@/features/ring-ship/AiPurposeSummary", async load => ({ ...await load<typeof import("@/features/ring-ship/AiPurposeSummary")>(), AiPurposePreview: () => null }));
const initial = { provider: "codex", ready: true, revision: "codex-1" };
const next = { provider: "antigravity", ready: true, revision: "agy-1" };
const last = { provider: "codex", ready: true, revision: "codex-2" };
const signal = (usageTarget: unknown) => ({ usageTarget });
function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
function harness(request: (method: string, params: { targetRevision?: string }) => Promise<unknown>) {
  let receive: ((event: { event: string; payload: unknown }) => void) | undefined;
  const call = vi.fn(request);
  const client = { call, onEvent: (listener: typeof receive) => { receive = listener; return () => { receive = undefined; }; },
    onGap: () => () => {} } as unknown as GatewayClient;
  const change = (target: unknown) => receive?.({ event: "office.runtime.changed", payload: signal(target) });
  return { client, call, change };
}
beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } });
});
afterEach(cleanup);

it("discards same-provider old responses for overview, detail and coupon after Codex→AGY→Codex", async () => {
  const pending = new Map<string, ReturnType<typeof deferred>>();
  const f = harness(async (method, params) => {
    if (method === "office.runtime.status") return signal(initial);
    if (params.targetRevision === "codex-1") {
      const box = deferred(); pending.set(method, box); return box.promise;
    }
    return params.targetRevision;
  });
  const h = renderHook(() => useAiCenterTarget(f.client, true));
  await act(async () => {});
  const old = h.result.current.scoped!;
  const methods = ["office.usage", "office.usage.detail", "office.resetCredit.consume"];
  const settle = Promise.allSettled(methods.map(method => old.call(method, {})));
  await act(async () => f.change(next));
  expect(await h.result.current.scoped!.call("office.usage", {})).toBe("agy-1");
  await act(async () => f.change(last));
  pending.forEach(box => box.resolve("stale"));
  expect((await settle).map(result => result.status)).toEqual(["rejected", "rejected", "rejected"]);
  const count = f.call.mock.calls.length;
  await expect(old.call("office.resetCredit.consume", {})).rejects.toThrow(/backend changed/);
  expect(f.call).toHaveBeenCalledTimes(count);
  expect(await h.result.current.scoped!.call("office.usage", {})).toBe("codex-2");
});

it("replaces content and the coupon notice immediately; ignores an older startup status and never requests Codex data under AGY", async () => {
  const startup = deferred();
  const quota = deferred();
  const coupon = { id: "fixture", title: "Old coupon", resetType: "codexRateLimits", expiresAt: Date.now() / 1000 + 300 };
  const codex = (name: string) => ({ fetchedAt: "2026-12-07T00:00:00Z", providers: [{ id: "openai", name, account: { type: "chatgpt", plan: "pro" },
    resetCredits: { availableCount: 1, credits: [coupon] }, api: { status: "not_configured" }, links: {} }] });
  const f = harness(async (method, params) => method === "office.runtime.status" ? startup.promise :
    params.targetRevision === "agy-1" ? quota.promise : codex(params.targetRevision === "codex-1" ? "First Codex" : "New Codex"));
  function Visible() {
    const usage = useAiCenterTarget(f.client, true);
    return createElement(Fragment, null,
      usage.target?.provider === "codex" && usage.scoped
        ? createElement(ResetCouponNotice, { key: usage.target.revision, client: usage.scoped, onOpen: () => {} }) : null,
      createElement(BackendAiCenter, { usage, owner: f.client, open: true, connected: true, onClose: () => {} }));
  }
  render(createElement(Visible));
  await act(async () => f.change(initial));
  expect(await screen.findByText("First Codex", { selector: ".ai-provider-name" })).toBeVisible();
  expect(screen.getByRole("button", { name: "View expiring reset coupons" })).toBeVisible();
  await act(async () => f.change({ ...next, ready: false }));
  expect(screen.queryByText("First Codex")).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Antigravity" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "View expiring reset coupons" })).not.toBeInTheDocument();
  expect(f.call.mock.calls.some(([, params]) => params.targetRevision === next.revision)).toBe(false);
  await act(async () => f.change(next));
  await act(async () => { startup.resolve(signal(initial)); quota.resolve({ status: "available", fetchedAt: "2026-12-07T00:00:00Z", groups: [
    { name: "AGY fixture", buckets: [
      { id: "a", name: "Zero", window: "5h", remainingFraction: 0, resetTime: "2026-12-08T00:00:00Z" },
      { id: "b", name: "Missing", window: null, remainingFraction: null, resetTime: null },
    ] },
  ] }); });
  expect(await screen.findByText("Remaining: 0%")).toBeVisible();
  expect(screen.getByText("Remaining quota not provided")).toBeVisible();
  expect(screen.getByText("Office has not recorded Antigravity session usage.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Token breakdown" })).not.toBeInTheDocument();
  expect(f.call.mock.calls.filter(([, params]) => params.targetRevision === next.revision)).toEqual([["office.usage", { provider: "antigravity", targetRevision: next.revision }]]);
  await act(async () => f.change(last));
  expect(await screen.findByText("New Codex", { selector: ".ai-provider-name" })).toBeVisible();
  expect(screen.queryByText("AGY fixture")).not.toBeInTheDocument();
});

it("shows a DeepSeek balance without requesting Codex usage details", async () => {
  const f = harness(async method => method === "office.runtime.status"
    ? signal({ provider: "deepseek", ready: true, revision: "ds-1" }) : { status: "available", balances: ["1.25 CNY"] });
  function Visible() {
    const usage = useAiCenterTarget(f.client, true);
    return createElement(BackendAiCenter, { usage, owner: f.client, open: true, connected: true, onClose: () => {} });
  }
  render(createElement(Visible));
  expect(await screen.findByText("DeepSeek · 1.25 CNY")).toBeVisible();
  expect(f.call.mock.calls.map(([method]) => method)).toEqual(["office.runtime.status", "office.usage"]);
});

it("lets users inspect each enabled backend even when another quota request fails", async () => {
  const providers = [initial, next, { provider: "deepseek", revision: "d1", ready: true }]
    .map(({ provider, ...rest }) => ({ id: provider, enabled: true, ...rest }));
  const f = harness(async (method, params) => {
    if (method === "office.runtime.status") return { providers, usageTarget: next };
    if (params.targetRevision === "agy-1") throw new Error("quota failed");
    if (params.targetRevision === "d1") return { status: "available", balances: ["2 CNY"] };
    return { providers: [] };
  });
  function View() {
    const usage = useAiCenterTarget(f.client, true);
    return createElement(BackendAiCenter, { usage, open: true, connected: true, onClose: () => {} });
  }
  render(createElement(View));
  const picker = await screen.findByLabelText("Agent runtime");
  expect(picker).toHaveValue("codex");
  fireEvent.change(picker, { target: { value: "antigravity" } });
  expect((await screen.findAllByText("Could not refresh Antigravity quota.")).length).toBeGreaterThan(0);
  fireEvent.change(screen.getByLabelText("Agent runtime"), { target: { value: "deepseek" } });
  expect(await screen.findByText("DeepSeek · 2 CNY")).toBeVisible();
  for (const p of providers) expect(f.call).toHaveBeenCalledWith("office.usage", { provider: p.id, targetRevision: p.revision });
  expect(f.call.mock.calls.filter(([method, params]) => method === "office.usage.detail" && params.targetRevision !== "codex-1")).toEqual([]);
});
