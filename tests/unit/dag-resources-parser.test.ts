import { describe, expect, it } from "vitest";
import {
  classifyRunLiveness,
  compactFrameToUtilSample,
  downsampleEtaSeries,
  downsampleTriples,
  isValidRunId,
  parseEtaFrame,
  parseStatusFromSlices,
  parseUtilStreamLines,
} from "@/lib/dag-resources/parser";
import type { DagCurvePoint, DagEtaSeriesPoint } from "@/lib/dag-resources/types";

describe("isValidRunId", () => {
  it("accepts safe run IDs and rejects traversal or control characters", () => {
    expect(isValidRunId("t1609-live-20261225_r1.0")).toBe(true);
    expect(isValidRunId("run_123")).toBe(true);

    for (const bad of [
      "",
      ".",
      "..",
      ".hidden",
      "../escape",
      "a/../b",
      "a/b",
      "a\\b",
      "run\0id",
      "run with space",
      "a".repeat(201),
    ]) {
      expect(isValidRunId(bad), `expected ${JSON.stringify(bad)} to be rejected`).toBe(false);
    }
  });
});

describe("classifyRunLiveness", () => {
  const now = 1_750_000_000;

  it("classifies terminal states as ENDED with finishedAt", () => {
    for (const st of ["succeeded", "failed", "cancelled", "completed", "error"]) {
      const res = classifyRunLiveness({
        state: st,
        finishedAt: "2026-12-25T01:00:00Z",
        nowEpoch: now,
      });
      expect(res.liveness).toBe("ENDED");
      expect(res.label).toBe(`ENDED (${st})`);
      expect(res.detail).toContain("2026-12-25T01:00:00Z");
    }
  });

  it("classifies non-terminal run with recent heartbeat and alive/absent PID as ACTIVE", () => {
    const res = classifyRunLiveness({
      state: "running",
      lastSampleTs: now - 15,
      pidAlive: true,
      pid: 4242,
      nowEpoch: now,
    });
    expect(res.liveness).toBe("ACTIVE");
    expect(res.ageSeconds).toBe(15);
    expect(res.pidAlive).toBe(true);

    const noPid = classifyRunLiveness({
      state: "running",
      lastSampleTs: now - 60,
      pidAlive: null,
      nowEpoch: now,
    });
    expect(noPid.liveness).toBe("ACTIVE");
    expect(noPid.ageSeconds).toBe(60);
  });

  it("classifies non-terminal run as STALE when heartbeat age > 60s or launcher PID exited", () => {
    const aged = classifyRunLiveness({
      state: "running",
      lastSampleTs: now - 125,
      pidAlive: true,
      pid: 1001,
      nowEpoch: now,
    });
    expect(aged.liveness).toBe("STALE");
    expect(aged.ageSeconds).toBe(125);
    expect(aged.label).toContain("last update 2m05s ago");

    const dead = classifyRunLiveness({
      state: "running",
      lastSampleTs: now - 5,
      pidAlive: false,
      pid: 99999,
      nowEpoch: now,
    });
    expect(dead.liveness).toBe("STALE");
    expect(dead.pidAlive).toBe(false);
    expect(dead.label).toContain("PID 99999 exited");
  });
});

describe("parseStatusFromSlices", () => {
  it("extracts head and tail fields from huge single-line status.json slices", () => {
    const head =
      '{"cleanup_state":"confirmed","error":"live pool batch did not succeed","finished_at":"2026-12-24T16:45:05Z","node_summary":{"cache_hit_nodes":["a","b"';
    const tail =
      '}},"outputs":[],"result_path":"/tmp/r.json","run_id":"t585-big-run","schema_version":1,"started_at":"2026-12-24T11:42:24Z","state":"failed"}';
    const meta = parseStatusFromSlices(head, tail);
    expect(meta).toEqual({
      runId: "t585-big-run",
      state: "failed",
      startedAt: "2026-12-24T11:42:24Z",
      updatedAt: null,
      finishedAt: "2026-12-24T16:45:05Z",
      error: "live pool batch did not succeed",
    });
  });
});

