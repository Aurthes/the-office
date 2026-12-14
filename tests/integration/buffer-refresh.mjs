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
const { createGatewayClient, handle, tools } = require('../../server/office-todo-mcp');
const { ceo } = require('../../src/lib/office/identities.json');
const output = process.argv[2];
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buffer-route-'));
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
 if(f.method==='account/read')result={account:{type:'chatgpt',planType:'pro'},requiresOpenaiAuth:true};
 if(f.method==='thread/start'){const id='native-'+(++n);turns[id]=[];history[id]=[];result={thread:{id},...model}}
 if(f.method==='thread/resume')result={thread:{id:p.threadId},...model};
 if(f.method==='thread/turns/list')result={data:turns[p.threadId]||[],nextCursor:null};
 if(f.method==='thread/timeline/list')result={data:history[p.threadId]||[],nextCursor:null};
 if(f.method==='thread/loaded/list')result={data:Object.keys(turns)};
 if(f.method==='turn/start'||f.method==='turn/steer'){
  let turn=(turns[p.threadId]||[]).find(t=>t.status==='inProgress');
  if(f.method==='turn/start'){turn={id:'turn-'+(++n),status:'inProgress'};(turns[p.threadId]||=[]).push(turn);event('turn/started',{threadId:p.threadId,turn:{...turn}})}
  if(p.clientUserMessageId==='lost-human'){console.log(JSON.stringify({id:f.id,error:{code:-32000,message:'Synthetic EOF/lost ACK'}}));return;}
  const item={id:'user-'+p.clientUserMessageId,type:'userMessage',clientId:p.clientUserMessageId,content:p.input};
  (history[p.threadId]||=[]).push({type:'item',turnId:turn.id,item});event('item/completed',{threadId:p.threadId,turnId:turn.id,item});
  if(p.clientUserMessageId==='original') event('item/completed',{threadId:p.threadId,turnId:turn.id,item:{type:'agentMessage',id:'fixture-answer',text:'Acknowledged.'}});
  result=f.method==='turn/start'?{turn:{...turn}}:{turnId:turn.id};
 }
 console.log(JSON.stringify({id:f.id,result}));
}).on('close',()=>process.exit(0));
`, { mode: 0o700 });
const socket = net.createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
const token = 'synthetic-buffer-route', child = spawn(process.execPath, [path.resolve('server/codex-office-gateway.js')], { env: {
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
  await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(Error('Gateway startup deadline: '+logs)), 8000); child.stdout.on('data', data => { if (String(data).includes('runtime ready')) { clearTimeout(timer); resolve(); } }); child.once('exit', code => { clearTimeout(timer); reject(Error('Gateway exited '+code+': '+logs)); }); });
  evidence.stages.startupMs = Date.now() - began;
  const ordinary = await create('Ordinary'), sender = await create('Sender'), formal = await create('Formal');
  await client.call('session.send', { threadId: ordinary, message: 'Synthetic original topic', requestId: 'original' });
  const readBinding=()=>JSON.parse(fs.readFileSync(path.join(root,'office','reply-context',ordinary+'.json'),'utf8'));
  const originalId=await wait(()=>readBinding().focus.questionIds[0]);
  await assert.rejects(client.call('session.refresh.from', {actorId:ordinary,startUID:'original',requestId:'uncertain',decision:'uncertain'}), /uncertain/);
  const definition = tools.find(tool => tool.name === 'session_refresh_from');
  assert(definition.inputSchema.required.includes('startUID'));
  const toolResult = await handle({method:'tools/call',params:{name:'session_refresh_from',arguments:{actorId:ordinary,startUID:'original',requestId:'ordinary-refresh',decision:'new-topic'}}},{call:client.call,meter:{enabled:false}});
  assert.equal(toolResult.isError,undefined);assert.equal(JSON.parse(toolResult.content[0].text).status,'waiting');
  assert.equal((await client.call('session.send',{threadId:ordinary,message:'Synthetic later fragment',requestId:'held-human'})).status,'queued');
  await client.call('session.send',{actorId:sender,threadId:ordinary,message:'Synthetic Agent fragment',requestId:'held-agent'});
  finish();
  const ordinaryDone = await wait(async()=>{const s=await client.call('session.refresh.status',{actorId:ordinary,requestId:'ordinary-refresh'});if(['failed','uncertain'].includes(s.operation?.status))throw Error(JSON.stringify(s.operation));return s.operation?.status==='completed'&&s;});
  assert.equal(ordinaryDone.conversationVersion,2);
  const preservedQuestion=JSON.parse(fs.readFileSync(path.join(root,'office','questions',originalId+'.json'),'utf8'));
  assert(readBinding().known.includes(originalId));

  assert(preservedQuestion?.sources.some(source=>source.threadId===ordinary && source.excerpt.includes('Synthetic original topic')));
  assert(!readBinding().focus.questionIds.includes(originalId));
  const nativeInputs=rows().filter(row=>['turn/start','turn/steer'].includes(row.method)).map(row=>({id:row.params.clientUserMessageId,text:JSON.stringify(row.params.input)}));
  assert(nativeInputs.findIndex(row=>row.id==='held-human')<nativeInputs.findIndex(row=>row.text.includes('held-agent')));
  assert(rows().some(row=>row.method==='thread/inject_items'&&JSON.stringify(row.params).includes('original')));
  evidence.ordinary={status:ordinaryDone.operation.status,version:ordinaryDone.conversationVersion,continuation:ordinaryDone.operation.continuation};
  finish();
  await client.call('session.send',{threadId:formal,message:'Synthetic prior formal context',requestId:'formal-old'});finish();
  await wait(async()=>!(await client.call('session.refresh.status',{actorId:formal})).blockers.some(reason=>reason.includes('execution')));
  const task=(await client.call('todo.create',{actorId:ceo,ownerId:ceo,requestId:'task',title:'Synthetic new assignment',executionMode:'phases',phases:[{title:'Execute',assigneeId:ceo}]})).todo;
  await client.call('todo.delegate',{id:task.id,phaseId:task.phases[0].id,revision:task.revision,actorId:ceo,assigneeId:formal,instructions:'Synthetic assignment only',requestId:'delegate'});
  const formalDone=await wait(async()=>{const s=await client.call('session.refresh.status',{actorId:formal});if(['failed','uncertain'].includes(s.operation?.status))throw Error(JSON.stringify(s.operation));return s.operation?.bufferFrom&&s.operation.status==='completed'&&s;});
  assert.equal(formalDone.conversationVersion,2);assert.equal(formalDone.operation.taskId,task.id);assert(formalDone.operation.continuation.originalUID);
  evidence.formal={status:formalDone.operation.status,version:formalDone.conversationVersion,taskId:task.id,continuation:formalDone.operation.continuation};
  const operationCount=rows().filter(row=>row.method==='thread/start').length;
  await client.call('session.send',{actorId:sender,threadId:formal,message:'Mention '+task.id+' in a same-task followup',requestId:'same-task'});finish();
  await wait(()=>rows().some(row=>['turn/start','turn/steer'].includes(row.method)&&JSON.stringify(row.params.input).includes('same-task')));
  assert.equal(rows().filter(row=>row.method==='thread/start').length,operationCount);
  finish();
  const retryTarget=await create('Retry'), selectedPayload='Synthetic selected retry payload';
  await client.call('session.send',{threadId:retryTarget,message:'Synthetic retry original',requestId:'retry-origin'});
  await client.call('session.refresh.from',{actorId:retryTarget,startUID:'retry-origin',requestId:'retry-operation',decision:'new-topic'});
  assert.equal((await client.call('session.send',{threadId:retryTarget,message:selectedPayload,requestId:'lost-human'})).status,'queued');
  finish();
  const unknown=await wait(async()=>{const s=await client.call('session.refresh.status',{actorId:retryTarget,requestId:'retry-operation'});return s.operation?.status==='uncertain'&&s;});
  assert.equal(unknown.nextRequest,null);
  // Reuse normal explicit send, as Copy/Append-to-draft does; no new scheduler,
  // dedicated retry endpoint or old tool/business-operation replay.
  const retried=await client.call('session.send',{threadId:retryTarget,message:selectedPayload,requestId:'retry-explicit',acknowledgeUnconfirmed:true});
  assert(['started','steered'].includes(retried.status));
  const transmissions=rows().filter(row=>['turn/start','turn/steer'].includes(row.method)&&['lost-human','retry-explicit'].includes(row.params.clientUserMessageId));
  assert.equal(transmissions.length,2);assert(transmissions.every(row=>JSON.stringify(row.params.input).includes(selectedPayload)));
  evidence.explicitRedelivery={originalStatus:unknown.operation.status,retryStatus:retried.status,payloadTransmissions:2,automaticRetries:0};
  evidence.negative={uncertainThrows:true,proseTaskIDNoRefresh:true,originalQuestionSourcePreserved:true,newUserRequiresSelection:true,modelCalls:0,businessReplay:0}; evidence.status='passed';
} catch(error) { evidence.status='failed';evidence.error=String(error.stack||error);process.exitCode=1; }
finally {
  client.close(); child.kill('SIGTERM'); await exited;
  evidence.wallMs=Date.now()-began;evidence.logs=logs;evidence.calls=rows();fs.rmSync(root,{recursive:true,force:true});evidence.cleaned=true;
  if(output)fs.writeFileSync(output,JSON.stringify(evidence,null,2)); console.log(JSON.stringify({status:evidence.status,wallMs:evidence.wallMs,error:evidence.error,output}));
}
