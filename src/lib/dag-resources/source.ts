import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyRunLiveness,
  DEFAULT_MAX_SVG_POINTS,
  isValidRunId,
  parseIsoEpoch,
  parseStatusFromSlices,
  parseStatusJson,
  parseUtilStreamLines,
  type ParsedStatusMeta,
  type ParsedUtilStream,
  UTIL_STREAM_FILENAME,
} from "./parser";
import type { DagResourcesPayload, DagRunSummary } from "./types";

const LARGE_STATUS_THRESHOLD_BYTES = 256 * 1024;
const SLICE_READ_BYTES = 16 * 1024;
const DEFAULT_MAX_SCANNED_RUNS = 80;
const MAX_CACHE_ENTRIES = 500;
const MAX_STREAM_CACHE_ENTRIES = 32;

const statusCache = new Map<string, ParsedStatusMeta>();
const streamCache = new Map<string, ParsedUtilStream>();

export function clearDagResourcesCaches(): void {
  statusCache.clear();
  streamCache.clear();
}

export class InvalidRunIdError extends Error {
  constructor(message = "Invalid runId") {
    super(message);
    this.name = "InvalidRunIdError";
  }
}

export class RunNotFoundError extends Error {
  constructor(message = "Run not found") {
    super(message);
    this.name = "RunNotFoundError";
  }
}

export function resolveDagRunsDir(override?: string): string {
  if (override) return override;
  const envDir = process.env.CLAW3D_DAG_RUNS_DIR?.trim();
  if (envDir) return envDir;
  return path.join(os.homedir(), ".local", "share", "dag-runs");
}

function isWithinRoot(rootReal: string, candidateReal: string): boolean {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  return candidateReal.startsWith(prefix);
}

