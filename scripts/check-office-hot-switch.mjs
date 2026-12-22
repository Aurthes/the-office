// Actual Codex app-server (loopback synthetic model), actual Antigravity ACP,
// and one authenticated Office Gateway connection throughout. No production state.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

// Only these opt-in tests intentionally retire the previous provider.
export async function chooseInput(client, threadId, provider) {
  const { providers } = await client.call("office.runtime.status");
  const targetRevision = providers.find(entry => entry.id === provider && entry.ready).revision;
  const { routeRevision } = await client.call("session.attach", { threadId });
  const params = { threadId, provider, targetRevision };
  const { models, current } = await client.call("session.settings.choices", params);
  const model = models.find(choice => choice.id === current.model)?.id ?? models[0].id;
  const result = await client.call("session.settings.update", { ...params, routeRevision, settings: { model } });
  return { ...params, routeRevision: result.routeRevision };
}

export async function checkHotSwitch({ client, gateway, workspace, data, fs, path, until, check, setModelFixture }) {
  const row = id => JSON.parse(fs.readFileSync(path.join(data, "office.json"))).sessions.find(entry => entry.id === id);
  const state = () => client.call("office.runtime.status");
  const snapshot = id => client.call("session.attach", { threadId: id });
  const born = () => execFileSync("/bin/ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" }).split("\n")
    .map(line => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(match => Number(match?.[2]) === gateway.pid)
    .map(match => ({ pid: Number(match[1]), command: match[3] }));
  const live = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const { project } = await client.call("project.create", { name: "Switch test", rootPaths: [workspace], requestId: "switch-project" });
  const create = async name => (await client.call("session.create", { name, projectId: project.id, requestId: name })).threadId;
  const routes = new Map();
  const send = (id, requestId, message) => client.call("session.send", { threadId: id, requestId, message, ...routes.get(id) });
  const select = provider => client.call("office.runtime.select", { provider });
  const completed = id => until(async () => (await snapshot(id)).turnStatus === "completed", "Turn did not settle");
  const initialPid = gateway.pid;
  const startChildren = born();
  const codex = startChildren.find(entry => /codex/.test(entry.command));
  assert(codex && live(codex.pid), JSON.stringify(startChildren));
  let held, approvalActive, requests = 0, modelInputs = [], finishHold;
  setModelFixture((payload, response) => {
    modelInputs.push(payload.input);
    const last = JSON.stringify(payload.input.findLast(entry => entry.role === "user"));
    const id = "resp_switch_" + (++requests);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const emit = value => response.write("data: " + JSON.stringify(value) + "\n\n");
    emit({ type: "response.created", response: { id } });
    const reply = item => {
      emit({ type: "response.output_item.done", output_index: 0, item });
      emit({ type: "response.completed", response: { id, output: [item], usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } } });
      response.end();
    };
    if (last.includes("T369_HELD")) { held = true; finishHold = () => response.end(); return; }
    if (last.includes("T369_APPROVAL") && !payload.input.some(item => item.type === "function_call_output" && item.call_id === "approval-switch")) {
      approvalActive = true;
      reply({ id: "fc_switch", type: "function_call", name: "exec_command", call_id: "approval-switch",
        arguments: JSON.stringify({ cmd: "/usr/bin/printf T369_APPROVAL_TEST", sandbox_permissions: "require_escalated", justification: "Disposable test approval will be refused" }) });
      return;
    }
    const text = last.includes("T369_COLD_CODEX") ? "COLD_CODEX_MARKER_643821" : "CODEX_TEST";
    reply({ id: "msg_" + id, type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  });
  const old = await create("Old stop"), approval = await create("Old approval"), cold = await create("Cold Codex"), untouched = await create("Do not migrate");
  await send(cold, "cold-before", "T369_COLD_CODEX. Record the secret marker from the assistant for later.");
  await completed(cold);
  const original = row(cold), untouchedOriginal = row(untouched);
  await client.call("session.settings.update", { threadId: approval, settings: { accessMode: ":read-only" } });
  const stopped = await send(old, "old-held", "T369_HELD");
  await until(() => held, "Codex request did not start");
  await send(approval, "old-approval", "T369_APPROVAL");
  await until(() => approvalActive, "Approval request did not start");
  await until(async () => (await snapshot(approval)).approvals.some(entry => entry.supported), "No native approval");
  const permission = (await snapshot(approval)).approvals.find(entry => entry.supported);
  const decision = permission.decisions.includes("decline") ? "decline" : "cancel";
  try {
    await select("antigravity");
    await until(async () => (await state()).target.ready && (await state()).target.id === "antigravity", "AGY did not initialize");
    await client.call("office.runtime.configure", { provider: "codex", enabled: false });
    const agy = born().find(entry => /agy/.test(entry.command));
    assert(agy && live(agy.pid));
    assert(live(codex.pid), "Codex did not stay available for its existing turns");
    assert.equal((await snapshot(old)).activeTurnId, stopped.turnId);
    await assert.rejects(chooseInput(client, old, "antigravity"), /Finish/);
    const active = await create("New Antigravity");
    const priorAgy = "AGY_MARKER_914783";
    await send(active, "agy-before", "Reply exactly " + priorAgy + ". Do not use any tools.");
    await completed(active);
    assert((await client.call("session.history", { threadId: active })).messages.some(item => item.role === "assistant" && item.content.includes(priorAgy)));
    assert.equal(row(active).runtimeProvider, "antigravity");
    assert.deepEqual(row(untouched), untouchedOriginal);
    assert(live(codex.pid));
    assert.equal((await client.call("session.approval.reply", { threadId: approval, requestId: permission.requestId, decision })).status, "submitted");
    await assert.rejects(client.call("session.approval.reply", { threadId: active, requestId: permission.requestId, decision }));
    await client.call("session.stop", { threadId: old, turnId: stopped.turnId });
    await until(async () => !live(codex.pid) && !(await state()).draining.length, "Codex did not exit after its approval and stop settled");
    check("old exact approval and Stop stayed on Codex while AGY ran, then Codex PID exited", true);
    assert.equal(gateway.pid, initialPid);
    await assert.rejects(chooseInput(client, approval, "antigravity"), /read-only/);
    await client.call("session.inspect", { threadId: untouched, includeHistory: false });
    await client.call("session.history", { threadId: untouched });
    assert.deepEqual(row(untouched), untouchedOriginal);
    routes.set(cold, await chooseInput(client, cold, "antigravity"));
    const selected = row(cold);
    await send(cold, "cold-before", "T369_COLD_CODEX. Record the secret marker from the assistant for later.");
    assert.deepEqual(row(cold), selected);
    assert.equal(selected.codexThreadId, original.codexThreadId);
    const ask = "What exact COLD_CODEX_MARKER value did the earlier assistant give? Read the prior Office excerpt and reply only the marker, no tools.";
    const [one, two] = await Promise.all([send(cold, "first-agy", ask), send(cold, "first-agy", ask)]);
    assert.equal(one.turnId, two.turnId);
    await completed(cold);
    const now = row(cold);
    assert.equal(now.id, original.id); assert.equal(now.projectId, project.id); assert.equal(now.workspace, fs.realpathSync(workspace));
    assert.equal(now.runtimeHistory[0].codexThreadId, original.codexThreadId);
    const agyHistory = await client.call("session.history", { threadId: cold, continuous: true });
    assert.equal(agyHistory.messages.filter(item => item.role === "user" && item.content === ask).length, 1);
    assert(agyHistory.messages.some(item => item.role === "assistant" && item.content.includes("COLD_CODEX_MARKER_643821")), JSON.stringify(agyHistory.messages.map(item => item.content)));
    const archived = await client.call("session.history", { threadId: cold, continuous: true, cursor: agyHistory.nextCursor });
    assert(archived.messages.some(item => item.role === "user" && item.content.includes("T369_COLD_CODEX")));
    check("first Codex-to-AGY send consumes exact cold text once after Codex exit", true);

    await select("codex");
    await until(async () => (await state()).target.ready, "Codex did not restart");
    await client.call("office.runtime.configure", { provider: "antigravity", enabled: false });
    await until(async () => (await state()).target.ready && !(await state()).draining.length && !live(agy.pid), "AGY did not exit after the reverse switch");
    const secondCodex = born().find(entry => /codex/.test(entry.command));
    assert(secondCodex && secondCodex.pid !== codex.pid);
    routes.set(active, await chooseInput(client, active, "codex"));
    const next = "T369_AGY_TO_CODEX_ONE";
    const [a, b] = await Promise.all([send(active, "first-codex", next), send(active, "first-codex", next)]);
    assert.equal(a.turnId, b.turnId);
    await completed(active);
    const relevant = modelInputs.filter(input => JSON.stringify(input.findLast(entry => entry.role === "user")).includes(next));
    assert.equal(relevant.length, 1);
    assert.equal(JSON.stringify(relevant[0]).split(priorAgy).length > 1, true);
    assert.equal(row(active).projectId, project.id);
    assert.deepEqual(row(untouched), untouchedOriginal);
    assert.equal(gateway.pid, initialPid);
    check("AGY-to-Codex cold input dispatched once, same Gateway PID/WS and untouched binding", true);
    console.log(JSON.stringify({ gatewayPid: gateway.pid, priorCodexPid: codex.pid, antigravityPid: agy.pid, newCodexPid: secondCodex.pid }));
  } finally { finishHold?.(); }
}
