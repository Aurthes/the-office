import type {
  DagCurvePoint,
  DagEtaClassProgress,
  DagEtaConfidence,
  DagEtaPhase,
  DagEtaSeriesPoint,
  DagRunEta,
  DagSeriesCurve,
  DagUtilizationView,
  DiskHeadroomItem,
  DispatchSummary,
  HostUtilizationView,
  ResourceDimensionView,
  RunLiveness,
  UtilLevel,
} from "./types";

export const UTIL_STREAM_FILENAME = "util_stream.jsonl";
export const DEFAULT_MAX_SVG_POINTS = 240;
export const DEFAULT_STALE_AFTER_SECONDS = 60;
export const TERMINAL_RUN_STATES = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "completed",
  "error",
]);

const ETA_PHASES = new Set<DagEtaPhase>(["warming_up", "steady", "tail", "done"]);
const ETA_CONFIDENCES = new Set<DagEtaConfidence>(["low", "medium", "high"]);

const SERIES_COLORS = [
  "#3b82f6", // blue
  "#ef4444", // red
  "#22c55e", // green
  "#f59e0b", // amber
  "#a855f7", // violet
  "#06b6d4", // cyan
  "#ec4899", // pink
  "#6366f1", // indigo
  "#10b981", // emerald
  "#f97316", // orange
  "#0ea5e9", // sky
  "#84cc16", // lime
] as const;

const DIM_PALETTE: Record<string, [string, boolean]> = {
  cpu_actual: ["#3b82f6", false],
  cpu_booked: ["#93c5fd", true],
  mem_actual: ["#a855f7", false],
  mem_booked: ["#d8b4fe", true],
  slot_compute: ["#22c55e", false],
  slot_transfer_rx: ["#06b6d4", false],
  slot_transfer_tx: ["#67e8f9", true],
  slot_metadata: ["#94a3b8", true],
  net_rx: ["#f97316", false],
  net_tx: ["#fbbf24", true],
  disk_agg_read: ["#ef4444", false],
  disk_agg_write: ["#fca5a5", true],
};

const BASE_DIMENSIONS: [string, string][] = [
  ["cpu_actual", "CPU Actual %"],
  ["cpu_booked", "CPU Booked %"],
  ["mem_actual", "Memory Actual %"],
  ["mem_booked", "Memory Booked %"],
  ["slot_compute", "Compute Slots %"],
  ["slot_transfer_rx", "Transfer RX Slots %"],
  ["slot_transfer_tx", "Transfer TX Slots %"],
  ["slot_metadata", "Metadata Slots %"],
];

const NET_DIMENSIONS: [string, string][] = [
  ["net_rx", "Net RX %"],
  ["net_tx", "Net TX %"],
];

const RESOURCE_GROUPS: [string, string, "single" | "disk_read" | "disk_write"][] = [
  ["cpu_actual", "CPU Actual %", "single"],
  ["cpu_booked", "CPU Booked %", "single"],
  ["mem_actual", "Memory Actual %", "single"],
  ["mem_booked", "Memory Booked %", "single"],
  ["slot_compute", "Compute Slots %", "single"],
  ["disk_read", "Disk Read % (per-host disks)", "disk_read"],
  ["disk_write", "Disk Write % (per-host disks)", "disk_write"],
  ["net_rx", "Net RX %", "single"],
  ["net_tx", "Net TX %", "single"],
  ["slot_transfer_rx", "Transfer RX Slots %", "single"],
  ["slot_transfer_tx", "Transfer TX Slots %", "single"],
  ["slot_metadata", "Metadata Slots %", "single"],
];

/**
 * Strict runId validation: only safe directory-name characters,
 * no `/`, `\`, `..`, NUL, or leading `.`.
 */
const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export function isValidRunId(runId: string): boolean {
  if (!runId || typeof runId !== "string") return false;
  if (runId.includes("..") || runId.includes("/") || runId.includes("\\") || runId.includes("\0")) {
    return false;
  }
  return SAFE_RUN_ID_RE.test(runId);
}

export function asNum(val: unknown): number | null {
  if (typeof val === "boolean" || val === null || val === undefined) return null;
  if (typeof val === "string" && val.trim() === "") return null;
  if (typeof val === "object") return null;
  const n = typeof val === "number" ? val : Number(val);
  return Number.isFinite(n) ? n : null;
}

function asNonNegEtaNum(val: unknown): number | null {
  const n = asNum(val);
  if (n === null) return null;
  return n < 0 ? 0 : round1(n);
}

function asNonNegInt(val: unknown): number | null {
  const n = asNum(val);
  if (n === null) return null;
  return Math.max(0, Math.round(n));
}

