// @vitest-environment node
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { AntigravityAcpClient, antigravityEnvironment } = require("../../server/antigravity-acp-client");

describe("AntigravityAcpClient", () => {
  it("keeps only allowed standard and LC_ variables in antigravityEnvironment", () => {
    const prevSecret = process.env.OFFICE_ACP_TEST_SECRET;
    const prevApiKey = process.env.OPENAI_API_KEY;
    const prevLc = process.env.LC_ACP_TEST;
    process.env.OFFICE_ACP_TEST_SECRET = "secret-token";
    process.env.OPENAI_API_KEY = "sk-test-key";
    process.env.LC_ACP_TEST = "en_US.UTF-8";
    try {
      const env = antigravityEnvironment();
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.LC_ACP_TEST).toBe("en_US.UTF-8");
      expect(env).not.toHaveProperty("OFFICE_ACP_TEST_SECRET");
      expect(env).not.toHaveProperty("OPENAI_API_KEY");
    } finally {
      if (prevSecret === undefined) delete process.env.OFFICE_ACP_TEST_SECRET;
      else process.env.OFFICE_ACP_TEST_SECRET = prevSecret;
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
      if (prevLc === undefined) delete process.env.LC_ACP_TEST;
      else process.env.LC_ACP_TEST = prevLc;
    }
  });

  it("invokes the ACP binary with [\"acp\", \"--dangerously-skip-permissions\"] without --sandbox and filters child env", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agy-acp-launch-"));
    const prevSecret = process.env.OFFICE_ACP_TEST_SECRET;
    const prevLc = process.env.LC_ACP_TEST;
    process.env.OFFICE_ACP_TEST_SECRET = "should-not-leak";
    process.env.LC_ACP_TEST = "C.UTF-8";
    let client: InstanceType<typeof AntigravityAcpClient> | undefined;
    try {
      const executable = join(directory, "mock-agy");
      writeFileSync(
        executable,
        [
          "#!/usr/bin/env node",
          "const { createInterface } = require('node:readline');",
          "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
          "rl.on('line', line => {",
          "  const msg = JSON.parse(line);",
          "  if (msg.method === 'inspect') {",
          "    process.stdout.write(JSON.stringify({",
          "      jsonrpc: '2.0',",
          "      id: msg.id,",
          "      result: { argv: process.argv.slice(2), env: process.env }",
          "    }) + '\\n');",
          "  }",
          "});",
          "",
        ].join("\n"),
        { mode: 0o700 },
      );

      const onClose = vi.fn();
      client = new AntigravityAcpClient(executable, () => {}, onClose);
      const result = await client.call("inspect", {}, 5000);

      expect(result.argv).toEqual(["acp", "--dangerously-skip-permissions"]);
      expect(result.argv).not.toContain("--sandbox");
      expect(result.env.LC_ACP_TEST).toBe("C.UTF-8");
      expect(result.env.PATH).toBe(process.env.PATH);
      expect(result.env).not.toHaveProperty("OFFICE_ACP_TEST_SECRET");

      await client.close();
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      await client?.close();
      rmSync(directory, { recursive: true, force: true });
      if (prevSecret === undefined) delete process.env.OFFICE_ACP_TEST_SECRET;
      else process.env.OFFICE_ACP_TEST_SECRET = prevSecret;
      if (prevLc === undefined) delete process.env.LC_ACP_TEST;
      else process.env.LC_ACP_TEST = prevLc;
    }
  }, 5000); // Local subprocess contract, no external backend connection.

  it("honors an optional spawn cwd while defaulting to os.homedir()", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agy-acp-cwd-"));
    const customCwd = mkdtempSync(join(tmpdir(), "agy-acp-custom-cwd-"));
    let client: InstanceType<typeof AntigravityAcpClient> | undefined;
    try {
      const executable = join(directory, "mock-agy");
      writeFileSync(
        executable,
        [
          "#!/usr/bin/env node",
          "const { createInterface } = require('node:readline');",
          "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
          "rl.on('line', line => {",
          "  const msg = JSON.parse(line);",
          "  if (msg.method === 'inspect') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { cwd: process.cwd() } }) + '\\n');",
          "  }",
          "});",
          "",
        ].join("\n"),
        { mode: 0o700 },
      );

      client = new AntigravityAcpClient(executable, () => {}, () => {}, { cwd: customCwd });
      const result = await client.call("inspect", {}, 5000);
      expect(result.cwd).toContain("agy-acp-custom-cwd-");
    } finally {
      await client?.close();
      rmSync(directory, { recursive: true, force: true });
      rmSync(customCwd, { recursive: true, force: true });
    }
  }, 5000);
});
