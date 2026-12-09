// @vitest-environment node
/* eslint-disable @typescript-eslint/no-explicit-any */
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { WebSocketServer } from "ws";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const { ManagementMeasurements, candidateMutation, fixedInventory, packetParts, cleanEvent, createMcpReporter } = require("../../server/office-management-measurements");
const { handle } = require("../../server/office-todo-mcp");
const { WORKFLOW, TASK_WORKFLOW } = require("../../server/office-company");
const { CodexOfficeStore } = require("../../server/codex-office-store");
const { summarize, union, readLines } = require("../../scripts/report-office-management.js");
const roots: string[]=[];
afterEach(()=>{ for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true}); });
const root=()=>{const p=mkdtempSync(path.join(tmpdir(),"office-management-"));roots.push(p);return p;};
const bytes=(s:string)=>Buffer.byteLength(s);
const entry=(id:string,state="accepted",phaseId="phase-a",managerId="head",workerId="worker")=>({id,state,phaseId,managerId,workerId,delivery:{state:"sent"}});
const task=()=>({serverTime:123,todo:{id:"task",code:"T1",revision:7,executionMode:"phases",status:"running",ownerId:"head",handlingAgentId:"worker",reviewerId:null,phases:[{id:"phase-a",title:"Current",assigneeId:"worker",completedAt:null,status:"running",handoffId:"open"}],delegations:[entry("old"),entry("open","working"),entry("upstream","submitted","phase-a","ceo","head"),entry("new"),entry("other-route","recalled","phase-b")]}});
it("keeps open/nested/latest routes and explicitly requested old handoff, without changing source",()=>{
 const original=task(),before=JSON.stringify(original);
 const candidate=candidateMutation(original);
 expect(candidate.visible.todo.delegations.map((v:{id:string})=>v.id)).toEqual(["open","upstream","new","other-route"]);
 expect(candidate.visible.todo.historyOmitted).toBe(true);expect(candidate.omittedRows).toBe(1);
 expect(candidate.visible.todo.phases).toBe(original.todo.phases);expect(candidate.visible.todo.revision).toBe(7);
 expect(JSON.stringify(original)).toBe(before);
 expect(candidateMutation(original,{handoffId:"old"}).visible).toBe(original);
});
it("does not add omission flags or collapse distinct phase routes without an actual omission",()=>{
 const original={todo:{delegations:[entry("a"),entry("b","accepted","phase-b"),entry("c","working","phase-c")]}};
 expect(candidateMutation(original)).toEqual({visible:original,omittedRows:0});
});
it("splits fixed Q/company/task inventory without changing a single injected byte",()=>{
 const inventory=fixedInventory(WORKFLOW,TASK_WORKFLOW);
 expect(inventory.reduce((n:number,v:{bytes:number})=>n+v.bytes,0)).toBe(bytes(WORKFLOW+"\n"+TASK_WORKFLOW));
 expect(inventory.find((v:{component:string})=>v.component==="shared").bytes).toBeGreaterThan(0);
 expect(inventory.find((v:{component:string})=>v.component==="question").bytes).toBeLessThan(bytes(WORKFLOW));
});
it("reconciles exact UTF8 dynamic packet parts with shared/wrapper separated",()=>{
 const store=new CodexOfficeStore(root(),{});store.data.projects=[{id:"p",name:"Office",rootPaths:["/tmp"]}];
 const packet=store.contextPacket({id:"agent",projectId:"p",workspace:"/tmp",rootPaths:["/tmp"]},{tasks:{todoId:"测试",phases:[1]},questionContext:{answering:["q"]},company:{title:"Head"}});
 const parts=packetParts(packet);
 expect(parts.bytes).toBe(bytes(packet.contextText));expect(parts.todoBytes).toBe(bytes(JSON.stringify({todoId:"测试",phases:[1]})));
 expect(parts.todoBytes+parts.sharedBytes+parts.projectBytes+parts.wrapperBytes).toBe(parts.bytes);
 expect(parts.wrapperBytes).toBeGreaterThan(0);expect(parts.sharedBytes).toBe(0);
 expect(parts.missingReason).toBeUndefined();
});
it("drops content and refuses caller-invented native joins",async()=>{
 const directory=root(),meter=new ManagementMeasurements({directory,run:"test",now:()=>Date.parse("2026-11-28T12:00Z")});
 meter.fromMcp([{kind:"mcp",nativeThreadId:"native",turnId:"turn",responseId:"resp",officeAgentId:"agent",argumentBytes:20,body:"SECRET_BODY",arguments:{secret:"SECRET_BODY"},headers:{authorization:"SECRET_BODY"},fingerprint:"a".repeat(64)}]);
 await meter.close();
 const text=readFileSync(path.join(directory,"token-usage/management/2026-11-28.jsonl"),"utf8"),event=text.trim().split("\n").map((v:string)=>JSON.parse(v)).find((v:any)=>v.kind==="mcp");
 expect(text).not.toContain("SECRET_BODY");expect(event.joinLevel).toBe("unjoined");expect(event).not.toHaveProperty("nativeThreadId");expect(event.officeAgentId).toBe("agent");
 expect(cleanEvent({kind:"prompt",body:"secret"})).toBeNull();
});
it("bounds queue/disk, records gaps, and does not fail business on a persistence error",async()=>{
 const directory=root(),meter=new ManagementMeasurements({directory,run:"bounded",maxQueueBytes:900,maxDayBytes:50,now:()=>Date.parse("2026-11-28T12:00Z")});
 for(let i=0;i<10;i++)meter.record({kind:"mcp",resultBytes:20});
 await meter.close();
 const status=JSON.parse(readFileSync(path.join(directory,"token-usage/management/status.json"),"utf8"));
 expect(status.gaps.queueCapacity).toBeGreaterThan(0);expect(status.gaps.diskCapacity).toBeGreaterThan(0);
 const unavailable=new ManagementMeasurements({directory,run:"bad"});unavailable.directory=path.join(directory,"not-a-dir");writeFileSync(unavailable.directory,"fixture");unavailable.record({kind:"mcp"});
 await expect(unavailable.close()).resolves.toBeUndefined();expect(unavailable.gaps.persistenceUnavailable).toBeGreaterThan(0);
});
it("reports turn walls, first output and overlapping public tool spans in one clock domain",async()=>{
 const events:any[]=[],meter=new ManagementMeasurements({directory:root(),run:"clock"});let mono=0;
 // This clock test isolates persistence, covered by the filesystem cases.
 meter.flush=async()=>{};meter.mono=()=>mono;meter.record=(v:unknown)=>events.push(v);
 const send=(method:string,item?:unknown)=>meter.native({method,params:{threadId:"native",turnId:"turn",turn:{id:"turn",status:"completed"},delta:"visible",item}},"generation",{officeAgentId:"agent"});
 send("turn/started");mono=10;send("item/started",{id:"one",type:"mcpToolCall"});mono=15;send("item/started",{id:"two",type:"commandExecution"});mono=20;send("item/agentMessage/delta");mono=30;send("item/completed",{id:"one",type:"mcpToolCall"});mono=40;send("item/completed",{id:"two",type:"commandExecution"});mono=50;send("turn/completed");
 expect(events.find(e=>e.kind==="firstOutput").firstOutputMs).toBe(20);expect(events.find(e=>e.kind==="turn"&&e.operation==="completed").durationMs).toBe(50);
 expect(union(events.filter(e=>e.kind==="toolSpan").map(e=>[e.intervalStartMs,e.intervalEndMs]))).toBe(30);
 expect(events.filter(e=>e.kind==="toolSpan").reduce((n,e)=>n+e.durationMs,0)).toBe(45);
 await meter.close();
});
it("MCP shadow meters the final visible result without changing receipts or raw storage",async()=>{
 const original=task(),events:any[]=[],meter={enabled:true,record:(e:unknown)=>events.push(e),fingerprint:()=>"f".repeat(64)};
 const frame={id:1,method:"tools/call",params:{name:"todo_edit",arguments:{actorId:"agent",id:"task",revision:6}}};
 const response=await handle(frame,{call:async()=>original,meter,projectionEnabled:false});
 const visible=JSON.parse(response.content[0].text),event=events[0];
 expect(visible.todo.delegations).toHaveLength(5);expect(visible.todo).not.toHaveProperty("historyOmitted");
 expect(event.resultBytes).toBe(bytes(response.content[0].text));expect(event.oldBytes).toBe(event.resultBytes);expect(event.candidateBytes).toBeLessThan(event.oldBytes);expect(event.omittedRows).toBe(1);
 expect(event.argumentBytes).toBe(bytes(JSON.stringify(frame.params.arguments)));
 const enabled=await handle(frame,{call:async()=>original,meter,projectionEnabled:true});expect(JSON.parse(enabled.content[0].text).todo.delegations).toHaveLength(4);expect(original.todo.delegations).toHaveLength(5);
 const history=await handle({id:2,method:"tools/call",params:{name:"todo_get",arguments:{id:"task",includeHistory:true}}},{call:async()=>original,meter,projectionEnabled:true});
 expect(JSON.parse(history.content[0].text)).toEqual(original);
});
it("keeps Q compact receipts and original business errors; failure remains measurable",async()=>{
 const events:any[]=[],meter={enabled:true,record:(e:unknown)=>events.push(e),fingerprint:()=>"f".repeat(64)};
 const response=await handle({id:1,method:"tools/call",params:{name:"question_context",arguments:{answering:["q"]}}},{call:async()=>({answering:["q"],context:{secret:"hidden"}}),meter});
 expect(JSON.parse(response.content[0].text)).toEqual({answering:["q"]});expect(events[0].resultBytes).toBe(bytes(response.content[0].text));
 const error=await handle({id:2,method:"tools/call",params:{name:"todo_get",arguments:{id:"absent"}}},{call:async()=>{throw new Error("actual business error");},meter});
 expect(error).toEqual({isError:true,content:[{type:"text",text:"actual business error"}]});expect(events[1].status).toBe("error");expect(JSON.stringify(events)).not.toContain("actual business error");
});
it("catalog is discovery inventory, and observation transport failures never reject callers",async()=>{
 const events:any[]=[],meter={enabled:true,record:(e:unknown)=>events.push(e)};
 const response=await handle({method:"tools/list"},{meter});expect(events[0].operation).toBe("discoveredToNative");expect(events[0].bytes).toBe(bytes(JSON.stringify(response)));expect(events[0].todoBytes+events[0].questionBytes+events[0].sharedBytes+events[0].wrapperBytes).toBe(events[0].bytes);
 const reporter=createMcpReporter(()=>{throw new Error("offline");},{enabled:true,maxQueue:2});reporter.record({kind:"mcp"});reporter.record({kind:"mcp"});reporter.record({kind:"mcp"});
 await expect(reporter.flush()).resolves.toBeUndefined();
});
it("three-account report counts only successful changed supply, unions overlapping spans and leaves MCP unjoined",()=>{
 const common={measurementRun:"r",recorderSession:"s",observedAt:"2026-11-28T12:00:00Z",nativeThreadId:"n",turnId:"t"};
 const events=[{...common,kind:"context",dispatchAttemptId:"d",component:"projectPacket",status:"acknowledged",changed:true,bytes:100,todoBytes:40,sharedBytes:30,projectBytes:20,wrapperBytes:10},
 {...common,kind:"context",component:"question",status:"decision",changed:false,bytes:80},
 {...common,kind:"dispatch",dispatchAttemptId:"d",role:"Head"},
 {...common,kind:"turn",operation:"started"},{...common,kind:"turn",operation:"completed",status:"completed",durationMs:100,intervalStartMs:0,intervalEndMs:100},
 ...[[10,60],[30,80]].map(([a,b])=>({...common,kind:"toolSpan",durationMs:b-a,intervalStartMs:a,intervalEndMs:b})),
 {...common,kind:"mcp",tool:"todo_edit",joinLevel:"unjoined",oldBytes:100,candidateBytes:50,omittedRows:1,resultBytes:100}];
 const usage={input:100,cachedInput:80,uncachedInput:20,output:5,total:105};const rows=[{nativeThreadId:"n",turnId:"t",responseId:"resp",observedAt:common.observedAt,usage}];
 const r=summarize(events,[...rows,...rows],{start:Date.parse("2026-11-28Z"),end:Date.parse("2026-11-29Z"),run:"r"});
 expect(r.supplyAccount.acknowledgedNewBytes.total).toBe(100);expect(r.supplyAccount.bytesReconcile).toBe(true);expect(r.coverage.duplicates).toBe(1);expect(r.workAccount.usage).toEqual(usage);
 expect(r.workAccount.toolIntervalUnionPerEndedTurnMs.max).toBe(70);expect(r.toolAccount.shadow.meetsVolumeThreshold).toBe(false);expect(r.coverage.mcpWithoutNativeResponseIdentity).toBe(1);
});

