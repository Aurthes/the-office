// Native transport check. Uses temporary homes, a loopback Responses fixture and
// synthetic data only. Pass an optional absolute Codex binary path to test it.
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AgentStates } from "../../server/agent-state.js";
import { saveAgentNote, readAgentNote } from "../../server/agent-notes.js";
import { binaryPath } from "../../server/codex-backend-state.js";
import { CodexOfficeClient } from "../../server/codex-office-client.js";
import { CodexOfficeStore } from "../../server/codex-office-store.js";
import { LEGACY_NOTICE } from "../../server/codex-office-memory.js";

const binary = binaryPath(process.argv[2]);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "office-native-memory-")));
const home = path.join(root, "office"), source = path.join(root, "personal"), cwd = path.join(root, "work");
const env = { HOME: root, PATH: process.env.PATH, CLAW3D_CODEX_CONFIG_HOME: source };
const bodies = [];
const provider = http.createServer((request, response) => {
  if (!request.url.endsWith("/responses")) return response.writeHead(404).end();
  let body = "";
  request.on("data", chunk => { body += chunk; });
  request.on("end", () => {
    bodies.push(JSON.stringify(JSON.parse(body)));
    const id = "resp_" + bodies.length;
    const item = { id: "msg_" + bodies.length, type: "message", role: "assistant", content: [{ type: "output_text", text: "FIXTURE_REPLY" }] };
    const emit = value => response.write("data: " + JSON.stringify(value) + "\n\n");
    response.writeHead(200, { "content-type": "text/event-stream" });
    emit({ type: "response.created", response: { id } });
    emit({ type: "response.output_item.done", output_index: 0, item });
    emit({ type: "response.completed", response: { id, output: [item], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } });
    response.end();
  });
});

// Independent positive control using bare app-server, without Office settings.
// The CLI's one-shot exec mode can suppress memories on some versions.
async function seedLegacyThread() {
  const child = spawn(binary, ["app-server", "--listen", "stdio://"], {
    cwd, env: { ...env, CODEX_HOME: home }, stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const timeout = setTimeout(() => child.kill(), 30000);
  const send = frame => child.stdin.write(JSON.stringify(frame) + "\n");
  async function next(matches) {
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, "Control app-server exited before completion");
      const frame = JSON.parse(line.value);
      if (frame.error) throw new Error(frame.error.message);
      if (matches(frame)) return frame;
    }
  }
  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "office_fixture", version: "1" }, capabilities: { experimentalApi: true } } });
    await next(frame => frame.id === 1);
    send({ method: "initialized" });
    send({ id: 2, method: "thread/start", params: { cwd, approvalPolicy: "never", sandbox: "read-only" } });
    const threadId = (await next(frame => frame.id === 2)).result.thread.id;
    send({ id: 3, method: "turn/start", params: { threadId, input: [{ type: "text", text: "ORIGINAL_USER_TURN" }] } });
    const completed = await next(frame => frame.method === "turn/completed");
    assert.equal(completed.params.turn.status, "completed");
    const original = bodies.find(body => body.includes("ORIGINAL_USER_TURN"));
    assert.ok(original?.includes("OLD_SHARED_NOTE"));
    return threadId;
  } finally {
    child.stdin.end();
    await exited;
    clearTimeout(timeout);
  }
}

