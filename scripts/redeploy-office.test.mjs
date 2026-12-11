import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { prepare, cleanupPolicy } from "./redeploy-office.mjs";
import { verifyReleaseSource } from "./office-release-source.mjs";

const script = fileURLToPath(new URL("./redeploy-office.mjs", import.meta.url));
const domain = `gui/${process.getuid?.()}`;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const mac = { skip: process.platform !== "darwin", timeout: 45_000 };
const launch = (...args) => execFileSync("/bin/launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

test("release provenance preserves Git executable status across private and launchd umasks", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-git-mode-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "remote"), staged = path.join(root, "stage");
  for (const dir of [source, staged]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "gradlew"), "exit 0\n");
  }
  fs.chmodSync(path.join(source, "gradlew"), 0o755);
  fs.chmodSync(path.join(staged, "gradlew"), 0o700);
  assert.doesNotThrow(() => verifyReleaseSource(source, staged));
  fs.chmodSync(path.join(staged, "gradlew"), 0o644);
  assert.throws(() => verifyReleaseSource(source, staged), /differs.*gradlew/);
});

test("installed Office services follow local retention policy even when a deployment plan disables cleanup", () => {
  const local = { repo: "/source", releasesDir: "/releases", keepPreviousRelease: false };
  const services = [{ plist: path.join(os.homedir(), "Library/LaunchAgents/example.claw3d.studio.plist") }];
  for (const releaseCleanup of [false, null, { ...local, keepPreviousRelease: true }]) {
    assert.equal(cleanupPolicy({ services, releaseCleanup }, () => local), local);
  }
  const fixture = { services: [{ plist: "/disposable/studio.plist" }], releaseCleanup: null };
  assert.equal(cleanupPolicy(fixture, () => local), null);
});
function writePlist(file, value) {
  execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", file, "-"], { input: JSON.stringify(value) });
}
async function port() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const number = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return number;
}
async function waitFor(check, timeout = 10_000) {
  const end = Date.now() + timeout;
  do { const value = await check(); if (value) return value; await delay(100); } while (Date.now() < end);
  throw new Error("Fixture timed out");
}
async function version(url) {
  try { return (await (await fetch(url, { signal: AbortSignal.timeout(300) })).json()).version; }
  catch { return null; }
}
async function fixture(t, kinds = ["gateway"]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "office-redeploy-")));
  const labels = [], services = [], oldBytes = [];
  t.after(async () => {
    // Only disposable services created by this test are removed.
    for (const label of labels) { try { launch("bootout", `${domain}/${label}`); } catch {} }
    if (fs.existsSync(path.join(root, "jobs"))) {
      for (const dir of fs.readdirSync(path.join(root, "jobs"))) {
        const file = path.join(root, "jobs", dir, "job.json");
        if (fs.existsSync(file)) { try { launch("bootout", `${domain}/${JSON.parse(fs.readFileSync(file)).label}`); } catch {} }
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const kind of kinds) {
    const number = await port(), label = `test.${path.basename(root)}.claw3d.${kind}`;
    labels.push(label);
    const entry = kind === "gateway" ? "codex-office-gateway.js" : kind === "auth" ? "web-access/index.js" : "index.js";
    const value = release => ({ Label: label,
      ProgramArguments: [process.execPath, path.join(root, release, "server", entry)],
      WorkingDirectory: path.join(root, release), RunAtLoad: true, KeepAlive: false,
      StandardOutPath: path.join(root, `${kind}.log`), StandardErrorPath: path.join(root, `${kind}.err`),
    });
    for (const release of ["old", "new"]) {
      fs.mkdirSync(path.join(root, release, "server", path.dirname(entry)), { recursive: true });
      fs.writeFileSync(path.join(root, release, "server", entry), `
const http = require('node:http');
const fs = require('node:fs');
const server = http.createServer((req, res) => {res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ok:true, version:${JSON.stringify(release)}}));});
server.listen(${number}, '127.0.0.1');
process.on('SIGTERM', () => setTimeout(() => {fs.writeFileSync(${JSON.stringify(path.join(root, `${kind}.${release}.exited`))}, 'exited'); server.close(() => process.exit(0));}, 450));
`);
    }
    const original = path.join(root, `${kind}.plist`), candidate = path.join(root, `${kind}.candidate.plist`);
    writePlist(original, value("old")); writePlist(candidate, value("new"));
    oldBytes.push(fs.readFileSync(original));
    launch("bootstrap", domain, original);
    const health = `http://127.0.0.1:${number}/health`;
    await waitFor(async () => await version(health) === "old");
    services.push({ plist: original, candidate, health });
  }
  const planFile = path.join(root, "plan.json");
  fs.writeFileSync(planFile, JSON.stringify({ services, readyTimeoutMs: 1500, releaseCleanup: null }));
  const start = async () => {
    const child = spawn(process.execPath, [script, "--plan", planFile, "--state-dir", path.join(root, "jobs")], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", bytes => { stdout += bytes; }); child.stderr.on("data", bytes => { stderr += bytes; });
    const code = await new Promise(resolve => child.once("exit", resolve));
    assert.equal(code, 0, stderr);
    const resultFile = stdout.match(/Deployment status: (.+)/)?.[1];
    assert.ok(resultFile, stdout);
    return waitFor(() => { const result = JSON.parse(fs.readFileSync(resultFile)); return result.completedAt && result; }, 20_000);
  };
  return { root, services, start, oldBytes, planFile };
}

test("real LaunchAgents: controller survives caller exit and waits for old process before healthy cutover", mac, async t => {
  const f = await fixture(t), result = await f.start();
  assert.equal(result.phase, "succeeded", JSON.stringify(result));
  assert.equal(result.services[0].phase, "ready");
  assert.ok(fs.existsSync(path.join(f.root, "gateway.old.exited")));
  assert.equal(await version(f.services[0].health), "new");
  assert.ok(!fs.existsSync(`${f.services[0].plist}.redeploy-lock`));
});

test("prepared cleanup retains current-only mode and the shared history root with a custom state directory", mac, async t => {
  const f = await fixture(t), shared = path.join(f.root, "all-deployments");
  const plan = JSON.parse(fs.readFileSync(f.planFile));
  plan.releaseCleanup = { repo: path.join(f.root, "source"), releasesDir: path.join(f.root, "releases"), deploymentsDir: shared, keepPreviousRelease: false };
  fs.writeFileSync(f.planFile, JSON.stringify(plan));
  const job = prepare(f.planFile, path.join(f.root, "jobs"));
  assert.equal(job.cleanup.deploymentsDir, shared);
  assert.equal(job.cleanup.keepPreviousRelease, false);
  assert.equal(await version(f.services[0].health), "old");
});

test("real LaunchAgents: private backend health credential is supplied without appearing in results", mac, async t => {
  const f = await fixture(t, ["studio"]), token = "fixture-private-proxy-credential-".repeat(2);
  const file = f.services[0].candidate;
  const value = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
  value.EnvironmentVariables = { CLAW3D_PROXY_TOKEN: token }; writePlist(file, value);
  const entry = path.join(f.root, "new/server/index.js");
  fs.writeFileSync(entry, fs.readFileSync(entry, "utf8").replace("res.setHeader('content-type'", `if(req.headers['x-office-proxy-token']!==${JSON.stringify(token)}){res.statusCode=401;res.end();return;}res.setHeader('content-type'`));
  const result = await f.start();
  assert.equal(result.phase, "succeeded", JSON.stringify(result));
  assert.ok(!JSON.stringify(result).includes(token));
  const response = await fetch(f.services[0].health, { headers: { "x-office-proxy-token": token } });
  assert.equal((await response.json()).version, "new");
});

async function productionAssets(f, collide = false) {
  for (const release of ["old", "new"]) {
    const root = path.join(f.root, release);
    fs.mkdirSync(path.join(root, ".next/static/chunks"), { recursive: true });
    fs.mkdirSync(path.join(root, "node_modules/next"), { recursive: true });
    fs.writeFileSync(path.join(root, ".next/BUILD_ID"), release);
    fs.writeFileSync(path.join(root, "node_modules/next/package.json"), '{"name":"next"}');
    fs.writeFileSync(path.join(root, ".next/static/chunks", collide ? "same.js" : `${release}.js`), release);
  }
  for (const file of [f.services[0].plist, f.services[0].candidate]) {
    const value = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
    value.EnvironmentVariables = { NODE_ENV: "production" }; writePlist(file, value);
  }
}

test("public Studio rejects absent or mismatched build modes before stopping the old service", mac, async t => {
  const f = await fixture(t, ["studio"]);
  await productionAssets(f);
  const candidate = f.services[0].candidate;
  const value = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", candidate], { encoding: "utf8" }));
  Object.assign(value.EnvironmentVariables, { NEXT_PUBLIC_CLAW3D_SESSION_VIEW: "1", NEXT_PUBLIC_CLAW3D_WEB_ACCESS: "1" });
  writePlist(candidate, value);
  const manifest = path.join(f.root, "new/.next/required-server-files.json");
  assert.throws(() => prepare(f.planFile, path.join(f.root, "jobs")), /Candidate browser modes/);
  for (const flags of [
    { NEXT_PUBLIC_CLAW3D_SESSION_VIEW: "0", NEXT_PUBLIC_CLAW3D_WEB_ACCESS: "1" },
    { NEXT_PUBLIC_CLAW3D_SESSION_VIEW: "1", NEXT_PUBLIC_CLAW3D_WEB_ACCESS: "0" },
  ]) {
    fs.writeFileSync(manifest, JSON.stringify({ config: { env: flags } }));
    assert.throws(() => prepare(f.planFile, path.join(f.root, "jobs")), /Candidate browser modes/);
  }
  assert.equal(await version(f.services[0].health), "old");
  fs.writeFileSync(manifest, JSON.stringify({ config: { env: {
    NEXT_PUBLIC_CLAW3D_SESSION_VIEW: "1", NEXT_PUBLIC_CLAW3D_WEB_ACCESS: "1",
  } } }));
  const result = await f.start();
  assert.equal(result.phase, "succeeded", JSON.stringify(result));
  assert.equal(await version(f.services[0].health), "new");
});

test("public Studio defaults an omitted view flag to spaceship and accepts explicit legacy mode", mac, async t => {
  const f = await fixture(t, ["studio"]);
  await productionAssets(f);
  const candidate = f.services[0].candidate;
  const value = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", candidate], { encoding: "utf8" }));
  value.EnvironmentVariables.NEXT_PUBLIC_CLAW3D_WEB_ACCESS = "1";
  writePlist(candidate, value);
  const manifest = path.join(f.root, "new/.next/required-server-files.json");
  const compiled = mode => fs.writeFileSync(manifest, JSON.stringify({ config: { env: {
    NEXT_PUBLIC_CLAW3D_SESSION_VIEW: mode, NEXT_PUBLIC_CLAW3D_WEB_ACCESS: "1",
  } } }));
  compiled("0");
  assert.throws(() => prepare(f.planFile, path.join(f.root, "jobs")), /Candidate browser modes/);
  compiled("1");
  assert.doesNotThrow(() => prepare(f.planFile, path.join(f.root, "jobs")));
  value.EnvironmentVariables.NEXT_PUBLIC_CLAW3D_SESSION_VIEW = "0";
  writePlist(candidate, value);
  assert.throws(() => prepare(f.planFile, path.join(f.root, "jobs")), /Candidate browser modes/);
  compiled("0");
  assert.doesNotThrow(() => prepare(f.planFile, path.join(f.root, "jobs")));
  assert.equal(await version(f.services[0].health), "old");
});

test("production Studio preserves old deferred assets before starting the replacement", mac, async t => {
  const f = await fixture(t, ["studio"]); await productionAssets(f);
  const entry = path.join(f.root, "new/server/index.js");
  fs.writeFileSync(entry, fs.readFileSync(entry, "utf8").replace("const server =", "if (fs.readFileSync('../.next/static/chunks/old.js', 'utf8') !== 'old') process.exit(42);\nconst server ="));
  // The fixture runs from its release root, just like the real Office.
  fs.writeFileSync(entry, fs.readFileSync(entry, "utf8").replace("'../.next/static/", "'.next/static/"));
  const result = await f.start();
  assert.equal(result.phase, "succeeded", JSON.stringify(result));
  assert.deepEqual(result.services[0].clientAssets, { files: 1, bytes: 3 });
  assert.equal(fs.readFileSync(path.join(f.root, "new/.next/static/chunks/new.js"), "utf8"), "new");
  assert.equal(await version(f.services[0].health), "new");
});

test("production static asset conflicts reject preflight without stopping the running Studio", mac, async t => {
  const f = await fixture(t, ["studio"]); await productionAssets(f, true);
  const result = await f.start();
  assert.equal(result.phase, "rejected", JSON.stringify(result));
  assert.match(result.error, /different contents/);
  assert.equal(await version(f.services[0].health), "old");
  assert.ok(!fs.existsSync(path.join(f.root, "studio.old.exited")));
});

test("real LaunchAgents: new process exits on startup; old configuration and health are restored", mac, async t => {
  const f = await fixture(t);
  const plan = JSON.parse(fs.readFileSync(f.planFile));
  plan.releaseCleanup = { repo: path.join(f.root, "missing-repo"), releasesDir: path.join(f.root, "releases") };
  fs.writeFileSync(f.planFile, JSON.stringify(plan));
  fs.writeFileSync(path.join(f.root, "new/server/codex-office-gateway.js"), "process.exit(42);\n");
  const result = await f.start();
  assert.equal(result.phase, "rolled_back", JSON.stringify(result));
  assert.equal(result.services[0].phase, "restored");
  assert.equal(result.cleanup, undefined);
  assert.deepEqual(fs.readFileSync(f.services[0].plist), f.oldBytes[0]);
  assert.equal(await version(f.services[0].health), "old");
});

test("real LaunchAgents: later service fails health; both services roll back", mac, async t => {
  const f = await fixture(t, ["gateway", "studio"]);
  const entry = path.join(f.root, "new/server/index.js");
  fs.writeFileSync(entry, fs.readFileSync(entry, "utf8").replace("res.end(JSON.stringify", "res.statusCode=503; res.end(JSON.stringify"));
  const result = await f.start();
  assert.equal(result.phase, "rolled_back", JSON.stringify(result));
  assert.deepEqual(result.services.map(row => row.phase), ["restored", "restored"]);
  for (let i = 0; i < f.services.length; i++) {
    assert.equal(await version(f.services[i].health), "old");
    assert.deepEqual(fs.readFileSync(f.services[i].plist), f.oldBytes[i]);
  }
});

test("real LaunchAgents: preparation failure leaves running service untouched", mac, async t => {
  const f = await fixture(t);
  const value = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", f.services[0].plist], { encoding: "utf8" }));
  const before = launch("print", `${domain}/${value.Label}`);
  fs.rmSync(path.join(f.root, "new/server/codex-office-gateway.js"));
  assert.throws(() => prepare(f.planFile, path.join(f.root, "jobs")), /ENOENT/);
  assert.equal(await version(f.services[0].health), "old");
  const pid = before.match(/^\s+pid = (\d+)$/m)[1];
  assert.doesNotThrow(() => process.kill(Number(pid), 0));
  assert.ok(!fs.existsSync(path.join(f.root, "gateway.old.exited")));
});

test("real LaunchAgents: failed rollback of one service cannot skip recovery of another", mac, async t => {
  const f = await fixture(t, ["gateway", "studio"]);
  const oldStudio = path.join(f.root, "old/server/index.js");
  fs.writeFileSync(path.join(f.root, "new/server/index.js"), `require('node:fs').appendFileSync(${JSON.stringify(oldStudio)}, '\\n// external source change'); process.exit(42);`);
  const result = await f.start();
  assert.equal(result.phase, "recovery_failed", JSON.stringify(result));
  assert.deepEqual(result.services.map(row => row.phase), ["restored", "recovery_failed"]);
  assert.match(result.recoveryErrors[0], /Prepared source changed/);
  assert.equal(await version(f.services[0].health), "old");
  assert.deepEqual(fs.readFileSync(f.services[0].plist), f.oldBytes[0]);
});

test("preflight rejects native/unrelated service labels", mac, async t => {
  const f = await fixture(t);
  writePlist(f.services[0].candidate, { Label: "com.openai.Codex" });
  assert.throws(() => prepare(f.planFile, path.join(f.root, "jobs")), /Only Office/);
  assert.equal(await version(f.services[0].health), "old");
});

test("real LaunchAgents: external configuration change during startup is reported and preserved", mac, async t => {
  const f = await fixture(t), entry = path.join(f.root, "new/server/codex-office-gateway.js");
  fs.appendFileSync(entry, `\nfs.appendFileSync(${JSON.stringify(f.services[0].plist)}, '\\n');\n`);
  const result = await f.start();
  assert.equal(result.phase, "recovery_failed", JSON.stringify(result));
  assert.match(result.error, /Configuration changed during startup/);
  assert.match(result.recoveryErrors[0], /Configuration changed externally/);
  assert.equal(await version(f.services[0].health), "new");
  assert.notDeepEqual(fs.readFileSync(f.services[0].plist), f.oldBytes[0]);
});

test("prepared source changes and simultaneous deployments are rejected without stopping Office", mac, async t => {
  const f = await fixture(t), job = prepare(f.planFile, path.join(f.root, "jobs"));
  fs.appendFileSync(path.join(f.root, "new/server/codex-office-gateway.js"), "\n// changed after preparation\n");
  const { deploy } = await import("./redeploy-office.mjs");
  const result = await deploy(job);
  assert.equal(result.phase, "rejected"); assert.match(result.error, /Prepared source changed/);
  const lock = `${f.services[0].plist}.redeploy-lock`;
  fs.writeFileSync(lock, "another deployment owns this lock");
  const locked = await deploy(prepare(f.planFile, path.join(f.root, "jobs")));
  assert.equal(locked.phase, "rejected"); assert.match(locked.error, /Another deployment/);
  assert.equal(fs.readFileSync(lock, "utf8"), "another deployment owns this lock");
  assert.equal(await version(f.services[0].health), "old");
  assert.ok(!fs.existsSync(path.join(f.root, "gateway.old.exited")));
});

test("accepted deployment runs cleanup automatically; cleanup failure does not undo healthy cutover", mac, async t => {
  const f = await fixture(t);
  const plan = JSON.parse(fs.readFileSync(f.planFile));
  plan.releaseCleanup = { repo: path.join(f.root, "missing-repo"), releasesDir: path.join(f.root, "releases") };
  fs.writeFileSync(f.planFile, JSON.stringify(plan));
  const result = await f.start();
  assert.equal(result.phase, "succeeded");
  assert.equal(result.cleanup.status, "failed");
  assert.equal(await version(f.services[0].health), "new");
  assert.ok(fs.existsSync(path.join(f.root, "old")));
});

test("real accepted cutover automatically removes a previously deployed obsolete build and preserves both live generations", mac, async t => {
  const f = await fixture(t), repo = path.join(f.root, "source"), releasesDir = path.join(f.root, "releases");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "package.json"), '{"name":"retention-fixture"}');
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-b", "main"); git("add", "package.json");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "fixture");
  const obsolete = path.join(releasesDir, "obsolete");
  fs.mkdirSync(path.join(obsolete, ".next"), { recursive: true });
  fs.mkdirSync(path.join(obsolete, "server"));
  fs.writeFileSync(path.join(obsolete, "package.json"), '{"name":"retention-fixture"}');
  fs.writeFileSync(path.join(obsolete, ".next/BUILD_ID"), "fixture");
  fs.writeFileSync(path.join(obsolete, "server/index.js"), "fixture");
  const oldPlist = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", f.services[0].plist], { encoding: "utf8" }));
  const previous = path.join(f.root, "jobs/deploy-earlier");
  fs.mkdirSync(previous, { recursive: true });
  fs.writeFileSync(path.join(previous, "job.json"), JSON.stringify({ services: [{
    label: oldPlist.Label, plist: f.services[0].plist,
    fingerprint: [[oldPlist.ProgramArguments[1], "fixture"]],
    old: { fingerprint: [[path.join(obsolete, "server/index.js"), "fixture"]] },
    afterHash: crypto.createHash("sha256").update(f.oldBytes[0]).digest("hex"),
  }] }));
  fs.writeFileSync(path.join(previous, "result.json"), JSON.stringify({ phase: "succeeded", completedAt: "2020-01-01T00:00:00Z" }));
  const plan = JSON.parse(fs.readFileSync(f.planFile));
  plan.releaseCleanup = { repo, ref: "main", releasesDir };
  fs.writeFileSync(f.planFile, JSON.stringify(plan));
  const result = await f.start();
  assert.equal(result.phase, "succeeded", JSON.stringify(result));
  assert.equal(result.cleanup.status, "succeeded", JSON.stringify(result));
  assert.equal(result.cleanup.entries.find(row => row.path === obsolete)?.action, "removed");
  assert.ok(!fs.existsSync(obsolete));
  for (const name of ["old", "new"]) assert.ok(fs.existsSync(path.join(f.root, name)));
  assert.equal(await version(f.services[0].health), "new");
});

// Authentication is the same independent controller with its fixed entry point.
test("prepares the existing Auth service without requiring or changing Studio", mac, async t => {
  const f = await fixture(t, ["auth"]);
  const planFile = path.join(f.root, "auth-plan.json");
  fs.writeFileSync(planFile, JSON.stringify({ services: f.services }));
  const job = prepare(planFile, path.join(f.root, "jobs"));
  assert.equal(job.services[0].kind, "auth");
  assert.equal(job.services.length, 1);
  const result = await f.start();
  assert.equal(result.phase, "succeeded", JSON.stringify(result));
  assert.equal(await version(f.services[0].health), "new");
});

test("native upgrade snapshots are consistent only after process exit and protect full immutable runtime contents", mac, async () => {
  const {snapshotNativeState,verifyNativeRuntime}=await import('./redeploy-office.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'native-upgrade-snapshot-'));
  try{
    const home=path.join(root,'home'),runtime=path.join(root,'runtime');fs.mkdirSync(home);fs.mkdirSync(runtime);
    fs.writeFileSync(path.join(home,'state_5.sqlite'),'fixture-db');fs.writeFileSync(path.join(home,'state_5.sqlite-wal'),'fixture-wal');fs.writeFileSync(path.join(home,'auth.json'),'private-not-copied');
    fs.writeFileSync(path.join(runtime,'binary'),'immutable');const files={'binary':crypto.createHash('sha256').update('immutable').digest('hex')};
    verifyNativeRuntime({runtimePrefix:runtime,files});fs.writeFileSync(path.join(runtime,'unexpected'),'extra');assert.throws(()=>verifyNativeRuntime({runtimePrefix:runtime,files}),/unverified/);fs.unlinkSync(path.join(runtime,'unexpected'));fs.writeFileSync(path.join(runtime,'binary'),'changed');assert.throws(()=>verifyNativeRuntime({runtimePrefix:runtime,files}),/changed/);
    const busy={home,nativePid:process.pid,snapshotDirectory:path.join(root,'busy'),jobId:'fixture'};assert.throws(()=>snapshotNativeState(busy),/has not exited/);assert.equal(busy.stopUncertain,true);assert.equal(fs.existsSync(busy.snapshotDirectory),false);
    const safe={home,nativePid:999999,snapshotDirectory:path.join(root,'snapshot'),jobId:'fixture'};snapshotNativeState(safe);
    assert.equal(fs.readFileSync(path.join(safe.snapshotDirectory,'state_5.sqlite-wal'),'utf8'),'fixture-wal');assert.equal(fs.existsSync(path.join(safe.snapshotDirectory,'auth.json')),false);assert.equal(JSON.parse(fs.readFileSync(path.join(safe.snapshotDirectory,'snapshot.json'))).automaticDowngrade,false);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test("normal Gateway releases preserve the selected backend unless the candidate explicitly changes it", mac, async t => {
  const f = await fixture(t), { plist: original, candidate } = f.services[0];
  const readPlist = file => JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
  const readPreparedEnv = () => {
    const job = prepare(f.planFile, path.join(f.root, "jobs"));
    return readPlist(path.join(job.directory, "0.after.plist")).EnvironmentVariables;
  };
  const installed = { CLAW3D_OFFICE_RUNTIME: "antigravity", CLAW3D_OFFICE_AGY_BIN: "/fixture/agy", CLAW3D_CODEX_BIN: "/fixture/codex" };
  writePlist(original, { ...readPlist(original), EnvironmentVariables: installed });
  assert.deepEqual(readPreparedEnv(), installed);
  const requested = { CLAW3D_OFFICE_RUNTIME: "codex", CLAW3D_CODEX_BIN: "/fixture/other-codex" };
  writePlist(candidate, { ...readPlist(candidate), EnvironmentVariables: requested });
  assert.deepEqual(readPreparedEnv(), { ...installed, ...requested });
});

test("failed native startup never automatically opens possibly migrated data with the old binary", mac, async t => {
  const f=await fixture(t);const dir=path.join(f.root,'native-home'),runtime=path.join(f.root,'runtime');fs.mkdirSync(dir);fs.mkdirSync(runtime);fs.writeFileSync(path.join(dir,'state_5.sqlite'),'original');fs.writeFileSync(path.join(runtime,'binary'),'fixture');
  fs.writeFileSync(path.join(f.root,'new/server/codex-office-gateway.js'),`require('node:fs').writeFileSync(${JSON.stringify(path.join(dir,'state_5.sqlite'))},'migrated'); process.exit(1);`);
  const job=prepare(f.planFile,path.join(f.root,'jobs'));job.services[0].nativeUpgrade={home:dir,nativePid:999999,runtimePrefix:runtime,files:{binary:crypto.createHash('sha256').update('fixture').digest('hex')},snapshotDirectory:path.join(f.root,'snapshot'),jobId:'fixture'};fs.writeFileSync(path.join(job.directory,'job.json'),JSON.stringify(job));
  launch('bootstrap',domain,path.join(job.directory,'controller.plist'));
  const result=await waitFor(()=>{const r=JSON.parse(fs.readFileSync(path.join(job.directory,'result.json')));return r.completedAt&&r;},20000);
  assert.equal(result.phase,'recovery_failed');assert.ok(result.recoveryErrors.some(x=>x.includes('may have migrated')));assert.equal(fs.readFileSync(path.join(dir,'state_5.sqlite'),'utf8'),'migrated');assert.equal(fs.readFileSync(path.join(f.root,'snapshot/state_5.sqlite'),'utf8'),'original');assert.equal(fs.readFileSync(f.services[0].plist,'utf8'),f.oldBytes[0].toString());
  let registered=true;try{launch('print',`${domain}/${JSON.parse(execFileSync('/usr/bin/plutil',['-convert','json','-o','-',f.services[0].plist])).Label}`);}catch{registered=false;}assert.equal(registered,false);
});

test("controller admits a full fresh main tree, rejects picked or mislabeled trees, and retains rollback", mac, async t => {
  const { deploy } = await import("./redeploy-office.mjs");
  const { withMainSource } = await import("./office-release-source.mjs");
  const f = await fixture(t), candidate = path.join(f.root, "new");
  const repo = path.join(f.root, "origin");
  fs.cpSync(candidate, repo, { recursive: true });
  const git = (...args) => execFileSync("/usr/bin/git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const commit = message => {
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-qb", "main");
  const older = commit("older baseline");
  const helper = "server/full-gateway.js", picked = "server/picked.js";
  fs.writeFileSync(path.join(repo, helper), "module.exports = 'full main';\n");
  fs.writeFileSync(path.join(repo, picked), "module.exports = 'T735 change';\n");
  const current = commit("full main with adjacent changes");
  const { services } = JSON.parse(fs.readFileSync(f.planFile));
  const readMain = use => withMainSource(use, new URL(`file://${repo}`).href);
  const preparePinned = sourceSha => {
    fs.writeFileSync(f.planFile, JSON.stringify({ services, sourceSha, releaseCleanup: null }));
    return prepare(f.planFile, path.join(f.root, "jobs"));
  };
  const attempt = async sha => {
    const job = preparePinned(sha);
    const result = await deploy(job, { readMain });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(job.directory, "result.json"))), result);
    return result;
  };
  const reject = async (sha, error) => {
    const result = await attempt(sha);
    assert.equal(result.phase, "rejected");
    assert.match(result.error, error);
    assert.equal(result.sourceSha, undefined);
    assert.deepEqual(result.services, []);
    assert.deepEqual(fs.readFileSync(services[0].plist), f.oldBytes[0]);
    assert.equal(await version(services[0].health), "old");
    assert.ok(!fs.existsSync(path.join(f.root, "gateway.old.exited")));
  };
  // The installed path must require a pin even if a plan omits it.
  const unpinned = preparePinned(undefined);
  unpinned.services[0].plist = path.join(os.homedir(), "Library/LaunchAgents", `${unpinned.services[0].label}.plist`);
  const blocked = await deploy(unpinned, { readMain: () => assert.fail("no fetch without a pin") });
  assert.equal(blocked.phase, "rejected");
  assert.match(blocked.error, /pinned sourceSha is required/);

  await reject(older, /not current GitHub main/);
  fs.copyFileSync(path.join(repo, picked), path.join(candidate, picked));
  await reject(current, /differs.*full-gateway/);
  fs.copyFileSync(path.join(repo, helper), path.join(candidate, helper));
  fs.writeFileSync(path.join(candidate, helper), "modified but unclaimed\n");
  await reject(current, /differs.*full-gateway/);
  fs.copyFileSync(path.join(repo, helper), path.join(candidate, helper));
  fs.writeFileSync(path.join(candidate, "server/extra.js"), "unexpected");
  await reject(current, /differs.*extra/);
  fs.unlinkSync(path.join(candidate, "server/extra.js"));
  const entry = path.join(repo, "server/codex-office-gateway.js");
  const goodEntry = fs.readFileSync(entry);
  fs.writeFileSync(entry, "process.exit(1);\n");
  const broken = commit("full main whose runtime fails");
  fs.copyFileSync(entry, path.join(candidate, "server/codex-office-gateway.js"));
  const rolledBack = await attempt(broken);
  assert.equal(rolledBack.phase, "rolled_back");
  assert.equal(rolledBack.sourceSha, broken);
  assert.equal(rolledBack.services[0].phase, "restored");
  assert.deepEqual(fs.readFileSync(services[0].plist), f.oldBytes[0]);
  assert.equal(await version(services[0].health), "old");

  fs.writeFileSync(entry, goodEntry);
  const final = commit("restore healthy startup");
  fs.copyFileSync(entry, path.join(candidate, "server/codex-office-gateway.js"));
  fs.mkdirSync(path.join(candidate, "node_modules"));
  const result = await attempt(final);
  assert.equal(result.phase, "succeeded", JSON.stringify(result));
  assert.equal(result.sourceSha, final);
  assert.equal(await version(services[0].health), "new");
});
