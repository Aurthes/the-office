#!/usr/bin/env node
"use strict";
// Read only the existing numeric ledgers. Never opens native rollout bodies.
const fs = require("node:fs/promises");
const path = require("node:path");
function percentile(values) {
  const sorted = values.filter(Number.isFinite).sort((a,b) => a-b);
  return sorted.length ? { count: sorted.length, p50: sorted[Math.floor((sorted.length-1)*.5)], p90: sorted[Math.floor((sorted.length-1)*.9)], max: sorted.at(-1) } : { count: 0, p50: null, p90: null, max: null };
}
function union(intervals) {
  const sorted = intervals.filter(([a,b]) => Number.isFinite(a) && Number.isFinite(b) && b >= a).sort((a,b) => a[0]-b[0]);
  let total = 0, end = -Infinity;
  for (const [a,b] of sorted) { total += Math.max(0,b-Math.max(a,end)); end = Math.max(b,end); }
  return total;
}
function summarize(events, responses, { start, end, run, status = null }) {
  const eventTime = v => v.origin === "mcpReported" && v.sourceObservedAt ? v.sourceObservedAt : v.observedAt;
  const inside = v => Date.parse(eventTime(v)) >= start && Date.parse(eventTime(v)) < end;
  const uniqueEvents=new Map();let duplicateEvents=0;
  for(const event of events.filter(v=>v.measurementRun===run)) { const key=event.eventId||JSON.stringify(event);if(uniqueEvents.has(key))duplicateEvents++;uniqueEvents.set(key,event); }
  const all = [...uniqueEvents.values()], selected = all.filter(inside);
  const rows = new Map(); let duplicates = 0, conflicts = 0;
  for (const row of responses.filter(inside)) {
    const key = JSON.stringify([row.nativeThreadId,row.responseId]);
    if (rows.has(key)) { duplicates++; if (JSON.stringify(rows.get(key).usage) !== JSON.stringify(row.usage)) conflicts++; }
    rows.set(key,row);
  }
  const validUsage = new Map();
  const usage = { input:0,cachedInput:0,uncachedInput:0,output:0,total:0 };
  let invalidUsage = 0;
  for (const row of rows.values()) {
    const u=row.usage;
    if (!u || Object.keys(usage).some(k => !Number.isFinite(u[k])) || u.total !== u.input+u.output || u.input !== u.cachedInput+u.uncachedInput) { invalidUsage++; continue; }
    validUsage.set(JSON.stringify([row.nativeThreadId,row.responseId]),row);
    for (const k of Object.keys(usage)) usage[k]+=u[k];
  }
  const inventories = new Map();
  for (const v of all.filter(v => ["catalog","inventory"].includes(v.kind) && Date.parse(v.observedAt)<end)) {
    const key=JSON.stringify([v.kind,v.component,v.sourceHash]); const old=inventories.get(key);
    if (!old) inventories.set(key,{kind:v.kind,component:v.component,bytes:v.bytes,todoBytes:v.todoBytes,questionBytes:v.questionBytes,sharedBytes:v.sharedBytes,wrapperBytes:v.wrapperBytes,toolCount:v.toolCount,sourceHash:v.sourceHash,firstObservedAt:v.observedAt,lastObservedAt:v.observedAt,observations:1});
    else { old.lastObservedAt=v.observedAt; old.observations++; }
  }
  const bindings = new Map();
  for (const v of all) if(v.kind==="dispatch"&&v.dispatchAttemptId&&v.turnId&&v.nativeThreadId) bindings.set(v.dispatchAttemptId, { nativeThreadId:v.nativeThreadId,turnId:v.turnId,role:v.role,configuredModel:v.configuredModel,configuredEffort:v.configuredEffort });
  const supplied = { todo:0,question:0,shared:0,project:0,wrapper:0,unassigned:0,total:0 }, decisions={}; let componentPartitionUnknownEvents=0,injectionFailures=0, contextUnjoined=0;
  for (const v of selected.filter(v=>v.kind==="context")) {
    if(v.status==="decision") { const key=v.component+":"+(v.changed?"changed":"suppressed"); decisions[key]=(decisions[key]||0)+1; }
    if(v.status==="failed"&&v.changed) injectionFailures++;
    if(v.status!=="acknowledged"||!v.changed) continue;
    if(!bindings.has(v.dispatchAttemptId)) contextUnjoined++;
    if(v.component==="question") supplied.question+=v.bytes;
    else if(v.missingReason==="packetComponentParseUnavailable") { componentPartitionUnknownEvents++;supplied.shared+=v.sharedBytes||0;supplied.unassigned+=v.bytes-(v.sharedBytes||0); }
    else { supplied.todo+=v.todoBytes; supplied.shared+=v.sharedBytes; supplied.project+=v.projectBytes; supplied.wrapper+=v.wrapperBytes; }
    supplied.total+=v.bytes;
  }
  const dynamicInventory=new Map();
  for(const v of selected.filter(v=>v.kind==="context"&&v.status==="decision")) dynamicInventory.set(JSON.stringify([v.officeAgentId,v.component]),{officeAgentId:v.officeAgentId,component:v.component,bytes:v.bytes,todoBytes:v.todoBytes,sharedBytes:v.sharedBytes,projectBytes:v.projectBytes,wrapperBytes:v.wrapperBytes,observedAt:v.observedAt});
  const tools = {}, repeatedArgs=new Set(), repeatedResults=new Set(); let repeatedArgumentCalls=0,repeatedResultCalls=0;
  const shadowTasks=new Set();
  const shadow={ calls:0,oldBytes:0,candidateBytes:0,omittedRows:0,actualProjectionCalls:0 }, mcp = selected.filter(v=>v.kind==="mcp");
  for(const v of mcp) {
    const t=tools[v.tool] ||= { calls:0,errors:0,argumentBytes:0,resultBytes:0,wireBytes:0,unjoined:0,durations:[],gatewayDurations:[] };
    t.calls++;t.errors+=v.status==="error"?1:0;t.argumentBytes+=v.argumentBytes||0;t.resultBytes+=v.resultBytes||0;t.wireBytes+=v.wireBytes||0;t.unjoined+=v.joinLevel==="unjoined"?1:0;
    t.durations.push(v.durationMs);t.gatewayDurations.push(v.gatewayDurationMs);
    for (const [field,set,increment] of [["argumentFingerprint",repeatedArgs,()=>repeatedArgumentCalls++],["fingerprint",repeatedResults,()=>repeatedResultCalls++]]) {
      if(!v[field])continue;const k=JSON.stringify([v.processId,v.tool,v[field]]);if(set.has(k))increment();else set.add(k);
    }
    if(Number.isFinite(v.oldBytes)&&Number.isFinite(v.candidateBytes)) { if(v.taskId)shadowTasks.add(v.taskId);shadow.calls++;shadow.oldBytes+=v.oldBytes;shadow.candidateBytes+=v.candidateBytes;shadow.omittedRows+=v.omittedRows||0;shadow.actualProjectionCalls+=v.projectionEnabled?1:0; }
  }
  for(const t of Object.values(tools)) { t.serviceMs=percentile(t.durations);t.gatewayRoundTripMs=percentile(t.gatewayDurations);delete t.durations;delete t.gatewayDurations; }
  shadow.distinctKnownTasks=shadowTasks.size;shadow.taskIdentityMissingCalls=mcp.filter(v=>Number.isFinite(v.oldBytes)&&!v.taskId).length;
  shadow.savedBytes=shadow.oldBytes-shadow.candidateBytes;shadow.savedFraction=shadow.oldBytes?shadow.savedBytes/shadow.oldBytes:null;
  shadow.threshold={ minimumCalls:20,minimumSavedFraction:.10,baselineMustBeCompleteUtcDay:true };
  shadow.meetsVolumeThreshold=shadow.calls>=20&&shadow.savedFraction>=.10;
  const turnKey=v=>JSON.stringify([v.recorderSession,v.nativeThreadId,v.turnId]);
  const spanMap=new Map();
  for(const v of selected.filter(v=>v.kind==="toolSpan"&&Number.isFinite(v.intervalStartMs)&&Number.isFinite(v.intervalEndMs))) spanMap.set(JSON.stringify([turnKey(v),v.itemId,v.intervalStartMs,v.intervalEndMs]),v);
  const toolSpans=[...spanMap.values()];
  const turnMap=new Map();for(const v of selected.filter(v=>v.kind==="turn"&&v.operation==="completed")){const key=turnKey(v),previous=turnMap.get(key);if(!previous||!Number.isFinite(previous.durationMs))turnMap.set(key,v);}
  const turns=[...turnMap.values()],walls=[],unions=[],statuses={};let missingTurnStarts=0;
  for(const t of turns) {
    statuses[t.status]=(statuses[t.status]||0)+1;
    if(!Number.isFinite(t.durationMs)){missingTurnStarts++;continue;}walls.push(t.durationMs);
    const intervals=toolSpans.filter(v=>turnKey(v)===turnKey(t)).map(v=>[Math.max(v.intervalStartMs,t.intervalStartMs),Math.min(v.intervalEndMs,t.intervalEndMs)]);
    unions.push(union(intervals));
  }
  const seenStart=new Set(selected.filter(v=>v.kind==="turn"&&v.operation==="started").map(turnKey));
  const seenEnd=new Set(turns.map(turnKey));
  const roleUsage={},models={},turnCounts=new Map();let unmappedRoleResponses=0;
  const turnRoles = new Map([...bindings.values()].map(v=>[JSON.stringify([v.nativeThreadId,v.turnId]),v.role]));
  for(const row of validUsage.values()) {
    const role=turnRoles.get(JSON.stringify([row.nativeThreadId,row.turnId]))||"unrecorded";
    if(role==="unrecorded")unmappedRoleResponses++;
    const key=JSON.stringify([row.configuredModel||"unknown",row.configuredEffort||"unknown"]);models[key]=(models[key]||0)+1;
    const tk=JSON.stringify([row.nativeThreadId,row.turnId]);turnCounts.set(tk,(turnCounts.get(tk)||0)+1);
    const r=roleUsage[role] ||= {responses:0,input:0,cachedInput:0,uncachedInput:0,output:0,total:0};r.responses++;for(const k of Object.keys(usage))r[k]+=row.usage?.[k]||0;
  }
  const intensity={upToFiveObservedResponses:0,sixToTwentyObservedResponses:0,overTwentyObservedResponses:0};
  for(const n of turnCounts.values())intensity[n<=5?"upToFiveObservedResponses":n<=20?"sixToTwentyObservedResponses":"overTwentyObservedResponses"]++;
  const completeUtcDay=start%86400000===0&&end-start===86400000&&end<=Date.now();
  return { schemaVersion:1,measurementRun:run,window:{start:new Date(start).toISOString(),end:new Date(end).toISOString(),endExcluded:true},
    semantics:"Exact UTF-8 bytes and recorded usage, not component token/cache accounting or causal net cost. Wire and content bytes are separate, never summed. API reference prices do not represent subscription quota.",
    coverage:{events:selected.length,duplicateEvents,usageResponses:rows.size,validUsageResponses:validUsage.size,duplicates,conflicts,invalidUsage,unmappedRoleResponses,contextAcksWithoutTurnBinding:contextUnjoined,mcpWithoutNativeResponseIdentity:mcp.filter(v=>v.joinLevel!=="exactResponse").length,status,gaps:selected.filter(v=>v.kind==="gap").map(v=>({reason:v.reason,dropped:v.dropped})),releases:[...new Set(selected.map(v=>v.release))]},
    supplyAccount:{inventories:[...inventories.values()],latestDynamicInventory:[...dynamicInventory.values()],decisions,injectionFailures,componentPartitionUnknownEvents,acknowledgedNewBytes:supplied,bytesReconcile:supplied.total===supplied.todo+supplied.question+supplied.shared+supplied.project+supplied.wrapper+supplied.unassigned,actualProviderRetention:"unknown",componentCache:"unknown"},
    toolAccount:{completeUtcDay,eligibilityRequiresGapReview:true,tools,repeatedArgumentCalls,repeatedResultCalls,fingerprintComparisonScope:"same MCP process, same tool; identical does not imply unnecessary",shadow},
    workAccount:{usage,observedResponseIntensity:intensity,observedResponsesPerTurn:percentile([...turnCounts.values()]),configuredModelsAndEfforts:models,roles:roleUsage,turnsEnded:turns.length,statuses,turnWallMs:percentile(walls),firstOutputMs:percentile(selected.filter(v=>v.kind==="firstOutput").map(v=>v.firstOutputMs)),nativeToolSpanMs:percentile(toolSpans.map(v=>v.durationMs)),toolIntervalUnionPerEndedTurnMs:percentile(unions),usageIndexArrivalEvents:selected.filter(v=>v.kind==="usage").length,usageIndexArrivalDelayMs:percentile(selected.filter(v=>v.kind==="usage"&&v.sourceObservedAt).map(v=>Date.parse(v.observedAt)-Date.parse(v.sourceObservedAt))),usageIndexArrivalMeaning:"local index receipt minus saved source timestamp; not model sampling duration",
      nextPublicEventAfterToolMs:percentile(selected.filter(v=>v.kind==="boundary"&&v.operation==="nextPublicEventAfterTool").map(v=>v.durationMs)),missingTurnStarts,unfinishedOrCrossWindowStartedTurns:[...seenStart].filter(k=>!seenEnd.has(k)).length,responseSamplingBoundaries:{available:0,missing:rows.size,reason:"No reliable per-response sampling start/end in this app metadata"},remainingTurnWall:"model/network/other wait mixed; not management thinking time"} };
}
async function readLines(file, max=64*1024*1024) {
  let handle;try{handle=await fs.open(file,"r");}catch(e){if(e.code==="ENOENT")return{rows:[],malformed:0,bytes:0,missing:true};throw e;}
  try {const {size}=await handle.stat();if(size>max)throw new Error("Numeric shard exceeds bounded read limit");const buf=Buffer.alloc(size);let offset=0;while(offset<size){const {bytesRead}=await handle.read(buf,offset,size-offset,offset);if(!bytesRead)break;offset+=bytesRead;}let malformed=0;const rows=[];for(const line of buf.subarray(0,offset).toString("utf8").split("\n")){if(!line.trim())continue;try{rows.push(JSON.parse(line));}catch{malformed++;}}return {rows,malformed,bytes:offset};}finally{await handle.close();}
}
async function main(argv) {
  const args={};for(let i=0;i<argv.length;i+=2)args[argv[i].replace(/^--/,"")]=argv[i+1];
  const start=Date.parse(args.start),end=Date.parse(args.end);
  if(!args.data||!args.run||!Number.isFinite(start)||!Number.isFinite(end)||end<=start||end-start>3*86400000)throw new Error("Use --data OFFICE_RUNTIME --run RUN --start UTC_ISO --end UTC_ISO (at most 3 days)");
  const root=path.join(path.resolve(args.data),"token-usage"),dir=path.join(root,"management"),events=[],responses=[];const missingFiles=[];let malformed=0,readBytes=0;
  let names=[];try{names=await fs.readdir(dir);}catch(e){if(e.code!=="ENOENT")throw e;}
  for(const name of names.filter(v=>/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(v)).sort().slice(-7)){const r=await readLines(path.join(dir,name),32*1024*1024);events.push(...r.rows);malformed+=r.malformed;readBytes+=r.bytes;}
  for(let day=Math.floor(start/86400000)*86400000;day<end;day+=86400000){const r=await readLines(path.join(root,new Date(day).toISOString().slice(0,10)+".jsonl"));if(r.missing)missingFiles.push(new Date(day).toISOString().slice(0,10)+".jsonl");responses.push(...(r.rows||[]));malformed+=r.malformed||0;readBytes+=r.bytes||0;}
  let status=null;try{status=JSON.parse(await fs.readFile(path.join(dir,"status.json"),"utf8"));}catch{/* explicit missing status below */}
  const report=summarize(events,responses,{start,end,run:args.run,status});report.readReceipt={at:new Date().toISOString(),bytes:readBytes,malformedLines:malformed,missingUsageShards:missingFiles,usageScope:missingFiles.length?"incompleteObservedSubset":"retainedOfficeObservedSubset",frozenPerFileSize:true};console.log(JSON.stringify(report,null,2));
}
if(require.main===module)main(process.argv.slice(2)).catch(()=>{console.error("Could not read bounded Office management metadata. Check arguments and shard availability; no source bodies were read.");process.exitCode=1;});
module.exports={summarize,union,percentile,readLines};
