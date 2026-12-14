import { createRequire } from "node:module";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
const require = createRequire(import.meta.url);
const { AgentStates, DEFAULT_CONTINUATION_NEXT, compactContinuation } = require("../../server/agent-state");
const { readAgentNote, saveAgentNote } = require("../../server/agent-notes");
const id = "10000000-0000-4000-8000-000000000001", other = "20000000-0000-4000-8000-000000000002";
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(x => fs.rmSync(x, { recursive: true, force: true })));
const content = () => ({ focus: "当前方向", decisions: "决定：保留身份，因为对话可替换", followUp: "等待独立验收；下一步由负责人决定", links: "T247 / evidence" });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-state-test-")); roots.push(root);
  const dir = path.join(root, "states");
  const agent = (key: string) => { if (![id, other].includes(key)) throw Error("Missing employee"); };
  return { root, dir, states: new AgentStates(dir, agent), agent };
}
it("persists exact bounded sections with CAS, restart and independent employee/Notes isolation", () => {
  const f = fixture(); expect(f.states.read(id)).toMatchObject({ id, revision: 0, updatedAt: null });
  expect(fs.existsSync(f.dir)).toBe(false);
  const notes = path.join(f.root, "user-notes"); saveAgentNote(id, { text: "User personal notes", revision: 0 }, notes);
  const saved = f.states.save(id, { revision: 0, sections: content() });
  expect(saved).toEqual({ id, revision: 1, updatedAt: expect.any(String), sections: content() });
  expect(new AgentStates(f.dir, f.agent).read(id)).toEqual(saved);
  expect(f.states.read(other).revision).toBe(0); expect(readAgentNote(id, notes).text).toBe("User personal notes");
  expect(() => f.states.save(id, { revision: 0, sections: { ...content(), focus: "overwrite" } })).toThrow(/changed/);
  expect(f.states.read(id)).toEqual(saved);
  expect(f.states.save(id, { revision: 1, sections: { focus: "", decisions: "", followUp: "", links: "" } }).revision).toBe(2);
  expect(fs.statSync(path.join(f.dir, id + ".json")).mode & 0o777).toBe(0o600);
  expect(fs.readdirSync(f.dir)).toEqual([id + ".json"]);
});
it.each([null, {}, { revision: -1, sections: content() }, { revision: 0, sections: { ...content(), evil: "x" } }, { revision: 0, sections: { ...content(), focus: "x".repeat(2401) } }, { revision: 0, sections: { focus: "x".repeat(2000), decisions: "x".repeat(2000), followUp: "x".repeat(2000), links: "a" } }, { revision: 0, sections: content(), path: "../../other" }])("rejects schema/size without saving (%j)", input => {
 const f=fixture();expect(()=>f.states.save(id,input)).toThrow();expect(fs.existsSync(f.dir)).toBe(false);
});
it("rejects paths, names, missing employees, corrupt state and symlinks without overwriting", () => {
 const f=fixture();for(const key of ["../../bad","worker4","30000000-0000-4000-8000-000000000003"])expect(()=>f.states.read(key)).toThrow();
 fs.mkdirSync(f.dir);fs.writeFileSync(path.join(f.dir,id+".json"),"not valid JSON");
 expect(()=>f.states.read(id)).toThrow(/could not be read/);expect(()=>f.states.save(id,{revision:0,sections:content()})).toThrow();
 fs.rmSync(path.join(f.dir,id+".json"));const outside=path.join(f.root,"outside");fs.writeFileSync(outside,"private");fs.symlinkSync(outside,path.join(f.dir,id+".json"));
 expect(()=>f.states.read(id)).toThrow(/unavailable/);expect(()=>f.states.save(id,{revision:0,sections:content()})).toThrow();expect(fs.readFileSync(outside,"utf8")).toBe("private");
 expect(f.states.context(id)).toMatchObject({id,status:"unavailable"});
});
it("retains CAS contention and does not clean another writer lock",()=>{
 const f=fixture();f.states.save(id,{revision:0,sections:content()});fs.writeFileSync(path.join(f.dir,id+".json.lock"),"");
 expect(()=>f.states.save(id,{revision:1,sections:content()})).toThrow(/changed/);expect(fs.existsSync(path.join(f.dir,id+".json.lock"))).toBe(true);expect(f.states.read(id).revision).toBe(1);
});