const employees = { clean: "10000000-0000-4000-8000-000000000001", legacy: "20000000-0000-4000-8000-000000000002" };
const notes = path.join(root, "user-notes");
let client, store, complete, states;
async function open() {
  client = new CodexOfficeClient({
    binary, home, env, additionalInstructions: "OFFICE_RULE",
    configOverrides: ["features.memories=true"],
    onFrame(frame) { if (frame.method === "turn/completed") complete(frame.params.turn); },
  });
  await client.initialize();
  store = new CodexOfficeStore(path.join(root, "store"), client);
  store.developerInstructions = () => client.userDeveloperInstructions + "\nOFFICE_RULE";
  states = new AgentStates(path.join(root, "agent-states"), id => store.get(id));
  store.agentStateContext = id => states.context(id);
}
async function turn(name, label, resume = false) {
  const id = employees[name];
  const row = store.get(id), prior = row.codexThreadId;
  if (resume) {
    const result = await store.call("thread/resume", { threadId: id, excludeTurns: true, config: { features: { memories: true } } });
    assert.equal(result.thread.id, prior);
  }
  const completed = new Promise(resolve => { complete = resolve; });
  await store.call("turn/start", { threadId: id, input: [{ type: "text", text: label }] });
  const result = await Promise.race([completed, new Promise((_, reject) =>
    setTimeout(() => reject(new Error("Native fixture did not finish")), 15000).unref())]);
  assert.equal(result.status, "completed", JSON.stringify(result.error));
  const body = bodies.findLast(body => body.includes(label)), legacy = name === "legacy";
  const markers = ["GLOBAL_RULE", "PROJECT_RULE", "USER_DEV_RULE", "OFFICE_RULE", "STATE_" + name, label];
  for (const marker of markers) assert.ok(body.includes(marker), label + " missing " + marker);
  const { summary } = await client.call("thread/memory/read", { threadId: row.codexThreadId });
  assert.equal(summary, null);
  assert.ok(!body.includes("PRIVATE_NOTE"));
  const evidence = { label, markers, summary, previous: body.includes("FIXTURE_REPLY"), old: body.includes("OLD_SHARED_NOTE"),
    new: body.includes("NEW_SHARED_NOTE"), noticeCount: body.split(LEGACY_NOTICE).length - 1 };
  console.log(JSON.stringify(evidence));
  assert.equal(evidence.old, legacy);
  assert.equal(evidence.new, false);
  assert.equal(evidence.noticeCount, legacy ? 1 : 0);
  assert.equal(evidence.previous, resume);
  assert.equal(body.includes(legacy ? "STATE_clean" : "STATE_legacy"), false);
  if (legacy) {
    assert.ok(body.includes("ORIGINAL_USER_TURN"));
    assert.ok(body.indexOf(LEGACY_NOTICE) > body.indexOf("OLD_SHARED_NOTE"));
  } else assert.ok(!body.includes("MEMORY_SUMMARY"));
  store.flush();
}

try {
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const summaries = ["memories", "memories_v2"].map(dir => path.join(home, dir, "memory_summary.md"));
  for (const dir of [home, source, cwd, ...summaries.map(file => path.dirname(file))]) fs.mkdirSync(dir);
  const files = new Map([
    [path.join(source, "AGENTS.md"), "GLOBAL_RULE"],
    [path.join(source, "config.toml"), 'developer_instructions="USER_DEV_RULE"\n[features]\nmemories=true'],
    [path.join(cwd, "AGENTS.md"), "PROJECT_RULE"],
    [path.join(home, "config.toml"), `model = "gpt-6.1-sol"
model_provider = "fixture"
[model_providers.fixture]
name = "Local fixture"
base_url = "http://127.0.0.1:${provider.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
[features]
memories = true
[memories]
version = "v2"
use_memories = true
generate_memories = true
`],
  ]);
  for (const file of summaries) files.set(file, "OLD_SHARED_NOTE");
  for (const [file, value] of files) fs.writeFileSync(file, value);
  const legacy = await seedLegacyThread();
  bodies.length = 0;
  for (const file of summaries) {
    files.set(file, "NEW_SHARED_NOTE");
    fs.writeFileSync(file, files.get(file));
  }
  await open();
  console.log(JSON.stringify({ version: client.identity.version, positiveControl: true }));
  for (const [name, id] of Object.entries(employees)) {
    store.data.sessions.push({
      id, name, projectId: null, workspace: cwd, status: "idle", settings: { accessMode: ":read-only" },
      ...(name === "legacy" ? { codexThreadId: legacy, hasTurns: true } : {}),
    });
    states.save(id, { revision: 0, sections: { focus: "STATE_" + name, links: "", decisions: "", followUp: "" } });
    saveAgentNote(id, { revision: 0, text: "PRIVATE_NOTE_" + name }, notes);
  }
  await turn("clean", "CLEAN_START");
  await turn("legacy", "LEGACY_RESUME", true);
  await client.close();
  await open();
  await turn("clean", "CLEAN_RESUME", true);
  await turn("legacy", "LEGACY_AGAIN", true);
  assert.ok(bodies.every(body => !body.includes("NEW_SHARED_NOTE")));
  for (const [file, expected] of files) assert.equal(fs.readFileSync(file, "utf8"), expected);
  for (const [name, id] of Object.entries(employees)) {
    assert.equal(readAgentNote(id, notes).text, "PRIVATE_NOTE_" + name);
    assert.equal(states.read(id).sections.focus, "STATE_" + name);
  }
  console.log(JSON.stringify({ userNotesPreserved: true, unchangedFiles: files.size, nativeIdentitiesPreserved: true }));
} finally {
  if (client && !client.stopping) await client.close();
  provider.close();
  fs.rmSync(root, { recursive: true, force: true });
}
