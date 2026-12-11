import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const officeOrigin = "https://github.com/Aurthes/the-office.git";

export function assertSourceSha(sha) {
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error("A pinned sourceSha is required for installed Office releases; use --stage");
  }
}

// Resolve and fetch main in one operation from the canonical remote, never from
// the launching checkout, its cached refs, or a repository inside the candidate.
export function withMainSource(use, remote = officeOrigin) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "office-main-"));
  const git = (...args) => execFileSync("/usr/bin/git", ["-C", scratch, ...args], {
    encoding: "utf8", timeout: 90_000, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  try {
    git("init", "--bare", "--quiet");
    git("fetch", "--quiet", "--depth=1", "--no-tags", remote, "refs/heads/main");
    const sha = git("rev-parse", "--verify", "FETCH_HEAD^{commit}");
    const archive = path.join(scratch, "source.tar");
    const source = path.join(scratch, "source");
    fs.mkdirSync(source);
    git("archive", "--format=tar", "--output", archive, sha);
    execFileSync("/usr/bin/tar", ["-xf", archive, "-C", source], { timeout: 30_000 });
    return use({ sha, source });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// Git tracks the owner execute bit; staging and launchd may have different umasks.
// Compare that bit and the bytes against an independently obtained tree.
// Only the known local build/dependency outputs are outside source admission.
export function verifyReleaseSource(source, release) {
  const generated = new Map([["node_modules", "directory"], [".next", "directory"], ["next-env.d.ts", "file"]]);
  const mismatch = relative => { throw new Error(`Candidate differs from GitHub main source: ${relative || "."}`); };
  const walk = relative => {
    const expected = path.join(source, relative), actual = path.join(release, relative);
    const a = fs.lstatSync(actual, { throwIfNoEntry: false });
    const e = fs.lstatSync(expected, { throwIfNoEntry: false });
    if (!a) mismatch(relative);
    if (!e) {
      const type = generated.get(relative);
      if ((type === "directory" && a.isDirectory()) || (type === "file" && a.isFile())) return;
      mismatch(relative);
    }
    if (e.isDirectory() && a.isDirectory()) {
      for (const name of new Set([...fs.readdirSync(expected), ...fs.readdirSync(actual)])) {
        walk(path.join(relative, name));
      }
    } else if (e.isSymbolicLink() && a.isSymbolicLink()) {
      if (fs.readlinkSync(expected) !== fs.readlinkSync(actual)) mismatch(relative);
    } else if (!e.isFile() || !a.isFile() || (e.mode & 0o100) !== (a.mode & 0o100) ||
      e.size !== a.size || !fs.readFileSync(expected).equals(fs.readFileSync(actual))) {
      mismatch(relative);
    }
  };
  walk("");
}