it("reads saved state after an actual isolated writer process exits",()=>{
 const f=fixture(),modulePath=path.resolve("server/agent-state.js");
 const script="const {AgentStates}=require(process.argv[1]);const s=new AgentStates(process.argv[2],()=>{});const id=process.argv[3];if(process.argv[4]==='write')s.save(id,{revision:0,sections:JSON.parse(process.argv[5])});else process.stdout.write(JSON.stringify(s.read(id)));";
 execFileSync(process.execPath,["-e",script,modulePath,f.dir,id,"write",JSON.stringify(content())],{encoding:"utf8"});
 const value=JSON.parse(execFileSync(process.execPath,["-e",script,modulePath,f.dir,id,"read"],{encoding:"utf8"}));
 expect(value).toMatchObject({id,revision:1,sections:content()});
});

it("compacts model-facing continuation in context() while keeping full stored continuation in read()",()=>{
 const f=fixture();
 const full={
  version:1,
  historySource:{employeeId:id,conversationVersion:3,turnId:"turn-9"},
  tasks:[
   {
    taskId:"00000000-0000-4000-8000-000000000101",
    code:"T101",
    title:"Paused task with defaults",
    revision:5,
    roles:["Owner"],
    phases:[{id:"p1",title:"Phase 1",status:"paused",notes:""}],
    waitingFor:[],
    source:"task://00000000-0000-4000-8000-000000000101",
    next:DEFAULT_CONTINUATION_NEXT,
   },
   {
    taskId:"00000000-0000-4000-8000-000000000102",
    code:"T102",
    title:"Task with custom fields",
    revision:2,
    roles:["Assignee"],
    phases:[
     {id:"p2a",title:"Done phase",status:"paused",notes:""},
     {id:"p2b",title:"Annotated phase",status:"paused",notes:"Keep constraint"},
    ],
    waitingFor:[{employeeId:other,employeeName:"Worker",phaseId:"p2b",kind:"Await worker report"}],
    source:"task://00000000-0000-4000-8000-000000000102",
    next:"Verify benchmark before resuming",
   },
  ],
 };
 f.states.saveContinuation(id,{revision:0,continuation:full});
 // read() preserves the full backward-compatible stored shape
 expect(f.states.read(id).continuation).toEqual(full);
 // context() projects a compact model-facing continuation
 const ctx=f.states.context(id);
 expect(ctx.status).toBe("available");
 expect(ctx.continuation).toEqual({
  version:1,
  historySource:{employeeId:id,conversationVersion:3,turnId:"turn-9"},
  tasks:[
   {
    taskId:"00000000-0000-4000-8000-000000000101",
    code:"T101",
    title:"Paused task with defaults",
    revision:5,
    roles:["Owner"],
    phases:[{id:"p1",title:"Phase 1",status:"paused"}],
   },
   {
    taskId:"00000000-0000-4000-8000-000000000102",
    code:"T102",
    title:"Task with custom fields",
    revision:2,
    roles:["Assignee"],
    phases:[
     {id:"p2a",title:"Done phase",status:"paused"},
     {id:"p2b",title:"Annotated phase",status:"paused",notes:"Keep constraint"},
    ],
    waitingFor:[{employeeId:other,employeeName:"Worker",phaseId:"p2b",kind:"Await worker report"}],
    next:"Verify benchmark before resuming",
   },
  ],
 });
 expect(compactContinuation({version:1,tasks:[{...full.tasks[0],source:"custom://ref"}]}).tasks[0].source).toBe("custom://ref");
});