it("preserves exact injection, suppression, task/Q-only refresh, rebind and failure hash semantics",async()=>{
 const client={ready:true,scopeGeneration:"g",call:vi.fn(async(method:string)=>method==="turn/start"?{turn:{id:"turn"}}:{})};
 const store=new CodexOfficeStore(root(),client);store.save=()=>{};
 const row={id:"agent",projectId:null,workspace:"/tmp",rootPaths:["/tmp"],codexThreadId:"native",settings:{accessMode:":workspace"},status:"idle"};store.data.sessions=[row];
 let taskId="t1",q="q1";store.todoContext=()=>({todoId:taskId});store.questionContext=()=>({answering:[q],context:{taskId,questions:[{id:q,summary:q}]}});store.agentStateContext=()=>({revision:0});store.companyContext=()=>({title:"Head"});
 const meter={enabled:true,context:vi.fn(),record:vi.fn()};store.managementMeasurements=meter;
 const expected=store.contextPacket(row,{tasks:{todoId:taskId},questionContext:{answering:[q],context:{taskId,questions:[{id:q,summary:q}]}},company:{title:"Head"},agentState:{revision:0},rebound:true});
 await store.call("turn/start",{threadId:"agent",input:[]});
 const injected=()=>client.call.mock.calls.filter(([method]:[string])=>method==="thread/inject_items") as any[];
 expect(injected()[0][1].items.map((v:any)=>v.content[0].text)).toEqual([...expected.slices.map((s:any)=>s.text),expected.questionText]);
 await store.call("turn/start",{threadId:"agent",input:[]});expect(injected()).toHaveLength(1);
 // Changing tasks (without touching company or agentState) re-injects only changed slices, never company/agentState.
 taskId="t2";store.questionContext=()=>({answering:[q],context:{taskId:"t1",questions:[{id:q,summary:q}]}});
 await store.call("turn/start",{threadId:"agent",input:[]});
 expect(injected()[1][1].items).toHaveLength(1);
 expect(injected()[1][1].items[0].content[0].text).toContain('"todoId":"t2"');
 expect(injected()[1][1].items[0].content[0].text).not.toContain('"title":"Head"');
 expect(injected()[1][1].items[0].content[0].text).not.toContain('"agentState"');
 q="q2";store.questionContext=()=>({answering:[q],context:{taskId:"t2",questions:[{id:q,summary:q}]}});
 await store.call("turn/start",{threadId:"agent",input:[]});expect(injected()[2][1].items).toHaveLength(1);expect(injected()[2][1].items[0].content[0].text).toContain('"answering":["q2"]');
 row.codexThreadId="rebound";await store.call("turn/start",{threadId:"agent",input:[]});expect(injected()[3][1].items).toHaveLength(4);
 const hash=store.get("agent").questionContextHash;q="q3";client.call.mockImplementation(async(method:string)=>{if(method==="thread/inject_items")throw new Error("injection failed");return {turn:{id:"turn"}};});
 await expect(store.call("turn/start",{threadId:"agent",input:[]})).rejects.toThrow("injection failed");expect(store.get("agent").questionContextHash).toBe(hash);
 expect(meter.context.mock.calls.some((v:any[])=>v.at(-1)==="failed")).toBe(true);expect(meter.record.mock.calls.some(([v]:any[])=>v.status==="failedOrUnknown")).toBe(true);
 // Telemetry failure must not become a dispatch failure.
 meter.context.mockImplementation(()=>{throw new Error("meter offline");});meter.record.mockImplementation(()=>{throw new Error("meter offline");});client.call.mockImplementation(async(method:string)=>method==="turn/start"?{turn:{id:"turn"}}:{});
 await expect(store.call("turn/start",{threadId:"agent",input:[]})).resolves.toEqual({turn:{id:"turn"}});
});