export function parseEtaFrame(rawEta: unknown, frameTsSec?: number | null): DagRunEta | null {
  if (!rawEta || typeof rawEta !== "object" || Array.isArray(rawEta)) return null;
  const obj = rawEta as Record<string, unknown>;

  const phaseRaw = obj.phase ?? obj.ph;
  if (typeof phaseRaw !== "string" || !ETA_PHASES.has(phaseRaw as DagEtaPhase)) {
    return null;
  }
  const phase = phaseRaw as DagEtaPhase;

  const confRaw = obj.confidence ?? obj.cf;
  const confidence: DagEtaConfidence =
    typeof confRaw === "string" && ETA_CONFIDENCES.has(confRaw as DagEtaConfidence)
      ? (confRaw as DagEtaConfidence)
      : "low";

  const remaining_s = asNonNegEtaNum(obj.remaining_s ?? obj.rem);
  const work_s = asNonNegEtaNum(obj.work_s ?? obj.wrk);
  const crit_s = asNonNegEtaNum(obj.crit_s ?? obj.crt);

  const pctRaw = asNum(obj.work_progress_pct ?? obj.pct);
  const work_progress_pct =
    pctRaw === null ? null : round1(Math.min(100, Math.max(0, pctRaw)));

  const done_compute = asNonNegInt(obj.done_compute ?? obj.dc);
  const total_compute = asNonNegInt(obj.total_compute ?? obj.tc);

  const rawEft = asNum(obj.expected_finish_ts ?? obj.eft);
  const validFrameTs =
    frameTsSec !== undefined && frameTsSec !== null && Number.isFinite(frameTsSec)
      ? frameTsSec
      : null;
  const expected_finish_ts =
    rawEft !== null
      ? Math.round(rawEft)
      : validFrameTs !== null && remaining_s !== null
        ? Math.round(validFrameTs + remaining_s)
        : null;

  const classes: DagEtaClassProgress[] = [];
  const rawClasses = Array.isArray(obj.classes)
    ? obj.classes
    : Array.isArray(obj.cls)
      ? obj.cls
      : [];
  for (const item of rawClasses) {
    if (Array.isArray(item) && item.length >= 3) {
      const name = typeof item[0] === "string" ? item[0].trim() : "";
      const done = asNonNegInt(item[1]);
      const total = asNonNegInt(item[2]);
      const rem = item.length >= 4 ? asNonNegEtaNum(item[3]) : null;
      if (name && done !== null && total !== null) {
        classes.push({ name, done, total, remaining_s: rem });
      }
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const c = item as Record<string, unknown>;
      const name = typeof c.name === "string" ? c.name.trim() : "";
      const done = asNonNegInt(c.done);
      const total = asNonNegInt(c.total);
      const rem = asNonNegEtaNum(c.remaining_s ?? c.rem);
      if (name && done !== null && total !== null) {
        classes.push({ name, done, total, remaining_s: rem });
      }
    }
  }

  return {
    remaining_s,
    work_s,
    crit_s,
    work_progress_pct,
    phase,
    confidence,
    done_compute,
    total_compute,
    expected_finish_ts,
    classes,
  };
}

function round1(val: number | null): number | null {
  return val === null ? null : Math.round(val * 10) / 10;
}

export function formatNum(val: number | null): string {
  if (val === null) return "?";
  if (Math.abs(val - Math.round(val)) < 0.05) return String(Math.round(val));
  return val.toFixed(1);
}

function pct(num: number | null, denom: number | null): number | null {
  if (num === null || denom === null || denom <= 0) return null;
  return (num / denom) * 100;
}

export function utilLevel(value: number | null): UtilLevel {
  if (value === null) return "na";
  if (value >= 85) return "red";
  if (value >= 50) return "yellow";
  return "green";
}

export function formatElapsed(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sc = s % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m${String(sc).padStart(2, "0")}s`;
  if (m > 0) return `${m}m${String(sc).padStart(2, "0")}s`;
  return `${sc}s`;
}

export function parseIsoEpoch(isoStr: string | null | undefined): number | null {
  if (!isoStr || typeof isoStr !== "string") return null;
  const trimmed = isoStr.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

export interface ParsedStatusMeta {
  runId: string | null;
  state: string;
  startedAt: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

function extractJsonStringField(text: string, key: string, fromEnd: boolean): string | null {
  const pattern = new RegExp(`"${key}"\\s*:\\s*(null|"(?:\\\\.|[^"\\\\])*")`, "g");
  let chosen: string | null = null;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const raw = match[1];
    if (raw === "null") {
      chosen = null;
    } else {
      try {
        chosen = JSON.parse(raw) as string;
      } catch {
        chosen = null;
      }
    }
    if (!fromEnd) break;
  }
  return chosen;
}

export function parseStatusFromSlices(head: string, tail: string): ParsedStatusMeta {
  // Tail holds top-level `state`, `started_at`, `run_id`, sometimes `updated_at` in large status.json.
  // Head holds `finished_at`, `error`, sometimes `updated_at`, `started_at`, `state`.
  const state =
    extractJsonStringField(tail, "state", true) ??
    extractJsonStringField(head, "state", false) ??
    "unknown";
  const startedAt =
    extractJsonStringField(tail, "started_at", true) ??
    extractJsonStringField(head, "started_at", false);
  const finishedAt =
    extractJsonStringField(head, "finished_at", false) ??
    extractJsonStringField(tail, "finished_at", true);
  const updatedAt =
    extractJsonStringField(tail, "updated_at", true) ??
    extractJsonStringField(head, "updated_at", false);
  const error =
    extractJsonStringField(head, "error", false) ??
    extractJsonStringField(tail, "error", true);
  const runId =
    extractJsonStringField(tail, "run_id", true) ??
    extractJsonStringField(head, "run_id", false);
  return {
    runId,
    state: state || "unknown",
    startedAt,
    updatedAt,
    finishedAt,
    error,
  };
}

export function parseStatusJson(text: string): ParsedStatusMeta {
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    if (!obj || typeof obj !== "object") {
      return { runId: null, state: "unknown", startedAt: null, updatedAt: null, finishedAt: null, error: null };
    }
    return {
      runId: typeof obj.run_id === "string" ? obj.run_id : null,
      state: typeof obj.state === "string" && obj.state.trim() ? obj.state.trim() : "unknown",
      startedAt: typeof obj.started_at === "string" ? obj.started_at : null,
      updatedAt: typeof obj.updated_at === "string" ? obj.updated_at : null,
      finishedAt: typeof obj.finished_at === "string" ? obj.finished_at : null,
      error: typeof obj.error === "string" && obj.error.length > 0 ? obj.error : null,
    };
  } catch {
    return parseStatusFromSlices(text.slice(0, 16384), text.slice(-16384));
  }
}

export interface LivenessInput {
  state: string;
  updatedAt?: string | null;
  finishedAt?: string | null;
  lastSampleTs?: number | null;
  fallbackMtimeEpoch?: number | null;
  pidAlive?: boolean | null;
  pid?: number | null;
  nowEpoch?: number;
  staleAfterSeconds?: number;
}