function safeRealpathInside(rootReal: string, targetPath: string): string | null {
  try {
    const resolved = fs.realpathSync(targetPath);
    return isWithinRoot(rootReal, resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function setBoundedCache<T>(cache: Map<string, T>, key: string, value: T, maxEntries: number): void {
  if (cache.size >= maxEntries) {
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) cache.delete(firstKey);
  }
  cache.set(key, value);
}

export function readStatusMetaBounded(rootReal: string, statusPath: string): { meta: ParsedStatusMeta; mtimeMs: number } | null {
  const realStatus = safeRealpathInside(rootReal, statusPath);
  if (!realStatus) return null;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realStatus);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  const cacheKey = `${realStatus}|${stat.mtimeMs}|${stat.size}`;
  const cached = statusCache.get(cacheKey);
  if (cached) {
    return { meta: cached, mtimeMs: stat.mtimeMs };
  }

  let meta: ParsedStatusMeta;
  try {
    if (stat.size <= LARGE_STATUS_THRESHOLD_BYTES) {
      const content = fs.readFileSync(realStatus, "utf8");
      meta = parseStatusJson(content);
    } else {
      const fd = fs.openSync(realStatus, "r");
      try {
        const headBuf = Buffer.alloc(Math.min(SLICE_READ_BYTES, stat.size));
        const headRead = fs.readSync(fd, headBuf, 0, headBuf.length, 0);
        const tailLen = Math.min(SLICE_READ_BYTES, stat.size);
        const tailBuf = Buffer.alloc(tailLen);
        const tailRead = fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, stat.size - tailLen));
        meta = parseStatusFromSlices(
          headBuf.subarray(0, headRead).toString("utf8"),
          tailBuf.subarray(0, tailRead).toString("utf8"),
        );
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    return null;
  }

  setBoundedCache(statusCache, cacheKey, meta, MAX_CACHE_ENTRIES);
  return { meta, mtimeMs: stat.mtimeMs };
}

function checkLaunchPid(rootReal: string, runReal: string): { pidAlive: boolean | null; pid: number | null } {
  const candidates = [
    path.join(runReal, "state", "launch.pid"),
    path.join(runReal, "launch.pid"),
  ];
  for (const cand of candidates) {
    const realPidPath = safeRealpathInside(rootReal, cand);
    if (!realPidPath) continue;
    try {
      const stat = fs.statSync(realPidPath);
      if (!stat.isFile()) continue;
      const raw = fs.readFileSync(realPidPath, "utf8").trim();
      const firstLine = raw.split(/\r?\n/, 1)[0]?.trim() ?? "";
      if (!/^\d+$/.test(firstLine)) continue;
      const pid = Number.parseInt(firstLine, 10);
      if (!Number.isFinite(pid) || pid <= 0) return { pidAlive: false, pid };
      try {
        process.kill(pid, 0);
        return { pidAlive: true, pid };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ESRCH") return { pidAlive: false, pid };
        if (code === "EPERM") return { pidAlive: true, pid };
        return { pidAlive: null, pid };
      }
    } catch {
      continue;
    }
  }
  return { pidAlive: null, pid: null };
}

function hasLaunchPidFile(rootReal: string, runReal: string): boolean {
  for (const cand of [path.join(runReal, "state", "launch.pid"), path.join(runReal, "launch.pid")]) {
    const realPath = safeRealpathInside(rootReal, cand);
    if (!realPath) continue;
    try {
      if (fs.statSync(realPath).isFile()) return true;
    } catch {
      continue;
    }
  }
  return false;
}

function readUtilStreamCached(
  rootReal: string,
  streamPath: string,
  maxPoints: number,
): { parsed: ParsedUtilStream; mtimeMs: number } | null {
  const realStream = safeRealpathInside(rootReal, streamPath);
  if (!realStream) return null;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realStream);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  const cacheKey = `${realStream}|${stat.mtimeMs}|${stat.size}|${maxPoints}`;
  const cached = streamCache.get(cacheKey);
  if (cached) {
    return { parsed: cached, mtimeMs: stat.mtimeMs };
  }

  try {
    const content = fs.readFileSync(realStream, "utf8");
    const parsed = parseUtilStreamLines(content.split(/\r?\n/), maxPoints);
    setBoundedCache(streamCache, cacheKey, parsed, MAX_STREAM_CACHE_ENTRIES);
    return { parsed, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

function inspectRunSummary(
  rootReal: string,
  runId: string,
  runReal: string,
  dirMtimeMs: number,
  nowEpoch: number,
  overrideLastSampleTs?: number | null,
): DagRunSummary {
  const statusRes = readStatusMetaBounded(rootReal, path.join(runReal, "state", "status.json"));
  const meta: ParsedStatusMeta = statusRes?.meta ?? {
    runId,
    state: "unknown",
    startedAt: null,
    updatedAt: null,
    finishedAt: null,
    error: null,
  };

  const streamPath = path.join(runReal, "state", UTIL_STREAM_FILENAME);
  const realStream = safeRealpathInside(rootReal, streamPath);
  let hasUtilStream = false;
  let streamMtimeMs: number | null = null;
  if (realStream) {
    try {
      const st = fs.statSync(realStream);
      if (st.isFile()) {
        hasUtilStream = true;
        streamMtimeMs = st.mtimeMs;
      }
    } catch {
      // ignore
    }
  }

  const effectiveMtimeMs = Math.max(dirMtimeMs, statusRes?.mtimeMs ?? 0, streamMtimeMs ?? 0);
  const { pidAlive, pid } = checkLaunchPid(rootReal, runReal);
  const lastSampleTs =
    overrideLastSampleTs !== undefined && overrideLastSampleTs !== null
      ? overrideLastSampleTs
      : streamMtimeMs !== null
        ? streamMtimeMs / 1000
        : null;

  const livenessInfo = classifyRunLiveness({
    state: meta.state,
    updatedAt: meta.updatedAt,
    finishedAt: meta.finishedAt,
    lastSampleTs,
    fallbackMtimeEpoch: effectiveMtimeMs / 1000,
    pidAlive,
    pid,
    nowEpoch,
  });

  return {
    runId,
    state: meta.state,
    liveness: livenessInfo.liveness,
    livenessLabel: livenessInfo.label,
    livenessDetail: livenessInfo.detail,
    ageSeconds: livenessInfo.ageSeconds,
    pidAlive: livenessInfo.pidAlive,
    pid: livenessInfo.pid,
    startedAt: meta.startedAt,
    updatedAt: meta.updatedAt,
    finishedAt: meta.finishedAt,
    error: meta.error,
    hasUtilStream,
    mtimeMs: effectiveMtimeMs,
  };
}

function runSortScore(run: DagRunSummary): number {
  const updated = parseIsoEpoch(run.updatedAt);
  const finished = parseIsoEpoch(run.finishedAt);
  const started = parseIsoEpoch(run.startedAt);
  const bestEpoch = Math.max(
    updated ?? 0,
    finished ?? 0,
    started ?? 0,
    run.mtimeMs / 1000,
  );
  return bestEpoch;
}

function sortRunsForPinning(runs: DagRunSummary[]): DagRunSummary[] {
  return [...runs].sort((a, b) => {
    const aActive = a.liveness === "ACTIVE" ? 1 : 0;
    const bActive = b.liveness === "ACTIVE" ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    const scoreDiff = runSortScore(b) - runSortScore(a);
    if (scoreDiff !== 0) return scoreDiff;
    return b.runId.localeCompare(a.runId);
  });
}

export interface GetDagResourcesOptions {
  runsDir?: string;
  nowEpoch?: number;
  maxRuns?: number;
  maxPoints?: number;
}

export function getDagResources(
  requestedRunId?: string | null,
  options: GetDagResourcesOptions = {},
): DagResourcesPayload {
  const nowEpoch = options.nowEpoch ?? Date.now() / 1000;
  const maxRuns = options.maxRuns ?? DEFAULT_MAX_SCANNED_RUNS;
  const maxPoints = options.maxPoints ?? DEFAULT_MAX_SVG_POINTS;

  if (requestedRunId !== undefined && requestedRunId !== null && requestedRunId !== "") {
    if (!isValidRunId(requestedRunId)) {
      throw new InvalidRunIdError("Invalid runId format");
    }
  }

  const runsDir = resolveDagRunsDir(options.runsDir);
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(runsDir);
    if (!fs.statSync(rootReal).isDirectory()) {
      return {
        sampledAt: Math.round(nowEpoch * 1000),
        runsDirConfigured: false,
        pinnedRunId: null,
        selectedRunId: null,
        isPinned: false,
        runs: [],
        selectedRun: null,
        utilization: null,
      };
    }
  } catch {
    if (requestedRunId) {
      throw new RunNotFoundError("DAG runs directory not found");
    }
    return {
      sampledAt: Math.round(nowEpoch * 1000),
      runsDirConfigured: false,
      pinnedRunId: null,
      selectedRunId: null,
      isPinned: false,
      runs: [],
      selectedRun: null,
      utilization: null,
    };
  }

  // If a specific runId was requested, validate its symlink boundary up front.
  let requestedReal: string | null = null;
  if (requestedRunId) {
    const candidatePath = path.join(rootReal, requestedRunId);
    let lstatExists = false;
    try {
      fs.lstatSync(candidatePath);
      lstatExists = true;
    } catch {
      lstatExists = false;
    }
    if (!lstatExists) {
      throw new RunNotFoundError("Run not found");
    }
    requestedReal = safeRealpathInside(rootReal, candidatePath);
    if (!requestedReal) {
      throw new InvalidRunIdError("Run path escapes allowed directory");
    }
    try {
      if (!fs.statSync(requestedReal).isDirectory()) {
        throw new RunNotFoundError("Run not found");
      }
    } catch (err) {
      if (err instanceof RunNotFoundError) throw err;
      throw new RunNotFoundError("Run not found");
    }
  }

  const entries = fs.readdirSync(rootReal, { withFileTypes: true });
  const candidates: { runId: string; runReal: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!isValidRunId(entry.name)) continue;
    const full = path.join(rootReal, entry.name);
    const runReal = safeRealpathInside(rootReal, full);
    if (!runReal) continue;
    try {
      const st = fs.statSync(runReal);
      if (!st.isDirectory()) continue;
      // Check state dir mtime too so recently updated runs sort first even if top-level dir mtime is older.
      let mtimeMs = st.mtimeMs;
      const stateReal = safeRealpathInside(rootReal, path.join(runReal, "state"));
      if (stateReal) {
        try {
          const stateStat = fs.statSync(stateReal);
          if (stateStat.mtimeMs > mtimeMs) mtimeMs = stateStat.mtimeMs;
        } catch {
          // ignore
        }
      }
      candidates.push({ runId: entry.name, runReal, mtimeMs });
    } catch {
      continue;
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // Take top `maxRuns`, plus any older directory that has a launch.pid file (so ACTIVE runs are never truncated).
  const toInspect: { runId: string; runReal: string; mtimeMs: number }[] = [];
  const includedIds = new Set<string>();
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (i < maxRuns || hasLaunchPidFile(rootReal, c.runReal) || c.runId === requestedRunId) {
      toInspect.push(c);
      includedIds.add(c.runId);
    }
  }

  const summaries: DagRunSummary[] = toInspect.map((c) =>
    inspectRunSummary(rootReal, c.runId, c.runReal, c.mtimeMs, nowEpoch),
  );
  const sortedRuns = sortRunsForPinning(summaries);
  const pinnedRunId = sortedRuns[0]?.runId ?? null;
  const selectedRunId = requestedRunId || pinnedRunId;

  if (!selectedRunId) {
    return {
      sampledAt: Math.round(nowEpoch * 1000),
      runsDirConfigured: true,
      pinnedRunId: null,
      selectedRunId: null,
      isPinned: false,
      runs: sortedRuns,
      selectedRun: null,
      utilization: null,
    };
  }

  const selectedReal = requestedReal ?? safeRealpathInside(rootReal, path.join(rootReal, selectedRunId));
  if (!selectedReal) {
    throw new InvalidRunIdError("Run path escapes allowed directory");
  }

  const streamRes = readUtilStreamCached(
    rootReal,
    path.join(selectedReal, "state", UTIL_STREAM_FILENAME),
    maxPoints,
  );

  // Recompute selected run summary with exact lastSampleTs from util_stream.jsonl when available.
  const selectedCandidate = toInspect.find((c) => c.runId === selectedRunId);
  const selectedDirMtime = selectedCandidate?.mtimeMs ?? fs.statSync(selectedReal).mtimeMs;
  const selectedRun = inspectRunSummary(
    rootReal,
    selectedRunId,
    selectedReal,
    selectedDirMtime,
    nowEpoch,
    streamRes?.parsed.latestTsEpoch ?? undefined,
  );

  // Reflect updated liveness in the runs list and re-sort if needed.
  const updatedRuns = sortRunsForPinning(
    sortedRuns.map((r) => (r.runId === selectedRun.runId ? selectedRun : r)),
  );
  const finalPinnedId = updatedRuns[0]?.runId ?? pinnedRunId;

  const utilization = streamRes
    ? streamRes.parsed.utilization
    : {
        hasStream: false,
        sampleCount: 0,
        elapsedSeconds: 0,
        hostCount: 0,
        hosts: [],
        dispatch: {
          t: null,
          ready: null,
          computeRunning: null,
          transferRunning: null,
          scanAvgMs: null,
        },
        latestEta: null,
        etaSeries: [],
        serverViews: [],
        resourceViews: [],
      };

  return {
    sampledAt: Math.round(nowEpoch * 1000),
    runsDirConfigured: true,
    pinnedRunId: finalPinnedId,
    selectedRunId: selectedRun.runId,
    isPinned: selectedRun.runId === finalPinnedId,
    runs: updatedRuns,
    selectedRun,
    utilization,
  };
}