// External local stdio/WS connection budget declared before execution: 2s.
// This integration includes a real Node process and socket handshake, not a unit performance exemption.
it("stdio/WS integration records the final model receipt via a separate authenticated observation connection",async()=>{
 const directory=root(),meter=new ManagementMeasurements({directory,run:"integration"}),server=new WebSocketServer({port:0,host:"127.0.0.1"});
 await once(server,"listening");const address=server.address() as {port:number};let observationBatches=0;
 server.on("connection",ws=>{let authenticated=false;ws.on("message",raw=>{
   const f=JSON.parse(String(raw));let payload;
   if(f.method==="connect"){authenticated=f.params.auth.token==="fixture-key";payload={};}
   else if(!authenticated){ws.send(JSON.stringify({type:"res",id:f.id,ok:false,error:{message:"unauthenticated"}}));return;}
   else if(f.method==="office.usage.management.observe"){observationBatches++;payload=meter.fromMcp(f.params.events);}
   else if(f.method==="todo.edit")payload=task();
   else throw new Error("Unexpected fixture method");
   ws.send(JSON.stringify({type:"res",id:f.id,ok:true,payload}));
 });});
 const child=spawn(process.execPath,[path.resolve("server/office-todo-mcp.js")],{env:{...process.env,OFFICE_TASK_GATEWAY_URL:`ws://127.0.0.1:${address.port}`,OFFICE_TASK_GATEWAY_TOKEN:"fixture-key",OFFICE_MANAGEMENT_MEASUREMENT_RUN:"integration",OFFICE_MUTATION_HANDOFF_PROJECTION:"0"},stdio:["pipe","pipe","ignore"]});
 const lines=createInterface({input:child.stdout}),first=once(lines,"line"),exited=once(child,"exit");
 try{
   child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"todo_edit",arguments:{actorId:"agent",id:"task",revision:6}}})+"\n");
   const [line]=await first,response=JSON.parse(line);expect(JSON.parse(response.result.content[0].text).todo.delegations).toHaveLength(5);
   child.stdin.end();expect((await exited)[0]).toBe(0);await meter.close();
   const file=readdirSync(path.join(directory,"token-usage/management")).find((v:string)=>v.endsWith(".jsonl"))!;
   const events=readFileSync(path.join(directory,"token-usage/management",file),"utf8").trim().split("\n").map((v:string)=>JSON.parse(v));
   const event=events.find((v:any)=>v.kind==="mcp");expect(observationBatches).toBe(1);expect(event.resultBytes).toBe(bytes(response.result.content[0].text));expect(event.joinLevel).toBe("unjoined");expect(event.sourceObservedAt).toBeTruthy();expect(event.omittedRows).toBe(1);
 }finally{child.stdin.end();if(child.exitCode===null)child.kill("SIGTERM");lines.close();for(const ws of server.clients)ws.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));await meter.close();}
},2000);

