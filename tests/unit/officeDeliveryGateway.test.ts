// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
const { createGatewayClient } = createRequire(import.meta.url)("../../server/office-todo-mcp");
const { ceo: ceoId } = createRequire(import.meta.url)("../../src/lib/office/identities.json");
const { saveUpload } = createRequire(import.meta.url)("../../server/codex-session-uploads");

const nativeFixture = `#!/usr/bin/env node
const fs=require('node:fs');if(process.argv.includes('--version')){console.log('codex-cli 0.166.0');process.exit(0);}
let serial=0,active=null,last=fs.existsSync(process.env.FIXTURE_CALLS+'.turns')?JSON.parse(fs.readFileSync(process.env.FIXTURE_CALLS+'.turns','utf8'))[0]:null;const queue=[],seen=[],history=[],policies=new Map();
const log=(method,params)=>fs.appendFileSync(process.env.FIXTURE_CALLS,JSON.stringify({method,params})+'\\n');
function event(method,params){console.log(JSON.stringify({method,params}));}
function input(p){const item={id:'user-'+p.clientUserMessageId,type:'userMessage',clientId:p.clientUserMessageId,content:p.input};const row={threadId:p.threadId,turnId:active.id,item};seen.push(row);if(process.env.FIXTURE_ECHO!=='0')emit(row);}
function emit(row){if(row.sent)return;row.sent=true;history.push({type:'item',turnId:row.turnId,item:row.item});event('item/completed',row);}
function start(p){log('fixture/turnPolicy',{requestId:p.clientUserMessageId,...(p.model?p:policies.get(p.threadId))});active={threadId:p.threadId,id:'turn-'+(++serial)};event('turn/started',{threadId:active.threadId,turn:{id:active.id}});input(p);}
function drain(){if(!active&&queue.length&&last?.status!=='interrupted'){const q=queue.shift();start(q);event('thread/queue/changed',{threadId:q.threadId});}}
function end(status){if(active){last={...active,status};fs.writeFileSync(process.env.FIXTURE_CALLS+'.turns',JSON.stringify([last]));event('turn/completed',{threadId:active.threadId,turn:{id:active.id,status}});active=null;drain();}}
process.on('SIGUSR2',()=>seen.forEach(emit));process.on('SIGUSR1',()=>end(process.env.FIXTURE_END_STATUS||'completed'));
fs.writeFileSync(process.env.FIXTURE_PID,String(process.pid));
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const f=JSON.parse(line);if(f.id===undefined)return;fs.appendFileSync(process.env.FIXTURE_CALLS,JSON.stringify({method:f.method,params:f.params})+'\\n');let result={};
 if(f.method==='model/list')result={data:['gpt-6.3-astra','gpt-5.4'].map(model=>({model,displayName:model,serviceTiers:model==='gpt-6.3-astra'?[{id:'priority',name:'Fast'}]:[],supportedReasoningEfforts:[{reasoningEffort:'medium'},{reasoningEffort:'high'}],defaultReasoningEffort:'medium'}))};
 if(f.method==='permissionProfile/list')result={data:[{id:':workspace',allowed:true}]};
 if(f.method==='config/read')result={config:{model:'legacy-native'}};
 if(f.method==='account/read')result={account:{type:'chatgpt',planType:'pro'},requiresOpenaiAuth:true};
 if(f.method==='thread/start')result={thread:{id:'native-'+(++serial)}};
 if(f.method==='thread/turns/list')result={data:active?[{...active,status:'inProgress'}]:last?[last]:[]};
 if(f.method==='thread/timeline/list')result={data:history,nextCursor:null};
 if(f.method==='turn/start'){start(f.params);result={turn:{id:active.id}};}
 if(f.method==='turn/steer'){result={turnId:active.id};input(f.params);}
 if(f.method==='turn/interrupt')end('interrupted');
 if(f.method==='thread/queue/add'){const q={...f.params,id:'queue-'+(++serial)};queue.push(q);result={queuedSubmission:q};setImmediate(drain);}
 if(f.method==='thread/queue/list')result={data:queue,nextCursor:null};
 if(f.method==='thread/settings/update'){policies.set(f.params.threadId,f.params);event('thread/settings/updated',{threadId:f.params.threadId,threadSettings:f.params});}
 console.log(JSON.stringify({id:f.id,result}));
}).on('close',()=>process.exit(0));`;

