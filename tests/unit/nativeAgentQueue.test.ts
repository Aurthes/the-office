// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {afterEach, expect, it, vi} from 'vitest';
const require=createRequire(import.meta.url);
const {CodexOfficeStore}=require('../../server/codex-office-store');
const {CodexSessionControls}=require('../../server/codex-session-controls');
const {OfficeReplyContext}=require('../../server/office-reply-context');
const {OfficeUserSends}=require('../../server/office-user-sends');
const roots:string[]=[];
afterEach(()=>{roots.splice(0).forEach(root=>fs.rmSync(root,{recursive:true,force:true}));vi.restoreAllMocks();});
function fixture(){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'native-agent-queue-'));roots.push(root);
 // Disk synchronization is exercised by the isolated integration fixture.
 const write=fs.writeFileSync;vi.spyOn(fs,'writeFileSync').mockImplementation((file,data,opts)=>write(file,data,opts&&typeof opts==='object'?{...opts,flush:false}:opts));
 let nextPolicy:Record<string,unknown>;
 const native={ready:true,call:vi.fn(async(method:string,p:Record<string,unknown>)=>{
  if(method==='thread/start')return {thread:{id:'fresh-native'}};
  if(method==='thread/settings/update') {nextPolicy={...p};store.handle({method:'thread/settings/updated',params:{threadId:p.threadId,threadSettings:nextPolicy}});return {};}
  if(method==='thread/queue/add')return {queuedSubmission:{id:'native-queue',clientUserMessageId:p.clientUserMessageId,input:p.input},nextPolicy};
  return {};
 })};
 const store=new CodexOfficeStore(root,native);store.ensureCeo();const row=store.data.sessions[0];row.codexThreadId='native';
 const replies=new OfficeReplyContext(root);
 const controls=new CodexSessionControls(store,()=>[],{replyContext:replies,nativeThread:()=>row.codexThreadId,conversationVersion:()=>1,idleDispatchAllowed:()=>false});
 controls.attaching.set(row.id,{ready:true,pending:Promise.resolve()});
 const originals=[{uid:'original',sourceKind:'agent',senderId:'sender',origin:'inbox',payload:{message:'Result',attachments:[],references:[]}}];
 return {root,native,store,row,controls,replies,originals};
}
it('busy/voice/readiness state cannot steer, interrupt or hold native Agent admission',async()=>{
 const f=fixture(), state=f.controls.state(f.row.id);state.activeTurnId='busy-turn';state.turnStateKnown=true;
 f.controls.options.editBlocked=()=>true;f.controls.options.features={voice:true};
 const result=await f.controls.enqueue(f.row.id,'Result','dispatch',{questions:[],deliveries:[]},f.originals);
 expect(result).toMatchObject({status:'queued',queueId:'native-queue'});
 expect(f.native.call.mock.calls.filter(([method])=>['turn/start','turn/steer','turn/interrupt','thread/inject_items'].includes(method))).toEqual([]);
 expect(state.activeTurnId).toBe('busy-turn');expect(f.replies.read(f.row.id).turnId).toBeNull();
});
it('Stop before admission or during preparation retains definitely unsent input',async()=>{
 const f=fixture();f.controls.state(f.row.id).recovery.stopped=true;
 await expect(f.controls.enqueue(f.row.id,'Result','dispatch',{},f.originals)).rejects.toMatchObject({nativeDispatchPrevented:true});
 expect(f.native.call).not.toHaveBeenCalled();
 f.controls.state(f.row.id).recovery.stopped=false;
 f.controls.options.composer={prepare:async()=>{f.controls.state(f.row.id).inputStopVersion=1;return {text:'Result',items:[]};}};
 await expect(f.controls.enqueue(f.row.id,'Result','dispatch',{},f.originals)).rejects.toMatchObject({nativeDispatchPrevented:true});
 expect(f.native.call).not.toHaveBeenCalled();
});
it('autonomous input binds exact captured Q/source/task before answers; later mutable focus cannot replace it',async()=>{
 const f=fixture();
 f.replies.record('sender',{id:'origin:human',turnId:'origin',role:'user',content:'Original goal'});
 const selected=await f.replies.context('sender',{questions:[{key:'q',summary:'Original goal'}],answering:['q'],requestId:'define'});
 const q=selected.context.questions[0];
 const context={questions:[q],deliveries:[{taskId:'task',phaseId:'phase',handoffId:'handoff',sender:{id:'sender'}}]};
 f.store.questionContext=()=>f.replies.forModel(f.row.id,'dispatch');
 f.store.todoContext=()=>({todoId:'current-task',runningPhaseId:'current-phase'});
 await f.controls.enqueue(f.row.id,'Result','dispatch',context,f.originals);
 const queueCall=f.native.call.mock.calls.find(([method])=>method==='thread/queue/add');
 const input=queueCall?.[1].input as Array<{text:string}>;
 const snapshot=JSON.parse(input.at(-1)!.text.replace(/^<office_message_identity>|<\/office_message_identity>$/g,'')).capturedContext;
 expect(snapshot.project).toContain('current-task');
 expect(snapshot.questions).toContain(q.id);
 expect(snapshot.questions).toContain('Original goal');
 expect(snapshot.questions).toContain('handoff');
 expect(snapshot.questions).not.toContain('replaces earlier Office Q reply-expression requirements');
 expect(snapshot.project).not.toMatch(/Current Office collaboration guideline|Current Department Head identity|Treat agents as capable colleagues|You are a department manager/);
 const onTurn=vi.fn();f.store.onTurnDispatch=onTurn;
 f.replies.record(f.row.id,{id:'other:human',turnId:'other',role:'user',content:'Unrelated human input'});
 const mapped=f.store.handle({method:'item/started',params:{threadId:'native',turnId:'autonomous',item:{type:'userMessage',id:'input',clientId:'dispatch',content:[{type:'text',text:'Result'}]}}});
 f.controls.handle(mapped);
 f.replies.record(f.row.id,{id:'autonomous:answer',turnId:'autonomous',role:'assistant',content:'Answer'});
 expect(onTurn).toHaveBeenCalledWith(expect.objectContaining({turnId:'autonomous',taskId:'task',phaseId:'phase',handoffId:'handoff',questionIds:[q.id]}));
 expect(f.replies.read(f.row.id).answers['autonomous:answer'].questions[0]).toMatchObject({id:q.id,sources:[expect.objectContaining({threadId:'sender',turnId:'origin',itemId:'human'})]});
 expect(f.native.call.mock.calls.some(([method])=>method==='thread/inject_items')).toBe(false);
 expect(f.store.nativeQueueOutstanding(f.row.id)).toBe(true);
 const wrong={method:'turn/completed',params:{threadId:'native',turn:{id:'previous',status:'completed'}}};
 f.store.handle(wrong);
 expect(f.store.nativeQueueOutstanding(f.row.id)).toBe(true);
 // Seeing the same native item a second time must not publish a second claim.
 f.store.handle({method:'item/completed',params:{threadId:'native',turnId:'autonomous',item:{type:'userMessage',clientId:'dispatch'}}});
 expect(onTurn).toHaveBeenCalledTimes(1);
 f.store.handle({method:'turn/completed',params:{threadId:'native',turn:{id:'autonomous',status:'completed'}}});
 expect(f.store.nativeQueueOutstanding(f.row.id)).toBe(false);
});

