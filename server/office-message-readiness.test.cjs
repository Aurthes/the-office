const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {messageWaitReasons}=require('./office-message-readiness');
const {OfficeDelivery}=require('./office-delivery');
function fixture(){
 const state={activeTurnId:null,retry:false,recovery:{stopped:false}};
 const env={refresh:{held:()=>false},userSends:{blocked:()=>false},reservation:{held:false},stopping:false,native:{ready:true},store:{starting:new Set(),pendingQuestions:()=>[],isBusy:()=>true},controls:{state:()=>state,approvalCount:()=>0,questions:()=>[]},voice:{active:null}};
 return {env,state};
}
test('open shell survives one original send/ACK; active turn still waits and exposes source reason',async()=>{
 const {env,state}=fixture(), terminal={running:true,pid:123};
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'message-ready-'));let sends=0;
 const reasons=()=>messageWaitReasons(env,'target');
 const d=new OfficeDelivery({directory:dir,sources:()=>[],update:()=>{},waitReasons:reasons,canSend:async()=>!reasons().length,send:async(id,msg,request,context,urgent,inputs)=>{
   assert.deepEqual(reasons(),[]);assert.equal(terminal.running,true);assert.equal(inputs[0].uid,'original');assert.deepEqual(context.questions,[{id:'Q',sources:[{itemId:'source'}]}]);sends++;return {turnId:'accepted',status:'started'};
 },receipt:async()=>null});
 try {
 state.activeTurnId='busy';d.enqueue({requestId:'original',recipient:'target',sender:{id:'sender'},message:'hello',context:{questions:[{id:'Q',sources:[{itemId:'source'}]}]}});
 await d.flush();assert.equal(sends,0);assert.equal(d.status('sender')[0].lastWait.sourceUID,'original');assert.deepEqual(d.summary('target').waits[0].reasons,['active-turn']);
 state.activeTurnId=null;await d.flush();await d.flush();assert.equal(sends,1);assert.equal(d.status('sender')[0].status,'sent');assert.equal(terminal.pid,123);assert.equal(terminal.running,true);
 } finally{d.close();fs.rmSync(dir,{recursive:true,force:true});}
});
for(const [reason,change] of [
 ['refresh-held',e=>e.refresh.held=()=>true],['user-input-unconfirmed',e=>e.userSends.blocked=()=>true],['backend-reserved',e=>e.reservation.held=true],['gateway-stopping',e=>e.stopping=true],['native-not-ready',e=>e.native.ready=false],['active-voice',e=>e.voice.active={threadId:'target'}],['turn-starting',e=>e.store.starting.add('target')],['retry',(e,s)=>s.retry=true],['stopped',(e,s)=>s.recovery.stopped=true],['pending-question',e=>e.store.pendingQuestions=()=>[{}]],['approval',e=>e.controls.approvalCount=()=>1],['user-input-required',e=>e.controls.questions=()=>[{submitted:false}]],
])test(reason+' still blocks normal dispatch',()=>{const {env,state}=fixture();change(env,state);assert.deepEqual(messageWaitReasons(env,'target'),[reason]);});
test('wait diagnostics are bounded and deduplicate unchanged attempts',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'message-wait-'));const d=new OfficeDelivery({directory:dir,sources:()=>[],update:()=>{}});
 try{d.recordWait('target',Array.from({length:105},(_,i)=>({id:String(i)})),'source-selection',['ordinary-messages-first']);assert.equal(d.data.waits.length,100);const t=d.waitFor('target','104').time;d.recordWait('target',[{id:'104'}],'source-selection',['ordinary-messages-first']);assert.equal(d.waitFor('target','104').time,t);}finally{d.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('actual gateway front and final gates ignore busy shells, recheck active state after attach',async()=>{
 const {env,state}=fixture();let duringAttach=false;
 env.controls.attach=async()=>{if(duringAttach)state.activeTurnId='started-while-awaiting';};env.controls.refreshTurn=async()=>{};
 const source=fs.readFileSync(path.join(__dirname,'codex-office-gateway.js'),'utf8');
 const start=source.indexOf('  canSend: async id => {',source.indexOf('delegation = new OfficeDelegation'));
 const body=source.slice(start,source.indexOf('  send:',start)).trim().replace(/^canSend: /,'').replace(/,$/,'');
 const reasons=id=>messageWaitReasons(env,id);
 const canSend=Function('normalMessageWaitReasons','controls','account','return ('+body+')')(reasons,env.controls,async()=>({loggedIn:true}));
 const finalBody=source.match(/controls.options.idleDispatchAllowed = (id => [^;]+);/)[1];
 const final=Function('normalMessageWaitReasons','return ('+finalBody+')')(reasons);
 assert.equal(env.store.isBusy('target'),true);assert.equal(await canSend('target'),true);assert.equal(final('target'),true);
 duringAttach=true;assert.equal(await canSend('target'),false);assert.equal(final('target'),false);
});
test('final rejection records the claimed source, returns it pending, never marks uncertain',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'message-final-'));
 const d=new OfficeDelivery({directory:dir,sources:()=>[],update:()=>{},canSend:async()=>true,waitReasons:()=>['active-turn'],send:async()=>({status:'busy'}),receipt:async()=>null});
 try{d.enqueue({requestId:'original',recipient:'target',sender:{id:'sender'},message:'hello'});await d.flush();assert.equal(d.pending('target')[0].id,'original');assert.equal(d.status('sender')[0].lastWait.gate,'final-idle');assert.deepEqual(d.status('sender')[0].lastWait.reasons,['active-turn']);assert.equal(d.summary('target').uncertain,0);}finally{d.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('admission exception retains pending source and exposes exact bounded failure',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'message-admission-'));
 const source={id:'task-original',recipient:'target',sender:{id:'sender'},taskId:'task',hash:'hash',state:'pending',context:{role:'worker'},message:'hello'};
 const d=new OfficeDelivery({directory:dir,sources:()=>[source],update:()=>{},canSend:async()=>true,send:async()=>assert.fail('no native send')});
 d.beforeRefreshDispatch=async()=>{throw Error('Original input expired');};
 try{await assert.rejects(d.drain('target'),/Original input expired/);assert.equal(source.state,'pending');assert.deepEqual(d.summary('target').waits[0].reasons,['Original input expired']);assert.equal(d.summary('target').waits[0].sourceUID,'task-original');}finally{d.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('durable incoming view is readable under every gate and never dispatches or rewrites source identity',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'message-incoming-'));let sends=0;
 const context={questions:[{id:'Q',sources:[{itemId:'source'}]}],handoffId:'handoff'};
 const d=new OfficeDelivery({directory:dir,sources:()=>[],update:()=>{},canSend:async()=>false,waitReasons:()=>['stopped'],send:async()=>sends++});
 try{d.enqueue({requestId:'original',recipient:'target',sender:{id:'sender',name:'Colleague'},message:'Visible immediately',context});
 assert.equal(d.incoming('target').messages[0].message,'Visible immediately');assert.equal(d.incoming('other').messages.length,0);await d.flush();assert.equal(sends,0);assert.deepEqual(d.data.messages.original.context,context);
 const again=new OfficeDelivery({directory:dir,sources:()=>[],update:()=>{}});assert.equal(again.incoming('target').messages[0].uid,'original');again.close();
 }finally{d.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('known positive receipts bridge native history lag without exposing another recipient or replay',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'message-accepted-'));
 const d=new OfficeDelivery({directory:dir,sources:()=>[],update:()=>{},canSend:async()=>true,send:async()=>({turnId:'accepted'})});
 try{d.enqueue({requestId:'original',recipient:'target',sender:{id:'sender'},message:'hello'});await d.flush();const page=d.incoming('target',null,['original']);assert.equal(page.messages.length,0);assert.equal(page.settled[0].state,'sent');assert.equal(page.settled[0].result.turnId,'accepted');assert.deepEqual(d.incoming('other',null,['original']).settled,[]);}finally{d.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('formal handoff ACK resolves its exact receipt without changing source/Q identity',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'task-incoming-'));
 const source={id:'handoff-original',recipient:'target',sender:{id:'manager'},taskId:'task',phaseId:'phase',handoffId:'handoff',hash:'hash',state:'pending',createdAt:1,context:{role:'worker',questions:[{id:'Q'}]},message:'Task message'};
 const before=JSON.stringify(source.context);const d=new OfficeDelivery({directory:dir,sources:()=>[source],update:(row,state)=>source.state=state,canSend:async()=>true,send:async()=>({turnId:'accepted'})});
 try{assert.equal(d.incoming('target').messages[0].handoffId,'handoff');await d.flush();const receipt=d.incoming('target',null,['handoff-original']).settled[0];assert.equal(receipt.state,'sent');assert.ok(receipt.batchId);assert.equal(receipt.result.turnId,'accepted');assert.equal(JSON.stringify(source.context),before);}finally{d.close();fs.rmSync(dir,{recursive:true,force:true});}
});
