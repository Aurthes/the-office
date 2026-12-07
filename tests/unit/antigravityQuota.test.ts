// @vitest-environment node
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { stat } from "node:fs/promises";

const { projectQuota, readAntigravityQuota } = createRequire(import.meta.url)("../../server/antigravity-quota.js");
const fixture = () => ({ status: "SUCCESS", conversation_id: "", num_turns: 0, usage: { total_tokens: 0 },
  command: { name: "usage", data: { account: { email: "private" }, groups: [
    { name: "Shared Pro", description: "Native description", buckets: [
      { id: "week", name: "Weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-10T21:01:02Z" },
      { id: "custom", window: "vendor-specific", remaining_fraction: null, reset_time: "garbage" },
      { id: "invalid", remaining_fraction: 1.001 },
    ] },
    { name: "Other" },
  ] } },
});

it("preserves vendor groups, unknown, true zero, reset times and rejects inventing usage", () => {
  const r = projectQuota(JSON.stringify(fixture()));
  expect(r.status).toBe("available");
  expect(r.groups).toMatchObject([
    { name: "Shared Pro", buckets: [
      { id: "week", window: "weekly", remainingFraction: 0, resetTime: "2026-12-10T21:01:02Z" },
      { id: "custom", window: "vendor-specific", remainingFraction: null, resetTime: null },
      { id: "invalid", remainingFraction: null, resetTime: null },
    ] },
    { name: "Other", buckets: null },
  ]);
  expect(JSON.stringify(r)).not.toMatch(/private|account|total_tokens/);
  expect(projectQuota(JSON.stringify({ ...fixture(), num_turns: 1 }))).toEqual({ status: "unavailable" });
  expect(projectQuota(JSON.stringify({ status: "ERROR", response: "Please sign in" }))).toEqual({ status: "sign_in_required" });
  expect(projectQuota("Unexpected network error")).toEqual({ status: "failed" });
  expect(projectQuota('Unknown command: "usage"')).toEqual({ status: "unavailable" });
});

it("runs only the bounded official command and cleans up its scratch cwd", async () => {
  const exec = vi.fn(async (_command: string, _args: string[], options: { cwd: string }) => {
    expect((await stat(options.cwd)).isDirectory()).toBe(true);
    return { stdout: JSON.stringify(fixture()) };
  });
  expect((await readAntigravityQuota("/fixture/agy", exec)).status).toBe("available");
  expect(exec).toHaveBeenCalledExactlyOnceWith("/fixture/agy", ["usage", "--output-format", "json"], expect.objectContaining({ timeout: 12000, maxBuffer: 131072 }));
  await expect(stat(exec.mock.calls[0][2].cwd)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readAntigravityQuota("/fixture/agy", async () => { throw Object.assign(new Error("private"), { killed: true, stderr: "Please sign in" }); })).toEqual({ status: "failed" });
});
