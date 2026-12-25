import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET } from "@/app/api/monitoring/dag-resources/route";
import { clearDagResourcesCaches, getDagResources } from "@/lib/dag-resources/source";

let tmpRoot = "";
let runsDir = "";
let outsideDir = "";
const prevEnv = process.env.CLAW3D_DAG_RUNS_DIR;

function writeRun(
  name: string,
  opts: {
    statusJson?: string | Record<string, unknown>;
    utilLines?: string[];
    launchPid?: { inState: boolean; pid: string };
    mtimeMs?: number;
  },
) {
  const dir = path.join(runsDir, name);
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  if (opts.statusJson !== undefined) {
    const content =
      typeof opts.statusJson === "string" ? opts.statusJson : JSON.stringify(opts.statusJson);
    fs.writeFileSync(path.join(stateDir, "status.json"), content, "utf8");
  }
  if (opts.utilLines !== undefined) {
    fs.writeFileSync(path.join(stateDir, "util_stream.jsonl"), opts.utilLines.join("\n") + "\n", "utf8");
  }
  if (opts.launchPid) {
    const pidPath = opts.launchPid.inState
      ? path.join(stateDir, "launch.pid")
      : path.join(dir, "launch.pid");
    fs.writeFileSync(pidPath, opts.launchPid.pid + "\n", "utf8");
  }
  if (opts.mtimeMs !== undefined) {
    const t = new Date(opts.mtimeMs);
    fs.utimesSync(stateDir, t, t);
    fs.utimesSync(dir, t, t);
  }
}

beforeEach(() => {
  clearDagResourcesCaches();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claw3d-dag-res-"));
  runsDir = path.join(tmpRoot, "dag-runs");
  outsideDir = path.join(tmpRoot, "outside");
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  process.env.CLAW3D_DAG_RUNS_DIR = runsDir;
});

afterEach(() => {
  if (prevEnv === undefined) delete process.env.CLAW3D_DAG_RUNS_DIR;
  else process.env.CLAW3D_DAG_RUNS_DIR = prevEnv;
  clearDagResourcesCaches();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("dag-resources source & API route", () => {
  it("rejects path traversal and symlink escapes with 400", async () => {
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret", "utf8");
    fs.symlinkSync(outsideDir, path.join(runsDir, "symlink-escape"));

    for (const bad of ["../outside", "a/b", ".hidden", "run..bad", "symlink-escape"]) {
      const res = await GET(
        new Request(`http://localhost/api/monitoring/dag-resources?runId=${encodeURIComponent(bad)}`),
      );
      expect(res.status, `runId=${bad}`).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }

    // Valid run whose state/status.json is a symlink escaping outside root is ignored safely
    writeRun("safe-run-with-escaped-file", { statusJson: { state: "succeeded" } });
    fs.unlinkSync(path.join(runsDir, "safe-run-with-escaped-file", "state", "status.json"));
    fs.symlinkSync(
      path.join(outsideDir, "secret.txt"),
      path.join(runsDir, "safe-run-with-escaped-file", "state", "status.json"),
    );
    const payload = getDagResources("safe-run-with-escaped-file");
    expect(payload.selectedRun?.state).toBe("unknown");
    expect(JSON.stringify(payload)).not.toContain("top-secret");
  });

  it("parses huge (>256KB) single-line status.json via bounded head+tail slice without full JSON.parse", () => {
    const padding = "x".repeat(320 * 1024);
    const hugeJson =
      `{"cleanup_state":"confirmed","error":"batch failed","finished_at":"2026-12-24T16:45:05Z","node_summary":{"blob":"${padding}"}` +
      `,"run_id":"huge-run","started_at":"2026-12-24T11:42:24Z","state":"failed"}\n`;
    writeRun("huge-run", { statusJson: hugeJson });

    const payload = getDagResources("huge-run");
    expect(payload.selectedRun).toMatchObject({
      runId: "huge-run",
      state: "failed",
      liveness: "ENDED",
      startedAt: "2026-12-24T11:42:24Z",
      finishedAt: "2026-12-24T16:45:05Z",
      error: "batch failed",
    });
    expect(payload.utilization?.hasStream).toBe(false);
  });

  it("auto-pins ACTIVE run ahead of newer ENDED run and classifies live vs dead launch.pid", async () => {
    const now = Math.floor(Date.now() / 1000);
    const sampleLine = JSON.stringify({
      schema: 1,
      event: "util_sample",
      ts: now - 5,
      elapsed_s: 40,
      dispatch: { ready: 3, compute_running: 6, transfer_running: 1, scan_avg_ms: 1.2 },
      hosts: { S10: { cpu_booked: 32, cpu_actual: 24, cpu_target: 64 } },
    });

    // Newer ENDED run
    writeRun("run-ended-newer", {
      statusJson: { state: "succeeded", finished_at: "2026-12-25T01:00:00Z" },
      mtimeMs: (now + 50) * 1000,
    });
    // ACTIVE run with alive PID (current test process)
    writeRun("run-active-live", {
      statusJson: { state: "running", started_at: "2026-12-25T00:50:00Z" },
      utilLines: [sampleLine],
      launchPid: { inState: true, pid: String(process.pid) },
      mtimeMs: (now - 5) * 1000,
    });
    // STALE run with dead PID in root launch.pid
    writeRun("run-stale-deadpid", {
      statusJson: { state: "running", started_at: "2026-12-25T00:40:00Z" },
      launchPid: { inState: false, pid: "999999" },
      mtimeMs: (now - 10) * 1000,
    });

    const res = await GET(new Request("http://localhost/api/monitoring/dag-resources"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();

    expect(body.pinnedRunId).toBe("run-active-live");
    expect(body.selectedRunId).toBe("run-active-live");
    expect(body.isPinned).toBe(true);
    expect(body.selectedRun.liveness).toBe("ACTIVE");
    expect(body.selectedRun.pidAlive).toBe(true);
    expect(body.utilization.hasStream).toBe(true);
    expect(body.utilization.sampleCount).toBe(1);

    const staleSummary = body.runs.find((r: { runId: string }) => r.runId === "run-stale-deadpid");
    expect(staleSummary.liveness).toBe("STALE");
    expect(staleSummary.pidAlive).toBe(false);

    // Switch to historical run via ?runId=
    const histRes = await GET(
      new Request("http://localhost/api/monitoring/dag-resources?runId=run-ended-newer"),
    );
    expect(histRes.status).toBe(200);
    const histBody = await histRes.json();
    expect(histBody.selectedRunId).toBe("run-ended-newer");
    expect(histBody.isPinned).toBe(false);
    expect(histBody.selectedRun.liveness).toBe("ENDED");
    expect(histBody.utilization.hasStream).toBe(false);

    // Missing run returns 404
    const missingRes = await GET(
      new Request("http://localhost/api/monitoring/dag-resources?runId=does-not-exist"),
    );
    expect(missingRes.status).toBe(404);
  });
});
