#!/usr/bin/env node
// macOS Office-only cutover. Builds and application data stay outside this tool.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { applyCleanup } from "./cleanup-workspace.mjs";
import { assertSourceSha, verifyReleaseSource, withMainSource } from "./office-release-source.mjs";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const domain = `gui/${process.getuid?.()}`;
const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const defaultState = path.join(os.homedir(), ".local/share/claw3d/deployments");
const retentionPolicy = path.join(os.homedir(), ".local/share/claw3d/maintenance/release-retention.json");

function command(program, args, input) {
  const result = spawnSync(program, args, { input, encoding: "utf8", timeout: 30_000 });
  if (result.error) throw new Error(`${path.basename(program)}: ${result.error.message}`);
  return result;
}
function launch(...args) { return command("/bin/launchctl", args); }
function plist(bytes) {
  const result = command("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], bytes);
  if (result.status !== 0) throw new Error("Invalid service plist");
  return JSON.parse(result.stdout);
}
function writePlist(file, value) {
  const result = command("/usr/bin/plutil", ["-convert", "xml1", "-o", file, "-"], JSON.stringify(value));
  if (result.status !== 0) throw new Error("Could not write controller plist");
  fs.chmodSync(file, 0o600);
}
function atomic(file, bytes, mode = 0o600) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, bytes, { mode });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}
function json(file, value) { atomic(file, JSON.stringify(value, null, 2) + "\n"); }
function state(label) {
  const result = launch("print", `${domain}/${label}`);
  if (result.status !== 0) {
    if (/Could not find service|service not found/i.test(result.stderr)) return null;
    throw new Error(`Cannot inspect ${label}: ${result.stderr.trim()}`);
  }
  return { pid: Number(result.stdout.match(/^\s+pid = (\d+)$/m)?.[1]) || null };
}
function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true; // Still exists; never start a duplicate owner.
    throw error;
  }
}
function describe(bytes, file, validateBuild = false) {
  const value = plist(bytes), kind = value.Label?.match(/^[\w.-]+\.claw3d\.(gateway|studio|auth)$/)?.[1];
  if (!kind) throw new Error("Only Office gateway/studio/auth LaunchAgents are allowed");
  const args = value.ProgramArguments, cwd = value.WorkingDirectory;
  const script = kind === "gateway" ? "server/codex-office-gateway.js" : kind === "auth" ? "server/web-access/index.js" : "server/index.js";
  if (!path.isAbsolute(cwd || "") || !Array.isArray(args) || args.length !== 2 ||
      args[1] !== path.join(cwd, script) || !path.isAbsolute(args[0])) {
    throw new Error(`Unexpected Office entry point: ${file}`);
  }
  fs.accessSync(args[0], fs.constants.X_OK);
  const files = [args[1]];
  if (value.EnvironmentVariables?.NODE_ENV === "production" && kind === "studio") {
    files.push(path.join(cwd, ".next/BUILD_ID"), path.join(cwd, "node_modules/next/package.json"));
    const flags = { NEXT_PUBLIC_CLAW3D_SESSION_VIEW: "1", NEXT_PUBLIC_CLAW3D_WEB_ACCESS: "0" };
    if (validateBuild && Object.keys(flags).some(flag => value.EnvironmentVariables[flag] === "1")) {
      const manifest = path.join(cwd, ".next/required-server-files.json");
      const built = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, "utf8")).config?.env : null;
      if (Object.entries(flags).some(([flag, fallback]) => built?.[flag] !== (value.EnvironmentVariables[flag] || fallback))) {
        throw new Error("Candidate browser modes differ from service configuration; rebuild with npm run build:office (or explicit public flags)");
      }
      files.push(manifest);
    }
  }
  const lockfile = path.join(cwd, "package-lock.json");
  if (fs.existsSync(lockfile)) files.push(lockfile);
  const fingerprint = files.map(name => [name, digest(fs.readFileSync(name))]);
  return { label: value.Label, kind, cwd, production: value.EnvironmentVariables?.NODE_ENV === "production", fingerprint };
}

