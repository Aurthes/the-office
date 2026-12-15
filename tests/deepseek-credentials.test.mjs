import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { readDeepSeekKey } from "../server/deepseek-credentials.js";

const expected = {
  ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
  ANTHROPIC_AUTH_TOKEN: "mock-provider",
  ANTHROPIC_MODEL: "deepseek-flash[1m]",
  ANTHROPIC_DEFAULT_OPUS_MODEL: "deepseek-flash[1m]",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "deepseek-flash[1m]",
  ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek-flash",
  CLAUDE_CODE_SUBAGENT_MODEL: "deepseek-flash",
  CLAUDE_CODE_EFFORT_LEVEL: "max",
  API_TIMEOUT_MS: "3000000",
};

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "office-key-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, "office");
  const dir = path.join(root, "credentials");
  const key = path.join(dir, "deepseek.key");
  const run = (overrides = {}, duplicate = false) => {
    const lines = Object.entries({ ...expected, ...overrides }).map(([k, v]) => "  " + k + "='" + v + "' \\");
    const launcher = ["_claude_deepseek() {", ...lines, '  command claude "$@"', "}", ""].join("\n");
    fs.writeFileSync(
      path.join(home, ".zshrc"),
      'touch "$HOME/executed"\nANTHROPIC_AUTH_TOKEN=other-provider\n' + launcher + (duplicate ? launcher : ""),
    );
    const result = spawnSync(process.execPath, ["scripts/import-deepseek-key.mjs"], {
      env: { HOME: home, PATH: process.env.PATH, CLAW3D_OFFICE_DATA_DIR: root },
      encoding: "utf8",
    });
    assert.doesNotMatch(result.stdout + result.stderr, /mock-provider|another-secret|other-provider/);
    assert.equal(fs.existsSync(path.join(home, "executed")), false);
    return result;
  };
  return { root, dir, key, run };
}

test("imports the exact launcher privately without executing shell code, replacing or echoing a credential", (t) => {
  const { root, dir, key, run } = fixture(t);
  assert.equal(readDeepSeekKey(root), undefined);
  assert.equal(run().status, 0);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(key).mode & 0o777, 0o600);
  const inode = fs.statSync(key).ino;
  assert.equal(run().status, 0);
  assert.equal(fs.statSync(key).ino, inode);
  assert.equal(run({ ANTHROPIC_AUTH_TOKEN: "another-secret" }).status, 1);
  assert.equal(readDeepSeekKey(root), "mock-provider");
  assert.equal(readDeepSeekKey(root, "explicit-override"), "explicit-override");
  assert.deepEqual(fs.readdirSync(dir), ["deepseek.key"]);
});

test("rejects drift in each override, dynamic credentials, extra settings, and duplicate launchers", (t) => {
  const { key, run } = fixture(t);
  for (const name of Object.keys(expected).filter((name) => name !== "ANTHROPIC_AUTH_TOKEN")) {
    const result = run({ [name]: "mismatch" });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(name));
  }
  assert.equal(run({ ANTHROPIC_AUTH_TOKEN: "$(touch $HOME/executed)" }).status, 1);
  assert.equal(run({ EXTRA_SETTING: "on" }).status, 1);
  assert.equal(run({}, true).status, 1);
  assert.equal(fs.existsSync(key), false);
});

test("refuses shared permissions and symlink targets for reads and imports", (t) => {
  const { root, dir, key, run } = fixture(t);
  assert.equal(run().status, 0);
  fs.chmodSync(key, 0o644);
  assert.throws(() => readDeepSeekKey(root), /private file/);
  assert.equal(run().status, 1);
  fs.renameSync(key, key + ".old");
  fs.symlinkSync(key + ".old", key);
  assert.throws(() => readDeepSeekKey(root), { code: "ELOOP" });
  assert.equal(run().status, 1);
  fs.renameSync(dir, dir + ".old");
  fs.symlinkSync(dir + ".old", dir);
  assert.throws(() => readDeepSeekKey(root), /private directory/);
  assert.equal(run().status, 1);
});
