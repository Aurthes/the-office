import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DagResourcesDashboard } from "@/features/dag-resources/DagResourcesDashboard";
import { MonitorDashboard } from "@/features/ring-ship/MonitorDashboard";
import type { DagResourcesPayload } from "@/lib/dag-resources/types";

function makePayload(overrides: Partial<DagResourcesPayload> = {}): DagResourcesPayload {
  const activeRun = {
    runId: "t1609-live-run",
    state: "running",
    liveness: "ACTIVE" as const,
    livenessLabel: "ACTIVE",
    livenessDetail: "active · updated 3s ago",
    ageSeconds: 3,
    pidAlive: true,
    pid: 12345,
    startedAt: "2026-12-25T01:00:00Z",
    updatedAt: "2026-12-25T01:10:00Z",
    finishedAt: null,
    error: null,
    hasUtilStream: true,
    mtimeMs: Date.now(),
  };
  const staleRun = {
    runId: "t1609-stale-run",
    state: "running",
    liveness: "STALE" as const,
    livenessLabel: "STALE · last update 3m10s ago",
    livenessDetail: "stale · last update 3m10s ago",
    ageSeconds: 190,
    pidAlive: false,
    pid: 99999,
    startedAt: "2026-12-24T20:00:00Z",
    updatedAt: "2026-12-24T20:10:00Z",
    finishedAt: null,
    error: null,
    hasUtilStream: false,
    mtimeMs: Date.now() - 200_000,
  };
  return {
    sampledAt: Date.now(),
    runsDirConfigured: true,
    pinnedRunId: activeRun.runId,
    selectedRunId: activeRun.runId,
    isPinned: true,
    runs: [activeRun, staleRun],
    selectedRun: activeRun,
    utilization: {
      hasStream: true,
      sampleCount: 12,
      elapsedSeconds: 120,
      hostCount: 2,
      hosts: ["S10", "S11"],
      dispatch: {
        t: 120,
        ready: 42,
        computeRunning: 32,
        transferRunning: 4,
        scanAvgMs: 1.5,
      },
      serverViews: [
        {
          host: "S10",
          peakPct: 93.8,
          peakLabel: "CPU Actual %",
          peakLevel: "red",
          allGreenPct: 16.7,
          sustainedAllGreen: false,
          coldBands: [[0, 20]],
          diskHeadroom: [
            {
              scope: "nvme0",
              freeGb: 500,
              minFreeGb: 100,
              totalGb: 1000,
              spacePct: 50,
              level: "yellow",
              label: "Disk[nvme0]: 500 GiB free (min 100 GiB, +400 GiB)",
            },
          ],
          curves: [
            {
              id: "s0",
              key: "cpu_actual",
              label: "CPU Actual",
              color: "#3b82f6",
              dashed: false,
              points: [
                [0, 20, "12.8/64"],
                [60, 88, "56.3/64"],
                [120, 93.8, "60/64"],
              ],
              latestPct: 93.8,
              avgPct: 67.3,
              peakPct: 93.8,
            },
            {
              id: "s1",
              key: "mem_actual",
              label: "Memory Actual",
              color: "#a855f7",
              dashed: false,
              points: [
                [0, 30, "76.8/256 GiB"],
                [120, 54.7, "140/256 GiB"],
              ],
              latestPct: 54.7,
              avgPct: 42.4,
              peakPct: 54.7,
            },
          ],
        },
        {
          host: "S11",
          peakPct: 22.0,
          peakLabel: "CPU Actual %",
          peakLevel: "green",
          allGreenPct: 100,
          sustainedAllGreen: true,
          coldBands: [[0, 120]],
          diskHeadroom: [],
          curves: [
            {
              id: "s0",
              key: "cpu_actual",
              label: "CPU Actual",
              color: "#3b82f6",
              dashed: false,
              points: [
                [0, 10, "6.4/64"],
                [120, 22, "14.1/64"],
              ],
              latestPct: 22,
              avgPct: 16,
              peakPct: 22,
            },
          ],
        },
      ],
      resourceViews: [
        {
          key: "cpu_actual",
          title: "CPU Actual %",
          curves: [
            {
              id: "s0",
              key: "S10",
              label: "S10",
              color: "#3b82f6",
              dashed: false,
              points: [
                [0, 20, "12.8/64"],
                [120, 93.8, "60/64"],
              ],
              latestPct: 93.8,
              avgPct: 56.9,
              peakPct: 93.8,
            },
            {
              id: "s1",
              key: "S11",
              label: "S11",
              color: "#ef4444",
              dashed: false,
              points: [
                [0, 10, "6.4/64"],
                [120, 22, "14.1/64"],
              ],
              latestPct: 22,
              avgPct: 16,
              peakPct: 22,
            },
          ],
        },
      ],
    },
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.setItem("claw3d:ui-language", "en");
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("renders dual-view time-series, legend toggle, hover tooltip, disk headroom, and run switching", async () => {
  const activePayload = makePayload();
  const stalePayload = makePayload({
    selectedRunId: "t1609-stale-run",
    isPinned: false,
    selectedRun: activePayload.runs[1],
    utilization: {
      hasStream: false,
      sampleCount: 0,
      elapsedSeconds: 0,
      hostCount: 0,
      hosts: [],
      dispatch: { t: null, ready: null, computeRunning: null, transferRunning: null, scanAvgMs: null },
      serverViews: [],
      resourceViews: [],
    },
  });

  const fetcher = vi.fn(async (url: string) =>
    Response.json(url.includes("t1609-stale-run") ? stalePayload : activePayload),
  );
  vi.stubGlobal("fetch", fetcher);

  render(createElement(DagResourcesDashboard));

  await screen.findByText("Pinned latest");
  expect(screen.getByText("ACTIVE")).toBeInTheDocument();
  expect(screen.getByText("ALL-GREEN (Underutilized)")).toBeInTheDocument();
  expect(screen.getByText(/Disk\[nvme0\]: 500 GiB free/)).toBeInTheDocument();
  expect(screen.getByRole("img", { name: "S10 utilization time series" })).toBeInTheDocument();

  // Legend toggle hides & restores a curve
  const cpuLegBtn = screen.getAllByRole("button", { name: /CPU Actual 93\.8%/ })[0];
  expect(cpuLegBtn).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(cpuLegBtn);
  expect(cpuLegBtn).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(cpuLegBtn);
  expect(cpuLegBtn).toHaveAttribute("aria-pressed", "true");

  // Hover crosshair & tooltip with raw numerator/denominator
  const overlay = screen.getByTestId("chart-overlay-srv-0");
  const svg = overlay.closest("svg")!;
  vi.spyOn(svg, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    width: 920,
    height: 230,
    right: 920,
    bottom: 230,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  fireEvent.mouseMove(overlay, { clientX: 906, clientY: 80 });
  expect(screen.getByText(/t = 2m00s/)).toBeInTheDocument();
  expect(screen.getByText(/60\/64/)).toBeInTheDocument();

  // Switch to View 2 · Resource View
  fireEvent.click(screen.getByRole("tab", { name: "View 2 · Resource View" }));
  expect(screen.getByRole("img", { name: "CPU Actual % across hosts" })).toBeInTheDocument();

  // Switch to historical STALE run with missing util_stream.jsonl
  fireEvent.change(screen.getByRole("combobox", { name: "Select DAG run" }), {
    target: { value: "t1609-stale-run" },
  });
  await screen.findByText("No utilization stream available for this run");
  expect(screen.getByText(/STALE · last update 3m10s ago/)).toBeInTheDocument();
});

it("auto-polls ACTIVE runs and cleans up timers on unmount", async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(async () => Response.json(makePayload()));
  vi.stubGlobal("fetch", fetcher);

  const view = render(createElement(DagResourcesDashboard));
  await act(async () => {
    await Promise.resolve();
  });
  expect(fetcher).toHaveBeenCalledTimes(1);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_100);
  });
  expect(fetcher).toHaveBeenCalledTimes(2);

  view.unmount();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("opens the built-in DAG resource monitor tile inside MonitorDashboard lazily", async () => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value() {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value() {
      this.open = false;
    },
  });

  const fetcher = vi.fn(async (url: string) =>
    Response.json(url.includes("dag-resources") ? makePayload() : { links: [] }),
  );
  vi.stubGlobal("fetch", fetcher);

  render(createElement(MonitorDashboard, { open: true, onClose: vi.fn() }));
  const tile = await screen.findByRole("button", { name: "Open monitor: DAG resource monitor" });
  expect(fetcher.mock.calls.some(([url]) => String(url).includes("dag-resources"))).toBe(false);

  fireEvent.click(tile);
  await screen.findByRole("img", { name: "S10 utilization time series" });
});
