// Opt-in integration: real Codex queue and actual Antigravity. Only the
// Codex model is a loopback fixture, with an explicit gate per old turn.
import { chooseInput } from "./check-office-hot-switch.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

export async function checkNativeDrain({ client, gateway, workspace, check, setModelFixture, until }) {
  const pid = gateway.pid;
  const ps = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" }).split("\n");
  const codexPid = Number(ps.map(line => line.trim().match(/^(\d+)\s+(\d+)\s+.*codex.*$/i))
    .find(row => Number(row?.[2]) === pid)?.[1]);
  assert(codexPid, "Expected a real Codex child");
  const alive = id => { try { process.kill(id, 0); return true; } catch { return false; } };
  const trace = (kind, payload = {}) => console.log(JSON.stringify({ elapsedMs: Math.round(performance.now() - start), kind, ...payload }));
  const start = performance.now();
  const inputs = [], gates = new Map();
  const markers = ["R08_ACTIVE", "R08_QUEUE_ONE", "R08_QUEUE_TWO"];
  const replies = ["R08_FIRST_COMPLETION", "R08_SECOND_COMPLETION", "DRAIN_FINAL_K9UV8421"];
  setModelFixture((payload, response) => {
    const last = JSON.stringify(payload.input?.findLast(item => item.role === "user") || {});
    const marker = markers.find(key => last.includes(key));
    inputs.push(marker || "unexpected-older-provider-input");
    const id = "resp_drain_" + inputs.length;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const emit = frame => response.write("data: " + JSON.stringify(frame) + "\n\n");
    emit({ type: "response.created", response: { id } });
    const release = () => {
      if (response.destroyed || response.writableEnded) return;
      const item = { id: "msg_" + id, type: "message", role: "assistant",
        content: [{ type: "output_text", text: replies[markers.indexOf(marker)] || "Unexpected" }] };
      emit({ type: "response.output_item.done", output_index: 0, item });
      emit({ type: "response.completed", response: { id, output: [item], usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } } });
      response.end();
    };
    if (marker) { gates.set(marker, release); trace("old-native-model-entry", { marker }); }
    else release();
  });

  const create = async name => (await client.call("session.create", { name, workspace, requestId: name })).threadId;
  const old = await create("R08 Old native queue"), independent = await create("R08 Independent");
  const routes = new Map();
  const send = (threadId, requestId, message) => client.call("session.send", { threadId, requestId, message, ...routes.get(threadId) });
  const snapshot = threadId => client.call("session.attach", { threadId });
  const runtime = () => client.call("office.runtime.status");
  const delivered = async uid => (await snapshot(old)).items.find(item => item.role === "user" && item.clientId === uid && item.turnId);
  const nativeId = () => client.call("session.inspect", { threadId: old, includeHistory: false }).then(row => row.codexThreadId);
  const pendingClose = async () => {
    assert(alive(codexPid));
    const status = await runtime();
    assert.deepEqual(status.target, { id: "antigravity", ready: true });
    assert(status.draining.some(row => row.id === "codex"), "Codex must remain Pending Close");
  };
  const waitEntry = marker => until(() => gates.has(marker), marker + " did not reach the old native model");
  await client.call("session.settings.update", { threadId: old, settings: { queueMode: "queue" } });
  const first = await send(old, "r08-active", markers[0]);
  await waitEntry(markers[0]);
  const oldNativeId = await nativeId();
  const queued = [];
  try {
    for (const marker of markers.slice(1)) {
      const ack = await send(old, marker, marker);
      assert.equal(ack.status, "queued");
      assert(ack.queueId && !ack.turnId);
      queued.push(ack.queueId);
      trace("old-native-queue-ack", { marker, queueId: ack.queueId, activeTurnId: first.turnId });
    }
    assert.notEqual(queued[0], queued[1]);
    await client.call("office.runtime.select", { provider: "antigravity" });
    await until(async () => (await runtime()).target.ready, "AGY did not become ready");
    await client.call("office.runtime.configure", { provider: "codex", enabled: false });
    await pendingClose();
    trace("new-target-ready-old-pending-close", { gatewayPid: pid, oldPid: codexPid, oldNativeId });
    await assert.rejects(chooseInput(client, old, "antigravity"), /Nothing was sent/);

    // An existing conversation bound to Codex but with no old native queue
    // can move first; a check on only a newly created target would miss it.
    const independentMarker = "R08_INDEPENDENT_66371";
    routes.set(independent, await chooseInput(client, independent, "antigravity"));
    await send(independent, "r08-independent", "Reply exactly " + independentMarker + ". Use no tools.");
    await until(async () => (await snapshot(independent)).items.some(item => item.role === "assistant" && item.content.includes(independentMarker)), "AGY did not reply independently");
    assert.deepEqual(inputs, [markers[0]]);
    await client.call("office.runtime.configure", { provider: "codex", enabled: false });
    await pendingClose();
    trace("new-target-answered-before-old-drain", { oldPid: codexPid });

    gates.get(markers[0])();
    for (let index = 1; index < markers.length; index++) {
      const marker = markers[index];
      await waitEntry(marker);
      await until(async () => (await delivered(marker))?.turnId, marker + " missing original turn receipt");
      const started = await delivered(marker);
      assert(started.turnId && started.turnId !== first.turnId);
      assert.equal((await snapshot(old)).activeTurnId, started.turnId);
      assert.equal(await nativeId(), oldNativeId);
      await pendingClose();
      await assert.rejects(chooseInput(client, old, "antigravity"), /Finish.*Nothing was sent/);
      trace("old-queue-entry-running-pending-close", { marker, queueId: queued[index - 1], turnId: started.turnId });
      gates.get(marker)();
    }
    await until(async () => !alive(codexPid) && !(await runtime()).draining.length, "Codex did not retire after its exact final turn");
    assert.deepEqual(inputs, markers);
    assert.equal(gateway.pid, pid);
    trace("old-pid-exited", { codexPid });
    routes.set(old, await chooseInput(client, old, "antigravity"));
    const ask = "What exact final marker did the prior assistant give in the last queued turn? Use the prior Office excerpt, reply with only the marker and no tools.";
    const [a, b] = await Promise.all([send(old, "r08-lazy-first", ask), send(old, "r08-lazy-first", ask)]);
    assert.equal(a.turnId, b.turnId);
    const history = () => client.call("session.history", { threadId: old, continuous: true });
    await until(async () => {
      const page = await history();
      return page.messages.some(item => item.role === "assistant" && item.content.includes(replies[2]));
    }, "AGY cold first input did not recover the final queued turn");
    const hot = await history();
    const archive = await client.call("session.history", { threadId: old, continuous: true, cursor: hot.nextCursor });
    assert.equal(hot.messages.filter(item => item.role === "user" && item.content === ask).length, 1);
    for (const marker of markers) assert.equal(archive.messages.filter(item => item.role === "user" && item.content.includes(marker)).length, 1);
    assert.deepEqual(inputs, markers);
    assert.equal((await client.call("session.inspect", { threadId: old, includeHistory: false })).id, old);
    trace("lazy-handoff-includes-final-old-queued-answer-once", { gatewayPid: pid, turnId: a.turnId });
    check("native ACKs preserved, old queue executes in place once, target serves independent chat, then exact cold handoff", true);
  } finally {
    for (const release of gates.values()) release();
  }
}
