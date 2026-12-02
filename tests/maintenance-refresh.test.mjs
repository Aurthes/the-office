import { test } from 'node:test';
import { createRequire } from 'node:module';
import { runBatch } from '../scripts/refresh-office-conversations.mjs';
const require = createRequire(import.meta.url);
const {CodexSessionControls}=require('../server/codex-session-controls');
const assert = require('node:assert/strict');
const { CodexSessionRefresh } = require('../server/codex-session-refresh');
const { CodexMaintenanceRefresh } = require('../server/codex-maintenance-refresh');
function fixture(busy = false) {
  const row = { id:'worker', name:'Worker', codexThreadId:'old', settings:{accessMode:':workspace'}, workspace:'/work', conversationVersion:1, refreshOperations:{} };
  const state = { turnStateKnown:true, lastTurnId:'old-turn', activeTurnId:busy?'old-turn':null, turnStatus:busy?'inProgress':'completed', turnVersion:1, inputStopVersion:0, pendingSends:0, recovery:{} };
  const calls=[], starts=[], saved={revision:3,sections:{focus:'Keep existing job'}};
  const origin={questions:[{id:'original-q',sources:[{threadId:'worker',turnId:'old-turn',itemId:'source'}]}]};
  const store={data:{sessions:[row]},get:()=>row,save:()=>{},companyContext:()=>({role:'Worker'}),todoContext:()=>({phase:'active'}),sessionFolders:()=>['/work'],starting:new Set(),inflight:new Map(),mutableOperations:new Map(),pendingQuestions:()=>[]};
  const controls={state:()=>state,attach:async()=>false,refreshTurn:async()=>{},approvalCount:()=>0,questions:()=>[],cancelRetry:()=>{state.retry=null},client:{call:async(method,p)=>{calls.push({method,p}); if(method==='turn/interrupt'){state.activeTurnId=null;state.turnStatus='interrupted';state.turnVersion++}}},send:async(id,text,requestId,attachments,options)=>{options.dispatchGuard();starts.push({id,text,requestId,options});return {status:'started',turnId:'continued'}}};
  const native={ready:true,scopeGeneration:1,call:async(method,p)=>{calls.push({method,p});await f.onNative?.(method,p);if(method==='thread/turns/list')return {data:p.threadId==='old'&&!f.emptyHistory?[{id:'old-turn',status:state.turnStatus}]:[]};if(method==='thread/resume')return {model:'pinned',modelProvider:'openai',reasoningEffort:'high'};if(method==='thread/start')return {thread:{id:'new'},model:'pinned',modelProvider:'openai',reasoningEffort:'high'};if(method==='thread/inject_items')return {};throw Error(method)}};
  let reasons=[];
  const refresh=new CodexSessionRefresh({store,native,controls,states:{read:()=>saved},facts:()=>reasons,context:{packet:()=>({items:[{type:'developerMessage',content:[{type:'text',text:'saved state/task/identity'}]}]}),taskIds:()=>[]},committed:()=>Object.assign(state,{lastTurnId:null,activeTurnId:null,turnStatus:null,turnVersion:state.turnVersion+1})});
  const maintenance=new CodexMaintenanceRefresh({refresh,replyContext:{current:()=>origin},account:async()=>({loggedIn:true})});
  const input={actorId:'worker',threadId:'worker',requestId:'operation',mode:'include-busy',refreshPolicy:{replaceEmpty:true,keepTerminal:true,continueScheduled:true},resultPath:'/private/run/result.json'};
  const f={row,state,starts,calls,refresh,maintenance,input,origin,saved,block:value=>{reasons=value}};return f;
}
test('idle advances once and retains employee, State and read-only history without a model turn',async()=>{
  const f=fixture(), result=await f.maintenance.request(f.input);
  assert.equal(result.status,'completed');assert.equal(f.row.conversationVersion,2);assert.equal(f.row.id,'worker');assert.equal(f.saved.revision,3);
  assert.equal(f.row.previousConversations[0].nativeThreadId,'old');assert.deepEqual(f.row.previousConversations[0].turnIds,['old-turn']);assert.equal(f.starts.length,0);
  assert.deepEqual(await f.maintenance.request(f.input),result);assert.equal(f.calls.filter(c=>c.method==='thread/start').length,1);
});
test('batch replaces an existing conversation even when it has no turns', async () => {
  const f = fixture();
  f.emptyHistory = true;
  const result = await f.maintenance.request(f.input);
  assert.equal(result.status, 'completed');
  assert.equal(f.row.conversationVersion, 2);
  assert.equal(f.row.codexThreadId, 'new');
  assert.deepEqual(f.row.previousConversations[0].turnIds, []);
  assert.equal(f.starts.length, 0);
  const legacy = fixture();
  legacy.emptyHistory = true;
  delete legacy.input.refreshPolicy;
  const unchanged = await legacy.maintenance.request(legacy.input);
  assert.equal(unchanged.noChange, true);
  assert.equal(legacy.row.codexThreadId, 'old');
});
test('busy interrupts the observed turn, commits once, sends one control continuation with original Q/source',async()=>{
  const f=fixture(true);f.state.retry={};const result=await f.maintenance.request(f.input);
  assert.equal(result.status,'completed');assert.equal(result.continuation.turnId,'continued');assert.equal(f.state.retry,null);
  assert.deepEqual(f.calls.filter(c=>c.method==='turn/interrupt').map(c=>c.p.turnId),['old-turn']);assert.equal(f.starts.length,1);assert.deepEqual(f.starts[0].options.replyContext,f.origin);
  assert.match(f.starts[0].text,/result.json/);assert.equal(f.row.conversationVersion,2);assert.equal(f.row.refreshNextRequest,null);
  await f.maintenance.request(f.input);assert.equal(f.starts.length,1);
});
test('settles scheduled ownership only after a native continuation starts', async () => {
  const f = fixture(true);
  const settled = [];
  f.maintenance.schedules = {
    holdForRefresh(id, turnId) {
      assert.equal(id, 'worker');
      assert.equal(turnId, 'old-turn');
      return continuedTurnId => settled.push(continuedTurnId);
    },
  };
  const result = await f.maintenance.request(f.input);
  assert.equal(result.status, 'completed');
  assert.deepEqual(settled, ['continued']);
  assert.throws(() => f.maintenance.request({ ...f.input, refreshPolicy: { continueScheduled: false } }), /request ID conflict/);
});
test('idle-only and non-turn blockers do not interrupt or create candidates',async()=>{
  for(const kind of ['idle-only','voice','unknown']){
    const f=fixture(true);if(kind==='idle-only')f.input.mode=kind;else if(kind==='voice')f.block(['A voice call is starting or active']);else f.state.turnStateKnown=false;
    const result=await f.maintenance.request(f.input);assert(['blocked','skipped'].includes(result.status));assert.equal(f.calls.length,0);assert.equal(f.starts.length,0);assert.equal(f.row.codexThreadId,'old');
  }
});
test('Stop before mapping commit preserves old mapping and suppresses continuation',async()=>{
  const f=fixture(true);f.onNative=async method=>{if(method==='thread/inject_items'){f.state.inputStopVersion++;f.state.recovery.stopped=true;f.refresh.cancel('worker')}};
  const result=await f.maintenance.request(f.input);assert.equal(result.status,'failed');assert.equal(f.row.codexThreadId,'old');assert.equal(f.starts.length,0);assert.equal(f.state.recovery.stopped,true);
});
test('Stop after commit suppresses continuation while retaining committed mapping',async()=>{
  const f=fixture(true);f.refresh.committed=()=>{Object.assign(f.state,{lastTurnId:null,activeTurnId:null,turnStatus:null,inputStopVersion:1,recovery:{stopped:true}});f.refresh.cancel('worker')};
  const result=await f.maintenance.request(f.input);assert.equal(result.status,'cancelled');assert.equal(f.row.conversationVersion,2);assert.equal(f.starts.length,0);
});
test('lost continuation ACK is uncertain and repeated request never sends again',async()=>{
  const f=fixture(true);f.maintenance.refresh.controls.send=async()=>{f.starts.push({});throw Error('lost ACK')};
  const result=await f.maintenance.request(f.input);assert.equal(result.status,'uncertain');assert.equal(f.row.conversationVersion,2);assert.equal(f.starts.length,1);await f.maintenance.request(f.input);assert.equal(f.starts.length,1);
});
test('restart marks unfinished maintenance uncertain, keeps old mapping and does not send',()=>{
  const f=fixture();f.row.refreshOperations.lost={id:'lost',maintenance:true,status:'continuing',continuationRequestId:'lost-continue'};f.row.refreshNextRequest={id:'lost-continue',operationId:'lost'};
  new CodexMaintenanceRefresh({refresh:f.refresh,replyContext:{current:()=>null},account:async()=>({loggedIn:true})});assert.equal(f.row.refreshOperations.lost.status,'uncertain');assert.equal(f.starts.length,0);assert.equal(f.row.refreshNextRequest,null);
});
test('CLI snapshots selected inventory, runs invoker last, reads after loss without replay',async()=>{
  const mutations=[],saved=[];
  const result=await runBatch({plan:{runId:'run',actorId:'self',mode:'include-busy',resultPath:'/run/result.json'},save:value=>saved.push(structuredClone(value)),call:async(method,p)=>{
    if(method==='office.snapshot')return {agents:[{id:'self'},{id:'busy'},{id:'blocked'}]};
    if(method==='session.refresh.status')return {conversationVersion:1,nativeThreadId:'old',stateRevision:0};
    mutations.push(p);if(p.threadId==='busy')throw Error('lost transport');return {status:p.threadId==='blocked'?'blocked':'completed'};
  }});
  assert.deepEqual(mutations.map(p=>p.threadId),['busy','blocked','self']);assert(mutations.every(p=>p.mode==='include-busy'));assert.deepEqual(mutations[0].refreshPolicy,{replaceEmpty:true,keepTerminal:true,continueScheduled:true});assert.equal(result.targets[0].status,'uncertain');assert.equal(result.targets[1].status,'blocked');assert.equal(result.status,'finished');assert(saved.some(value=>value.targets.some(t=>t.status==='requesting')));
});