it('fresh queue-first and changed existing configuration govern the next autonomous native turn',async()=>{
 const f=fixture();f.row.codexThreadId=null;f.row.settings={model:'model-a',effort:'high',accessMode:':workspace'};
 f.store.sessionFolders=()=>[f.root,'/additional/root'];
 await f.controls.enqueue(f.row.id,'First','first',{questions:[]},f.originals);
 let policy=f.native.call.mock.results.filter((_,i)=>f.native.call.mock.calls[i][0]==='thread/queue/add').at(-1);
 expect((await policy?.value).nextPolicy).toMatchObject({model:'model-a',effort:'high',approvalPolicy:'on-request',sandboxPolicy:{type:'workspaceWrite',writableRoots:[f.root,'/additional/root'],networkAccess:false}});
 f.store.choices=async()=>({models:[{id:'model-b',efforts:['low'],defaultEffort:'low'}],accessModes:[{id:':read-only',allowed:true}]});
 await f.store.updateSettings(f.row.id,{model:'model-b',effort:'low',accessMode:':read-only'});
 await f.controls.enqueue(f.row.id,'Second','second',{questions:[]},[{...f.originals[0],uid:'second'}]);
 policy=f.native.call.mock.results.filter((_,i)=>f.native.call.mock.calls[i][0]==='thread/queue/add').at(-1);
 expect((await policy?.value).nextPolicy).toMatchObject({model:'model-b',effort:'low',approvalPolicy:'on-request',sandboxPolicy:{type:'readOnly'}});
 expect(f.native.call.mock.calls.some(([m])=>m==='turn/steer')).toBe(false);
});
it('exact queued item receipt repairs the real fresh-thread buffer; queue ACK alone cannot authorize refresh',async()=>{
 const f=fixture();f.row.codexThreadId=null;
 const journal=new OfficeUserSends(f.root);f.controls.options.userJournal=journal;
 try {
  const originals=[{...f.originals[0],context:{questions:[{id:'original-q',sources:[{threadId:'sender',turnId:'origin',itemId:'human'}]}]}}];
  await f.controls.enqueue(f.row.id,'Result','dispatch',{questions:[]},originals);
  const boundary={epoch:f.controls.state(f.row.id).historyEpoch,nativeThreadId:'fresh-native'};
  expect(()=>journal.suffix(f.row.id,'original',boundary)).toThrow(/complete message range/);
  const mapped=f.store.handle({method:'item/started',params:{threadId:'fresh-native',turnId:'autonomous',item:{type:'userMessage',id:'input',clientId:'dispatch',content:[{type:'text',text:'Result'}]}}});
  f.controls.handle(mapped);
  f.controls.handle({method:'turn/completed',params:{threadId:f.row.id,turn:{id:'autonomous',status:'completed'}}});
  expect(journal.suffix(f.row.id,'original',boundary)[0]).toMatchObject({uid:'original',turnId:'autonomous',nativeThreadId:'fresh-native',context:originals[0].context});
 } finally {journal.close();}
});
it('a late autonomous queued start respects Stop and cannot interrupt a different turn',async()=>{
 const f=fixture(), state=f.controls.state(f.row.id);state.recovery.stopped=true;state.activeTurnId='late-queued';
 await f.controls.queuedInputAccepted(f.row.id,'dispatch',{turnId:'late-queued'});
 expect(f.native.call).toHaveBeenCalledWith('turn/interrupt',expect.objectContaining({turnId:'late-queued'}));
 expect(state.recovery.stopped).toBe(true);
 state.activeTurnId='different-turn';await f.controls.queuedInputAccepted(f.row.id,'dispatch',{turnId:'old-queued'});
 expect(f.native.call.mock.calls.filter(([m])=>m==='turn/interrupt')).toHaveLength(1);
});

