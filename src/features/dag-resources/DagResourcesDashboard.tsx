"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pause, Pin, Play, RefreshCw } from "lucide-react";
import { useUiText } from "@/lib/i18n/ui-language";
import type {
  DagCurvePoint,
  DagResourcesPayload,
  DagRunEta,
  DagRunSummary,
  DagSeriesCurve,
} from "@/lib/dag-resources/types";
import "./dag-resources.css";

const ACTIVE_POLL_MS = 5_000;
const IDLE_POLL_MS = 30_000;
const SVG_W = 920;
const SVG_H = 230;
const ML = 44;
const MR = 14;
const MT = 14;
const MB = 26;
const PW = SVG_W - ML - MR;
const PH = SVG_H - MT - MB;

function formatElapsed(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sc = s % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m${String(sc).padStart(2, "0")}s`;
  if (m > 0) return `${m}m${String(sc).padStart(2, "0")}s`;
  return `${sc}s`;
}

function formatEtaDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sc = s % 60;
  if (h > 0) return m > 0 ? `~${h}h ${m}m` : `~${h}h`;
  if (m > 0) return sc > 0 ? `~${m}m ${sc}s` : `~${m}m`;
  return `~${sc}s`;
}

function formatEtaDurationCompact(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sc = s % 60;
  if (h > 0) return `~${h}h${String(m).padStart(2, "0")}m`;
  if (m > 0) return sc > 0 ? `~${m}m${String(sc).padStart(2, "0")}s` : `~${m}m`;
  return `~${sc}s`;
}

function formatExpectedFinishTime(tsSec: number): string {
  const d = new Date(tsSec * 1000);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return sameDay ? hhmm : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
}

function formatShortTime(run: DagRunSummary): string {
  const iso = run.updatedAt || run.finishedAt || run.startedAt;
  if (iso) {
    return iso.replace("T", " ").replace(/Z$/, " UTC");
  }
  if (run.mtimeMs > 0) {
    return new Date(run.mtimeMs).toISOString().replace("T", " ").slice(0, 19) + " UTC";
  }
  return "";
}

function nearestPoint(pts: DagCurvePoint[], targetT: number): DagCurvePoint | null {
  if (pts.length === 0) return null;
  let lo = 0;
  let hi = pts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid][0] < targetT) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(pts[lo - 1][0] - targetT) < Math.abs(pts[lo][0] - targetT)) {
    return pts[lo - 1];
  }
  return pts[lo];
}

function livenessStatusKind(run: DagRunSummary): string {
  if (run.liveness === "ACTIVE") return "active";
  if (run.liveness === "STALE") return "stale";
  const st = run.state.toLowerCase();
  if (st === "succeeded" || st === "completed") return "ended-ok";
  if (st === "failed" || st === "error") return "ended-fail";
  return "ended";
}

function livenessOptionTag(run: DagRunSummary): string {
  if (run.liveness === "ACTIVE") return "● ACTIVE";
  if (run.liveness === "STALE") return "▲ STALE";
  return `■ ENDED (${run.state})`;
}

interface RunEtaSummaryCardProps {
  run: DagRunSummary;
  eta: DagRunEta | null;
  t: (text: string, values?: Record<string, string | number>) => string;
}

function RunEtaSummaryCard({ run, eta, t }: RunEtaSummaryCardProps) {
  if (!eta) {
    return (
      <div
        className="dag-eta-card dag-eta-legacy"
        data-testid="dag-eta-card"
        data-eta-state="legacy"
      >
        <span className="dag-eta-kicker">{t("Run ETA")}</span>
        <span className="dag-eta-legacy-text">{t("No ETA available (legacy run)")}</span>
      </div>
    );
  }

  const isDone = run.liveness === "ENDED" || eta.phase === "done";
  const headline = isDone
    ? t("Completed")
    : eta.phase === "warming_up" && eta.remaining_s === null
      ? t("Warming up estimate…")
      : eta.remaining_s === null
        ? t("Estimating…")
        : formatEtaDuration(eta.remaining_s);

  const finishTimeStr =
    !isDone && eta.expected_finish_ts !== null
      ? formatExpectedFinishTime(eta.expected_finish_ts)
      : "";

  const progressPct = eta.work_progress_pct ?? (isDone ? 100 : null);
  const barWidth = progressPct !== null ? Math.min(100, Math.max(0, progressPct)) : 0;

  return (
    <div
      className={`dag-eta-card dag-eta-phase-card-${isDone ? "done" : eta.phase}`}
      data-testid="dag-eta-card"
      data-eta-state={isDone ? "done" : eta.phase}
    >
      <div className="dag-eta-top-row">
        <div className="dag-eta-primary">
          <span className="dag-eta-kicker">{t("Run ETA")}</span>
          <strong className="dag-eta-remaining" data-testid="dag-eta-remaining">
            {headline}
          </strong>
          {finishTimeStr ? (
            <span className="dag-eta-finish" data-testid="dag-eta-finish">
              {t("Est. finish {time}", { time: finishTimeStr })}
            </span>
          ) : null}
        </div>

        <div className="dag-eta-badges">
          {eta.work_s !== null ? (
            <span className="dag-eta-chip">
              {t("Work {duration}", { duration: formatEtaDuration(eta.work_s) })}
            </span>
          ) : null}
          {eta.crit_s !== null ? (
            <span className="dag-eta-chip">
              {t("Critical path {duration}", { duration: formatEtaDuration(eta.crit_s) })}
            </span>
          ) : null}
          <span
            className={`dag-eta-badge dag-eta-phase-${eta.phase}`}
            data-eta-phase={eta.phase}
            title={t("ETA phase")}
          >
            {eta.phase}
          </span>
          <span
            className={`dag-eta-badge dag-eta-conf-${eta.confidence}`}
            data-eta-confidence={eta.confidence}
          >
            {t("Confidence: {level}", { level: eta.confidence })}
          </span>
        </div>
      </div>

      <div className="dag-eta-progress-row">
        <div
          className="dag-eta-progress-track"
          role="progressbar"
          aria-label={t("Work-weighted progress")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progressPct ?? 0}
        >
          <div className="dag-eta-progress-fill" style={{ width: `${barWidth}%` }} />
        </div>
        <span className="dag-eta-progress-pct" data-testid="dag-eta-pct">
          {progressPct !== null ? `${progressPct.toFixed(1)}%` : "—"}
        </span>
        {eta.done_compute !== null && eta.total_compute !== null ? (
          <span className="dag-eta-compute-counts" data-testid="dag-eta-counts">
            {eta.done_compute} / {eta.total_compute}
          </span>
        ) : null}
      </div>

      {eta.classes.length > 0 ? (
        <div className="dag-eta-classes" data-testid="dag-eta-classes">
          {eta.classes.map((cls) => {
            const clsDone = cls.total > 0 && cls.done >= cls.total;
            const showRem = !isDone && !clsDone && cls.remaining_s !== null && cls.remaining_s > 0;
            return (
              <span
                key={cls.name}
                className={`dag-eta-class-chip${clsDone ? " done" : ""}`}
                title={`${cls.name}: ${cls.done}/${cls.total}`}
              >
                <code>{cls.name}</code>{" "}
                <span>
                  {cls.done}/{cls.total}
                </span>
                {showRem ? (
                  <>
                    {" "}
                    <span className="dag-eta-class-rem">
                      ({formatEtaDurationCompact(cls.remaining_s!)})
                    </span>
                  </>
                ) : null}
              </span>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

interface TimeSeriesChartProps {
  chartId: string;
  ariaLabel: string;
  curves: DagSeriesCurve[];
  elapsedSeconds: number;
  coldBands?: [number, number][];
}

function TimeSeriesChart({
  chartId,
  ariaLabel,
  curves,
  elapsedSeconds,
  coldBands,
}: TimeSeriesChartProps) {
  const [hiddenMap, setHiddenMap] = useState<Record<string, boolean>>({});
  const [hover, setHover] = useState<{
    cx: number;
    targetT: number;
    relX: number;
    relY: number;
    boxWidth: number;
    boxHeight: number;
  } | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  const denomT = elapsedSeconds > 0 ? elapsedSeconds : 1;
  const xOf = (tv: number) => ML + Math.min(1, Math.max(0, tv / denomT)) * PW;
  const yOf = (pv: number) => MT + PH * (1 - Math.min(100, Math.max(0, pv)) / 100);

  const toggleSeries = (id: string) => {
    setHiddenMap((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleMouseMove = (ev: React.MouseEvent<SVGRectElement>) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const relX = ev.clientX - rect.left;
    const relY = ev.clientY - rect.top;
    const svgX = (relX / rect.width) * SVG_W;
    const frac = Math.min(1, Math.max(0, (svgX - ML) / PW));
    const cx = ML + frac * PW;
    const targetT = frac * elapsedSeconds;
    setHover({
      cx,
      targetT,
      relX,
      relY,
      boxWidth: rect.width,
      boxHeight: rect.height,
    });
  };

  const tooltipRows = useMemo(() => {
    if (!hover) return [];
    const rows: { id: string; label: string; color: string; pct: number; raw: string }[] = [];
    for (const c of curves) {
      if (hiddenMap[c.id] || c.points.length === 0) continue;
      const pt = nearestPoint(c.points, hover.targetT);
      if (!pt) continue;
      rows.push({
        id: c.id,
        label: c.label,
        color: c.color,
        pct: pt[1],
        raw: pt[2],
      });
    }
    return rows;
  }, [curves, hiddenMap, hover]);

  const y85 = yOf(85);
  const tooltipOnLeft = hover ? hover.relX + 240 > hover.boxWidth : false;

  return (
    <div className="dag-ts-chart-wrap" data-chart-id={chartId}>
      <div className="dag-ts-chart-box">
        <svg
          ref={svgRef}
          className="dag-ts-svg"
          role="img"
          aria-label={ariaLabel}
          viewBox={`0 0 ${SVG_W} ${SVG_H}`}
          preserveAspectRatio="none"
        >
          <rect
            x={ML}
            y={MT}
            width={PW}
            height={PH}
            className="dag-ts-plot-bg"
          />

          {/* Cold-host shading bands (<50% all dims) */}
          {(coldBands ?? []).map(([t0, t1], idx) => {
            const x0 = xOf(t0);
            const x1 = Math.max(x0 + 2, xOf(t1));
            const width = Math.max(0, Math.min(ML + PW - x0, x1 - x0));
            return (
              <rect
                key={`${t0}-${t1}-${idx}`}
                className="dag-ts-cold-band"
                x={x0.toFixed(1)}
                y={MT}
                width={width.toFixed(1)}
                height={PH}
              />
            );
          })}

          {/* Y-axis gridlines (0, 25, 50, 75, 100) */}
          {[0, 25, 50, 75, 100].map((yPct) => {
            const yy = yOf(yPct);
            const isFifty = yPct === 50;
            return (
              <g key={yPct}>
                <line
                  x1={ML}
                  y1={yy.toFixed(1)}
                  x2={ML + PW}
                  y2={yy.toFixed(1)}
                  stroke={isFifty ? "#d97706" : "#2b4754"}
                  strokeWidth={isFifty ? 1.2 : 0.8}
                  strokeDasharray={isFifty ? "5,3" : undefined}
                  opacity={isFifty ? 0.85 : 0.7}
                />
                <text
                  x={ML - 6}
                  y={(yy + 3.5).toFixed(1)}
                  textAnchor="end"
                  fontSize="10"
                  fill="#8fb0b8"
                >
                  {yPct}%
                </text>
              </g>
            );
          })}

          {/* 85% red threshold line */}
          <line
            x1={ML}
            y1={y85.toFixed(1)}
            x2={ML + PW}
            y2={y85.toFixed(1)}
            stroke="#dc2626"
            strokeWidth={1.2}
            strokeDasharray="5,3"
            opacity={0.9}
          />
          <text
            x={ML + PW - 3}
            y={(y85 - 3).toFixed(1)}
            textAnchor="end"
            fontSize="9"
            fill="#f87171"
            fontWeight="600"
          >
            85%
          </text>

          {/* X-axis elapsed ticks */}
          {[0, 1, 2, 3, 4].map((step) => {
            const frac = step / 4;
            const tx = ML + frac * PW;
            const tv = frac * elapsedSeconds;
            const anchor = step === 0 ? "start" : step === 4 ? "end" : "middle";
            return (
              <g key={step}>
                <line
                  x1={tx.toFixed(1)}
                  y1={MT + PH}
                  x2={tx.toFixed(1)}
                  y2={MT + PH + 4}
                  stroke="#527482"
                  strokeWidth={0.9}
                />
                <text
                  x={tx.toFixed(1)}
                  y={MT + PH + 16}
                  textAnchor={anchor}
                  fontSize="10"
                  fill="#8fb0b8"
                >
                  {formatElapsed(tv)}
                </text>
              </g>
            );
          })}

          {/* Series polylines */}
          {curves.map((curve) => {
            if (hiddenMap[curve.id] || curve.points.length === 0) return null;
            const ptsStr =
              curve.points.length === 1
                ? `${ML.toFixed(1)},${yOf(curve.points[0][1]).toFixed(1)} ${(ML + PW).toFixed(1)},${yOf(curve.points[0][1]).toFixed(1)}`
                : curve.points
                    .map(([tv, pv]) => `${xOf(tv).toFixed(1)},${yOf(pv).toFixed(1)}`)
                    .join(" ");
            return (
              <polyline
                key={curve.id}
                data-series={curve.id}
                fill="none"
                stroke={curve.color}
                strokeWidth={1.9}
                strokeDasharray={curve.dashed ? "5,3" : undefined}
                points={ptsStr}
              />
            );
          })}

          {/* Hover crosshair */}
          {hover ? (
            <line
              className="dag-ts-crosshair"
              x1={hover.cx.toFixed(1)}
              y1={MT}
              x2={hover.cx.toFixed(1)}
              y2={MT + PH}
              stroke="#cbd5e1"
              strokeWidth={1}
              strokeDasharray="2,2"
            />
          ) : null}

          {/* Interactive hover overlay */}
          <rect
            className="dag-ts-overlay"
            data-testid={`chart-overlay-${chartId}`}
            x={ML}
            y={MT}
            width={PW}
            height={PH}
            fill="transparent"
            onMouseMove={handleMouseMove}
            onMouseLeave={() => setHover(null)}
          />
        </svg>

        {hover && tooltipRows.length > 0 ? (
          <div
            className="dag-ts-tooltip"
            role="status"
            style={{
              left: tooltipOnLeft ? Math.max(4, hover.relX - 244) : hover.relX + 14,
              top: Math.max(4, Math.min(hover.boxHeight - 40, hover.relY - 10)),
            }}
          >
            <div className="dag-ts-tt-hdr">t = {formatElapsed(hover.targetT)}</div>
            {tooltipRows.map((row) => (
              <div key={row.id} className="dag-ts-tt-row">
                <span>
                  <i className="dag-ts-tt-dot" style={{ background: row.color }} />
                  {row.label}
                </span>
                <span>
                  <strong>{row.pct.toFixed(1)}%</strong>
                  {row.raw ? ` (${row.raw})` : ""}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {/* Interactive legend */}
      <div className="dag-ts-legend">
        {curves.map((curve) => {
          const isOff = Boolean(hiddenMap[curve.id]);
          return (
            <button
              key={curve.id}
              type="button"
              className={`dag-ts-leg-btn${isOff ? " off" : ""}`}
              aria-pressed={!isOff}
              onClick={() => toggleSeries(curve.id)}
            >
              <span
                className="dag-ts-leg-swatch"
                style={
                  curve.dashed
                    ? { borderTop: `2px dashed ${curve.color}`, height: 0 }
                    : { background: curve.color }
                }
              />
              <span>
                {curve.label} <strong>{curve.latestPct.toFixed(1)}%</strong> (avg{" "}
                {curve.avgPct.toFixed(1)}%)
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function DagResourcesDashboard() {
  const t = useUiText();
  const [payload, setPayload] = useState<DagResourcesPayload | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string>("");
  const [viewMode, setViewMode] = useState<"server" | "resource">("server");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const inFlightRef = useRef(false);

  const fetchData = useCallback(
    async (runIdOverride?: string, signal?: AbortSignal) => {
      if (inFlightRef.current && !signal) return;
      inFlightRef.current = true;
      setLoading(true);
      try {
        const target = runIdOverride !== undefined ? runIdOverride : selectedRunId;
        const url = target
          ? `/api/monitoring/dag-resources?runId=${encodeURIComponent(target)}`
          : "/api/monitoring/dag-resources";
        const res = await fetch(url, { cache: "no-store", signal });
        const body = await res.json();
        if (!res.ok) {
          throw new Error(body.error || "Failed to load DAG resource telemetry.");
        }
        if (!signal?.aborted) {
          setPayload(body as DagResourcesPayload);
          setError("");
        }
      } catch (err) {
        if (!signal?.aborted) {
          setError(err instanceof Error ? err.message : "Failed to load DAG resource telemetry.");
        }
      } finally {
        inFlightRef.current = false;
        if (!signal?.aborted) setLoading(false);
      }
    },
    [selectedRunId],
  );

  // Initial & runId-switch fetch
  useEffect(() => {
    const controller = new AbortController();
    void fetchData(selectedRunId, controller.signal);
    return () => controller.abort();
  }, [fetchData, selectedRunId]);

  // Adaptive auto-polling: 5s when ACTIVE, 30s otherwise, pauses when hidden or paused
  const isActiveRun = payload?.selectedRun?.liveness === "ACTIVE";
  useEffect(() => {
    if (!autoRefresh) return;
    const intervalMs = isActiveRun ? ACTIVE_POLL_MS : IDLE_POLL_MS;
    const id = window.setInterval(() => {
      if (!document.hidden) {
        void fetchData();
      }
    }, intervalMs);
    const onVisible = () => {
      if (!document.hidden) void fetchData();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [autoRefresh, isActiveRun, fetchData]);

  const selectedRun = payload?.selectedRun ?? null;
  const util = payload?.utilization ?? null;
  const livenessKind = selectedRun ? livenessStatusKind(selectedRun) : "ended";

  return (
    <section className="dag-resources" aria-label={t("DAG resource monitor")}>
      {/* Top control bar */}
      <header className="dag-top-bar">
        <div className="dag-top-left">
          <div className="dag-run-selector-row">
            {payload?.isPinned ? (
              <span className="dag-pin-badge" title={t("Auto-pinned to latest run")}>
                <Pin size={12} />
                {t("Pinned latest")}
              </span>
            ) : payload?.pinnedRunId ? (
              <button
                type="button"
                className="dag-pin-jump-btn"
                onClick={() => setSelectedRunId("")}
              >
                <Pin size={12} />
                {t("Pin latest")}
              </button>
            ) : null}

            <label className="dag-run-select-label">
              <span className="dag-sr-label">{t("Run")}</span>
              <select
                aria-label={t("Select DAG run")}
                value={selectedRunId || payload?.selectedRunId || ""}
                onChange={(e) => {
                  const next = e.target.value;
                  setSelectedRunId(next === payload?.pinnedRunId ? "" : next);
                }}
                disabled={!payload || payload.runs.length === 0}
              >
                {payload && payload.runs.length > 0 ? (
                  payload.runs.map((run) => (
                    <option key={run.runId} value={run.runId}>
                      {livenessOptionTag(run)} · {run.runId}
                      {formatShortTime(run) ? ` · ${formatShortTime(run)}` : ""}
                    </option>
                  ))
                ) : (
                  <option value="">{t("No DAG runs found")}</option>
                )}
              </select>
            </label>
          </div>

          {selectedRun ? (
            <div className="dag-liveness-row">
              <span
                className={`dag-liveness-badge dag-liveness-${livenessKind}`}
                data-liveness={selectedRun.liveness}
                title={selectedRun.livenessDetail}
              >
                <i className="dag-liveness-dot" />
                {selectedRun.livenessLabel}
              </span>
              {selectedRun.liveness === "ENDED" && selectedRun.finishedAt ? (
                <span className="dag-meta-chip">
                  {t("Finished")}: {selectedRun.finishedAt}
                </span>
              ) : null}
              {selectedRun.startedAt ? (
                <span className="dag-meta-chip">
                  {t("Started")}: {selectedRun.startedAt}
                </span>
              ) : null}
              {selectedRun.error ? (
                <span className="dag-meta-chip dag-meta-err">{selectedRun.error}</span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="dag-top-actions">
          <button
            type="button"
            className="dag-ctrl-btn"
            aria-pressed={autoRefresh}
            onClick={() => setAutoRefresh((v) => !v)}
            title={autoRefresh ? t("Pause auto-refresh") : t("Resume auto-refresh")}
          >
            {autoRefresh ? <Pause size={14} /> : <Play size={14} />}
            <span>
              {autoRefresh
                ? isActiveRun
                  ? t("Auto 5s")
                  : t("Auto 30s")
                : t("Paused")}
            </span>
          </button>
          <button
            type="button"
            className="dag-ctrl-btn"
            onClick={() => void fetchData()}
            disabled={loading}
          >
            <RefreshCw size={14} className={loading ? "dag-spin" : undefined} />
            <span>{t("Refresh")}</span>
          </button>
        </div>
      </header>

      {error ? (
        <p role="alert" className="dag-alert">
          {error}
        </p>
      ) : null}

      {/* Dual-View Toolbar & Summary Metrics */}
      {selectedRun && util && util.hasStream ? (
        <>
          <RunEtaSummaryCard run={selectedRun} eta={util.latestEta} t={t} />

          <div className="dag-ts-toolbar">
            <div className="dag-ts-tabs" role="tablist" aria-label={t("Resource chart views")}>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "server"}
                className={`dag-ts-tab${viewMode === "server" ? " active" : ""}`}
                onClick={() => setViewMode("server")}
              >
                {t("View 1 · Server View")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "resource"}
                className={`dag-ts-tab${viewMode === "resource" ? " active" : ""}`}
                onClick={() => setViewMode("resource")}
              >
                {t("View 2 · Resource View")}
              </button>
            </div>

            <div className="dag-summary-stats">
              <span>
                <strong>{t("Samples")}:</strong> {util.sampleCount}
              </span>
              <span>
                <strong>{t("Elapsed")}:</strong> {formatElapsed(util.elapsedSeconds)}
              </span>
              <span>
                <strong>{t("Hosts")}:</strong> {util.hostCount}
              </span>
              {util.dispatch.ready !== null ? (
                <span>
                  <strong>Ready:</strong> {util.dispatch.ready}
                </span>
              ) : null}
              {util.dispatch.computeRunning !== null ? (
                <span>
                  <strong>Compute Running:</strong> {util.dispatch.computeRunning}
                </span>
              ) : null}
              {util.dispatch.transferRunning !== null ? (
                <span>
                  <strong>Transfer Running:</strong> {util.dispatch.transferRunning}
                </span>
              ) : null}
              {util.dispatch.scanAvgMs !== null ? (
                <span>
                  <strong>Scan Avg:</strong> {util.dispatch.scanAvgMs.toFixed(1)} ms
                </span>
              ) : null}
            </div>
          </div>

          {viewMode === "server" ? (
            <div className="dag-ts-grid" data-view-panel="server">
              {util.serverViews.map((sv, idx) => (
                <article key={sv.host} className="dag-ts-card">
                  <div className="dag-ts-card-hdr">
                    <div className="dag-ts-card-title">
                      <code>{sv.host}</code>
                      {sv.sustainedAllGreen ? (
                        <span className="dag-pill dag-pill-allgreen">
                          ALL-GREEN (Underutilized)
                        </span>
                      ) : null}
                    </div>
                    <div>
                      <span className={`dag-pill dag-pill-${sv.peakLevel}`}>
                        {sv.peakPct !== null
                          ? `Peak: ${sv.peakLabel} ${sv.peakPct.toFixed(1)}%`
                          : "Peak: N/A"}
                      </span>
                    </div>
                  </div>
                  <div className="dag-ts-card-sub">
                    <span>
                      Cold (&lt;50% all dims): <strong>{sv.allGreenPct.toFixed(1)}%</strong> of run
                    </span>
                    {sv.diskHeadroom.length > 0 ? (
                      <>
                        <span className="dag-sub-sep">|</span>
                        {sv.diskHeadroom.map((disk) => (
                          <span
                            key={disk.scope}
                            className={`dag-disk-chip dag-disk-${disk.level}`}
                          >
                            {disk.label}
                          </span>
                        ))}
                      </>
                    ) : null}
                  </div>
                  <TimeSeriesChart
                    chartId={`srv-${idx}`}
                    ariaLabel={`${sv.host} utilization time series`}
                    curves={sv.curves}
                    elapsedSeconds={util.elapsedSeconds}
                    coldBands={sv.coldBands}
                  />
                </article>
              ))}
            </div>
          ) : (
            <div className="dag-ts-grid" data-view-panel="resource">
              {util.resourceViews.map((rv, idx) => (
                <article key={rv.key} className="dag-ts-card">
                  <div className="dag-ts-card-hdr">
                    <div className="dag-ts-card-title">{rv.title}</div>
                  </div>
                  <TimeSeriesChart
                    chartId={`res-${idx}`}
                    ariaLabel={`${rv.title} across hosts`}
                    curves={rv.curves}
                    elapsedSeconds={util.elapsedSeconds}
                  />
                </article>
              ))}
            </div>
          )}
        </>
      ) : null}

      {/* Graceful empty state when run has no util_stream.jsonl */}
      {!loading && selectedRun && util && !util.hasStream ? (
        <div className="dag-empty-box" role="status">
          <h3>{t("No utilization stream available for this run")}</h3>
          <p>
            {t(
              "state/util_stream.jsonl was not found or contains no valid utilization samples for this run. Select another run or wait for the active DAG run to emit samples.",
            )}
          </p>
        </div>
      ) : null}

      {/* Graceful empty state when no runs exist */}
      {!loading && payload && !selectedRun ? (
        <div className="dag-empty-box" role="status">
          <h3>{t("No DAG runs found")}</h3>
          <p>
            {payload.runsDirConfigured
              ? t("No run directories were found in the configured DAG runs directory.")
              : t("The DAG runs directory does not exist yet.")}
          </p>
        </div>
      ) : null}
    </section>
  );
}