test('pending automatic recovery continues once in include-busy but idle-only leaves it alone',async()=>{
  for(const mode of ['include-busy','idle-only']){const f=fixture();f.state.turnStatus='failed';f.state.retry={turnId:'old-turn'};f.input.mode=mode;
    const r=await f.maintenance.request(f.input);assert.equal(r.status,mode==='include-busy'?'completed':'skipped');assert.equal(f.starts.length,mode==='include-busy'?1:0);assert.equal(Boolean(f.state.retry),mode==='idle-only');}
});
test('existing Stop plus still-active turn is blocked and never cleared',async()=>{
  const f=fixture(true);f.state.recovery.stopped=true;const r=await f.maintenance.request(f.input);assert.equal(r.status,'blocked');assert.equal(f.calls.length,0);assert.equal(f.starts.length,0);assert.equal(f.state.recovery.stopped,true);
});
test('Stop during async preflight cancels maintenance before an interrupt',async()=>{
  const f=fixture(true);f.controls=f.refresh.controls;f.controls.attach=async()=>{f.state.inputStopVersion++;f.state.recovery.stopped=true};const r=await f.maintenance.request(f.input);assert.equal(r.status,'cancelled');assert.equal(f.calls.length,0);assert.equal(f.starts.length,0);
});
test('stopped idle employee can refresh without starting or clearing Stop',async()=>{
  const f=fixture();f.state.recovery.stopped=true;f.row.recovery={stopped:true};const r=await f.maintenance.request(f.input);assert.equal(r.status,'completed');assert.equal(f.starts.length,0);assert.equal(f.state.recovery.stopped,true);assert.equal(f.row.recovery.stopped,true);
});
test('real Controls preserves Stop arriving after native start dispatch and interrupts only its returned turn',async()=>{
  let resolveStart,started;const dispatched=new Promise(resolve=>started=resolve),interrupts=[];
  const client={ready:true,call:async(method,p)=>{if(method==='thread/resume')return {};if(method==='thread/turns/list')return {data:[]};if(method==='turn/start'){started();return new Promise(resolve=>resolveStart=resolve)}if(method==='turn/interrupt'){interrupts.push(p.turnId);return {}}throw Error(method)}};
  const controls=new CodexSessionControls(client);controls.state('worker').settings={};
  const pending=controls.send('worker','Continue control','maintenance',[],{continuation:true,maintenanceContinuation:true,dispatchGuard:()=>{}});
  await dispatched;await controls.stop('worker');assert.equal(controls.state('worker').recovery.stopped,true);
  resolveStart({turn:{id:'returned-turn'}});await pending;assert.deepEqual(interrupts,['returned-turn']);assert.equal(controls.state('worker').recovery.stopped,true);controls.close();
});
test('real Controls does not schedule recovery for a maintenance-owned completion event',()=>{
  let held=true;
  const controls=new CodexSessionControls({ready:true},{},{maintenanceHeld:()=>held});
  const s=controls.state('worker');Object.assign(s,{activeTurnId:'old',lastTurnId:'old',turnStatus:'inProgress'});
  controls.handle({method:'turn/completed',params:{threadId:'worker',turn:{id:'old',status:'interrupted'}}});assert.equal(s.retry,undefined);
  held=false;controls.scheduleRetry('worker',{id:'old',status:'interrupted'});assert.equal(s.retry.turnId,'old');controls.close();
});