it('history-only exact native receipt repairs the real journal without live events or opening UI history',async()=>{
 const f=fixture();f.row.codexThreadId=null;
 const journal=new OfficeUserSends(f.root);f.controls.options.userJournal=journal;
 try {
  const originals=[{...f.originals[0],context:{questions:[{id:'original-q',sources:[{threadId:'sender',turnId:'origin',itemId:'human'}]}]}}];
  await f.controls.enqueue(f.row.id,'Result','dispatch',{questions:[]},originals);
  const boundary={epoch:f.controls.state(f.row.id).historyEpoch,nativeThreadId:'fresh-native'};
  expect(()=>journal.suffix(f.row.id,'original',boundary)).toThrow(/complete message range/);
  const native=f.native.call.getMockImplementation()!;
  f.native.call.mockImplementation(async(method,params)=>{
   if(method==='thread/queue/list')return {data:[],nextCursor:null} as never;
   if(method==='thread/turns/list')return {data:[{id:'completed-native',status:'completed',items:[{type:'userMessage',id:'historical-item',clientId:'dispatch',content:[{type:'text',text:'Result'}]}]}]} as never;
   return native(method,params);
  });
  const accepted=await f.controls.queueReceipt(f.row.id,'dispatch');
  expect(accepted).toMatchObject({status:'accepted',turnId:'completed-native',nativeThreadId:'fresh-native'});
  expect(journal.suffix(f.row.id,'original',boundary)[0]).toMatchObject({uid:'original',turnId:'completed-native',nativeThreadId:'fresh-native',context:originals[0].context});
  expect(f.row.queuedInputs.dispatch).toBeUndefined();
  expect(f.controls.state(f.row.id).items.size).toBe(0);
  expect(f.native.call.mock.calls.filter(([m])=>m==='thread/queue/add')).toHaveLength(1);
 } finally {journal.close();}
});

it('keeps an unconfirmed native submission outstanding rather than interpreting absence as drain',async()=>{
 const f=fixture(), native=f.native.call.getMockImplementation()!;
 f.native.call.mockImplementation(async(method,params)=>{
   if(method==='thread/queue/add')throw new Error('Lost native queue ACK');
   if(method==='thread/queue/list'||method==='thread/turns/list')return {data:[],nextCursor:null} as never;
   return native(method,params);
 });
 await expect(f.controls.enqueue(f.row.id,'Result','dispatch',{},f.originals)).rejects.toThrow(/Lost native queue ACK/);
 expect(await f.controls.queueReceipt(f.row.id,'dispatch')).toBeNull();
 f.store.handle({method:'turn/completed',params:{threadId:'native',turn:{id:'another-turn',status:'completed'}}});
 expect(f.store.nativeQueueOutstanding(f.row.id)).toBe(true);
 expect(f.native.call.mock.calls.filter(([method])=>method==='thread/queue/add')).toHaveLength(1);
});