export interface LivenessClassification {
  liveness: RunLiveness;
  label: string;
  detail: string;
  ageSeconds: number | null;
  pidAlive: boolean | null;
  pid: number | null;
}

export function classifyRunLiveness(input: LivenessInput): LivenessClassification {
  const st = (input.state || "unknown").trim().toLowerCase();
  if (TERMINAL_RUN_STATES.has(st)) {
    const detail = input.finishedAt ? `${st} · finished ${input.finishedAt}` : st;
    return {
      liveness: "ENDED",
      label: `ENDED (${st})`,
      detail,
      ageSeconds: null,
      pidAlive: null,
      pid: null,
    };
  }

  const now = input.nowEpoch ?? Date.now() / 1000;
  const staleAfter = input.staleAfterSeconds ?? DEFAULT_STALE_AFTER_SECONDS;
  const candidates = [
    input.lastSampleTs ?? null,
    parseIsoEpoch(input.updatedAt),
    input.fallbackMtimeEpoch ?? null,
  ].filter((x): x is number => x !== null && Number.isFinite(x) && x > 0);
  const latestHb = candidates.length > 0 ? Math.max(...candidates) : null;
  const ageSeconds = latestHb !== null ? Math.max(0, Math.round(now - latestHb)) : null;
  const pidAlive = input.pidAlive ?? null;
  const pid = input.pid ?? null;

  if (pidAlive === false) {
    const ageTxt = ageSeconds !== null ? `last update ${formatElapsed(ageSeconds)} ago` : "no recent heartbeat";
    return {
      liveness: "STALE",
      label: `STALE · launcher PID ${pid ?? "?"} exited (${ageTxt})`,
      detail: `stale · launcher PID ${pid ?? "?"} exited · ${ageTxt}`,
      ageSeconds,
      pidAlive: false,
      pid,
    };
  }

  if (ageSeconds !== null && ageSeconds > staleAfter) {
    const ageTxt = formatElapsed(ageSeconds);
    return {
      liveness: "STALE",
      label: `STALE · last update ${ageTxt} ago`,
      detail: `stale · last update ${ageTxt} ago`,
      ageSeconds,
      pidAlive,
      pid,
    };
  }

  const ageTxt = ageSeconds !== null ? `updated ${formatElapsed(ageSeconds)} ago` : "live";
  return {
    liveness: "ACTIVE",
    label: "ACTIVE",
    detail: `active · ${ageTxt}`,
    ageSeconds,
    pidAlive,
    pid,
  };
}

function spacePctAndRaw(
  freeG: number | null,
  minG: number | null,
  totG: number | null,
  explicitUsedPct: number | null,
): [number | null, string] {
  if (freeG === null) {
    return [explicitUsedPct, explicitUsedPct !== null ? `${explicitUsedPct.toFixed(1)}%` : "N/A"];
  }
  if (totG !== null && totG > 0) {
    const usedG = Math.max(0, totG - freeG);
    const sp = explicitUsedPct !== null ? explicitUsedPct : Math.min(100, Math.max(0, (usedG / totG) * 100));
    return [sp, `${formatNum(usedG)}/${formatNum(totG)} GiB`];
  }
  if (minG !== null && minG > 0) {
    const sp = explicitUsedPct !== null ? explicitUsedPct : freeG <= 0 ? 100 : Math.min(100, (minG / freeG) * 100);
    return [sp, `${formatNum(freeG)}/${formatNum(minG)} GiB free`];
  }
  return [explicitUsedPct, `${formatNum(freeG)} GiB free`];
}

export function compactFrameToUtilSample(row: Record<string, unknown>): Record<string, unknown> {
  if (row.event === "util_sample") return row;
  const t = asNum(row.t) ?? 0;
  const ts = row.ts;
  const hostsOut: Record<string, Record<string, unknown>> = {};
  const hostsIn = row.h && typeof row.h === "object" && !Array.isArray(row.h) ? (row.h as Record<string, unknown>) : {};

  for (const [host, hval] of Object.entries(hostsIn)) {
    if (!hval || typeof hval !== "object" || Array.isArray(hval)) continue;
    const hdata = hval as Record<string, unknown>;
    const entry: Record<string, unknown> = {};

    const c = hdata.c;
    if (Array.isArray(c) && c.length >= 3) {
      const cb = asNum(c[0]);
      const ca = asNum(c[1]);
      const ct = asNum(c[2]);
      entry.cpu_booked = cb;
      entry.cpu_actual = ca;
      entry.cpu_target = ct;
      entry.cpu_booked_pct = round1(pct(cb, ct));
      entry.cpu_actual_pct = round1(pct(ca, ct));
    }

    const m = hdata.m;
    if (Array.isArray(m) && m.length >= 3) {
      const mb = asNum(m[0]);
      const ma = asNum(m[1]);
      const mt = asNum(m[2]);
      entry.mem_booked_gb = mb;
      entry.mem_actual_gb = ma;
      entry.mem_target_gb = mt;
      entry.mem_booked_pct = round1(pct(mb, mt));
      entry.mem_actual_pct = round1(pct(ma, mt));
    }

    const s = hdata.s;
    if (Array.isArray(s) && s.length >= 8) {
      const keys = ["slots_compute", "slots_transfer_rx", "slots_transfer_tx", "slots_metadata"] as const;
      keys.forEach((key, idx) => {
        const su = asNum(s[idx * 2]);
        const sl = asNum(s[idx * 2 + 1]);
        entry[key] = [su, sl];
        entry[`${key}_pct`] = round1(pct(su, sl));
      });
    }

    const n = hdata.n;
    if (Array.isArray(n) && n.length >= 3) {
      const nrx = asNum(n[0]);
      const ntx = asNum(n[1]);
      const ntgt = asNum(n[2]);
      entry.net_rx_mbps = nrx;
      entry.net_tx_mbps = ntx;
      entry.net_target_mbps = ntgt;
      entry.net_rx_pct = round1(pct(nrx, ntgt));
      entry.net_tx_pct = round1(pct(ntx, ntgt));
    }

    const d = hdata.d;
    if (d && typeof d === "object" && !Array.isArray(d)) {
      const disksOut: Record<string, Record<string, unknown>> = {};
      const freeMap: Record<string, number> = {};
      for (const [scope, darr] of Object.entries(d as Record<string, unknown>)) {
        if (!Array.isArray(darr) || darr.length < 4) continue;
        const dr = asNum(darr[0]);
        const drt = asNum(darr[1]);
        const dw = asNum(darr[2]);
        const dwt = asNum(darr[3]);
        const freeG = darr.length >= 5 ? asNum(darr[4]) : null;
        const minG = darr.length >= 6 ? asNum(darr[5]) : null;
        const totG = darr.length >= 7 ? asNum(darr[6]) : null;
        const [spPct] = spacePctAndRaw(freeG, minG, totG, null);
        disksOut[scope] = {
          read_mbps: dr,
          read_target_mbps: drt,
          read_pct: round1(pct(dr, drt)),
          write_mbps: dw,
          write_target_mbps: dwt,
          write_pct: round1(pct(dw, dwt)),
          disk_free_gb: freeG,
          disk_min_free_gb: minG,
          disk_total_gb: totG,
          space_pct: round1(spPct),
        };
        if (freeG !== null) freeMap[scope] = freeG;
      }
      entry.disks = disksOut;
      if (Object.keys(freeMap).length > 0) entry.disk_free_gb = freeMap;
    }

    hostsOut[host] = entry;
  }

  const out: Record<string, unknown> = {
    schema: 1,
    event: "util_sample",
    ts,
    elapsed_s: round1(t),
    dispatch: {
      ready: row.r ?? null,
      compute_running: row.cr ?? null,
      transfer_running: row.tr ?? null,
      scan_avg_ms: row.sc ?? null,
    },
    hosts: hostsOut,
  };

  if ("eta" in row) {
    const parsedEta = parseEtaFrame(row.eta, asNum(ts));
    if (parsedEta) {
      out.eta = parsedEta;
    }
  }

  return out;
}

