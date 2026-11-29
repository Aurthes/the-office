// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, expect, it } from "vitest";
const {AgentStates} = createRequire(import.meta.url)("../../server/agent-state");
const {preserveTaskState} = createRequire(import.meta.url)("../../server/agent-task-continuation");
const id = "10000000-0000-4000-8000-000000000001", roots: string[] = [];
afterEach(() => roots.splice(0).forEach(p => fs.rmSync(p,{recursive:true,force:true})));
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-state-")); roots.push(root);
  const states = new AgentStates(root, () => {});
  const task = { id:"goal",code:"T1",title:"Goal",revision:4,executionMode:"phases",status:"paused",ownerId:id,phases:[{id:"p",title:"Resume later",status:"paused",assigneeId:id,lastStartedAt:1,notes:"Recorded constraint"}],delegations:[] as {phaseId:string;managerId:string;workerId:string;state:string}[] };
  const rows = new Map([[task.id,task]]), todos = { rows, raw:(key:string)=>rows.get(key), agents:()=>[{id:"worker",name:"Worker"}] };
  return {root,states,task,todos};
}
it("CAS saves exact authored conclusions plus bounded real task facts and survives restart",()=>{
  const f=fixture(), sections={focus:"Focus",decisions:"An authored conclusion",followUp:"Next action",links:"Original source"};
  const saved=f.states.save(id,{revision:0,sections});
  const guard=preserveTaskState({todos:f.todos,states:f.states},id,saved);
  const current=new AgentStates(f.root,()=>{}).read(id);
  expect(current.sections).toEqual(sections);expect(current.revision).toBe(2);
  expect(current.continuation.tasks[0]).toMatchObject({taskId:"goal",revision:4,phases:[{id:"p",status:"paused",notes:"Recorded constraint"}],source:"task://goal"});
  expect(guard.valid()).toBe(true);f.task.revision++;expect(guard.valid()).toBe(false);
  const edited=f.states.save(id,{revision:current.revision,sections:{...sections,focus:"Changed focus"}});
  expect(edited.continuation).toEqual(current.continuation);
});
it("persists waiting worker/report identity and actual phase without generating conclusions",()=>{
  const f=fixture();f.task.delegations.push({phaseId:"p",managerId:id,workerId:"worker",state:"working"});
  preserveTaskState({todos:f.todos,states:f.states},id,f.states.read(id));
  const current=f.states.read(id);expect(current.sections.decisions).toBe("");
  expect(current.continuation.tasks[0].waitingFor).toContainEqual({phaseId:"p",employeeId:"worker",employeeName:"Worker",kind:"Await worker report"});
});
it("does not create State for empty work and replaces completed task facts instead of appending history",()=>{
  const f=fixture();f.todos.rows.clear();preserveTaskState({todos:f.todos,states:f.states},id,f.states.read(id));expect(f.states.read(id).revision).toBe(0);
  f.todos.rows.set(f.task.id,f.task);preserveTaskState({todos:f.todos,states:f.states},id,f.states.read(id));
  f.todos.rows.clear();preserveTaskState({todos:f.todos,states:f.states},id,f.states.read(id));expect(f.states.read(id).continuation.tasks).toEqual([]);
});
it("oversized continuation or CAS conflict never overwrites authored State",()=>{
  const f=fixture(),saved=f.states.read(id);f.task.phases[0].notes="x".repeat(6000);
  expect(()=>preserveTaskState({todos:f.todos,states:f.states},id,saved)).toThrow(/exceed/);expect(f.states.read(id)).toEqual(saved);
  f.task.phases[0].notes="";f.states.save(id,{revision:0,sections:{focus:"New",decisions:"",followUp:"",links:""}});
  expect(()=>preserveTaskState({todos:f.todos,states:f.states},id,saved)).toThrow(/changed/);expect(f.states.read(id).sections.focus).toBe("New");
});