describe("downsampleTriples", () => {
  it("preserves endpoints and extreme spikes while bounding length to <= maxPoints", () => {
    const pts: DagCurvePoint[] = [];
    for (let i = 0; i < 1000; i++) {
      const val = i === 333 ? 99.9 : i === 777 ? 1.1 : 50;
      pts.push([i * 10, val, `${val}/100`]);
    }
    const ds = downsampleTriples(pts, 240);
    expect(ds.length).toBeLessThanOrEqual(240);
    expect(ds[0]).toEqual(pts[0]);
    expect(ds[ds.length - 1]).toEqual(pts[pts.length - 1]);
    expect(ds.some((p) => p[1] === 99.9)).toBe(true);
    expect(ds.some((p) => p[1] === 1.1)).toBe(true);
    // Chronological order preserved
    for (let i = 1; i < ds.length; i++) {
      expect(ds[i][0]).toBeGreaterThanOrEqual(ds[i - 1][0]);
    }
  });
});

describe("parseUtilStreamLines", () => {
  it("parses util_sample, compact u, and full utilization formats while skipping bad lines", () => {
    const utilSampleLine = JSON.stringify({
      schema: 1,
      event: "util_sample",
      ts: 1735100000,
      elapsed_s: 10,
      dispatch: { ready: 10, compute_running: 8, transfer_running: 2, scan_avg_ms: 1.5 },
      hosts: {
        S10: {
          cpu_booked: 32,
          cpu_actual: 28,
          cpu_target: 64,
          mem_booked_gb: 64,
          mem_actual_gb: 50,
          mem_target_gb: 256,
          slots_compute: [8, 16],
          slots_transfer_rx: [2, 16],
          slots_transfer_tx: [1, 16],
          slots_metadata: [1, 4],
          net_rx_mbps: 200,
          net_tx_mbps: 100,
          net_target_mbps: 1000,
          disks: {
            nvme0: {
              read_mbps: 400,
              read_target_mbps: 2000,
              write_mbps: 200,
              write_target_mbps: 1000,
              disk_free_gb: 500,
              disk_min_free_gb: 100,
            },
          },
        },
      },
    });

    const compactLine = JSON.stringify({
      event: "u",
      ts: 1735100010,
      t: 20,
      r: 4,
      cr: 12,
      tr: 1,
      sc: 2.3,
      h: {
        S10: {
          c: [60, 58, 64],
          m: [128, 120, 256],
          s: [14, 16, 4, 16, 2, 16, 1, 4],
          n: [500, 250, 1000],
          d: { nvme0: [1600, 2000, 300, 1000, 480, 100, 1000] },
        },
      },
    });

    const fullLine = JSON.stringify({
      event: "utilization",
      ts_ms: 1735100020000,
      elapsed_s: 30,
      dispatch: { ready: 0, compute_running: 4, transfer_running: 0, scan_avg_ms: 0.9 },
      hosts: {
        S10: {
          cpu: { booked: 16, actual: 12, target: 64 },
          memory_mb: { booked: 32768, actual: 24576, target: 262144 },
          slots: {
            compute: { used: 4, limit: 16 },
            transfer_rx: { used: 0, limit: 16 },
            transfer_tx: { used: 0, limit: 16 },
            metadata: { used: 0, limit: 4 },
          },
          net_mbps: { rx: 100, tx: 50, target: 1000 },
          disks: {
            nvme0: {
              read: 200,
              write: 100,
              target: 2000,
              free_gib: 450,
              min_free_gib: 100,
            },
          },
        },
        S11: {
          cpu: { booked: 8, actual: 4, target: 64 },
        },
      },
    });

    const normalized = compactFrameToUtilSample(JSON.parse(compactLine));
    expect(normalized.event).toBe("util_sample");

    const parsed = parseUtilStreamLines([
      "not-valid-json{{{",
      JSON.stringify({ event: "other_event" }),
      utilSampleLine,
      compactLine,
      fullLine,
    ]);

    expect(parsed.latestTsEpoch).toBe(1735100020);
    expect(parsed.utilization.hasStream).toBe(true);
    expect(parsed.utilization.sampleCount).toBe(3);
    expect(parsed.utilization.hosts).toEqual(["S10", "S11"]);
    expect(parsed.utilization.dispatch).toEqual({
      t: 30,
      ready: 0,
      computeRunning: 4,
      transferRunning: 0,
      scanAvgMs: 0.9,
    });

    const s10 = parsed.utilization.serverViews.find((v) => v.host === "S10")!;
    expect(s10.coldBands.length).toBeGreaterThanOrEqual(1);
    expect(s10.diskHeadroom).toHaveLength(1);
    expect(s10.diskHeadroom[0].label).toContain("450 GiB free (min 100 GiB, +350 GiB)");

    const s11 = parsed.utilization.serverViews.find((v) => v.host === "S11")!;
    expect(s11.sustainedAllGreen).toBe(true);

    const diskReadView = parsed.utilization.resourceViews.find((r) => r.key === "disk_read")!;
    expect(diskReadView.curves.map((c) => c.label)).toEqual(["S10:nvme0"]);
    // Legacy stream without eta degrades gracefully
    expect(parsed.utilization.latestEta).toBeNull();
    expect(parsed.utilization.etaSeries).toEqual([]);
  });

  it("parses canonical, compact u, and utilization eta frames across all 4 phases with expected_finish_ts fallback and non-finite guards", () => {
    const warmingLine = JSON.stringify({
      schema: 1,
      event: "util_sample",
      ts: 1735100000,
      elapsed_s: 10,
      hosts: { S10: { cpu_actual: 16, cpu_target: 64 } },
      eta: {
        remaining_s: null,
        work_s: null,
        crit_s: null,
        work_progress_pct: 0,
        phase: "warming_up",
        confidence: "low",
        done_compute: 0,
        total_compute: 10976,
        expected_finish_ts: null,
      },
    });

    const compactSteadyLine = JSON.stringify({
      event: "u",
      ts: 1735100100,
      t: 110,
      h: { S10: { c: [48, 44, 64] } },
      eta: {
        rem: 4320.0,
        wrk: 4320.0,
        crt: 540.0,
        pct: 38.4,
        ph: "steady",
        cf: "high",
        dc: 4120,
        tc: 10976,
        cls: [
          ["wash_trade_score", 784, 784, 0.0],
          ["mm_backtest", 3100, 10192, 4305.0],
        ],
      },
    });

    const fullTailLine = JSON.stringify({
      event: "utilization",
      ts_ms: 1735104000000,
      elapsed_s: 4010,
      hosts: { S10: { cpu: { booked: 32, actual: 28, target: 64 } } },
      eta: {
        remaining_s: 510.4,
        work_s: 210.0,
        crit_s: 510.4,
        work_progress_pct: 95.2,
        phase: "tail",
        confidence: "medium",
        done_compute: 10500,
        total_compute: 10976,
        classes: [{ name: "mm_backtest", done: 9716, total: 10192, remaining_s: 510.4 }],
      },
    });

    const doneLine = JSON.stringify({
      schema: 1,
      event: "util_sample",
      ts: 1735104510,
      elapsed_s: 4520,
      hosts: { S10: { cpu_actual: 2, cpu_target: 64 } },
      eta: {
        remaining_s: 0,
        work_s: 0,
        crit_s: 0,
        work_progress_pct: 100,
        phase: "done",
        confidence: "high",
        done_compute: 10976,
        total_compute: 10976,
        expected_finish_ts: 1735104510,
        classes: [],
      },
    });

    // Trailing frame with no eta should preserve latest valid eta
    const trailingNoEtaLine = JSON.stringify({
      schema: 1,
      event: "util_sample",
      ts: 1735104520,
      elapsed_s: 4530,
      hosts: { S10: { cpu_actual: 1, cpu_target: 64 } },
    });

    // Compact helper also normalizes eta
    const normalizedCompact = compactFrameToUtilSample(JSON.parse(compactSteadyLine));
    expect(normalizedCompact.eta).toEqual({
      remaining_s: 4320,
      work_s: 4320,
      crit_s: 540,
      work_progress_pct: 38.4,
      phase: "steady",
      confidence: "high",
      done_compute: 4120,
      total_compute: 10976,
      expected_finish_ts: 1735104420,
      classes: [
        { name: "wash_trade_score", done: 784, total: 784, remaining_s: 0 },
        { name: "mm_backtest", done: 3100, total: 10192, remaining_s: 4305 },
      ],
    });

    const parsed = parseUtilStreamLines([
      warmingLine,
      compactSteadyLine,
      fullTailLine,
      doneLine,
      trailingNoEtaLine,
    ]);

    expect(parsed.utilization.etaSeries).toEqual([
      { ts: 1735100000, elapsedSeconds: 10, remaining_s: null, work_progress_pct: 0, phase: "warming_up" },
      { ts: 1735100100, elapsedSeconds: 110, remaining_s: 4320, work_progress_pct: 38.4, phase: "steady" },
      { ts: 1735104000, elapsedSeconds: 4010, remaining_s: 510.4, work_progress_pct: 95.2, phase: "tail" },
      { ts: 1735104510, elapsedSeconds: 4520, remaining_s: 0, work_progress_pct: 100, phase: "done" },
    ]);
    expect(parsed.utilization.latestEta).toEqual({
      remaining_s: 0,
      work_s: 0,
      crit_s: 0,
      work_progress_pct: 100,
      phase: "done",
      confidence: "high",
      done_compute: 10976,
      total_compute: 10976,
      expected_finish_ts: 1735104510,
      classes: [],
    });

    // Non-finite values and illegal types normalize to null; invalid phase rejects cleanly
    const guarded = parseEtaFrame(
      {
        remaining_s: Number.NaN,
        work_s: Number.POSITIVE_INFINITY,
        crit_s: "not-a-number",
        work_progress_pct: "",
        phase: "steady",
        confidence: "invalid-conf",
        done_compute: [],
        total_compute: true,
        expected_finish_ts: Number.NEGATIVE_INFINITY,
        classes: [
          { name: "bad_cls", done: "x", total: 10, remaining_s: 5 },
          { name: "ok_cls", done: 3, total: 10, remaining_s: Number.NaN },
        ],
      },
      1735100000,
    );
    expect(guarded).toEqual({
      remaining_s: null,
      work_s: null,
      crit_s: null,
      work_progress_pct: null,
      phase: "steady",
      confidence: "low",
      done_compute: null,
      total_compute: null,
      expected_finish_ts: null,
      classes: [{ name: "ok_cls", done: 3, total: 10, remaining_s: null }],
    });

    expect(parseEtaFrame({ phase: "unknown_phase", remaining_s: 10 }, 1735100000)).toBeNull();
    expect(parseEtaFrame(null, 1735100000)).toBeNull();
    expect(parseEtaFrame("bad", 1735100000)).toBeNull();
  });

  it("downsamples etaSeries to <= 240 points preserving endpoints, extremes, and chronological order", () => {
    const raw: DagEtaSeriesPoint[] = [];
    for (let i = 0; i < 600; i++) {
      const rem = i === 180 ? 9999 : i === 420 ? 12 : 3000 - i * 4;
      raw.push({
        ts: 1735100000 + i * 10,
        elapsedSeconds: i * 10,
        remaining_s: rem,
        work_progress_pct: Math.round((i / 600) * 1000) / 10,
        phase: i < 20 ? "warming_up" : i > 550 ? "tail" : "steady",
      });
    }
    const ds = downsampleEtaSeries(raw, 240);
    expect(ds.length).toBeLessThanOrEqual(240);
    expect(ds[0]).toEqual(raw[0]);
    expect(ds[ds.length - 1]).toEqual(raw[raw.length - 1]);
    expect(ds.some((p) => p.remaining_s === 9999)).toBe(true);
    expect(ds.some((p) => p.remaining_s === 12)).toBe(true);
    for (let i = 1; i < ds.length; i++) {
      expect(ds[i].elapsedSeconds).toBeGreaterThanOrEqual(ds[i - 1].elapsedSeconds);
    }
  });
});