it("reads only bounded numeric shards and distinguishes missing from malformed",async()=>{
 const p=path.join(root(),"numbers.jsonl");writeFileSync(p,'{"kind":"fixture"}\nnot-json\n');
 const read=await readLines(p);expect(read.rows).toEqual([{kind:"fixture"}]);expect(read.malformed).toBe(1);
 expect((await readLines(p+"-absent")).missing).toBe(true);
 await expect(readLines(p,1)).rejects.toThrow("bounded read limit");
});

it("ignores a private flag from another run",async()=>{
 const directory=root(),meter=new ManagementMeasurements({directory,run:"control"});await meter.flush();
 const file=path.join(directory,"token-usage/management/control.json");
 writeFileSync(file,JSON.stringify({measurementRun:"other",projectionEnabled:true}));meter.record({kind:"gap",reason:"fixture"});await meter.flush();expect(meter.projectionEnabled).toBe(false);
 await meter.close();
});
it("propagates projection and stops collection through the same run without restarting business",async()=>{
 const directory=root(),folder=path.join(directory,"token-usage/management");mkdirSync(folder,{recursive:true});const file=path.join(folder,"control.json");
 writeFileSync(file,JSON.stringify({measurementRun:"control",projectionEnabled:true}));
 const meter=new ManagementMeasurements({directory,run:"control"});await meter.flush();expect(meter.projectionEnabled).toBe(true);
 const reporter=createMcpReporter(async()=>meter.fromMcp([]),{enabled:true,run:"control"});reporter.record({kind:"mcp"});await reporter.flush();expect(reporter.projectionEnabled).toBe(true);
 writeFileSync(file,JSON.stringify({measurementRun:"control",projectionEnabled:true,collectionEnabled:false}));meter.record({kind:"gap",reason:"fixture"});await meter.flush();reporter.record({kind:"mcp"});await reporter.flush();expect(reporter.enabled).toBe(false);expect(reporter.projectionEnabled).toBe(true);
 await meter.close();
});

it("marks an unrecognized context partition unknown rather than claiming zero mechanism content",()=>{
 const parts=packetParts({contextText:"unrecognized future packet"});expect(parts.missingReason).toBe("packetComponentParseUnavailable");
 const event={...parts,kind:"context",component:"projectPacket",status:"acknowledged",changed:true,measurementRun:"r",observedAt:"2026-11-28T12:00:00Z"};
 const r=summarize([event],[],{run:"r",start:Date.parse("2026-11-28Z"),end:Date.parse("2026-11-29Z")});
 expect(r.supplyAccount.componentPartitionUnknownEvents).toBe(1);expect(r.supplyAccount.acknowledgedNewBytes.unassigned).toBe(bytes("unrecognized future packet"));expect(r.supplyAccount.bytesReconcile).toBe(true);
});
