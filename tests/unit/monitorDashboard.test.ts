import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MonitorDashboard, ServerRoomDashboard } from "@/features/ring-ship/MonitorDashboard";
import { formatBytes, ServerDashboard } from "@/features/ring-ship/ServerDashboard";

const links = [{ id: "grafana", label: "Grafana", url: "https://grafana.example.com/d/a", visual: "chart" }];
const leadlag = { id: "account-history", label: "Lead-Lag 净值 / P&L", url: "/account-history/", visual: "chart" };
beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } });
  vi.stubGlobal("fetch", vi.fn(async (_url, options) => Response.json({ links: options?.method === "PUT" ? JSON.parse(options.body).links : links })));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("keeps strategy monitors in the control room and removes the moved server entry", async () => {
  const tab = { closed: false, focus: vi.fn(), location: { href: "" } };
  const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  const close = vi.fn();
  render(createElement(MonitorDashboard, { open: true, onClose: close }));
  await screen.findByRole("button", { name: "Open monitor: Grafana" });
  expect(open).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Open server fleet status" })).not.toBeInTheDocument();
  expect(document.querySelectorAll(".monitor-tile svg.monitor-illustration")).toHaveLength(5);
  for (const name of ["Order capacity", "Fill probability", "Maker markout", "DAG resource monitor"])
    expect(screen.getByRole("button", { name: `Open monitor: ${name}` })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Open monitor: Grafana" }));
  expect(tab.location.href).toBe(links[0].url);
  fireEvent.click(screen.getByRole("button", { name: "Close monitoring dashboard" }));
  expect(close).toHaveBeenCalledOnce();
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/servers"))).toBe(false);
});

it("saves configured labels and links without translating user names", async () => {
  render(createElement(MonitorDashboard, { open: true, onClose: vi.fn() }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Configure" })).not.toBeDisabled());
  fireEvent.click(screen.getByRole("button", { name: "Configure" }));
  fireEvent.change(screen.getByLabelText("Monitor name"), { target: { value: "My custom metrics" } });
  fireEvent.change(screen.getByLabelText("Dashboard URL"), { target: { value: "https://metrics.example.com/d/new" } });
  fireEvent.click(screen.getByRole("button", { name: "Save monitors" }));
  expect(await screen.findByRole("button", { name: "Open monitor: My custom metrics" })).toBeInTheDocument();
  const save = vi.mocked(fetch).mock.calls.find(([, options]) => options?.method === "PUT");
  expect(JSON.parse(String(save?.[1]?.body)).links[0]).toMatchObject({ label: "My custom metrics", url: "https://metrics.example.com/d/new" });
});

it("opens Lead-Lag in its reusable same-origin tab, with popup failure visible", async () => {
  vi.mocked(fetch).mockResolvedValue(Response.json({ links: [...links, leadlag] }));
  const tab = { closed: false, focus: vi.fn(), location: { href: "" } };
  const open = vi.spyOn(window, "open").mockReturnValueOnce(null).mockReturnValue(tab as unknown as Window);
  render(createElement(MonitorDashboard, { open: true, onClose: vi.fn() }));
  const card = await screen.findByRole("button", { name: `Open monitor: ${leadlag.label}` });
  expect(within(card).getByText("Opens in a reusable browser tab")).toBeVisible();
  fireEvent.click(card);
  expect(screen.getByRole("alert")).toHaveTextContent("Allow pop-ups");
  fireEvent.click(card);
  expect(tab.location.href).toBe(window.location.origin + leadlag.url);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(card);
  expect(open).toHaveBeenCalledTimes(2);
  expect(tab.focus).toHaveBeenCalledTimes(2);
  expect(document.querySelector("iframe")).toBeNull();
});

it("keeps unknown resource values distinct from genuine zero usage", () => {
  expect(formatBytes(null)).toBe("—");
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(1024 ** 3)).toBe("1.0 GiB");
  expect(formatBytes(1024 ** 4)).toBe("1.0 TiB");
});

it("shows Local Mac and newly registered compute hosts in separate groups with shared totals", async () => {
  const metrics = { cores: 8, cpuPercent: 25, memoryTotal: 16 * 1024 ** 3, memoryUsed: 8 * 1024 ** 3, disks: [], rxBytesPerSecond: 0, txBytesPerSecond: 0 };
  vi.mocked(fetch).mockResolvedValue(Response.json({ configured: true, refreshing: false, updatedAt: 1, servers: [
    { alias: "Local Mac", group: "local", active: true, status: "ready", metrics, sampledAt: 1 },
    { alias: "compute-new", group: "offline", active: true, status: "ready", metrics, sampledAt: 1 },
  ] }));
  render(createElement(ServerDashboard, { active: true }));
  expect(within(await screen.findByRole("region", { name: "Local machine" })).getByText("Local Mac")).toBeInTheDocument();
  expect(within(screen.getByRole("region", { name: "Other servers" })).getByText("compute-new")).toBeInTheDocument();
  expect(screen.getByText("2 / 2")).toBeInTheDocument();
  expect(screen.getByText("4.0 / 16")).toBeInTheDocument();
});

it("stops fleet requests when closed or hidden and resumes when visible", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.mocked(fetch).mockResolvedValue(Response.json({ configured: true, refreshing: false, servers: [], updatedAt: 1 }));
  const view = render(createElement(ServerDashboard, { active: true }));
  await act(async () => undefined);
  expect(fetch).toHaveBeenCalledTimes(1);
  view.rerender(createElement(ServerDashboard, { active: false }));
  await act(() => vi.advanceTimersByTimeAsync(35_000));
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.mocked(fetch).mockResolvedValue(Response.json({ configured: true, refreshing: false, servers: [], updatedAt: 2 }));
  view.rerender(createElement(ServerDashboard, { active: true }));
  await act(async () => undefined);
  expect(fetch).toHaveBeenCalledTimes(2);
  hidden.mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  await act(() => vi.advanceTimersByTimeAsync(35_000));
  expect(fetch).toHaveBeenCalledTimes(2);
  vi.mocked(fetch).mockResolvedValue(Response.json({ configured: true, refreshing: false, servers: [], updatedAt: 3 }));
  hidden.mockReturnValue(false);
  await act(async () => { fireEvent(document, new Event("visibilitychange")); });
  expect(fetch).toHaveBeenCalledTimes(3);
});


it("opens the machine-room console directly on server metrics and stops loading on close", async () => {
  vi.mocked(fetch).mockResolvedValue(Response.json({ configured: true, refreshing: false, servers: [], updatedAt: 1 }));
  const close = vi.fn();
  const view = render(createElement(ServerRoomDashboard, { open: false, onClose: close }));
  expect(fetch).not.toHaveBeenCalled();
  view.rerender(createElement(ServerRoomDashboard, { open: true, onClose: close }));
  const dialog = screen.getByRole("dialog", { name: "Server room" });
  expect(within(dialog).getByRole("heading", { name: "Fleet status" })).toBeInTheDocument();
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const [url, options] = vi.mocked(fetch).mock.calls[0];
  expect(url).toBe("/api/monitoring/servers");
  expect(screen.queryByRole("button", { name: "Configure" })).not.toBeInTheDocument();
  view.rerender(createElement(ServerRoomDashboard, { open: false, onClose: close }));
  expect(options?.signal?.aborted).toBe(true);
  view.rerender(createElement(ServerRoomDashboard, { open: true, onClose: close }));
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(close).toHaveBeenCalledOnce();
});
it("shows all five filesystem blocks by default, retaining unknown paths and a single disk action", () => {
  const mounts = ["/", "/mnt/data", "/srv/nfs/data", "/srv/nfs/tasks", "/srv/nfs/shared"];
  const disks = mounts.map((mount, i) => ({ mount, fsType: i > 1 ? "nfs4" : "ext4", total: i === 3 ? null : 1000,
    used: i === 3 ? null : 940, percent: i === 3 ? null : 94, status: i === 3 ? "unknown" as const : "ready" as const,
    ...(i === 3 ? { error: "Capacity query timed out" } : {}) }));
  const fleet = { snapshot: { configured: true, refreshing: false, updatedAt: Date.now(), servers: [{ alias: "storage-host", group: "offline" as const, active: true,
    status: "ready" as const, sampledAt: Date.now(), checkedAt: Date.now(), error: null,
    metrics: { cores: 72, cpuPercent: 1, load1: 1, memoryTotal: 100, memoryUsed: 10, disks, rxBytesPerSecond: 0, txBytesPerSecond: 0, uptimeSeconds: 100 } }] },
    error: "", refresh: vi.fn() };
  render(createElement(ServerDashboard, { active: true, fleet, onFirefight: vi.fn() }));
  for (const mount of mounts) expect(screen.getByText(mount)).toBeVisible();
  expect(document.querySelectorAll(".monitor-disk-block")).toHaveLength(5);
  expect(document.querySelector(".monitor-disk-column details")).toBeNull();
  expect(screen.getByText("Capacity query timed out")).toBeVisible();
  const unknown = document.querySelector('[data-disk-status="unknown"]')!;
  expect(unknown.textContent).toContain("— / —"); expect(unknown.textContent).not.toContain("0%");
  expect(within(document.querySelector(".monitor-disk-column") as HTMLElement).getAllByRole("button")).toHaveLength(1);
});

it("offers the interactive backtest in the authenticated web dashboard", async () => {
  vi.stubEnv("NEXT_PUBLIC_CLAW3D_WEB_ACCESS", "1");
  try {
    render(createElement(MonitorDashboard, { open: true, onClose: vi.fn() }));
    await screen.findByRole("button", { name: "Open monitor: Grafana" });
    const tile = screen.getByRole("button", { name: "Open monitor: Interactive backtest" });
    expect(within(tile).getByText("Opens in this tab")).toBeInTheDocument();
  } finally {
    vi.unstubAllEnvs();
  }
});