// Old tabs still request the hashed JS/CSS URLs from the build they loaded.
// Carry only public assets forward; hard links survive removal of old releases.
export function retainClientAssets(previousRelease, nextRelease) {
  const source = path.join(previousRelease, ".next/static"), target = path.join(nextRelease, ".next/static");
  const retained = { files: 0, bytes: 0 };
  if (source === target || !fs.existsSync(source)) return retained;
  const directory = file => {
    fs.mkdirSync(file, { recursive: true });
    if (!fs.lstatSync(file).isDirectory()) throw new Error("Next static assets must be regular directories");
  };
  if (!fs.lstatSync(source).isDirectory()) throw new Error("Next static assets must be regular directories");
  directory(target);
  const copy = (from, to, relative = "") => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const oldFile = path.join(from, entry.name), newFile = path.join(to, entry.name), name = path.join(relative, entry.name);
      if (entry.isDirectory()) { directory(newFile); copy(oldFile, newFile, name); continue; }
      if (!entry.isFile()) throw new Error(`Cannot retain a non-regular static asset: ${name}`);
      if (fs.existsSync(newFile)) {
        if (!fs.lstatSync(newFile).isFile() || digest(fs.readFileSync(oldFile)) !== digest(fs.readFileSync(newFile))) {
          throw new Error(`Static asset path has different contents: ${name}`);
        }
        continue;
      }
      try { fs.linkSync(oldFile, newFile); }
      catch (error) {
        if (error.code !== "EXDEV") throw error;
        fs.copyFileSync(oldFile, newFile, fs.constants.COPYFILE_EXCL);
      }
      retained.files++; retained.bytes += fs.statSync(newFile).size;
    }
  };
  copy(source, target);
  return retained;
}
function unchangedSource(description) {
  for (const [name, hash] of description.fingerprint) {
    if (digest(fs.readFileSync(name)) !== hash) throw new Error(`Prepared source changed: ${name}`);
  }
}
const launchAgents = path.join(os.homedir(), "Library/LaunchAgents");
function installedService(service) {
  // An alternate plist can still target the registered installed label.
  return path.dirname(service.plist) === launchAgents ||
    fs.existsSync(path.join(launchAgents, `${service.label}.plist`));
}

function healthURL(raw) {
  const url = new URL(raw);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) {
    throw new Error("Health checks must use a loopback HTTP URL");
  }
  return url.href;
}
async function healthy(service) {
  try {
    const value = plist(fs.readFileSync(service.plist));
    const token = value.EnvironmentVariables?.CLAW3D_PROXY_TOKEN;
    const response = await fetch(service.health, { redirect: "error", signal: AbortSignal.timeout(600), headers: { ...(token ? { "x-office-proxy-token": token } : {}), ...(service.kind === "auth" ? { "x-forwarded-proto": "https" } : {}) } });
    if (response.status !== 200) return false;
    return service.kind !== "gateway" || (await response.json()).ok === true;
  } catch { return false; }
}
async function ready(service, timeout) {
  const end = Date.now() + timeout;
  do {
    const registered = state(service.label);
    if (registered?.pid && alive(registered.pid) && await healthy(service)) return registered.pid;
    await delay(100);
  } while (Date.now() < end);
  throw new Error(`Health check failed: ${service.label}`);
}
async function stop(service, timeout) {
  const old = state(service.label);
  service.stoppingPids ??= [];
  if (old?.pid) service.stoppingPids.push(old.pid);
  if (old) {
    const result = launch("bootout", `${domain}/${service.label}`);
    // A nonzero bootout may still have removed the job. Confirm state below.
    if (result.status !== 0 && state(service.label)) throw new Error(`Cannot stop ${service.label}`);
  }
  const end = Date.now() + timeout;
  do {
    if (!state(service.label) && !service.stoppingPids.some(alive)) return;
    await delay(100);
  } while (Date.now() < end);
  throw new Error(`Old service has not fully exited: ${service.label}`);
}
async function start(service, timeout) {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = launch("bootstrap", domain, service.plist);
    if (result.status === 0) return ready(service, timeout);
    last = result.stderr.trim();
    // Never claim bootstrap success just because the label exists.
    if (state(service.label)) return ready(service, timeout);
    await delay(200);
  }
  throw new Error(`Cannot start ${service.label}: ${last}`);
}