/**
 * Min/max bucket downsampling preserving spikes and endpoints in chronological order.
 */
export function downsampleTriples(
  points: DagCurvePoint[],
  maxPoints: number = DEFAULT_MAX_SVG_POINTS,
): DagCurvePoint[] {
  const n = points.length;
  if (n <= maxPoints || maxPoints < 4) return points;
  const out: DagCurvePoint[] = [points[0]];
  const inner = points.slice(1, -1);
  const buckets = Math.max(1, Math.floor((maxPoints - 2) / 2));
  const step = inner.length / buckets;
  for (let b = 0; b < buckets; b++) {
    const lo = Math.floor(b * step);
    const hi = b + 1 < buckets ? Math.floor((b + 1) * step) : inner.length;
    if (lo >= hi) continue;
    let minIdx = lo;
    let maxIdx = lo;
    for (let i = lo + 1; i < hi; i++) {
      if (inner[i][1] < inner[minIdx][1]) minIdx = i;
      if (inner[i][1] > inner[maxIdx][1]) maxIdx = i;
    }
    if (minIdx === maxIdx) {
      out.push(inner[minIdx]);
    } else if (minIdx < maxIdx) {
      out.push(inner[minIdx], inner[maxIdx]);
    } else {
      out.push(inner[maxIdx], inner[minIdx]);
    }
  }
  out.push(points[n - 1]);
  return out;
}

/**
 * Min/max bucket downsampling for ETA series preserving endpoints and extremes in chronological order.
 */
export function downsampleEtaSeries(
  points: DagEtaSeriesPoint[],
  maxPoints: number = DEFAULT_MAX_SVG_POINTS,
): DagEtaSeriesPoint[] {
  const n = points.length;
  if (n <= maxPoints || maxPoints < 4) return points;
  const score = (p: DagEtaSeriesPoint): number => p.remaining_s ?? p.work_progress_pct ?? -1;
  const out: DagEtaSeriesPoint[] = [points[0]];
  const inner = points.slice(1, -1);
  const buckets = Math.max(1, Math.floor((maxPoints - 2) / 2));
  const step = inner.length / buckets;
  for (let b = 0; b < buckets; b++) {
    const lo = Math.floor(b * step);
    const hi = b + 1 < buckets ? Math.floor((b + 1) * step) : inner.length;
    if (lo >= hi) continue;
    let minIdx = lo;
    let maxIdx = lo;
    let minVal = score(inner[lo]);
    let maxVal = minVal;
    for (let i = lo + 1; i < hi; i++) {
      const v = score(inner[i]);
      if (v < minVal) {
        minVal = v;
        minIdx = i;
      }
      if (v > maxVal) {
        maxVal = v;
        maxIdx = i;
      }
    }
    if (minIdx === maxIdx) {
      out.push(inner[minIdx]);
    } else if (minIdx < maxIdx) {
      out.push(inner[minIdx], inner[maxIdx]);
    } else {
      out.push(inner[maxIdx], inner[minIdx]);
    }
  }
  out.push(points[n - 1]);
  return out;
}

interface RawMetricPoint {
  t: number;
  pct: number | null;
  raw: string;
}

function dimStyle(dimKey: string, idx: number): [string, boolean] {
  if (dimKey in DIM_PALETTE) return DIM_PALETTE[dimKey];
  const color = SERIES_COLORS[idx % SERIES_COLORS.length];
  const dashed = dimKey.endsWith(":write") || dimKey.endsWith("_booked");
  return [color, dashed];
}

export interface ParsedUtilStream {
  utilization: DagUtilizationView;
  latestTsEpoch: number | null;
}

