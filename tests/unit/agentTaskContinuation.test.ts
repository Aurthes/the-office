// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, expect, it } from "vitest";
const {AgentStates} = createRequire(import.meta.url)("../../server/agent-state");
const {preserveTaskState, taskStateOptions} = createRequire(import.meta.url)("../../server/agent-task-continuation");
const id = "10000000-0000-4000-8000-000000000001", roots: string[] = [];
afterEach(() => roots.splice(0).forEach(p => fs.rmSync(p,{recursive:true,force:true})));
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-state-")); roots.push(root);
  const states = new AgentStates(root, () => {});
  const task = { id:"goal",code:"T1",title:"Goal",revision:4,executionMode:"phases",status:"paused",ownerId:id,phases:[{id:"p",title:"Resume later",status:"paused",assigneeId:id,lastStartedAt:1,notes:"Recorded constraint"}],delegations:[] as {phaseId:string;managerId:string;workerId:string;state:string}[] };
  const rows = new Map([[task.id,task]]), todos = { rows, raw:(key:string)=>rows.get(key), agents:()=>[{id:"worker",name:"Worker"}] };
  return {root,states,task,todos};
}
it("CAS saves exact authored conclusions plus task references and survives restart",()=>{
  const f=fixture(), sections={focus:"Focus",decisions:"An authored conclusion",followUp:"Next action",links:"Original source"};
  const saved=f.states.save(id,{revision:0,sections});
  const guard=preserveTaskState({todos:f.todos,states:f.states},id,saved);
  const current=new AgentStates(f.root,()=>{}).read(id);
  expect(current.sections).toEqual(sections);expect(current.revision).toBe(2);
  expect(current.continuation.tasks[0]).toMatchObject({taskId:"goal",revision:4,phases:[{id:"p",status:"paused"}],source:"task://goal"});
  expect(JSON.stringify(current.continuation)).not.toContain("Recorded constraint");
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
it("keeps task references when authored State uses its full budget",()=>{
  const f=fixture(), sections={focus:"简".repeat(2000),decisions:"简".repeat(2000),followUp:"简".repeat(2000),links:""};
  const saved=f.states.save(id,{revision:0,sections});
  preserveTaskState({todos:f.todos,states:f.states},id,saved);
  const current=f.states.read(id);
  expect(current.sections).toEqual(sections);
  expect(current.continuation.tasks[0]).toMatchObject({taskId:"goal",source:"task://goal",phases:[{id:"p",status:"paused"}]});
  expect(JSON.stringify(current.continuation)).not.toContain("Recorded constraint");
  expect(f.todos.raw("goal")?.phases[0].notes).toBe("Recorded constraint");
  expect(f.states.save(id,{revision:current.revision,sections}).continuation).toEqual(current.continuation);
  expect(()=>f.states.save(id,{revision:current.revision+1,sections:{...sections,links:"追加"}})).toThrow(/6,000/);
});
it("reads saved continuations with legacy phase notes and keeps CAS protection",()=>{
  const f=fixture(),saved=f.states.read(id);
  const legacy={version:1,tasks:[{taskId:"goal",code:"T1",title:"Goal",revision:4,roles:["Owner"],source:"task://goal",next:"Read task",phases:[{id:"p",title:"Resume later",status:"paused",notes:"Prior note"}],waitingFor:[]}]};
  const carried=f.states.saveContinuation(id,{revision:saved.revision,continuation:legacy});
  expect(new AgentStates(f.root,()=>{}).read(id).continuation).toEqual(legacy);
  f.states.save(id,{revision:carried.revision,sections:{focus:"New",decisions:"",followUp:"",links:""}});
  expect(()=>preserveTaskState({todos:f.todos,states:f.states},id,carried)).toThrow(/changed/);
  expect(f.states.read(id)).toMatchObject({sections:{focus:"New"},continuation:legacy});
});

it.each([false, true])("reconciles recalled and replaced work without changing saved State (sibling %s)", sibling => {
  const require = createRequire(import.meta.url);
  const { OfficeTodos } = require("../../server/office-todos");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "resume-work-"));
  roots.push(root);
  const manager = "20000000-0000-4000-8000-000000000002";
  const replacement = "30000000-0000-4000-8000-000000000003";
  const todos = new OfficeTodos(path.join(root, "board"), {
    agents: () => [manager, id, replacement].map(id => ({ id, name: id })), projects: () => [],
  });
  const open = () => new AgentStates(path.join(root, "states"), () => {}, taskStateOptions(todos));
  const states = open();
  const store = { conversationVersion: () => 5 }, controls = { state: () => ({ lastTurnId: "prior" }) };
  const save = (worker: string) => preserveTaskState({ todos, states, store, controls }, worker, states.read(worker));
  const sections = { focus: "Keep me", decisions: "", followUp: "", links: "" };
  states.save(id, { revision: 0, sections });
  const task = todos.create({ actorId: manager, requestId: "create", title: "Work", executionMode: "phases",
    phases: ["Old", "Sibling"].map(title => ({ title, assigneeId: manager })) }).todo;
  const [old, kept] = task.phases;
  const change = (action: string, phaseId: string, data: object) => todos.change({
    id: task.id, phaseId, actorId: manager, revision: todos.raw(task.id).revision, requestId: crypto.randomUUID(), ...data,
  }, action);
  change("delegate", old.id, { assigneeId: id, instructions: "First" });
  if (sibling) change("delegate", kept.id, { assigneeId: id, instructions: "Second" });
  save(id);
  save(manager);
  const original = states.read(id);
  expect(original.continuation.tasks[0].waitingFor).toHaveLength(sibling ? 2 : 1);
  const handoffId = todos.raw(task.id).delegations[0].id;
  change("recall", old.id, { handoffId, reason: "Move" });
  function checkFormerWorker() {
    const resumed = open().context(id);
    expect(resumed.sections).toEqual(sections);
    expect(resumed.continuation.historySource).toEqual(original.continuation.historySource);
    expect(resumed.continuation.tasks).toHaveLength(sibling ? 1 : 0);
    if (sibling) expect(resumed.continuation.tasks[0]).toMatchObject({
      revision: todos.raw(task.id).revision, roles: ["Assignee"],
      phases: [{ id: kept.id, title: "Sibling" }], waitingFor: [{ phaseId: kept.id, employeeId: manager }],
    });
    expect(states.modelContext(original)).toEqual(resumed);
    expect(states.read(id)).toEqual(original);
  }
  checkFormerWorker();
  change("delegate", old.id, { assigneeId: replacement, instructions: "New scope" });
  checkFormerWorker();
  expect(todos.context(replacement).delegatedTasks).toMatchObject([{ phaseId: old.id, workerId: replacement }]);
  const waits = states.context(manager).continuation.tasks[0].waitingFor;
  expect(waits).toContainEqual(expect.objectContaining({ phaseId: old.id, employeeId: replacement }));
  expect(waits).not.toContainEqual(expect.objectContaining({ phaseId: old.id, employeeId: id }));
  save(replacement);
  expect(states.context(replacement).continuation.tasks[0]).toMatchObject({
    roles: ["Assignee"], phases: [{ id: old.id }], waitingFor: [{ phaseId: old.id, kind: "Resume assigned work" }],
  });
  todos.close();
});

it("keeps unknown saved work, excludes cold archives and never imports unrelated cards", () => {
  const f = fixture();
  const continuation = { version: 1, tasks: ["unknown", "cold", "goal"].map(taskId => ({
    taskId, title: taskId, code: taskId, source: `task://${taskId}`, revision: 1, roles: ["Owner"],
    phases: [], waitingFor: [], next: "Read task",
  })) };
  const original = f.states.saveContinuation(id, { revision: 0, continuation });
  f.todos.rows.set("incoming", { ...f.task, id: "incoming" });
  const options = taskStateOptions({ ...f.todos, isTaskActive: (key: string) => key !== "cold" });
  const states = new AgentStates(f.root, () => {}, options);
  expect(states.context(id).continuation.tasks).toMatchObject([
    { taskId: "unknown", revision: 1 }, { taskId: "goal", revision: 4, phases: [{ id: "p" }] },
  ]);
  f.task.status = "done";
  f.task.revision++;
  expect(states.context(id).continuation.tasks).toMatchObject([{ taskId: "unknown" }]);
  expect(states.read(id)).toEqual(original);
});