export function cleanupPolicy(plan, localPolicy = () =>
  fs.existsSync(retentionPolicy) ? JSON.parse(fs.readFileSync(retentionPolicy, "utf8")) : null) {
  const agents = path.join(os.homedir(), "Library/LaunchAgents");
  const installed = plan.services?.some(row => typeof row.plist === "string" && path.dirname(path.resolve(row.plist)) === agents);
  // Installed services follow the owner's policy, including named state dirs.
  // Disposable fixtures can still disable cleanup in their isolated plans.
  if (installed) return localPolicy() ?? plan.releaseCleanup ?? null;
  return Object.hasOwn(plan, "releaseCleanup") ? plan.releaseCleanup : localPolicy();
}

export function stageRelease(release, original, health) {
  release = path.resolve(release);
  original = path.resolve(original);
  health = healthURL(health);
  const originalBytes = fs.readFileSync(original);
  describe(originalBytes, original);
  const next = plist(originalBytes);
  next.ProgramArguments[1] = path.join(release, path.relative(next.WorkingDirectory, next.ProgramArguments[1]));
  next.WorkingDirectory = release;
  fs.mkdirSync(release, { mode: 0o700 }); // Never overwrite an existing release.
  let directory;
  try {
    const sourceSha = withMainSource(({ sha, source }) => {
      fs.cpSync(source, release, { recursive: true, verbatimSymlinks: true });
      verifyReleaseSource(source, release);
      return sha;
    });
    directory = fs.mkdtempSync(path.join(path.dirname(release), "deploy-plan-"));
    const candidate = path.join(directory, "candidate.plist");
    const plan = path.join(directory, "plan.json");
    writePlist(candidate, next);
    json(plan, { sourceSha, services: [{ plist: original, candidate, health }] });
    return { sourceSha, release, plan };
  } catch (error) {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(release, { recursive: true, force: true });
    throw error;
  }
}

export function prepare(planFile, stateDirectory = defaultState) {
  const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  const cleanup = cleanupPolicy(plan);
  if (cleanup && (!path.isAbsolute(cleanup.repo || "") || !path.isAbsolute(cleanup.releasesDir || ""))) {
    throw new Error("Release cleanup requires absolute repo and releasesDir paths");
  }
  if (!Array.isArray(plan.services) || !plan.services.length || plan.services.length > 2) {
    throw new Error("Specify one or two Office services");
  }
  const services = plan.services.map((row, index) => {
    const original = path.resolve(row.plist), candidate = path.resolve(row.candidate);
    if (fs.lstatSync(original).isSymbolicLink()) throw new Error("Service plist must not be a symlink");
    const before = fs.readFileSync(original); let after = fs.readFileSync(candidate);
    const originalValue = plist(before), candidateValue = plist(after);
    // Ordinary application releases must not change the selected Gateway
    // backend or erase its executable setting when a template omits them.
    const priorRuntime = originalValue.EnvironmentVariables || {};
    const nextRuntime = candidateValue.EnvironmentVariables || {};
    const retainedRuntime = originalValue.Label.endsWith(".gateway") ?
      Object.fromEntries(["CLAW3D_OFFICE_RUNTIME", "CLAW3D_CODEX_BIN", "CLAW3D_OFFICE_AGY_BIN"]
        .filter(key => Object.hasOwn(priorRuntime, key) && !Object.hasOwn(nextRuntime, key))
        .map(key => [key, priorRuntime[key]])) : {};
    if (Object.keys(retainedRuntime).length) {
      candidateValue.EnvironmentVariables = { ...retainedRuntime, ...nextRuntime };
      const converted = command("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], JSON.stringify(candidateValue));
      if (converted.status !== 0) throw new Error("Could not preserve the selected backend runtime");
      after = Buffer.from(converted.stdout);
    }
    const old = describe(before, original), next = describe(after, candidate, true);
    if (old.label !== next.label) throw new Error("Candidate service label changed");
    return { ...next, old, plist: original, health: healthURL(row.health), index,
      beforeHash: digest(before), afterHash: digest(after), mode: fs.statSync(original).mode & 0o777,
      before, after };
  });
  if (new Set(services.map(row => row.label)).size !== services.length) throw new Error("Duplicate Office service");
  const timeout = plan.readyTimeoutMs ?? 15_000;
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 120_000) throw new Error("Invalid readiness timeout");
  fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  const directory = fs.mkdtempSync(path.join(stateDirectory, "deploy-"));
  fs.chmodSync(directory, 0o700);
  const label = `local.claw3d.deploy.${path.basename(directory)}`;
  const job = { directory, label, timeout, sourceSha: plan.sourceSha,
    cleanup: cleanup ? { ...cleanup, deploymentsDir: cleanup.deploymentsDir || path.resolve(stateDirectory), releasesOnly: true } : null,
    services: services.map(({ before, after, ...row }) => {
      fs.writeFileSync(path.join(directory, `${row.index}.before.plist`), before, { mode: 0o600 });
      fs.writeFileSync(path.join(directory, `${row.index}.after.plist`), after, { mode: 0o600 });
      return row;
    }) };
  json(path.join(directory, "job.json"), job);
  // The controller is copied out of the worktree and never runs inside Office.
  fs.copyFileSync(fileURLToPath(import.meta.url), path.join(directory, "controller.mjs"));
  fs.copyFileSync(fileURLToPath(new URL("./cleanup-workspace.mjs", import.meta.url)), path.join(directory, "cleanup-workspace.mjs"));
  fs.copyFileSync(fileURLToPath(new URL("./office-release-source.mjs", import.meta.url)), path.join(directory, "office-release-source.mjs"));
  writePlist(path.join(directory, "controller.plist"), {
    Label: label, ProgramArguments: [process.execPath, path.join(directory, "controller.mjs"), "--worker", directory],
    WorkingDirectory: directory, RunAtLoad: true, KeepAlive: false,
    StandardOutPath: path.join(directory, "controller.log"), StandardErrorPath: path.join(directory, "controller.err.log"),
  });
  json(path.join(directory, "result.json"), { phase: "queued", directory, label });
  return job;
}

