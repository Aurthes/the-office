#!/usr/bin/env node
// Synthetic Gateway/native-process integration. Budget: startup 8s + local
// protocol/storage 4s. No credentials, real business inputs or model requests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const { createGatewayClient } = require('../../server/office-todo-mcp');
const output = process.argv[2];
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-route-'));
const began = Date.now(), evidence = { kind: 'external-process integration', budgetMs: 12000, startedAt: new Date().toISOString(), stages: {} };
const native = path.join(root, 'native'), calls = path.join(root, 'calls.jsonl'), pidFile = path.join(root, 'pid');
fs.writeFileSync(native, `#!/usr/bin/env node
const fs=require('node:fs');if(process.argv.includes('--version')){console.log('codex-cli 0.166.0');process.exit(0)}
let n=0;const turns={},history={};const model={model:'fixture-model',modelProvider:'openai',reasoningEffort:'high'};
fs.writeFileSync(process.env.FIXTURE_PID,String(process.pid));
const event=(method,params)=>console.log(JSON.stringify({method,params}));
process.on('SIGUSR1',()=>{for(const [threadId,rows] of Object.entries(turns))for(const turn of rows)if(turn.status==='inProgress'){turn.status='completed';event('turn/completed',{threadId,turn:{...turn}})}});
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const f=JSON.parse(line);if(f.id===undefined)return;const p=f.params||{};fs.appendFileSync(process.env.FIXTURE_CALLS,JSON.stringify({method:f.method,params:p})+'\\n');let result={};
 if(f.method==='turn/interrupt'){const turn=(turns[p.threadId]||[]).find(t=>t.id===p.turnId);if(turn){turn.status='interrupted';event('turn/completed',{threadId:p.threadId,turn:{...turn}})}}
 if(f.method==='account/read')result={account:{type:'chatgpt',planType:'pro'},requiresOpenaiAuth:true};
 if(f.method==='thread/start'){const id='native-'+(++n);turns[id]=[];history[id]=[];result={thread:{id},...model}}
 if(f.method==='thread/resume')result={thread:{id:p.threadId},...model};
 if(f.method==='thread/turns/list'){const all=turns[p.threadId]||[];const sorted=p.sortDirection==='desc'?[...all].reverse():all;result={data:sorted.slice(0,p.limit||100),nextCursor:null}}
 if(f.method==='thread/timeline/list')result={data:history[p.threadId]||[],nextCursor:null};
 if(f.method==='thread/loaded/list')result={data:Object.keys(turns)};
 if(f.method==='turn/start'||f.method==='turn/steer'){
  let turn=(turns[p.threadId]||[]).find(t=>t.status==='inProgress');
  if(f.method==='turn/start'){turn={id:'turn-'+(++n),status:'inProgress'};(turns[p.threadId]||=[]).push(turn);event('turn/started',{threadId:p.threadId,turn:{...turn}})}
  if(p.clientUserMessageId==='lost-human'){console.log(JSON.stringify({id:f.id,error:{code:-32000,message:'Synthetic EOF/lost ACK'}}));return;}
  const item={id:'user-'+p.clientUserMessageId,type:'userMessage',clientId:p.clientUserMessageId,content:p.input};
  (history[p.threadId]||=[]).push({type:'item',turnId:turn.id,item});event('item/completed',{threadId:p.threadId,turnId:turn.id,item});
  if(p.clientUserMessageId==='busy-old') event('item/completed',{threadId:p.threadId,turnId:turn.id,item:{type:'agentMessage',id:'fixture-answer',text:'Acknowledged.'}});
  result=f.method==='turn/start'?{turn:{...turn}}:{turnId:turn.id};
 }
 console.log(JSON.stringify({id:f.id,result}));
}).on('close',()=>process.exit(0));
`, { mode: 0o700 });
const socket = net.createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
const token = 'synthetic-maintenance-route', child = spawn(process.execPath, [path.resolve('server/codex-office-gateway.js')], { env: {
  ...process.env, HOME: root, NODE_ENV: 'test', OPENAI_API_KEY: '', CODEX_API_KEY: '', CLAW3D_DATA_DIR: root,
  OPENCLAW_STATE_DIR: path.join(root, 'studio'), CODEX_HOME: path.join(root, 'source'), CLAW3D_CODEX_CONFIG_HOME: path.join(root, 'source'),
  CLAW3D_OFFICE_DATA_DIR: path.join(root, 'office'), CLAW3D_OFFICE_CODEX_HOME: path.join(root, 'office/codex'),
  CLAW3D_GATEWAY_TOKEN: token, CLAW3D_CODEX_BIN: native, CODEX_ADAPTER_PORT: String(port), FIXTURE_CALLS: calls, FIXTURE_PID: pidFile,
}, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = ''; child.stderr.on('data', data => { logs += data; });
const exited = once(child, 'exit');
const client = createGatewayClient({ address: `ws://127.0.0.1:${port}`, token });
const rows = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const wait = async (read, limit = 4000) => { const from = Date.now(); for (;;) { const value = await read(); if (value) return value; if (Date.now() - from > limit) throw Error('Integration observation deadline: '+logs); await new Promise(resolve => setTimeout(resolve, 10)); } };
const finish = () => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGUSR1');
const create = async name => (await client.call('session.create', { name, workspace: root, requestId: name })).threadId;
try {
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Gateway startup deadline: '+logs)),8000);child.stdout.on('data',data=>{if(String(data).includes('runtime ready')){clearTimeout(timer);resolve()}});child.once('exit',code=>{clearTimeout(timer);reject(Error('Gateway exited '+code+': '+logs))})});
  const actor=await create('Invoker'),idle=await create('Idle'),busy=await create('Busy'),blocked=await create('Blocked');
  const notes = 'Synthetic phase detail that stays on the task board';
  const carried = (await client.call('todo.create', {actorId:busy,ownerId:busy,requestId:'carried-task',title:'Carried task',executionMode:'phases',phases:[{title:'Continue later',notes,assigneeId:busy}]})).todo;
  const phaseId = carried.phases[0].id;
  const started = (await client.call('todo.start', {actorId:busy,id:carried.id,phaseId,revision:carried.revision})).todo;
  await client.call('todo.pause', {actorId:busy,id:carried.id,phaseId,revision:started.revision,reason:'Synthetic paused phase'});
  const sections = {focus:'a'.repeat(2000),decisions:'b'.repeat(2000),followUp:'c'.repeat(2000),links:''};
  await client.call('agent.state.save', {actorId:busy,revision:0,sections});
  await client.call('session.send',{threadId:idle,message:'Synthetic idle original source',requestId:'idle-old'});finish();
  await wait(async()=>!(await client.call('session.refresh.status',{actorId:idle})).blockers.length);
  await client.call('session.send',{threadId:busy,message:'Synthetic busy original source',requestId:'busy-old'});
  const readBinding=()=>JSON.parse(fs.readFileSync(path.join(root,'office','reply-context',busy+'.json'),'utf8'));
  const originalId=await wait(()=>readBinding().focus.questionIds[0]);
  await client.call('session.send',{threadId:actor,message:'Synthetic invoker active turn',requestId:'actor-old'});
  await client.call('session.send',{threadId:blocked,message:'Synthetic blocked prior turn',requestId:'blocked-old'});finish();
  // finish() terminates every fake turn; start the two busy turns again.
  await wait(async()=>!(await client.call('session.refresh.status',{actorId:actor})).blockers.length);
  await client.call('session.send',{threadId:busy,message:'Synthetic ongoing busy work',requestId:'busy-again'});

  await client.call('session.send',{threadId:actor,message:'Synthetic ongoing invoker work',requestId:'actor-again'});
  // Existing unresolved input is a non-turn blocker. No bypass or interrupt.
  await client.call('session.send',{threadId:blocked,message:'Unknown synthetic input',requestId:'lost-human'});
  const dir=path.join(root,'run');
  const launch=spawn(process.execPath,[path.resolve('scripts/refresh-office-conversations.mjs'),'--actor',actor,'--target',actor,'--target',idle,'--target',busy,'--target',blocked,'--output-dir',dir],{env:{...process.env,OFFICE_TASK_GATEWAY_URL:`ws://127.0.0.1:${port}`,OFFICE_TASK_GATEWAY_TOKEN:token},stdio:['ignore','pipe','pipe']});
  let launchOut='',launchErr='';launch.stdout.on('data',d=>launchOut+=d);launch.stderr.on('data',d=>launchErr+=d);
  const [launchCode]=await once(launch,'exit');assert.equal(launchCode,0,launchErr);const receipt=JSON.parse(launchOut);assert(receipt.pid>0);
  const result=await wait(()=>{if(!fs.existsSync(receipt.resultPath))return;const r=JSON.parse(fs.readFileSync(receipt.resultPath));if(r.status==='failed')throw Error(JSON.stringify(r));return r.status==='finished'&&r},8000);
  assert.equal(result.targets.at(-1).id,actor);const target=id=>result.targets.find(t=>t.id===id);
  for(const id of [actor,idle,busy]){assert.equal(target(id).status,'completed',JSON.stringify(target(id)));assert.equal(target(id).after.version,2)}
  assert.equal(target(blocked).status,'blocked');assert.equal(target(blocked).after.version,1);
  assert.equal(target(idle).operation.continuation.status,'not-needed');
  for(const id of [actor,busy])assert.equal(target(id).operation.continuation.status,'started');
  const preservedQuestion=JSON.parse(fs.readFileSync(path.join(root,'office','questions',originalId+'.json'),'utf8'));
  assert(readBinding().known.includes(originalId));
  assert(preservedQuestion.sources.some(source=>source.excerpt.includes('Synthetic busy original source')));
  const callsAfter=rows(),interrupted=callsAfter.filter(row=>row.method==='turn/interrupt');assert.equal(interrupted.length,2);
  const busyResult=target(busy);const nativeInput=callsAfter.find(row=>row.method==='turn/start'&&row.params.clientUserMessageId===busyResult.operation.continuation.requestId);assert(nativeInput);assert(JSON.stringify(nativeInput.params.input).includes('read-only history'));
  const state = await client.call('agent.state.get', {actorId:busy});
  assert.deepEqual(state.sections,sections);
  const reference = state.continuation.tasks.find(task=>task.taskId===carried.id);
  assert.equal(reference.source,`task://${carried.id}`);
  assert.deepEqual(reference.phases,[{id:phaseId,title:'Continue later',status:'paused',notes:''}]);
  assert.equal((await client.call('todo.get',{id:carried.id})).todo.phases[0].notes,notes);
  evidence.taskReferencePreserved = true;
  const count=callsAfter.filter(row=>row.method==='thread/start').length;
  await client.call('session.refresh.maintenance',{actorId:actor,threadId:busy,requestId:busyResult.requestId,mode:'include-busy',refreshPolicy:result.refreshPolicy,resultPath:receipt.resultPath});assert.equal(rows().filter(row=>row.method==='thread/start').length,count);
  evidence.result=result;evidence.selfController={launcherExited:true,controllerPid:receipt.pid,invokerLast:true};evidence.originalQuestionPreserved=true;evidence.nativeCounts={interrupts:interrupted.length,candidates:count-4};evidence.status='passed';
} catch(error){evidence.status='failed';evidence.error=error.stack;process.exitCode=1}
finally {
  client.close();child.kill('SIGTERM');await exited;
  evidence.elapsedMs=Date.now()-began;evidence.withinBudget=evidence.elapsedMs<=evidence.budgetMs;evidence.logs=logs;
  if(output)fs.writeFileSync(output,JSON.stringify(evidence,null,2)+'\n');
  console.log(JSON.stringify({status:evidence.status,elapsedMs:evidence.elapsedMs,withinBudget:evidence.withinBudget,error:evidence.error}));
  fs.rmSync(root,{recursive:true,force:true});
}