it("starts idle Agent input while voice-connected, steers busy Agent input and honors both human modes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-delivery-gateway-"));
  const native = path.join(root, "fake-native"), calls = path.join(root, "calls.jsonl"), pid = path.join(root, "native.pid");
  fs.writeFileSync(native, nativeFixture, { mode: 0o700 });
  const listener = net.createServer(); listener.listen(0, "127.0.0.1"); await once(listener, "listening");
  const port = (listener.address() as net.AddressInfo).port; await new Promise<void>(resolve => listener.close(() => resolve()));
  const token = "synthetic-local-token", gateway = spawn(process.execPath, [path.resolve("server/codex-office-gateway.js")], { env: {
    ...process.env, HOME: root, NODE_ENV: "test", OPENAI_API_KEY: "", CODEX_API_KEY: "", CLAW3D_DATA_DIR: root,
    OPENCLAW_STATE_DIR: path.join(root, "studio"), CODEX_HOME: path.join(root, "source"), CLAW3D_CODEX_CONFIG_HOME: path.join(root, "source"),
    CLAW3D_OFFICE_DATA_DIR: path.join(root, "office"), CLAW3D_OFFICE_CODEX_HOME: path.join(root, "office/codex"), CLAW3D_UPLOAD_DIR: path.join(root, "uploads"),
    CLAW3D_GATEWAY_TOKEN: token, CLAW3D_CODEX_BIN: native, CODEX_ADAPTER_PORT: String(port), FIXTURE_CALLS: calls, FIXTURE_PID: pid,
  }, stdio: ["ignore", "pipe", "pipe"] });
  let errors = ""; gateway.stderr.on("data", data => { errors += data; });
  const exited = once(gateway, "exit"), client = createGatewayClient({ address: `ws://127.0.0.1:${port}`, token });
  const rows = () => fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  try {
    await vi.waitFor(async () => expect((await fetch(`http://127.0.0.1:${port}/health`)).ok, errors).toBe(true), { timeout: 8000 });
    const create = async (name: string) => (await client.call("session.create", { name, workspace: root, requestId: name })).threadId;
    const target = await create("Head"), a = await create("Contributor A"), b = await create("Contributor B");
    const initialDefaults = await client.call("office.codexDefaults.get");
    const leadership = { model: "gpt-6.3-astra", effort: "high" };
    const others = { model: "gpt-6.3-astra", effort: "medium" };
    expect(await client.call("office.modelDefaults.get", { provider: "codex" })).toEqual(initialDefaults);
    await expect(client.call("office.modelDefaults.get", { provider: "antigravity" })).rejects.toThrow();
    expect(initialDefaults).toMatchObject({ leadership: { ...leadership, fastMode: false }, others: { ...others, fastMode: false } });
    expect(initialDefaults.models[0]).toMatchObject({ fastSupported: true });
    expect(initialDefaults.models[1].fastSupported).toBeFalsy();
    expect(initialDefaults.models).toEqual((await client.call("session.settings.choices", { threadId: target })).models);
    expect(await client.call("session.settings.choices", { threadId: ceoId })).toMatchObject({ current: leadership, defaults: leadership, modelOverride: false });
    expect(await client.call("session.settings.choices", { threadId: a })).toMatchObject({ current: others, defaults: others, modelOverride: false });
    await expect(client.call("office.codexDefaults.update", { leadership, others: { ...others, effort: "bogus" } })).rejects.toThrow();
    expect(await client.call("office.codexDefaults.get")).toEqual(initialDefaults);
    const sessionSettings = (settings: Record<string, unknown>) =>
      client.call("session.settings.update", { threadId: b, settings });
    await sessionSettings({ model: "gpt-5.4" });
    expect(await client.call("session.settings.choices", { threadId: b })).toMatchObject({
      current: { model: "gpt-5.4", effort: "medium" }, defaults: others, modelOverride: true,
    });
    await sessionSettings({ resetModelDefaults: true });
    expect(await client.call("session.settings.choices", { threadId: b })).toMatchObject({ current: others, modelOverride: false });
    const fast = { ...leadership, fastMode: true };
    const setGroups = (lead: object) => client.call("office.modelDefaults.update", { provider: "codex", leadership: lead, others });
    await expect(setGroups({ ...fast, model: "gpt-5.4" })).rejects.toThrow();
    expect(await setGroups(fast)).toMatchObject({ leadership: fast });
    expect(await client.call("office.codexDefaults.update", { leadership, others })).toMatchObject({ leadership: fast });
    const targetSettings = (settings: object) => client.call("session.settings.update", { threadId: target, settings });
    await targetSettings({ fastMode: false });
    expect(await client.call("session.settings.choices", { threadId: target })).toMatchObject({
      current: { ...leadership, fastMode: false }, defaults: fast, modelOverride: true,
    });
    await targetSettings({ resetModelDefaults: true });
    expect(await client.call("session.settings.choices", { threadId: target })).toMatchObject({
      current: fast, defaults: fast, modelOverride: false,
    });
    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRfkAAAAASUVORK5CYII=", "base64");
    const attachment = await saveUpload(new Request("http://local", { method: "POST", body: image }), target, "pixel.png", {
      root: path.join(root, "uploads"), key: token,
    });
    const voiceId="10000000-0000-4000-8000-000000000001";
    await client.call("session.voice.start", { threadId: target, voiceId, sdp: "v=0" });
    await client.call("session.send", { actorId: a, threadId: target, message: "voice idle input", requestId: "voice-idle" });
    await vi.waitFor(() => expect(rows().filter(row => row.method === "turn/start")).toHaveLength(1));
    await vi.waitFor(async () => expect((await client.call("session.attach", {threadId:target})).activeTurnId).toBeTruthy());
    process.kill(Number(fs.readFileSync(pid,"utf8")),"SIGUSR1");
    await vi.waitFor(async () => expect((await client.call("session.attach", {threadId:target})).activeTurnId).toBeNull());
    await client.call("session.voice.stop", { threadId: target, voiceId });
    await client.call("session.send", { threadId: target, message: "user work", requestId: "user-first", attachments: [attachment.ref] });
    const beforeProgress = rows().length;
    const progress = await client.call("session.progress", { actorId: a, threadId: target });
    expect(progress).toMatchObject({ threadId: target, updates: [] });
    expect(rows().slice(beforeProgress).some(r => ["turn/start", "turn/steer", "thread/queue/add"].includes(r.method))).toBe(false);
    await client.call("session.send", { actorId: a, threadId: target, message: "result A", requestId: "mail-a" });
    await client.call("session.send", { actorId: b, threadId: target, message: "result B", requestId: "mail-b" });
    await vi.waitFor(() => expect(rows().filter(row => row.method === "turn/steer")).toHaveLength(2));
    expect(rows().filter(row => row.method === "turn/start")).toHaveLength(2);
    await expect(client.call("session.send", { actorId: a, threadId: target, message: "urgent", requestId: "bad-urgent", urgency: "urgent" })).rejects.toThrow(/urgentReason/);
    await client.call("session.send", { actorId: a, threadId: target, message: "change now", requestId: "urgent", urgency: "urgent", urgentReason: "Stop the incorrect action now" });
    await vi.waitFor(() => expect(rows().filter(row => row.method === "turn/steer")).toHaveLength(3));
    expect(rows().filter(row => row.method === "thread/queue/add")).toHaveLength(0);
    await client.call("session.send", { threadId: target, message: "user correction", requestId: "user-correction" });
    const steers = rows().filter(row => row.method === "turn/steer");
    expect(steers).toHaveLength(4);
    for (const {params} of steers) {
      expect(params).not.toHaveProperty("model");
      expect(params).not.toHaveProperty("effort");
      expect(params).not.toHaveProperty("serviceTier");
    }
    for (const uid of ["mail-a", "mail-b", "urgent"]) {
      expect(steers.filter(row => row.params.input.some((item: {text?: string}) => item.text?.includes('"uid":"' + uid + '"')))).toHaveLength(1);
    }
    await targetSettings({ queueMode: "queue" });
    await expect(client.call("session.send", { threadId: target, requestId: "user-queued", message: "next user turn" }))
      .resolves.toMatchObject({status: "queued"});
    expect(rows().find(row => row.method === "fixture/turnPolicy" && row.params.requestId === "user-first")?.params.serviceTier).toBe("priority");
    const organizationFile = path.join(root, "studio/claw3d/settings.json");
    fs.mkdirSync(path.dirname(organizationFile), { recursive: true });
    const organization = {
      [target]: { title: "Worker", reportsTo: [a] },
      [a]: { title: "Head", reportsTo: [ceoId] },
      [b]: { title: "Worker", reportsTo: [a] },
    };
    fs.writeFileSync(organizationFile, JSON.stringify({ office: { [`ws://127.0.0.1:${port}`]: { organization } } }));
    expect(await client.call("session.settings.choices", { threadId: a })).toMatchObject({ current: leadership, modelOverride: false });
    expect(await client.call("session.settings.choices", { threadId: target })).toMatchObject({ current: others, modelOverride: false });
    await vi.waitFor(() => expect(rows().filter(row => row.method === "thread/settings/update").at(-1)?.params).toMatchObject({ ...others, serviceTier: null }));
    const changedOthers = { model: "gpt-5.4", effort: "medium" };
    expect(await client.call("office.codexDefaults.update", { leadership, others: changedOthers }))
      .toMatchObject({ leadership, others: changedOthers });
    expect(rows().filter(row => row.method === "thread/settings/update").at(-1)?.params).toMatchObject({ ...changedOthers, serviceTier: null });
    expect(rows().find(row => row.method === "fixture/turnPolicy" && row.params.requestId === "user-first")?.params).toMatchObject(leadership);
    const beforeInject = rows().filter(row=>row.method==='thread/inject_items').length;
    expect(rows().filter(row=>row.method==='turn/interrupt')).toHaveLength(0);
    process.kill(Number(fs.readFileSync(pid, "utf8")), "SIGUSR1");
    await vi.waitFor(() => expect(rows().filter(row => row.method === "fixture/turnPolicy").at(-1)?.params.requestId).toBe("user-queued"));
    expect((await client.call("session.delivery", { actorId: target })).inbox.queued).toBe(0);
    expect(rows().filter(row=>row.method==='thread/inject_items')).toHaveLength(beforeInject);
    expect(rows().filter(row => row.method === "fixture/turnPolicy").at(-1)?.params).toMatchObject({ ...changedOthers, serviceTier: null });
    expect(rows().filter(row => row.method === 'thread/queue/add')).toHaveLength(1);
    await client.call('session.stop',{threadId:target});
    await client.call('session.send',{actorId:a,threadId:target,message:'stopped original',requestId:'stopped'});
    expect((await client.call('session.delivery',{actorId:target})).inbox.pending).toBe(1);
    expect(rows().filter(row=>row.method==='thread/queue/add')).toHaveLength(1);
    expect(rows().filter(row => row.method === 'turn/steer')).toHaveLength(4);
    const history = await client.call("session.history", { threadId: target });
    expect(JSON.stringify(history)).not.toContain("office_message_identity");
  } finally {
    client.close(); gateway.kill("SIGTERM"); await exited; fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);
