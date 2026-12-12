// Runs through the actual pinned Codex + MCP transport against a loopback model.
// No user's employee is messaged, and no paid model endpoint is used.
export async function checkOfficeDelegation({ client, restart, workspace, stateDirectory, data, fs, path, setModelFixture, payloads, check }) {
  const { project } = await client.call("project.create", { name: "Delegation fixture", rootPaths: [workspace], requestId: "delegation-project" });
  const manager = (await client.call("session.create", { name: "Fixture manager", projectId: project.id, requestId: "delegation-manager" })).threadId;
  const existingWorker = (await client.call("session.create", { name: "Fixture worker", projectId: project.id, requestId: "delegation-worker" })).threadId;
  let worker = existingWorker;
  const ceo = "00000000-0000-4000-8000-000000000001";
  fs.mkdirSync(path.join(stateDirectory, "claw3d"), { recursive: true });
  fs.writeFileSync(path.join(stateDirectory, "claw3d/settings.json"), JSON.stringify({ office: { [`ws://localhost:${new URL(client.ws.url).port}`]: { organization: {
    [ceo]: { title: "CEO", reportsTo: [] }, [manager]: { title: "Head", reportsTo: [ceo] }, [worker]: { title: "Worker", reportsTo: [manager] },
  }, departmentDescriptions: { [project.id]: "Scoped fixture product work", "open-workspace": "Unassigned fixture work" } } } }));
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(predicate, label, timeout = 25000) {
    const end = Date.now() + timeout;
    while (!await predicate()) { if (Date.now() > end) throw new Error(label); await pause(30); }
  }
  // A new row may briefly show idle before its first native start event.
  // Wait for a terminal turn status before testing restart/resume.
  for (const id of [ceo, manager, worker]) {
    await client.call("session.send", { threadId: id, message: "Seed an existing conversation", requestId: "seed-" + id });
    await until(async () => { const state = await client.call("session.inspect", { threadId: id, includeHistory: false }); return state.status === "idle" && state.turnStatus === "completed"; }, "Seed turn did not finish");
  }
  const initialIds = [ceo, manager, existingWorker];
  const nativeIds = () => JSON.parse(fs.readFileSync(path.join(data, "office.json"), "utf8")).sessions.filter(row => initialIds.includes(row.id)).map(row => [row.id, row.codexThreadId]);
  const before = JSON.stringify(nativeIds());
  client = await restart();
  await client.call("office.snapshot"); // Wait for native turn reconciliation, not just HTTP readiness.
  const own = await client.call("todo.organization", { actorId: worker });
  const directory = await client.call("todo.organization", { actorId: worker, allDepartments: true });
  const shared = await client.call("todo.organization", { actorId: worker, departmentId: null });
  check("department context defaults to own scope and explicit read-only lookups use saved responsibilities", own.departments.length === 1 && own.departments[0].id === project.id && own.departments[0].description === "Scoped fixture product work" && directory.departments.length === 2 && shared.departments[0].id === "open-workspace" && directory.departments.find(row => row.id === project.id).heads[0].id === manager);
  const tools = await client.call("session.mcp", { threadId: manager });
  check("existing resumed conversations discover delegation MCP tools", tools.servers.some(server => server.name === "office_tasks" && server.tools === 17));
  const task = (await client.call("todo.create", { actorId: ceo, assigneeId: ceo, title: "One delegated user goal", documentation: "STORED_TASK_SCOPE " + "Previous verified work. ".repeat(250), phases: [{ title: "Execute", notes: "STORED_PHASE_NOTES" }, { title: "Manager acceptance" }], requestId: "delegation-task" })).todo;
  const operations = [], observations = [], stages = new Map([[ceo, 0], [manager, 0], [worker, 0]]);
  let busyManagerTurn, sawBusySteer = false, occupied = false, recruitedWhileBusy = false, recruitRequest, number = 0;
  const notifications = new Set();
  let workerHasPlan = false;
  setModelFixture(async (payload, res) => {
    try {
      const serialized = (payload.input || []).filter(item => item.role === "developer").flatMap(item => item.content || []).map(item => item.text || "").join("\n");
      const caller = [...serialized.matchAll(/"company":\{"agentId":"([^"]+)"/g)].at(-1)?.[1];
      if (![ceo, manager, worker, existingWorker].includes(caller)) throw new Error("Fixture could not identify Office caller context");
      const stage = stages.get(caller); stages.set(caller, stage + 1);
      const current = (await client.call("todo.get", { id: task.id })).todo;
      observations.push({ caller, stage, assignee: current.assigneeId, handler: current.handlingAgentId, reviewer: current.reviewerId });
      const args = { id: task.id, revision: current.revision, actorId: caller, requestId: "fixture-op-" + (++number) };
      if (caller === manager && [0, 4, 6].includes(stage) || caller === worker && caller !== existingWorker && stage === 0 || caller === ceo && stage === 3) {
        const text = [...(payload.input || [])].reverse().filter(item => item.role === "user").map(item => (item.content || []).map(part => part.text || "").join("\n")).find(text => text.includes(task.id) && text.includes("Task update: "));
        if (!text) throw new Error("Native handoff request is missing the task update");
        const update = JSON.parse(text.split("Task update: ")[1].split("\n")[0]);
        const entry = current.delegations.findLast(entry => !["accepted", "recalled"].includes(entry.state)), expected = entry.state === "review" ? { report: entry.report } : entry.review?.accepted === false ? { feedback: entry.review.notes } : { instructions: entry.instructions, acceptanceCriteria: entry.acceptanceCriteria };
        check(`native handoff carries only current input and usable revision for ${caller === ceo ? "CEO review" : caller === manager ? "Head stage " + stage : "worker start"}`, text.includes(task.id) && JSON.stringify(update) === JSON.stringify({ revision: current.revision, ...expected }) && !text.includes("STORED_TASK_SCOPE") && !text.includes("STORED_PHASE_NOTES"));
        notifications.add(caller + ":" + stage);
        args.revision = update.revision;
      }
      let operation;
      if (caller === worker && caller !== existingWorker && stage === 0 && !workerHasPlan) {
        workerHasPlan = true; stages.set(caller, stage);
        operation = ["todo_get", { id: task.id }]; // Fresh recipient loads missing context once.
      } else if (caller === existingWorker) {
        occupied = true;
        await until(async () => (await client.call("office.snapshot")).agents.some(row => row.name === "Fixture recruit"), "Head did not recruit while existing report was busy");
      } else if (caller === ceo) {
        if (stage === 0) operation = ["question_context", { actorId: caller, questions: [{ key: "goal", summary: "Implement and verify the bounded fixture through the reporting line" }], answering: ["goal"], requestId: "fixture-question" }];
        else if (stage === 1) operation = ["todo_delegate", { ...args, assigneeId: manager, instructions: "Deliver this fixture through your worker, inspect it and submit to me. Do not deploy.", acceptanceCriteria: "Verified nested result with execution attribution preserved" }];
        else if (stage === 2) await until(async () => (await client.call("todo.get", { id: task.id })).todo.delegations?.[0]?.state === "review", "Head did not submit to CEO");
        else if (stage === 3) operation = ["todo_review", { ...args, accept: true, notes: "Read the Head report and worker evidence, verified nested result." }];
        else if (stage === 4 || stage === 5) operation = ["todo_complete", { id: task.id, revision: current.revision, actorId: caller, phaseId: task.phases[stage - 4].id }];
        else if (stage === 7) operation = ["question_context", { actorId: caller, questions: [{ key: "memory", summary: "Fixture memory question" }, { key: "capacity", summary: "Fixture capacity question" }], answering: ["memory"], requestId: "fixture-two-questions" }];
        else if (stage === 9) {
          const contexts = (payload.input || []).filter(item => item.role === "developer").flatMap(item => item.content || []).map(item => item.text || "").filter(text => text.startsWith("Current Office question context."));
          const projected = JSON.parse(contexts.at(-1).split("\n").slice(1).join("\n")).questions;
          const next = projected.knownQuestions.find(q => q.summary === "Fixture capacity question");
          check("native model selects Q2 directly from a short index without provenance or discovery", Boolean(next) && Object.keys(next).length === 2 && !JSON.stringify(projected).includes('"sources"') && !JSON.stringify(projected).includes('"parents"') && !projected.recentSources);
          operation = ["question_context", { actorId: caller, answering: [next.id] }];
        }
      } else if (caller === manager) {
        if (stage === 0) {
          const snapshot = await client.call("office.snapshot");
          recruitedWhileBusy = snapshot.agents.find(row => row.id === existingWorker).status === "running";
          recruitRequest = { actorId: caller, name: "Fixture recruit", reason: "The only existing suitable report is busy on its own fixture work", requestId: "native-recruit-fixture" };
          operation = ["todo_recruit", recruitRequest];
        } else if (stage === 1) {
          worker = (await client.call("office.snapshot")).agents.find(row => row.name === "Fixture recruit").id; stages.set(worker, 0);
          operation = ["todo_recruit", recruitRequest];
        } else if (stage === 2) operation = ["todo_delegate", { ...args, assigneeId: worker, instructions: "Implement one bounded fixture result. Do not deploy.", acceptanceCriteria: "Verified result and explicit no-deployment confirmation" }];
        else if (stage === 3) {
          // Keep the request open until the worker report steers this same turn.
          busyManagerTurn = (await client.call("session.attach", { threadId: manager })).activeTurnId;
          await until(() => sawBusySteer, "Worker report did not steer the busy manager");
        } else if (stage === 4) {
          sawBusySteer = Boolean(busyManagerTurn && !current.archived && current.delegations.at(-1).state === "review" &&
            (await client.call("session.attach", { threadId: manager })).activeTurnId === busyManagerTurn);
          operation = ["todo_review", { ...args, accept: false, notes: "Return once: include the missing no-deployment confirmation." }];
        }
        else if (stage === 6) operation = ["todo_review", { ...args, accept: true, notes: "Read the corrected report and verified the expected result and no deployment." }];
        else if (stage === 7) operation = ["todo_submit", { ...args, report: "Inspected corrected worker artifact and verification; no deployment. Forwarding to actual delegating CEO." }];
      } else {
        if (stage === 0 || stage === 5) operation = ["todo_organization", { actorId: caller, ...(stage === 0 ? { allDepartments: true } : { departmentId: null }) }];
        else if (stage === 1 || stage === 2) operation = ["todo_complete", { id: task.id, revision: current.revision, actorId: caller, phaseId: task.phases[stage - 1].id }];
        else if (stage === 3 || stage === 6) operation = ["todo_submit", { ...args, report: stage === 3 ? "First result with test evidence" : "Corrected verified result; no deployment. Artifact: loopback fixture only." }];
      }
      let item;
      if (operation) {
        operations.push([caller, operation[0]]);
        const catalog = payload.tools || (payload.input || []).filter(item => item.type === "additional_tools").flatMap(item => item.tools || []);
        const exec = catalog.find(tool => tool.name === "functions")?.tools?.find(tool => tool.name === "exec");
        if (exec) item = { id: "handoff-call-" + number, type: "custom_tool_call", call_id: "handoff-call-" + number, name: "exec", namespace: "functions", input: `const tool=ALL_TOOLS.find(tool=>tool.name.endsWith(${JSON.stringify(operation[0])}));if(!tool)throw new Error("Missing Office delegation tool");text(await tools[tool.name](${JSON.stringify(operation[1])}));` };
        else {
          const namespace = catalog.find(tool => tool.name === "mcp__office_tasks"), tool = namespace?.tools?.find(tool => tool.name === operation[0]) || catalog.find(tool => tool.name?.endsWith(operation[0]));
          if (!tool) throw new Error("Delegation tool absent from native model request");
          item = { id: "handoff-call-" + number, type: "function_call", call_id: "handoff-call-" + number, name: tool.name, ...(namespace ? { namespace: namespace.name } : {}), arguments: JSON.stringify(operation[1]) };
        }
      } else item = { id: "handoff-reply-" + number, type: "message", role: "assistant", content: [{ type: "output_text", text: "OFFICE_HANDOFF_FIXTURE_OK" }] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [{ type: "response.created", response: { id: "handoff-response-" + number } }, { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: { id: "handoff-response-" + number, output: [item], usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } } }]) res.write("data: " + JSON.stringify(event) + "\n\n");
      res.end();
    } catch (error) { console.error(error); res.writeHead(500); res.end(error.message); }
  });
  await client.call("session.send", { threadId: existingWorker, message: "Continue your existing bounded fixture work; nobody may interrupt this turn", requestId: "occupied-existing-report" });
  await until(() => occupied, "Existing employee did not begin its own fixture work");
  await client.call("session.send", { threadId: ceo, message: "Implement the bounded fixture goal through your direct report and verify it. Do not deploy.", requestId: "manager-start" });
  await until(async () => (await client.call("todo.get", { id: task.id })).todo.status === "done", "Native delegation chain did not finish", 45000);
  await until(async () => (await client.call("office.snapshot")).agents.filter(row => [ceo, manager, worker, existingWorker].includes(row.id)).every(row => row.status === "idle"), "Native handoff turns did not finish");
  const finished = (await client.call("todo.get", { id: task.id })).todo;
  const original = finished.delegations[0].replyContext?.questions.flatMap(q => q.sources).find(source => source.threadId === ceo && source.excerpt.includes("Implement the bounded fixture goal"));
  check("native ping-pong uses current updates, with one cold-context read and no repeated full task reads", notifications.size === 5 && operations.filter(([, tool]) => tool === "todo_get").length === 1 && payloads.some(payload => (payload.input || []).some(item => /output/.test(item.type) && JSON.stringify(item).includes("STORED_TASK_SCOPE"))));
  check("agent explicitly registers semantic Q through real native MCP", operations.some(([, name]) => name === "question_context") && finished.replyContext?.questions[0]?.summary === "Implement and verify the bounded fixture through the reporting line");
  check("task origin comes from the actual request, not the earlier idle seed chat", Boolean(original) && finished.replyContext?.questions.flatMap(q => q.sources).some(source => source.itemId === original.itemId));
  check("handoff keeps the pre-existing CEO, Head and busy employee native identities", JSON.stringify(nativeIds()) === before);
  check("worker report steers the busy manager in the original turn", sawBusySteer);
  check("worker cannot close the final phase without manager acceptance", payloads.some(payload => JSON.stringify(payload).includes("obtain manager acceptance")));
  check("manager can return and accept the corrected report through real MCP", finished.delegations.length === 2 && finished.delegations.every(entry => entry.state === "accepted" && entry.report.includes("no deployment")) && finished.events.some(event => event.message.includes("Manager returned for changes")));
  check("one user goal stays one task until manager closes it", (await client.call("todo.list", { status: "done" })).total === 1 && (await client.call("todo.list")).total === 0 && finished.archived);
  for (const id of [ceo, manager, worker]) {
    const history = await client.call("session.history", { threadId: id });
    check(`real ${id === ceo ? "CEO" : id === manager ? "manager" : "worker"} conversation contains handoff and replies`, history.messages.some(message => message.role === "assistant" && message.content.includes("OFFICE_HANDOFF_FIXTURE_OK")) && history.messages.some(message => message.role === "user" && message.content.includes(task.id)));
    const replies = history.messages.filter(message => message.role === "assistant" && message.content.includes("OFFICE_HANDOFF_FIXTURE_OK") && message.replyContext?.taskId === task.id);
    check(`real ${id === ceo ? "CEO" : id === manager ? "manager" : "worker"} replies point back to the original user question`, replies.length > 0 && replies.every(message => message.replyContext.questions.flatMap(q => q.sources).some(source => source.threadId === original.threadId && source.turnId === original.turnId && source.itemId === original.itemId)));
  }
  check("real tool chain includes nested delegation, three submissions and three manager reviews", operations.filter(([, name]) => name === "todo_review").length === 3 && operations.filter(([, name]) => name === "todo_submit").length === 3);
  check("actual resumed MCP calls can read all departments and Open Workspace", operations.filter(([, name]) => name === "todo_organization").length === 2 && payloads.some(payload => JSON.stringify(payload).includes("Unassigned fixture work")));
  check("CEO delegation assigns actual Head execution", observations.some(row => row.caller === manager && row.stage === 0 && row.assignee === manager && row.handler === manager));
  check("worker review notifies Head without changing execution attribution", observations.some(row => row.caller === manager && row.stage === 4 && row.assignee === worker && row.handler === manager && row.reviewer === manager));
  check("Head submits along parent chain while retaining worker execution attribution", observations.some(row => row.caller === ceo && row.stage === 3 && row.assignee === worker && row.handler === ceo && row.reviewer === ceo));
  check("CEO final acceptance and completion retain actual worker assignment", finished.assigneeId === worker && finished.acceptanceManagerId === ceo && finished.handlingAgentId === ceo && finished.reviewerId === null);
  check("Head recruits through real MCP only after its existing report is busy", recruitedWhileBusy && operations.filter(([, name]) => name === "todo_recruit").length === 2);
  const roster = (await client.call("office.snapshot")).agents;
  const recruit = roster.find(row => row.id === worker), reporting = await client.call("todo.organization", { actorId: worker });
  check("recruit retry creates one persistent same-department direct report with normal permissions", roster.length === initialIds.length + 1 && recruit.recruitment.managerId === manager && recruit.projectId === project.id && recruit.settings.accessMode === ":workspace" && reporting.managers.some(row => row.id === manager));
  const postRestart = await restart(); await postRestart.call("office.snapshot");
  check("recruit and its reporting line survive gateway restart without a duplicate", (await postRestart.call("todo.organization", { actorId: worker })).managers.some(row => row.id === manager) && (await postRestart.call("office.snapshot")).agents.length === initialIds.length + 1);
  client = postRestart;
  const restored = await client.call("session.history", { threadId: ceo });
  check("reply provenance survives a real gateway restart and bounded history reload", restored.messages.some(message => message.replyContext?.taskId === task.id && message.replyContext.questions.flatMap(q => q.sources).some(source => source.itemId === original.itemId)));
  const originalPage = await client.call("session.messageContext", original);
  check("the pinned native item API opens the full exact original request", originalPage.messageId === `${original.turnId}:${original.itemId}` && originalPage.messages.some(message => message.content === "Implement the bounded fixture goal through your direct report and verify it. Do not deploy."));
  const qaStart = operations.length;
  // A send receipt can precede the new turn event; do not accept the previous
  // turn's completed status as proof that the new Q has already been answered.
  const waitCeo = stage => until(async () => { const state = await client.call("session.inspect", { threadId: ceo, includeHistory: false }); return stages.get(ceo) >= stage && state.status === "idle" && state.turnStatus === "completed"; }, "Q fixture did not finish");
  const qaPrompt = "Q1: explain memory. Q2: explain whether capacity is shared.";
  await client.call("session.send", { threadId: ceo, message: qaPrompt, requestId: "fixture-qa-first" }); await waitCeo(9);
  const projectItems = () => (JSON.stringify((payloads.at(-1).input || []).filter(item => item.role === "developer")).match(/Current Office project context/g) || []).length;
  const projectCount = projectItems();
  await client.call("session.send", { threadId: ceo, message: "Now answer the second question.", requestId: "fixture-qa-second" }); await waitCeo(11);
  check("native Q changes do not reinject unchanged project and organization context", projectItems() === projectCount);
  await client.call("session.send", { threadId: ceo, message: "Continue where you left off.", requestId: "fixture-qa-continue" }); await waitCeo(12);
  const qaHistory = (await client.call("session.history", { threadId: ceo })).messages;
  const qaReplies = qaHistory.filter(item => item.role === "assistant" && item.replyContext?.questions.some(q => q.summary.startsWith("Fixture ")));
  const summaries = qaReplies.map(item => item.replyContext.questions[0].summary);
  check("Q1, Q2 and Continue keep separate summaries and the exact original prompt without a task", summaries.slice(-3).join("|") === "Fixture memory question|Fixture capacity question|Fixture capacity question" && qaReplies.every(item => !item.replyContext.taskId && item.replyContext.questions[0].sources[0].excerpt === qaPrompt));
  const qaSource = qaReplies.at(-1).replyContext.questions[0].sources[0];
  const qaOriginal = await client.call("session.messageContext", qaSource);
  check("Q2 original-message navigation opens the complete two-question prompt", qaOriginal.messages.some(item => item.id === qaOriginal.messageId && item.content === qaPrompt));
  check("normal multi-Q registration and switching use only two required selections and zero extra model queries", JSON.stringify(operations.slice(qaStart).map(([, name]) => name)) === JSON.stringify(["question_context", "question_context"]));
  setModelFixture(null);
  return client;
}