it("cuts continuation JSON byte size by >=35% for a 3-task agentState",()=>{
 const f=fixture();
 const tasks=[1,2,3].map(n=>{
  const taskId=`00000000-0000-4000-8000-00000000020${n}`;
  return {
   taskId,
   code:`T20${n}`,
   title:`Paused optimization task ${n}`,
   revision:n+1,
   roles:["Owner"],
   phases:[{id:`00000000-0000-4000-8000-00000000030${n}`,title:`Phase ${n}`,status:"paused",notes:""}],
   waitingFor:[],
   source:`task://${taskId}`,
   next:DEFAULT_CONTINUATION_NEXT,
  };
 });
 f.states.saveContinuation(id,{revision:0,continuation:{version:1,tasks}});
 const rawBytes=Buffer.byteLength(JSON.stringify(f.states.read(id).continuation),"utf8");
 const compactBytes=Buffer.byteLength(JSON.stringify(f.states.context(id).continuation),"utf8");
 const reduction=(rawBytes-compactBytes)/rawBytes;
 expect(reduction).toBeGreaterThanOrEqual(0.35);
});

it("clips long phase.notes to <=200 chars in context() while preserving full notes in read()",()=>{
 const f=fixture();
 const longNotes=("Current stage:   running benchmark.\n\tDone: verified   baseline metrics. ").repeat(40);
 expect(longNotes.length).toBeGreaterThan(2000);
 const full={
  version:1,
  tasks:[{
   taskId:"00000000-0000-4000-8000-000000000401",
   code:"T401",
   title:"Long notes task",
   revision:3,
   roles:["Assignee"],
   phases:[
    {id:"p-long",title:"Long phase",status:"paused",notes:longNotes},
    {id:"p-ws",title:"Whitespace phase",status:"paused",notes:"   \n\t  "},
   ],
   waitingFor:[],
   source:"task://00000000-0000-4000-8000-000000000401",
   next:DEFAULT_CONTINUATION_NEXT,
  }],
 };
 f.states.saveContinuation(id,{revision:0,continuation:full});
 expect(f.states.read(id).continuation.tasks[0].phases[0].notes).toBe(longNotes);
 const ctx=f.states.context(id);
 const clipped=ctx.continuation.tasks[0].phases[0].notes;
 expect(clipped.length).toBeLessThanOrEqual(200);
 expect(clipped.endsWith("…")).toBe(true);
 expect(clipped).not.toMatch(/[\r\n\t]| {2}/);
 expect(ctx.continuation.tasks[0].phases[1]).not.toHaveProperty("notes");
});

it("filters inactive tasks in context(), omits empty continuation without historySource, and fails safe if isTaskActive throws",()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"agent-state-filter-"));roots.push(root);
 const dir=path.join(root,"states");
 const agent=(key:string)=>{if(key!==id)throw Error("Missing employee");};
 const activeId="00000000-0000-4000-8000-000000000501";
 const doneId="00000000-0000-4000-8000-000000000502";
 const makeTask=(taskId:string,code:string)=>({
  taskId,code,title:`Task ${code}`,revision:2,roles:["Owner"],
  phases:[{id:`p-${code}`,title:"Phase",status:"paused",notes:"note"}],
  waitingFor:[],source:`task://${taskId}`,next:DEFAULT_CONTINUATION_NEXT,
 });

 // Case 1: filters out done task, keeps active task, read() preserves both.
 const mixed=new AgentStates(dir,agent,{isTaskActive:(taskId:string)=>taskId!==doneId});
 mixed.saveContinuation(id,{revision:0,continuation:{version:1,tasks:[makeTask(activeId,"T501"),makeTask(doneId,"T502")]}});
 expect(mixed.read(id).continuation.tasks.map((t:{taskId:string})=>t.taskId)).toEqual([activeId,doneId]);
 expect(mixed.context(id).continuation.tasks.map((t:{taskId:string})=>t.taskId)).toEqual([activeId]);

 // Case 2: all tasks filtered out and no historySource -> continuation omitted in context().
 const noneActive=new AgentStates(dir,agent,{isTaskActive:()=>false});
 const emptyCtx=noneActive.context(id);
 expect(emptyCtx.status).toBe("available");
 expect(emptyCtx).not.toHaveProperty("continuation");
 expect(noneActive.read(id).continuation.tasks).toHaveLength(2);

 // Case 3: all tasks filtered out WITH historySource -> keeps historySource with tasks: [].
 const withHistory=compactContinuation({
  version:1,
  historySource:{employeeId:id,conversationVersion:2,turnId:"turn-1"},
  tasks:[makeTask(doneId,"T502")],
 },{isTaskActive:()=>false});
 expect(withHistory).toEqual({
  version:1,
  historySource:{employeeId:id,conversationVersion:2,turnId:"turn-1"},
  tasks:[],
 });

 // Case 4: throwing isTaskActive fails safe and keeps tasks.
 const throwing=new AgentStates(dir,agent,{isTaskActive:()=>{throw new Error("todos unavailable");}});
 expect(throwing.context(id).continuation.tasks.map((t:{taskId:string})=>t.taskId)).toEqual([activeId,doneId]);

 // Case 5: caps continuation.tasks to DEFAULT_MAX_CONTINUATION_TASKS (6), prioritizing running/waiting tasks.
 const tenTasks=Array.from({length:10},(_,i)=>({
  taskId:`00000000-0000-4000-8000-${String(200+i).padStart(12,"0")}`,
  code:`T${600+i}`,
  title:`Task ${i}`,
  revision:1,
  roles:["Owner"],
  phases:[{id:`p-${i}`,title:"Phase",status:i===8?"running":"paused",notes:""}],
  waitingFor:i===9?[{employeeId:id,phaseId:`p-${i}`,kind:"Await worker report"}]:[],
  source:`task://00000000-0000-4000-8000-${String(200+i).padStart(12,"0")}`,
  next:DEFAULT_CONTINUATION_NEXT,
 }));
 const capped=compactContinuation({version:1,tasks:tenTasks});
 expect(capped.tasks).toHaveLength(6);
 expect(capped.omittedTasks).toBe(4);
 expect(capped.tasks.slice(0,2).map((t:{code:string})=>t.code)).toEqual(["T608","T609"]);
});