export function parseUtilStreamLines(
  lines: Iterable<string>,
  maxPoints: number = DEFAULT_MAX_SVG_POINTS,
): ParsedUtilStream {
  const timestamps: number[] = [];
  const hostSet = new Set<string>();
  const diskSet = new Set<string>();
  let hasAggregateDisk = false;
  const metrics = new Map<string, Map<string, RawMetricPoint[]>>();
  const diskHeadroom = new Map<string, Map<string, [number | null, number | null, number | null]>>();
  let latestDispatch: DispatchSummary = {
    t: null,
    ready: null,
    computeRunning: null,
    transferRunning: null,
    scanAvgMs: null,
  };
  let latestTsEpoch: number | null = null;
  let sampleCount = 0;
  let latestEta: DagRunEta | null = null;
  const rawEtaSeries: DagEtaSeriesPoint[] = [];

  const recordEta = (rawEta: unknown, frameTsSec: number | null, elapsedSec: number) => {
    const eta = parseEtaFrame(rawEta, frameTsSec);
    if (!eta) return;
    latestEta = eta;
    rawEtaSeries.push({
      ts: frameTsSec !== null && Number.isFinite(frameTsSec) ? Math.round(frameTsSec) : null,
      elapsedSeconds: Math.round(elapsedSec * 10) / 10,
      remaining_s: eta.remaining_s,
      work_progress_pct: eta.work_progress_pct,
      phase: eta.phase,
    });
  };

  const record = (host: string, dim: string, t: number, p: number | null, raw: string) => {
    hostSet.add(host);
    let hMap = metrics.get(host);
    if (!hMap) {
      hMap = new Map();
      metrics.set(host, hMap);
    }
    let arr = hMap.get(dim);
    if (!arr) {
      arr = [];
      hMap.set(dim, arr);
    }
    arr.push({ t, pct: p, raw });
  };

  const setHeadroom = (host: string, scope: string, triple: [number | null, number | null, number | null]) => {
    let hMap = diskHeadroom.get(host);
    if (!hMap) {
      hMap = new Map();
      diskHeadroom.set(host, hMap);
    }
    hMap.set(scope, triple);
  };

  const updateTs = (val: unknown, isMs: boolean) => {
    const v = asNum(val);
    if (v === null || v <= 0) return;
    const sec = isMs ? v / 1000 : v;
    if (latestTsEpoch === null || sec > latestTsEpoch) latestTsEpoch = sec;
  };

  const ingestUtilSample = (row: Record<string, unknown>): boolean => {
    const t = asNum(row.elapsed_s) ?? sampleCount * 10;
    const hostsObj = row.hosts;
    if (!hostsObj || typeof hostsObj !== "object" || Array.isArray(hostsObj)) return false;
    updateTs(row.ts, false);
    const frameTsSec = asNum(row.ts);
    recordEta(row.eta, frameTsSec, t);
    timestamps.push(t);
    const disp = row.dispatch && typeof row.dispatch === "object" && !Array.isArray(row.dispatch)
      ? (row.dispatch as Record<string, unknown>)
      : {};
    latestDispatch = {
      t,
      ready: asNum(disp.ready),
      computeRunning: asNum(disp.compute_running),
      transferRunning: asNum(disp.transfer_running),
      scanAvgMs: asNum(disp.scan_avg_ms),
    };

    for (const [host, hval] of Object.entries(hostsObj as Record<string, unknown>)) {
      if (!hval || typeof hval !== "object" || Array.isArray(hval)) continue;
      const hdata = hval as Record<string, unknown>;

      const cb = asNum(hdata.cpu_booked);
      const ca = asNum(hdata.cpu_actual);
      const ct = asNum(hdata.cpu_target);
      const cbP = "cpu_booked_pct" in hdata ? asNum(hdata.cpu_booked_pct) : pct(cb, ct);
      const caP = "cpu_actual_pct" in hdata ? asNum(hdata.cpu_actual_pct) : pct(ca, ct);
      if (cbP !== null || caP !== null || ct !== null) {
        record(host, "cpu_booked", t, cbP, `${formatNum(cb)}/${formatNum(ct)}`);
        record(host, "cpu_actual", t, caP, `${formatNum(ca)}/${formatNum(ct)}`);
      }

      const mb = asNum(hdata.mem_booked_gb);
      const ma = asNum(hdata.mem_actual_gb);
      const mt = asNum(hdata.mem_target_gb);
      const mbP = "mem_booked_pct" in hdata ? asNum(hdata.mem_booked_pct) : pct(mb, mt);
      const maP = "mem_actual_pct" in hdata ? asNum(hdata.mem_actual_pct) : pct(ma, mt);
      if (mbP !== null || maP !== null || mt !== null) {
        record(host, "mem_booked", t, mbP, `${formatNum(mb)}/${formatNum(mt)} GiB`);
        record(host, "mem_actual", t, maP, `${formatNum(ma)}/${formatNum(mt)} GiB`);
      }

      const slotPairs: [string, string][] = [
        ["slots_compute", "slot_compute"],
        ["slots_transfer_rx", "slot_transfer_rx"],
        ["slots_transfer_tx", "slot_transfer_tx"],
        ["slots_metadata", "slot_metadata"],
      ];
      for (const [skey, dim] of slotPairs) {
        const pair = hdata[skey];
        const su = Array.isArray(pair) && pair.length >= 2 ? asNum(pair[0]) : null;
        const sl = Array.isArray(pair) && pair.length >= 2 ? asNum(pair[1]) : null;
        const sp = `${skey}_pct` in hdata ? asNum(hdata[`${skey}_pct`]) : pct(su, sl);
        if (sp !== null || sl !== null) {
          record(host, dim, t, sp, `${formatNum(su)}/${formatNum(sl)}`);
        }
      }

      const nrx = asNum(hdata.net_rx_mbps);
      const ntx = asNum(hdata.net_tx_mbps);
      const ntgt = asNum(hdata.net_target_mbps);
      const nrxP = "net_rx_pct" in hdata ? asNum(hdata.net_rx_pct) : pct(nrx, ntgt);
      const ntxP = "net_tx_pct" in hdata ? asNum(hdata.net_tx_pct) : pct(ntx, ntgt);
      if (nrxP !== null || ntxP !== null || nrx !== null) {
        const rxRaw = ntgt ? `${formatNum(nrx)}/${formatNum(ntgt)} MB/s` : `${formatNum(nrx)} MB/s`;
        const txRaw = ntgt ? `${formatNum(ntx)}/${formatNum(ntgt)} MB/s` : `${formatNum(ntx)} MB/s`;
        record(host, "net_rx", t, nrxP, rxRaw);
        record(host, "net_tx", t, ntxP, txRaw);
      }

      const disks = hdata.disks;
      if (disks && typeof disks === "object" && !Array.isArray(disks)) {
        for (const [scope, dval] of Object.entries(disks as Record<string, unknown>)) {
          if (!dval || typeof dval !== "object" || Array.isArray(dval)) continue;
          const dobj = dval as Record<string, unknown>;
          if (scope) diskSet.add(scope);
          const dr = asNum(dobj.read_mbps);
          const drt = asNum(dobj.read_target_mbps);
          const dw = asNum(dobj.write_mbps);
          const dwt = asNum(dobj.write_target_mbps);
          const rp = "read_pct" in dobj ? asNum(dobj.read_pct) : pct(dr, drt);
          const wp = "write_pct" in dobj ? asNum(dobj.write_pct) : pct(dw, dwt);
          const rRaw = drt ? `${formatNum(dr)}/${formatNum(drt)} MB/s` : `${formatNum(dr)} MB/s`;
          const wRaw = dwt ? `${formatNum(dw)}/${formatNum(dwt)} MB/s` : `${formatNum(dw)} MB/s`;
          record(host, `disk:${scope}:read`, t, rp, rRaw);
          record(host, `disk:${scope}:write`, t, wp, wRaw);
          const freeG = asNum(dobj.disk_free_gb);
          const minG = asNum(dobj.disk_min_free_gb);
          const totG = asNum(dobj.disk_total_gb);
          if (freeG !== null || minG !== null) {
            setHeadroom(host, scope, [freeG, minG, totG]);
          }
        }
      }
    }
    return true;
  };

  const ingestFull = (row: Record<string, unknown>): boolean => {
    const t = asNum(row.elapsed_s) ?? sampleCount * 10;
    const hostsObj = row.hosts;
    if (!hostsObj || typeof hostsObj !== "object" || Array.isArray(hostsObj)) return false;
    updateTs(row.ts_ms, true);
    updateTs(row.ts, false);
    const tsMs = asNum(row.ts_ms);
    const frameTsSec = asNum(row.ts) ?? (tsMs !== null ? tsMs / 1000 : null);
    recordEta(row.eta, frameTsSec, t);
    timestamps.push(t);
    const disp = row.dispatch && typeof row.dispatch === "object" && !Array.isArray(row.dispatch)
      ? (row.dispatch as Record<string, unknown>)
      : {};
    latestDispatch = {
      t,
      ready: asNum(disp.ready),
      computeRunning: asNum(disp.compute_running),
      transferRunning: asNum(disp.transfer_running),
      scanAvgMs: asNum(disp.scan_avg_ms),
    };

    for (const [host, hval] of Object.entries(hostsObj as Record<string, unknown>)) {
      if (!hval || typeof hval !== "object" || Array.isArray(hval)) continue;
      const hdata = hval as Record<string, unknown>;

      const cpu = hdata.cpu;
      if (cpu && typeof cpu === "object" && !Array.isArray(cpu)) {
        const cobj = cpu as Record<string, unknown>;
        const cb = asNum(cobj.booked);
        const ca = asNum(cobj.actual);
        const ct = asNum(cobj.target);
        record(host, "cpu_booked", t, pct(cb, ct), `${formatNum(cb)}/${formatNum(ct)}`);
        record(host, "cpu_actual", t, pct(ca, ct), `${formatNum(ca)}/${formatNum(ct)}`);
      }

      const mem = hdata.memory_mb;
      if (mem && typeof mem === "object" && !Array.isArray(mem)) {
        const mobj = mem as Record<string, unknown>;
        const mb = asNum(mobj.booked);
        const ma = asNum(mobj.actual);
        const mt = asNum(mobj.target);
        const mbG = mb !== null ? mb / 1024 : null;
        const maG = ma !== null ? ma / 1024 : null;
        const mtG = mt !== null ? mt / 1024 : null;
        record(host, "mem_booked", t, pct(mb, mt), `${formatNum(mbG)}/${formatNum(mtG)} GiB`);
        record(host, "mem_actual", t, pct(ma, mt), `${formatNum(maG)}/${formatNum(mtG)} GiB`);
      }

      const slots = hdata.slots;
      if (slots && typeof slots === "object" && !Array.isArray(slots)) {
        const sobj = slots as Record<string, unknown>;
        const pairs: [string, string][] = [
          ["compute", "slot_compute"],
          ["transfer_rx", "slot_transfer_rx"],
          ["transfer_tx", "slot_transfer_tx"],
          ["metadata", "slot_metadata"],
        ];
        for (const [skey, dim] of pairs) {
          const item = sobj[skey];
          if (item && typeof item === "object" && !Array.isArray(item)) {
            const iobj = item as Record<string, unknown>;
            const su = asNum(iobj.used);
            const sl = asNum(iobj.limit);
            record(host, dim, t, pct(su, sl), `${formatNum(su)}/${formatNum(sl)}`);
          }
        }
      }

      const net = hdata.net_mbps;
      if (net && typeof net === "object" && !Array.isArray(net)) {
        const nobj = net as Record<string, unknown>;
        const nrx = asNum(nobj.rx);
        const ntx = asNum(nobj.tx);
        const ntgt = asNum(nobj.target);
        if (ntgt !== null && ntgt > 0) {
          const rxP = asNum(nobj.rx_pct) ?? pct(nrx, ntgt);
          const txP = asNum(nobj.tx_pct) ?? pct(ntx, ntgt);
          record(host, "net_rx", t, rxP, `${formatNum(nrx)}/${formatNum(ntgt)} MB/s`);
          record(host, "net_tx", t, txP, `${formatNum(ntx)}/${formatNum(ntgt)} MB/s`);
        }
      }

      const disks = hdata.disks;
      if (disks && typeof disks === "object" && !Array.isArray(disks) && Object.keys(disks).length > 0) {
        for (const [scope, dval] of Object.entries(disks as Record<string, unknown>)) {
          if (!dval || typeof dval !== "object" || Array.isArray(dval)) continue;
          const dobj = dval as Record<string, unknown>;
          if (scope) diskSet.add(scope);
          const dr = asNum(dobj.read);
          const dw = asNum(dobj.write);
          const dt = asNum(dobj.target);
          const drt = asNum(dobj.read_target_mbps) ?? dt;
          const dwt = asNum(dobj.write_target_mbps) ?? dt;
          const rp = asNum(dobj.read_pct) ?? pct(dr, drt);
          const wp = asNum(dobj.write_pct) ?? pct(dw, dwt);
          const rRaw = drt ? `${formatNum(dr)}/${formatNum(drt)} MB/s` : `${formatNum(dr)} MB/s`;
          const wRaw = dwt ? `${formatNum(dw)}/${formatNum(dwt)} MB/s` : `${formatNum(dw)} MB/s`;
          record(host, `disk:${scope}:read`, t, rp, rRaw);
          record(host, `disk:${scope}:write`, t, wp, wRaw);
          const freeG = asNum(dobj.free_gib);
          const minG = asNum(dobj.min_free_gib);
          const totG = asNum(dobj.total_gib);
          if (freeG !== null || minG !== null) {
            setHeadroom(host, scope, [freeG, minG, totG]);
          }
        }
      } else {
        const dagg = hdata.disk_mbps;
        if (dagg && typeof dagg === "object" && !Array.isArray(dagg)) {
          hasAggregateDisk = true;
          const aobj = dagg as Record<string, unknown>;
          const dr = asNum(aobj.read);
          const dw = asNum(aobj.write);
          const dt = asNum(aobj.target);
          if (dt !== null && dt > 0) {
            record(host, "disk_agg_read", t, pct(dr, dt), `${formatNum(dr)}/${formatNum(dt)} MB/s`);
            record(host, "disk_agg_write", t, pct(dw, dt), `${formatNum(dw)}/${formatNum(dt)} MB/s`);
          }
        }
      }
    }
    return true;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const row = parsed as Record<string, unknown>;
    const ev = row.event;
    let ok = false;
    if (ev === "util_sample") {
      ok = ingestUtilSample(row);
    } else if (ev === "u") {
      ok = ingestUtilSample(compactFrameToUtilSample(row));
    } else if (ev === "utilization") {
      ok = ingestFull(row);
    }
    if (ok) sampleCount += 1;
  }

  const hosts = [...hostSet].sort();
  const diskScopes = [...diskSet].sort();
  const dims: [string, string][] = [...BASE_DIMENSIONS];
  if (diskScopes.length > 0) {
    for (const scope of diskScopes) {
      dims.push([`disk:${scope}:read`, `Disk[${scope}] Read %`]);
      dims.push([`disk:${scope}:write`, `Disk[${scope}] Write %`]);
    }
  } else if (hasAggregateDisk) {
    dims.push(["disk_agg_read", "Disk Read %"]);
    dims.push(["disk_agg_write", "Disk Write %"]);
  }
  dims.push(...NET_DIMENSIONS);

  const elapsedSeconds = timestamps.length > 0 ? Math.max(...timestamps) : 0;

  const buildCurve = (
    id: string,
    key: string,
    label: string,
    color: string,
    dashed: boolean,
    validPts: DagCurvePoint[],
  ): DagSeriesCurve => {
    const sum = validPts.reduce((acc, p) => acc + p[1], 0);
    const avgPct = Math.round((sum / validPts.length) * 10) / 10;
    const latestPct = Math.round(validPts[validPts.length - 1][1] * 10) / 10;
    const peakPct = Math.round(validPts.reduce((m, p) => Math.max(m, p[1]), 0) * 10) / 10;
    const ds = downsampleTriples(validPts, maxPoints).map(
      ([tv, pv, raw]): DagCurvePoint => [Math.round(tv * 10) / 10, Math.round(pv * 10) / 10, raw],
    );
    return { id, key, label, color, dashed, points: ds, latestPct, avgPct, peakPct };
  };

  // View 1: Server View
  const serverViews: HostUtilizationView[] = hosts.map((host) => {
    const hMetrics = metrics.get(host) ?? new Map<string, RawMetricPoint[]>();
    let peakPct: number | null = null;
    let peakLabel = "";
    const byTime = new Map<number, number[]>();
    const curves: DagSeriesCurve[] = [];

    dims.forEach(([dimKey, dimLabel], dIdx) => {
      const pts = hMetrics.get(dimKey);
      if (!pts || pts.length === 0) return;
      const valid: DagCurvePoint[] = [];
      let latestValid: number | null = null;
      for (const p of pts) {
        if (p.pct !== null) {
          latestValid = p.pct;
          valid.push([p.t, p.pct, p.raw]);
          let arr = byTime.get(p.t);
          if (!arr) {
            arr = [];
            byTime.set(p.t, arr);
          }
          arr.push(p.pct);
        }
      }
      if (latestValid !== null && (peakPct === null || latestValid > peakPct)) {
        peakPct = Math.round(latestValid * 10) / 10;
        peakLabel = dimLabel;
      }
      if (valid.length > 0) {
        const [color, dashed] = dimStyle(dimKey, dIdx);
        curves.push(
          buildCurve(`s${curves.length}`, dimKey, dimLabel.replace(/ %$/, ""), color, dashed, valid),
        );
      }
    });

    const orderedTimes = [...byTime.keys()].sort((a, b) => a - b);
    const allGreenFlags = orderedTimes.map((tv) => (byTime.get(tv) ?? []).every((v) => v < 50));
    const allGreenCount = allGreenFlags.filter(Boolean).length;
    const allGreenPct = orderedTimes.length > 0 ? Math.round((allGreenCount / orderedTimes.length) * 1000) / 10 : 0;
    const win = Math.min(3, orderedTimes.length);
    const sustainedAllGreen = win > 0 && allGreenFlags.slice(-win).every(Boolean);

    const coldBands: [number, number][] = [];
    let bandStart: number | null = null;
    for (let i = 0; i < allGreenFlags.length; i++) {
      if (allGreenFlags[i] && bandStart === null) {
        bandStart = orderedTimes[i];
      } else if (!allGreenFlags[i] && bandStart !== null) {
        coldBands.push([bandStart, orderedTimes[i - 1]]);
        bandStart = null;
      }
    }
    if (bandStart !== null && orderedTimes.length > 0) {
      coldBands.push([bandStart, orderedTimes[orderedTimes.length - 1]]);
    }

    const hdMap = diskHeadroom.get(host);
    const headroomList: DiskHeadroomItem[] = [];
    if (hdMap) {
      for (const scope of [...hdMap.keys()].sort()) {
        const [freeG, minG, totG] = hdMap.get(scope)!;
        if (freeG === null) continue;
        const [spPct] = spacePctAndRaw(freeG, minG, totG, null);
        const lvl = utilLevel(spPct);
        let label: string;
        if (minG !== null && minG > 0) {
          const headroom = freeG - minG;
          const sign = headroom >= 0 ? "+" : "";
          label = `Disk[${scope}]: ${formatNum(freeG)} GiB free (min ${formatNum(minG)} GiB, ${sign}${formatNum(headroom)} GiB)`;
        } else if (totG !== null && totG > 0) {
          label = `Disk[${scope}]: ${formatNum(freeG)}/${formatNum(totG)} GiB free`;
        } else {
          label = `Disk[${scope}]: ${formatNum(freeG)} GiB free`;
        }
        headroomList.push({
          scope,
          freeGb: freeG,
          minFreeGb: minG,
          totalGb: totG,
          spacePct: round1(spPct),
          level: lvl,
          label,
        });
      }
    }

    return {
      host,
      peakPct,
      peakLabel,
      peakLevel: utilLevel(peakPct),
      allGreenPct,
      sustainedAllGreen,
      coldBands,
      diskHeadroom: headroomList,
      curves,
    };
  });

  // View 2: Resource View
  const resourceViews: ResourceDimensionView[] = [];
  for (const [rKey, rTitle, rKind] of RESOURCE_GROUPS) {
    const curves: DagSeriesCurve[] = [];
    if (rKind === "single") {
      hosts.forEach((host, hIdx) => {
        const pts = metrics.get(host)?.get(rKey);
        if (!pts) return;
        const valid: DagCurvePoint[] = pts
          .filter((p): p is { t: number; pct: number; raw: string } => p.pct !== null)
          .map((p) => [p.t, p.pct, p.raw]);
        if (valid.length === 0) return;
        curves.push(
          buildCurve(`s${curves.length}`, host, host, SERIES_COLORS[hIdx % SERIES_COLORS.length], false, valid),
        );
      });
    } else {
      const suffix = rKind === "disk_read" ? ":read" : ":write";
      const aggKey = rKind === "disk_read" ? "disk_agg_read" : "disk_agg_write";
      let cIdx = 0;
      hosts.forEach((host, hIdx) => {
        const hMetrics = metrics.get(host);
        if (!hMetrics) return;
        const diskKeys = [...hMetrics.keys()]
          .filter((k) => k.startsWith("disk:") && k.endsWith(suffix))
          .sort();
        if (diskKeys.length > 0) {
          diskKeys.forEach((dk, dkIdx) => {
            const scope = dk.split(":")[1] ?? dk;
            const valid: DagCurvePoint[] = (hMetrics.get(dk) ?? [])
              .filter((p): p is { t: number; pct: number; raw: string } => p.pct !== null)
              .map((p) => [p.t, p.pct, p.raw]);
            if (valid.length === 0) return;
            curves.push(
              buildCurve(
                `s${curves.length}`,
                `${host}:${scope}`,
                `${host}:${scope}`,
                SERIES_COLORS[cIdx % SERIES_COLORS.length],
                dkIdx % 2 === 1,
                valid,
              ),
            );
            cIdx += 1;
          });
        } else if (hMetrics.has(aggKey)) {
          const valid: DagCurvePoint[] = (hMetrics.get(aggKey) ?? [])
            .filter((p): p is { t: number; pct: number; raw: string } => p.pct !== null)
            .map((p) => [p.t, p.pct, p.raw]);
          if (valid.length > 0) {
            curves.push(
              buildCurve(`s${curves.length}`, host, host, SERIES_COLORS[hIdx % SERIES_COLORS.length], false, valid),
            );
          }
        }
      });
    }
    if (curves.length > 0) {
      resourceViews.push({ key: rKey, title: rTitle, curves });
    }
  }

  return {
    utilization: {
      hasStream: sampleCount > 0,
      sampleCount,
      elapsedSeconds: Math.round(elapsedSeconds * 10) / 10,
      hostCount: hosts.length,
      hosts,
      dispatch: latestDispatch,
      latestEta,
      etaSeries: downsampleEtaSeries(rawEtaSeries, maxPoints),
      serverViews,
      resourceViews,
    },
    latestTsEpoch,
  };
}
