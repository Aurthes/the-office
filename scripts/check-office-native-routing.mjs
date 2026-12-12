// Actual native lifecycle, disposable Office conversations, local model only.
import assert from 'node:assert/strict';
export async function checkNativeRouting({client, workspace, restart, setModelFixture, check, until}) {
  let held, release;
  let requests = 0, lastPayload;
  const finish = (response, id) => {
    const item={id:'msg_'+id,type:'message',role:'assistant',content:[{type:'output_text',text:'NATIVE_ROUTING_OK'}]};
    response.write(`data: ${JSON.stringify({type:'response.output_item.done',output_index:0,item})}\n\n`);
    response.end(`data: ${JSON.stringify({type:'response.completed',response:{id,output:[item],usage:{input_tokens:8,output_tokens:3,total_tokens:11}}})}\n\n`);
  };
  setModelFixture((payload,response) => {
    lastPayload=payload;
    const id='resp_routing_'+(++requests), last=[...(payload.input||[])].reverse().find(i=>i.role==='user');
    response.writeHead(200,{'content-type':'text/event-stream'});
    response.write(`data: ${JSON.stringify({type:'response.created',response:{id}})}\n\n`);
    // Steer can replace an in-flight model request within the same turn.
    if (/ROUTING_HOLD|ROUTING_BUSY|ROUTING_HUMAN_CORRECTION/.test(JSON.stringify(last))) {
      held=true; release=()=>finish(response,id); return;
    }
    finish(response,id);
  });
  const {project}=await client.call('project.create',{name:'Native routing fixture',rootPaths:[workspace],requestId:'routing-project'});
  const create=async name=>(await client.call('session.create',{name,projectId:project.id,requestId:name})).threadId;
  const target=await create('Native queue target'), sender=await create('Native queue sender');
  const inbox=()=>client.call('session.delivery',{actorId:sender,threadId:target});
  const status=async uid=>(await inbox()).deliveries.find(row=>row.deliveryId===uid);
  await client.call('session.send',{actorId:sender,threadId:target,message:'ROUTING_IDLE',requestId:'routing-idle'});
  await until(async()=> (await status('routing-idle'))?.status==='sent','Idle Agent input did not start');
  check('native turn/start accepts an idle Agent original',true);
  await until(async()=> (await client.call('session.attach',{threadId:target})).activeTurnId===null,'idle turn did not complete');
  const active=await client.call('session.send',{threadId:target,message:'ROUTING_HOLD',requestId:'routing-hold'});
  await until(()=>held,'local model hold was not reached');
  await client.call('session.settings.update',{threadId:target,settings:{queueMode:'queue'}});
  const queued=await client.call('session.send',{threadId:target,message:'ROUTING_QUEUED',requestId:'routing-queued'});
  assert.equal(queued.status,'queued'); assert(queued.queueId);
  await client.call('session.send',{actorId:sender,threadId:target,message:'ROUTING_BUSY',requestId:'routing-busy'});
  await until(async()=> (await status('routing-busy'))?.status==='sent','Busy Agent input did not steer');
  const steered=await status('routing-busy');
  assert.equal(steered.result.turnId,active.turnId); assert(!steered.result.queueId);
  assert.equal((await client.call('session.attach',{threadId:target})).activeTurnId,active.turnId);
  check('Agent input steers the active turn even with queued human input',true);
  await client.call('session.settings.update',{threadId:target,settings:{queueMode:'steer'}});
  const choices=await client.call('session.settings.choices',{threadId:target});
  const nextModel=choices.models.find(model=>model.id!=='gpt-6.1-sol'&&model.efforts.includes('high'));
  assert(nextModel,'local fixture requires an alternate model supporting high effort');
  await client.call('session.settings.update',{threadId:target,settings:{model:nextModel.id,effort:'high',accessMode:':read-only'}});
  assert.equal((await client.call('session.attach',{threadId:target})).activeTurnId,active.turnId);
  const human=await client.call('session.send',{threadId:target,message:'ROUTING_HUMAN_CORRECTION',requestId:'routing-human'});
  assert.equal(human.status,'steered'); assert.equal(human.turnId,active.turnId);
  check('human busy input retains native steer',true);
  const refresh=await client.call('session.refresh',{actorId:sender,threadId:target,requestId:'routing-refresh-held',expectedVersion:1,stateRevision:0});
  assert.notEqual(refresh.status,'completed');
  assert.match(JSON.stringify(refresh),/Earlier user input is pending or unconfirmed|Native queued or unconfirmed input/);
  check('explicit refresh cannot strand a native accepted queued original',true);
  release();
  let drained;
  await until(async()=> {
    const history=await client.call('session.history',{threadId:target,continuous:true});
    drained=history.messages.find(item=>item.role==='user' && item.clientId==='routing-queued');
    return drained?.turnId;
  },'Queued human input did not drain automatically');
  assert.notEqual(drained.turnId,active.turnId);
  check('actual native completion automatically drains queued human input into its own turn',true);
  await until(async()=> (await client.call('session.attach',{threadId:target})).activeTurnId===null,'queued turn did not finish');
  assert.equal(lastPayload.reasoning?.effort,'high'); assert.equal(lastPayload.model,nextModel.id);
  const permission=lastPayload.input.filter(item=>item.role==='developer'&&JSON.stringify(item).includes('permissions instructions')).map(item=>JSON.stringify(item)).join('\n');
  assert.match(permission,/read-only/);
  check('next native queued turn uses changed model/effort/read-only policy without disturbing the busy turn',true);
  await client.call('session.stop',{threadId:target}); const before=requests;
  await client.call('session.send',{actorId:sender,threadId:target,message:'ROUTING_STOP_HOLD',requestId:'routing-stop'});
  assert.equal((await status('routing-stop')).status,'pending'); assert.equal(requests,before);
  check('idle explicit Stop retains the original without native resume',true);
  await client.call('session.send',{threadId:target,message:'ROUTING_RESUME',requestId:'routing-resume'});
  await until(async()=> (await status('routing-stop'))?.status==='sent','Explicit human resume did not release the stopped original');
  const receipt=await status('routing-stop');
  await client.call('session.send',{actorId:sender,threadId:target,message:'ROUTING_STOP_HOLD',requestId:'routing-stop'});
  assert.deepEqual(await status('routing-stop'),receipt);
  check('explicit resume releases once and same-original retry reads the receipt',true);
  await until(async()=> (await client.call('session.attach',{threadId:target})).activeTurnId===null,'resumed turn did not finish');
  held=false;
  await client.call('session.send',{threadId:target,message:'ROUTING_HOLD active Stop',requestId:'routing-active-stop'});
  await until(()=>held,'active Stop fixture did not reach its local model hold');
  await client.call('session.stop',{threadId:target});
  await client.call('session.send',{actorId:sender,threadId:target,message:'After active Stop',requestId:'routing-after-stop'});
  assert.equal((await status('routing-after-stop')).status,'pending');
  const stopped=await client.call('session.attach',{threadId:target});
  assert.equal(stopped.activeTurnId,null); assert.equal(stopped.retryAt,null);
  check('active explicit Stop interrupts its turn and Agent mail cannot resume it',true);
  const approvalThread = await create('Native approval fixture');
  await client.call('session.settings.update', {threadId: approvalThread, settings: {accessMode: ':read-only'}});
  await client.call('session.subscribe', {threadId: approvalThread, subscriptionId: 'native-approval'});
  const callId = 'native-routing-approval';
  setModelFixture((payload, response) => {
    const id = 'resp_approval_' + (++requests);
    response.writeHead(200, {'content-type': 'text/event-stream'});
    const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
    emit({type: 'response.created', response: {id}});
    const input = payload.input || [];
    if (!JSON.stringify(input).includes("Request harmless approval") || input.some(item => item.type === 'function_call_output' && item.call_id === callId)) {
      finish(response, id);
      return;
    }
    // Codex reports an approval before any execution. The fixture always refuses this harmless command.
    const item = { id: 'fc_approval', type: 'function_call', name: 'exec_command', call_id: callId,
      arguments: JSON.stringify({ cmd: '/usr/bin/printf OFFICE_APPROVAL_FIXTURE',
        sandbox_permissions: 'require_escalated', justification: 'Disposable Office approval test' }) };
    emit({type: 'response.output_item.done', output_index: 0, item});
    emit({type: 'response.completed', response: {id, output: [item]}});
    response.end();
  });
  const initial = await client.call('session.send', {threadId: approvalThread, message: 'Request harmless approval', requestId: 'approval-input'});
  let approval;
  await until(() => {
    approval = client.events.filter(event => event.event === 'session.stream' && event.payload.subscriptionId === 'native-approval')
      .at(-1)?.payload.approvals.find(request => request.supported);
    return approval;
  }, 'Real native command approval did not appear');
  assert.equal(approval.kind, 'command');
  assert.match(JSON.stringify(approval.summary), /OFFICE_APPROVAL_FIXTURE/);
  assert(!('method' in approval) && !('params' in approval));
  const decision = approval.decisions.includes('decline') ? 'decline' : 'cancel';
  assert(approval.decisions.includes(decision));
  await assert.rejects(client.call('session.approval.reply', {threadId: sender, requestId: approval.requestId, decision}));
  const reply = {threadId: approvalThread, requestId: approval.requestId, decision};
  assert.equal((await client.call('session.approval.reply', reply)).status, 'submitted');
  await assert.rejects(client.call('session.approval.reply', reply));
  await until(async () => {
    const snapshot = await client.call('session.attach', {threadId: approvalThread});
    return !snapshot.approvals.length && !snapshot.activeTurnId;
  }, 'Native approval resolution not observed');
  check('actual native approval shows command details, rejects wrong session and duplicate, and resolves after one refusal', true);
  client = await restart();
  await client.call('session.subscribe', {threadId: approvalThread, subscriptionId: 'native-reconnect'});
  await until(() => client.events.some(event => event.event === 'session.stream' && event.payload.subscriptionId === 'native-reconnect'), 'No real Codex resubscription snapshot');
  const history = await client.call('session.history', {threadId: approvalThread, continuous: true});
  const original = history.messages.filter(item => item.role === 'user' && item.clientId === 'approval-input');
  assert.equal(original.length, 1);
  assert.equal(original[0].turnId, initial.turnId);
  check('actual native history and stream reconnect to the same Office conversation after restart', true);
  setModelFixture(null);
}