it("refresh and resume send saved State only once per native conversation", () => {
  const { CodexOfficeStore, diffContextSlices } = require("../../server/codex-office-store");
  const f = fixture();
  const states = new AgentStates(f.dir, f.agent, { isTaskActive: (key: string) => key !== "closed" });
  states.save(id, { revision: 0, sections: content() });
  const tasks = ["closed", "active"].map(taskId => ({
    taskId, code: taskId, title: taskId, revision: 2, roles: ["Owner"],
    phases: [{ id: "p", title: "Phase", status: "running", notes: "" }],
    waitingFor: [], source: `task://${taskId}`, next: DEFAULT_CONTINUATION_NEXT,
  }));
  const historySource = { employeeId: id, conversationVersion: 1, turnId: "previous" };
  states.saveContinuation(id, { revision: 1, continuation: { version: 1, tasks, historySource } });
  const snapshot = states.read(id);
  const packet = (agentState: unknown) => CodexOfficeStore.prototype.contextPacket.call(
    { sessionFolders: () => ["/work"] }, { workspace: "/work" }, { agentState });
  const refresh = packet(states.modelContext(snapshot));
  expect(refresh.contextText).not.toContain("closed");
  expect(refresh.contextText).toContain("active");
  expect(states.context(id)).toMatchObject({ sections: content(), continuation: { historySource } });
  expect(states.read(id).continuation.tasks).toEqual(tasks);
  const receipt = { sliceHashes: refresh.sliceHashes, contextHash: refresh.contextHash, contextSlicesHash: refresh.contextHash };
  const normal = packet(states.context(id));
  expect(diffContextSlices(normal, receipt).texts).toEqual([]);
  expect(diffContextSlices(normal, receipt, { rebound: true }).texts).toEqual(normal.slices.map((s: { text: string }) => s.text));
  states.save(id, { revision: 2, sections: { ...content(), focus: "new focus" } });
  expect(diffContextSlices(packet(states.context(id)), receipt).texts).toEqual([expect.stringContaining("new focus")]);
});

it("keeps all live handoffs even when they exceed the background budget", () => {
  const tasks = ["paused", "running", "review", "paused"].map((status, i) => ({
    taskId: String(i), phases: [{ status }], waitingFor: i === 3 ? [{ employeeId: other }] : [],
  }));
  const out = compactContinuation({ version: 1, tasks }, { maxTasks: 2 });
  expect(out.tasks.map((t: { taskId: string }) => t.taskId)).toEqual(["1", "2", "3"]);
  expect(out.omittedTasks).toBe(1);
});
