import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionWorkspace } from "@/features/office/components/SessionWorkspace";
import { setUiLanguage } from "@/lib/i18n/ui-language";

vi.mock("@/features/dag-resources/DagResourcesDashboard", () => ({
  DagResourcesDashboard: () => React.createElement("div", { "data-testid": "mock-dag-dashboard" }, "DAG Dashboard Body"),
}));
vi.mock("@/features/rate-limit-capacity/CapacityDashboard", () => ({
  CapacityDashboard: () => React.createElement("div", { "data-testid": "mock-capacity-dashboard" }, "Capacity Dashboard Body"),
}));
vi.mock("@/features/fill-probability/FillProbabilityDashboard", () => ({
  FillProbabilityDashboard: () => React.createElement("div", { "data-testid": "mock-fill-dashboard" }, "Fill Dashboard Body"),
}));
vi.mock("@/features/maker-markout/MakerMarkoutDashboard", () => ({
  MakerMarkoutDashboard: () => React.createElement("div", { "data-testid": "mock-markout-dashboard" }, "Markout Dashboard Body"),
}));
vi.mock("@/features/participation/ParticipationDashboard", () => ({
  ParticipationDashboard: () => React.createElement("div", { "data-testid": "mock-participation-dashboard" }, "Participation Dashboard Body"),
}));

const defaultLinks = [
  { id: "grafana", label: "Grafana", url: "https://grafana.example.com/d/a", visual: "chart" },
  { id: "participation", label: "Market participation", url: "/market-participation/", visual: "chart" },
];

beforeEach(() => {
  setUiLanguage("en");
  vi.stubGlobal("fetch", vi.fn(async (url, options) => {
    const target = String(url);
    if (target === "/api/monitoring") {
      return Response.json({ links: options?.method === "PUT" ? JSON.parse(String(options.body)).links : defaultLinks });
    }
    return Response.json({});
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setUiLanguage("en");
});

function createWorkspaceProps(overrides: Partial<React.ComponentProps<typeof SessionWorkspace>> = {}) {
  const client = { call: vi.fn(async () => ({ path: "", entries: [] })) };
  return {
    client,
    threadId: "thread-monitor",
    asset: null,
    assets: [],
    onSelectAsset: vi.fn(),
    onClose: vi.fn(),
    taskProgress: React.createElement("p", null, "Task progress panel"),
    ...overrides,
  };
}

describe("Workspace Central Monitor sidebar integration", () => {
  it("lazily fetches /api/monitoring only when the monitor tab is opened and mounts dashboards only on selection", async () => {
    render(React.createElement(SessionWorkspace, createWorkspaceProps()));
    expect(screen.getByRole("tab", { name: "Central Monitor" })).toBeVisible();
    expect(fetch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("tab", { name: "Central Monitor" }));
    await screen.findByRole("button", { name: "Open monitor: Grafana" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("/api/monitoring");

    for (const name of ["DAG resource monitor", "Maker markout", "Fill probability", "Order capacity", "Market participation"]) {
      expect(screen.getByRole("button", { name: `Open monitor: ${name}` })).toBeInTheDocument();
    }
    expect(screen.queryByTestId("mock-dag-dashboard")).toBeNull();
    expect(screen.queryByTestId("mock-capacity-dashboard")).toBeNull();
  });

  it("renders the selected built-in dashboard in the sidebar, preserves selection across tab switches, and supports quick-switch and back", async () => {
    render(React.createElement(SessionWorkspace, createWorkspaceProps()));
    fireEvent.click(screen.getByRole("tab", { name: "Central Monitor" }));
    await screen.findByRole("button", { name: "Open monitor: DAG resource monitor" });

    fireEvent.click(screen.getByRole("button", { name: "Open monitor: DAG resource monitor" }));
    expect(screen.getByTestId("mock-dag-dashboard")).toBeVisible();

    // Switch to Task progress and back -> selection preserved without refetching /api/monitoring
    fireEvent.click(screen.getByRole("tab", { name: "Task progress" }));
    expect(screen.getByText("Task progress panel")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "Central Monitor" }));
    expect(screen.getByTestId("mock-dag-dashboard")).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(1);

    // Quick-switch directly to Order capacity via dropdown
    const switcher = screen.getByRole("combobox", { name: "Switch monitor" });
    fireEvent.change(switcher, { target: { value: "builtin:capacity" } });
    expect(screen.getByTestId("mock-capacity-dashboard")).toBeVisible();
    expect(screen.queryByTestId("mock-dag-dashboard")).toBeNull();

    // Return to monitor hub
    fireEvent.click(screen.getByRole("button", { name: "Back to monitors" }));
    expect(screen.getByRole("button", { name: "Open monitor: DAG resource monitor" })).toBeVisible();
    expect(screen.queryByTestId("mock-capacity-dashboard")).toBeNull();
  });

  it("opens external links and /mm-backtest/ in a reusable new tab from the sidebar without navigating away", async () => {
    vi.stubEnv("NEXT_PUBLIC_CLAW3D_WEB_ACCESS", "1");
    const tab = { closed: false, focus: vi.fn(), location: { href: "" } };
    const open = vi.spyOn(window, "open").mockReturnValueOnce(null).mockReturnValue(tab as unknown as Window);

    render(React.createElement(SessionWorkspace, createWorkspaceProps()));
    fireEvent.click(screen.getByRole("tab", { name: "Central Monitor" }));
    const backtestBtn = await screen.findByRole("button", { name: "Open monitor: Interactive backtest" });

    fireEvent.click(backtestBtn);
    expect(screen.getByRole("alert")).toHaveTextContent("Allow pop-ups");

    fireEvent.click(backtestBtn);
    expect(open).toHaveBeenCalledTimes(2);
    expect(tab.location.href).toBe(window.location.origin + "/mm-backtest/");
    expect(tab.focus).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("supports configuring and saving monitor links from the sidebar and renders Chinese labels", async () => {
    setUiLanguage("zh-CN");
    render(React.createElement(SessionWorkspace, createWorkspaceProps()));
    fireEvent.click(screen.getByRole("tab", { name: "监控中心" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "配置" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "配置" }));
    const nameInputs = screen.getAllByLabelText("入口名称");
    fireEvent.change(nameInputs[0], { target: { value: "Custom Sidebar Board" } });
    fireEvent.click(screen.getByRole("button", { name: "保存监控入口" }));
    expect(await screen.findByRole("button", { name: "打开监控面板：Custom Sidebar Board" })).toBeVisible();
    const putCall = vi.mocked(fetch).mock.calls.find(([, opts]) => opts?.method === "PUT");
    expect(putCall).toBeTruthy();
  });
});