// Native upgrades deliberately do not promise cross-version database downgrade.
// Only after the old process exits can its root SQLite file groups be copied.
export function verifyNativeRuntime(upgrade) {
  if (!upgrade) return;
  const root = fs.realpathSync(upgrade.runtimePrefix);
  for (const [relative, expected] of Object.entries(upgrade.files)) {
    const file = path.resolve(root, relative);
    if (!file.startsWith(root + path.sep) || !fs.realpathSync(file).startsWith(root + path.sep)) throw new Error("Candidate runtime changed");
    const actual = fs.lstatSync(file).isSymbolicLink() ? "link:" + fs.readlinkSync(file) : digest(fs.readFileSync(file));
    if (actual !== expected) throw new Error("Candidate runtime changed");
  }
  const walk = directory => { for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name), relative = path.relative(root, file);
    if (entry.isDirectory()) walk(file);
    else if (relative !== "office-runtime.json" && !Object.hasOwn(upgrade.files, relative)) throw new Error("Candidate runtime gained an unverified file");
  } };
  walk(root);
}
export function snapshotNativeState(upgrade) {
  if (!upgrade) return;
  if (!Number.isSafeInteger(upgrade.nativePid) || upgrade.nativePid <= 0) { upgrade.stopUncertain = true; throw new Error("Old native process identity is unavailable; refusing snapshot"); }
  if (alive(upgrade.nativePid)) { upgrade.stopUncertain = true; throw new Error("Old native process has not exited; refusing database copy or duplicate startup"); }
  const home = fs.realpathSync(upgrade.home), target = upgrade.snapshotDirectory;
  if (!path.isAbsolute(target) || fs.existsSync(target)) throw new Error("Native snapshot directory is not fresh");
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  let size = 0; const files = [];
  for (const name of fs.readdirSync(home)) {
    if (!/\.(sqlite|db)(-wal|-shm)?$/.test(name)) continue;
    const file = path.join(home, name), info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Unexpected native database entry");
    size += info.size;
    files.push({ name, bytes: info.size });
  }
  const disk = fs.statfsSync(target);
  if (size > disk.bavail * disk.bsize) throw new Error("Insufficient disk space for the native state snapshot");
  for (const { name } of files) {
    fs.copyFileSync(path.join(home, name), path.join(target, name), fs.constants.COPYFILE_EXCL);
    fs.chmodSync(path.join(target, name), 0o600);
  }
  json(path.join(target, "snapshot.json"), { jobId: upgrade.jobId, takenAt: new Date().toISOString(), files, automaticDowngrade: false });
}

