export type RunLiveness = "ACTIVE" | "ENDED" | "STALE";

export type UtilLevel = "green" | "yellow" | "red" | "na";

export interface DagRunSummary {
  runId: string;
  state: string;
  liveness: RunLiveness;
  livenessLabel: string;
  livenessDetail: string;
  ageSeconds: number | null;
  pidAlive: boolean | null;
  pid: number | null;
  startedAt: string | null;
  updatedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  hasUtilStream: boolean;
  mtimeMs: number;
}

export type DagCurvePoint = [elapsedSeconds: number, pct: number, raw: string];

export interface DagSeriesCurve {
  id: string;
  key: string;
  label: string;
  color: string;
  dashed: boolean;
  points: DagCurvePoint[];
  latestPct: number;
  avgPct: number;
  peakPct: number;
}

export interface DiskHeadroomItem {
  scope: string;
  freeGb: number | null;
  minFreeGb: number | null;
  totalGb: number | null;
  spacePct: number | null;
  level: UtilLevel;
  label: string;
}

export interface HostUtilizationView {
  host: string;
  peakPct: number | null;
  peakLabel: string;
  peakLevel: UtilLevel;
  allGreenPct: number;
  sustainedAllGreen: boolean;
  coldBands: [number, number][];
  diskHeadroom: DiskHeadroomItem[];
  curves: DagSeriesCurve[];
}

export interface ResourceDimensionView {
  key: string;
  title: string;
  curves: DagSeriesCurve[];
}

export interface DispatchSummary {
  t: number | null;
  ready: number | null;
  computeRunning: number | null;
  transferRunning: number | null;
  scanAvgMs: number | null;
}

export interface DagUtilizationView {
  hasStream: boolean;
  sampleCount: number;
  elapsedSeconds: number;
  hostCount: number;
  hosts: string[];
  dispatch: DispatchSummary;
  serverViews: HostUtilizationView[];
  resourceViews: ResourceDimensionView[];
}

export interface DagResourcesPayload {
  sampledAt: number;
  runsDirConfigured: boolean;
  pinnedRunId: string | null;
  selectedRunId: string | null;
  isPinned: boolean;
  runs: DagRunSummary[];
  selectedRun: DagRunSummary | null;
  utilization: DagUtilizationView | null;
}