it('real Gateway preserves unconfirmed user payloads across restart and steers Agent mail without user recovery gating',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'user-journal-gateway-')),native=path.join(root,'fake-native'),calls=path.join(root,'calls.jsonl'),pid=path.join(root,'native.pid');fs.writeFileSync(native,nativeFixture,{mode:0o700});
 const rows=()=>fs.existsSync(calls)?fs.readFileSync(calls,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)):[];
 const launches:Array<{close:()=>Promise<void>}>=[];
 async function launch(){const listener=net.createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');const port=(listener.address() as net.AddressInfo).port;await new Promise<void>(resolve=>listener.close(()=>resolve()));const token='journal-fixture-token';const gateway=spawn(process.execPath,[path.resolve('server/codex-office-gateway.js')],{env:{...process.env,HOME:root,NODE_ENV:'test',OPENAI_API_KEY:'',CODEX_API_KEY:'',CLAW3D_DATA_DIR:root,OPENCLAW_STATE_DIR:path.join(root,'studio'),CODEX_HOME:path.join(root,'source'),CLAW3D_CODEX_CONFIG_HOME:path.join(root,'source'),CLAW3D_OFFICE_DATA_DIR:path.join(root,'office'),CLAW3D_OFFICE_CODEX_HOME:path.join(root,'office/codex'),CLAW3D_GATEWAY_TOKEN:token,CLAW3D_CODEX_BIN:native,CODEX_ADAPTER_PORT:String(port),FIXTURE_CALLS:calls,FIXTURE_PID:pid,FIXTURE_ECHO:'0',FIXTURE_END_STATUS:'interrupted'},stdio:['ignore','pipe','pipe']});let errors='';gateway.stderr.on('data',d=>{errors+=d;});gateway.stdout.resume();const exited=once(gateway,'exit'),client=createGatewayClient({address:`ws://127.0.0.1:${port}`,token});let closed=false;const handle={client,close:async()=>{if(closed)return;closed=true;client.close();gateway.kill('SIGTERM');await exited;}};launches.push(handle);await vi.waitFor(async()=>expect((await fetch(`http://127.0.0.1:${port}/health`)).ok,errors).toBe(true),{timeout:8000});return handle;}
 try{const first=await launch();const target=(await first.client.call('session.create',{name:'User target',workspace:root,requestId:'target'})).threadId,agent=(await first.client.call('session.create',{name:'Contributor',workspace:root,requestId:'contributor'})).threadId;
 await first.client.call('session.send',{threadId:target,message:'original body A',requestId:'input-a'});await first.client.call('session.send',{threadId:target,message:'original body B',requestId:'input-b'});
 await first.client.call('session.send',{actorId:agent,threadId:target,message:'steered colleague',requestId:'mail'});
 await vi.waitFor(async () => {
   const { deliveries } = await first.client.call('session.delivery', { actorId: agent, threadId: target });
   expect(deliveries.find((item: {deliveryId: string}) => item.deliveryId === 'mail')?.status).toBe('sent');
 });
 expect(rows().filter(r => r.method === 'turn/steer' && JSON.stringify(r.params.input).includes('steered colleague'))).toHaveLength(1);
 expect((await first.client.call('session.sends.list',{threadId:target})).items).toHaveLength(2);await expect(first.client.call('session.sends.read',{threadId:agent,requestId:'input-a'})).rejects.toThrow(/another session/);
 process.kill(Number(fs.readFileSync(pid,'utf8')),'SIGUSR1');await vi.waitFor(async()=>expect((await first.client.call('session.attach',{threadId:target})).turnStatus).toBe('interrupted'));expect((await first.client.call('session.attach',{threadId:target})).retryAt).toBeNull();await first.close();
 const second=await launch();const saved=await second.client.call('session.sends.list',{threadId:target});expect(saved.items.map((r:{id:string})=>r.id)).toEqual(['input-a','input-b']);expect((await second.client.call('session.sends.read',{threadId:target,requestId:'input-a'})).payload.message).toBe('original body A');await second.client.call('session.send',{threadId:target,message:'original body A',requestId:'input-a'});expect(rows().filter(r=>['turn/start','turn/steer'].includes(r.method))).toHaveLength(3);
 const request={threadId:target,originalId:'input-a',requestId:'recovered-a',confirmed:true};await second.client.call('session.sends.resend',request);await second.client.call('session.sends.resend',request);expect(rows().filter(r=>['turn/start','turn/steer'].includes(r.method))).toHaveLength(4);expect((await second.client.call('session.sends.read',{threadId:target,requestId:'recovered-a'})).payload.message).toBe('original body A');
 const fresh = (requestId: string) => ({ threadId: target, message: requestId, requestId });
 await expect(second.client.call('session.send', fresh('blocked'))).rejects.toThrow(/Earlier input is not confirmed/);
 expect(rows().filter(r => ['turn/start','turn/steer'].includes(r.method))).toHaveLength(4);
 await expect(second.client.call('session.sends.dismiss', { threadId: agent, requestId: 'input-b' })).rejects.toThrow(/another session/);
 const dismiss = { threadId: target, requestId: 'input-b' };
 expect(await second.client.call('session.sends.dismiss', dismiss)).toMatchObject({ reviewCount: 0, dismissedCount: 1 });
 await expect(second.client.call('session.sends.dismiss', dismiss)).resolves.toMatchObject({ reviewCount: 0 });
 expect(rows().filter(r => ['turn/start','turn/steer'].includes(r.method))).toHaveLength(4);
 expect((await second.client.call('session.sends.read', dismiss)).payload.message).toBe('original body B');
 await second.client.call('session.send', fresh('next'));
 await second.client.call('session.send', fresh('after-next'));
 expect(rows().filter(r => ['turn/start','turn/steer'].includes(r.method))).toHaveLength(6);
 expect(rows().some(r=>['thread/sample','thread/realtime/start'].includes(r.method))).toBe(false);
 }finally{for(const h of launches.reverse())await h.close();fs.rmSync(root,{recursive:true,force:true});}
},20000);