function unchangedNativeApplication(service, before, after) {
  const old = plist(before), next = plist(after);
  const binary = next.EnvironmentVariables?.CLAW3D_CODEX_BIN;
  if (service.kind !== "gateway" || !path.isAbsolute(binary || "") ||
      !Object.hasOwn(service.nativeUpgrade.files, path.relative(service.nativeUpgrade.runtimePrefix, binary))) {
    throw new Error("Native upgrade must use the verified Codex runtime");
  }
  const env = { ...next.EnvironmentVariables };
  delete env.CLAW3D_CODEX_BIN;
  const oldEnv = { ...old.EnvironmentVariables };
  delete oldEnv.CLAW3D_CODEX_BIN;
  if (!isDeepStrictEqual({ ...old, EnvironmentVariables: oldEnv }, { ...next, EnvironmentVariables: env })) {
    throw new Error("Native upgrade must not change Office application source or service settings");
  }
}

export async function deploy(job, { readMain = withMainSource } = {}) {
  const result = { phase: "checking", startedAt: new Date().toISOString(), controllerPid: process.pid, services: [] };
  const leases = [], attempted = [];
  const save = () => json(path.join(job.directory, "result.json"), result);
  const bytes = (service, kind) => fs.readFileSync(path.join(job.directory, `${service.index}.${kind}.plist`));
  try {
    const releaseServices = [];
    for (const service of job.services) {
      const before = bytes(service, "before"), after = bytes(service, "after");
      if (digest(before) !== service.beforeHash || digest(after) !== service.afterHash) {
        throw new Error("Prepared service configuration changed");
      }
      if (installedService(service)) {
        if (service.nativeUpgrade) unchangedNativeApplication(service, before, after);
        else releaseServices.push(service);
      } else if (job.sourceSha !== undefined) releaseServices.push(service);
    }
    if (releaseServices.length) assertSourceSha(job.sourceSha);
    for (const service of job.services) {
      const lock = `${service.plist}.redeploy-lock`;
      try { fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, directory: job.directory }), { flag: "wx", mode: 0o600 }); }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        throw new Error(`Another deployment owns ${service.label}; inspect ${lock} before retrying`);
      }
      leases.push(lock);
    }
    // All checks and backups finish while the current Office remains available.
    if (releaseServices.length) {
      readMain(({ sha, source }) => {
        if (sha !== job.sourceSha) throw new Error(`Pinned sourceSha is not current GitHub main (expected ${sha})`);
        const roots = new Set(releaseServices.map(service => plist(bytes(service, "after")).WorkingDirectory));
        for (const root of roots) verifyReleaseSource(source, root);
        result.sourceSha = sha;
      });
    }
    for (const service of job.services) {
      if (digest(fs.readFileSync(service.plist)) !== service.beforeHash) throw new Error("Concurrent service configuration change");
      unchangedSource(service.old); unchangedSource(service); verifyNativeRuntime(service.nativeUpgrade);
      await ready(service, job.timeout);
      if (service.kind === "studio" && service.production && service.old.production) {
        service.clientAssets = retainClientAssets(service.old.cwd, service.cwd);
      }
    }
    for (const service of job.services) {
      if (digest(fs.readFileSync(service.plist)) !== service.beforeHash) throw new Error("Concurrent service configuration change");
      unchangedSource(service);
      const row = { label: service.label, phase: "stopping", cutoverAt: new Date().toISOString(), ...(service.clientAssets ? { clientAssets: service.clientAssets } : {}) };
      result.services.push(row); attempted.push(service); result.phase = "switching"; save();
      await stop(service, 30_000);
      snapshotNativeState(service.nativeUpgrade); verifyNativeRuntime(service.nativeUpgrade);
      atomic(service.plist, bytes(service, "after"), service.mode);
      row.phase = "starting"; save();
      if (service.nativeUpgrade) service.nativeUpgrade.candidateMayHaveWritten = true;
      row.pid = await start(service, job.timeout);
      if (digest(fs.readFileSync(service.plist)) !== service.afterHash) throw new Error("Configuration changed during startup");
      unchangedSource(service);
      row.elapsedMs = Date.now() - Date.parse(row.cutoverAt);
      row.phase = "ready"; save();
    }
    result.phase = "succeeded";
    result.acceptedAt = new Date().toISOString(); save();
    // Cleanup is automatic after acceptance, and cannot trigger service rollback.
    // Keep the service leases until pruning finishes so its receipt stays current.
    if (job.cleanup) {
      try {
        result.cleanup = { status: "succeeded", ...applyCleanup(job.cleanup) };
      } catch (error) {
        result.cleanup = { status: "failed", error: error.message };
      }
    }
  } catch (error) {
    result.error = error.message; result.phase = "rolling_back"; save();
    const errors = [];
    // Each recovery is independent: one failed rollback must not skip the rest.
    for (const service of attempted.toReversed()) {
      const row = result.services.find(row => row.label === service.label);
      try {
        const current = digest(fs.readFileSync(service.plist));
        if (![service.beforeHash, service.afterHash].includes(current)) throw new Error("Configuration changed externally; not overwriting it");
        if (service.nativeUpgrade?.candidateMayHaveWritten || service.nativeUpgrade?.stopUncertain) {
          await stop(service, 30_000);
          atomic(service.plist, bytes(service, "before"), service.mode);
          throw new Error("Native state may have migrated. Gateway remains stopped; private snapshot and both runtimes retained. Manual data-compatible recovery is required before starting the old version.");
        }
        unchangedSource(service.old);
        if (current !== service.beforeHash || !state(service.label)?.pid || !await healthy(service)) {
          await stop(service, 30_000);
          atomic(service.plist, bytes(service, "before"), service.mode);
          if (service.nativeUpgrade) service.nativeUpgrade.candidateMayHaveWritten = true;
      row.pid = await start(service, job.timeout);
        } else row.pid = await ready(service, job.timeout);
        row.phase = "restored"; row.recoveredAt = new Date().toISOString();
        row.elapsedMs = Date.now() - Date.parse(row.cutoverAt);
      } catch (rollback) { row.phase = "recovery_failed"; errors.push(`${service.label}: ${rollback.message}`); }
      save();
    }
    result.phase = errors.length ? "recovery_failed" : attempted.length ? "rolled_back" : "rejected";
    if (errors.length) result.recoveryErrors = errors;
  } finally {
    result.completedAt = new Date().toISOString(); save();
    for (const lease of leases) fs.unlinkSync(lease);
  }
  return result;
}

