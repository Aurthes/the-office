// A cheap startup check. A missing or failing selected runtime must not
// invoke even a configured executable for the other backend.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const gateway = fileURLToPath(new URL("../../server/codex-office-gateway.js", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-runtime-startup-"));

try {
  const marker = path.join(root, "launches");
  const probe = name => {
    const file = path.join(root, name);
    fs.writeFileSync(file, "#!/bin/sh\nprintf '%s\\n' " + name + " >> '" + marker.replaceAll("'", "'\\''") + "'\nexit 42\n", { mode: 0o700 });
    return file;
  };
  const codex = probe("codex"), agy = probe("antigravity");
  const env = {
    NODE_ENV: "test", PATH: process.env.PATH, HOME: root,
    CODEX_HOME: path.join(root, "private-codex"), CLAW3D_OFFICE_CODEX_HOME: path.join(root, "data", "codex"),
    CLAW3D_OFFICE_DATA_DIR: path.join(root, "data"),
    CLAW3D_GATEWAY_TOKEN: "disposable-office-runtime-test",
    CLAW3D_CODEX_BIN: codex, CLAW3D_OFFICE_AGY_BIN: agy,
  };
  const check = (mode, expected, extra = {}, expectedError) => {
    fs.writeFileSync(marker, "");
    const config = { ...env, ...(mode == null ? {} : { CLAW3D_OFFICE_RUNTIME: mode }), ...extra };
    const result = spawnSync(process.execPath, [gateway], { cwd: root, env: config, encoding: "utf8", timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    const launches = fs.readFileSync(marker, "utf8").trim().split("\n").filter(Boolean);
    assert.deepEqual(launches, expected, result.stderr);
    if (expectedError) assert.match(result.stderr, expectedError);
    console.log(JSON.stringify({ selected: mode ?? "default", launches, failedClosed: true }));
  };

  check(undefined, ["codex"]);
  check("codex", ["codex"]);
  check("codex", [], { CLAW3D_CODEX_BIN: path.join(root, "codex-not-installed") }, /ENOENT/);
  check("antigravity", ["antigravity"], { CLAW3D_OFFICE_CODEX_HOME: "/nonexistent/ignore-this-codex-home" });
  check("antigravity", [], { CLAW3D_OFFICE_AGY_BIN: path.join(root, "agy-not-installed") }, /Antigravity/);
  check("both", [], {}, /Set CLAW3D_OFFICE_RUNTIME to codex or antigravity/);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