async function main() {
  if (process.argv.includes("--help")) {
    console.log("node scripts/redeploy-office.mjs --plan /absolute/plan.json [--state-dir /private/directory] [--wait]\n" +
      "node scripts/redeploy-office.mjs --stage /absolute/new-release --plist /absolute/installed.plist --health http://127.0.0.1:PORT/health\n" +
      "Stage source only, then install dependencies/build before deploying. macOS only.");
    return;
  }
  if (process.platform !== "darwin") throw new Error("Office LaunchAgent redeploy requires macOS");
  if (process.argv[2] === "--worker") {
    const directory = path.resolve(process.argv[3]);
    const job = JSON.parse(fs.readFileSync(path.join(directory, "job.json"), "utf8"));
    await deploy(job);
    // Results and locks are flushed first. Removing this one-shot job may end us.
    launch("bootout", `${domain}/${job.label}`);
    return;
  }
  const args = process.argv.slice(2), option = name => args[args.indexOf(name) + 1];
  if (args.includes("--stage")) {
    const values = ["--stage", "--plist", "--health"].map(name => args.includes(name) && option(name));
    if (values.some(value => !value || value.startsWith("--"))) throw new Error("--stage requires --plist and --health");
    console.log(JSON.stringify(stageRelease(...values), null, 2));
    return;
  }
  if (!args.includes("--plan") || !option("--plan")) throw new Error("--plan is required; see --help");
  const job = prepare(path.resolve(option("--plan")), args.includes("--state-dir") ? path.resolve(option("--state-dir")) : defaultState);
  const started = launch("bootstrap", domain, path.join(job.directory, "controller.plist"));
  if (started.status !== 0) {
    const error = `Cannot launch independent controller: ${started.stderr.trim()}`;
    json(path.join(job.directory, "result.json"), { phase: "rejected", error, completedAt: new Date().toISOString() });
    throw new Error(error);
  }
  console.log(`Deployment status: ${path.join(job.directory, "result.json")}`);
  if (args.includes("--wait")) {
    const end = Date.now() + job.services.length * (90_000 + job.timeout * 3);
    while (Date.now() < end) {
      const result = JSON.parse(fs.readFileSync(path.join(job.directory, "result.json"), "utf8"));
      if (result.completedAt) { console.log(JSON.stringify(result, null, 2)); process.exitCode = result.phase === "succeeded" ? 0 : 1; return; }
      await delay(200);
    }
    throw new Error("Wait timed out; independent controller continues. Read result.json before retrying.");
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
