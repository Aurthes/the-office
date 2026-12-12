"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { visibleUserText } = require("../src/lib/text/codex-visible-text");
const { clipText } = require("./codex-session-items");
const { officeTaskNotice } = require("../src/lib/text/office-task-notice");

const sourceKey = source => `${source.threadId}:${source.turnId}:${source.itemId}`;
const controlText = text => officeTaskNotice(text) !== null
  || /^(?:Continue where you left off|Continue|Play|Retry)\.?$/i.test(text.trim())
  || /This is a guided refresh continuation, not a new user question\.?$/i.test(text.trim());
const AUTO_SUMMARY_LIMIT = 120;
const KNOWN_QUESTIONS_MODEL_LIMIT = 3;
const TRIVIAL_QUESTION_PATTERN = /^(?:(?:hi|hello|hey|yo|ok|okay|k|kk|thanks|thank you|thx|ty|yes|yep|yeah|no|nope|sure|got it|sounds good|good|great|nice|cool|ping|pong|test|testing|好的|好|嗯|哦|谢谢|多谢|收到|明白|了解|行|可以|你好|您好|嗨|哈喽)[\s!,.?~。！？，、]*)+$/i;
function summarizeSource(excerpt, limit = AUTO_SUMMARY_LIMIT) {
  const normalized = String(excerpt || "").replace(/\s+/g, " ").trim();
  if (!normalized || controlText(normalized)) return null;
  if (normalized.length <= limit) return normalized;
  const slice = normalized.slice(0, limit - 1);
  const cut = slice.lastIndexOf(" ");
  const body = cut >= Math.floor(limit * 0.6) ? slice.slice(0, cut) : slice;
  return `${body.trimEnd()}…`;
}
function isTrivialQuestionSummary(summary) {
  const normalized = String(summary || "").replace(/\s+/g, " ").trim();
  return !normalized || TRIVIAL_QUESTION_PATTERN.test(normalized);
}
const uniqueSources = sources => [...new Map(sources.filter(source => source && !controlText(source.excerpt || "")).map(source => [sourceKey(source), source])).values()];
function sourceOf(threadId, item) {
  if (item.delivery === "unknown") return null;
  const text = visibleUserText(item.content || "").trim();
  return text && item.turnId && !controlText(text) ? { threadId, turnId: item.turnId, itemId: item.id.slice(item.turnId.length + 1), excerpt: clipText(text, 512).content } : null;
}
function requiredText(value, name, limit = 200) {
  if (typeof value !== "string" || !value.trim() || value.length > limit) throw new Error(`Invalid ${name}`);
  return value.trim();
}

const HOT_ANSWERS_LIMIT = 200;
const HOT_ANSWERS_BATCH = 64;
const HOT_SOURCES_LIMIT = 128;
const HOT_SOURCES_BATCH = 64;
const HOT_INPUTS_LIMIT = 128;
const HOT_PENDING_LIMIT = 128;

// Questions are semantic objects, separate from message provenance and tasks.
// The agent declares/selects them; neither the latest input nor a running task
// identifies the question an answer addresses. Full messages stay in Codex.
const COMPACT_DELIVERY_FIELDS = [
  "taskId",
  "taskTitle",
  "phaseId",
  "phaseTitle",
  "handoffId",
  "role",
  "handoffState",
  "notice",
  "deliveryId",
];
function compactSenderForModel(sender) {
  if (!sender || typeof sender !== "object") return undefined;
  const compact = {};
  if (sender.id !== undefined) compact.id = sender.id;
  if (sender.name !== undefined) compact.name = sender.name;
  return Object.keys(compact).length ? compact : undefined;
}
function compactDeliveryForModel(delivery) {
  if (!delivery || typeof delivery !== "object") return delivery;
  const compact = {};
  for (const key of COMPACT_DELIVERY_FIELDS) {
    if (delivery[key] !== undefined) compact[key] = delivery[key];
  }
  const sender = compactSenderForModel(delivery.sender);
  if (sender) compact.sender = sender;
  if (delivery.returnedForChanges === true) compact.returnedForChanges = true;
  if (Array.isArray(delivery.questions)) {
    compact.questions = delivery.questions.map(({ id, summary }) => ({ id, summary }));
  }
  return compact;
}

class OfficeReplyContext {
  constructor(directory, options = {}) {
    this.directory = path.join(directory, "reply-context");
    this.archiveDirectory = path.join(this.directory, "archive");
    this.questionDirectory = path.join(directory, "questions");
    this.options = options;
    this.cache = new Map();
    this.archiveCache = new Map();
    this.archivePresence = new Map();
    this.questionCache = new Map();
  }
  read(id) {
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id)) throw new Error("Invalid conversation identity");
    if (!this.cache.has(id)) {
      const file = path.join(this.directory, `${id}.json`);
      let data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
      if (data?.version !== 2) {
        const old = data;
        data = { version: 2, sources: {}, inputs: {}, turnId: null, focus: { questionIds: [] }, known: [], answers: {}, pending: {}, requests: {} };
        // Old associations prove only message provenance, never a logical Q.
        for (const context of Object.values(old?.questions || {})) for (const source of uniqueSources(context.sources || [])) {
          if (source.threadId === id) data.sources[`${source.turnId}:${source.itemId}`] = source;
        }
        for (const [answerId, inputId] of Object.entries(old?.answers || {})) {
          const context = old.questions[inputId];
          if (context) data.answers[answerId] = { ...context, questions: [], sources: uniqueSources(context.sources || []) };
        }
      }
      this.cache.set(id, data);
    }
    return this.cache.get(id);
  }
  archiveFile(id) { return path.join(this.archiveDirectory, `${id}.ndjson`); }
  hasArchive(id) {
    if (!this.archivePresence.has(id)) this.archivePresence.set(id, fs.existsSync(this.archiveFile(id)));
    return this.archivePresence.get(id);
  }
  readArchive(id) {
    if (!this.archiveCache.has(id)) {
      const archived = { answers: Object.create(null), sources: Object.create(null) };
      const file = this.archiveFile(id);
      if (fs.existsSync(file)) {
        const raw = fs.readFileSync(file, "utf8");
        for (const line of raw.split("\n")) {
          if (!line) continue;
          try {
            const entry = JSON.parse(line);
            if (entry?.a && typeof entry.a === "object") Object.assign(archived.answers, entry.a);
            if (entry?.s && typeof entry.s === "object") Object.assign(archived.sources, entry.s);
          } catch { /* Ignore a truncated trailing line from an interrupted append. */ }
        }
      }
      this.archiveCache.set(id, archived);
    }
    return this.archiveCache.get(id);
  }
  appendArchive(id, overflow) {
    const file = this.archiveFile(id);
    fs.mkdirSync(this.archiveDirectory, { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, JSON.stringify(overflow) + "\n", { mode: 0o600 });
    this.archivePresence.set(id, true);
    if (this.archiveCache.has(id)) {
      const cached = this.archiveCache.get(id);
      if (overflow.a) Object.assign(cached.answers, overflow.a);
      if (overflow.s) Object.assign(cached.sources, overflow.s);
    }
  }
  compact(id, data) {
    let archivedAnswers = null;
    const answerKeys = Object.keys(data.answers);
    const answerSpill = answerKeys.length > HOT_ANSWERS_LIMIT + HOT_ANSWERS_BATCH
      ? answerKeys.slice(0, answerKeys.length - HOT_ANSWERS_LIMIT) : [];
    if (answerSpill.length) {
      archivedAnswers = {};
      for (const key of answerSpill) archivedAnswers[key] = data.answers[key];
    }
    const activeInputIds = new Set(data.turnId ? (data.inputs[data.turnId] || []).map(itemId => `${data.turnId}:${itemId}`) : []);
    const sourceKeys = Object.keys(data.sources);
    let archivedSources = null;
    let sourceSpill = [];
    if (sourceKeys.length > HOT_SOURCES_LIMIT + HOT_SOURCES_BATCH) {
      const removable = sourceKeys.filter(key => !activeInputIds.has(key));
      if (removable.length > HOT_SOURCES_LIMIT) {
        sourceSpill = removable.slice(0, removable.length - HOT_SOURCES_LIMIT);
        archivedSources = {};
        for (const key of sourceSpill) archivedSources[key] = data.sources[key];
      }
    }
    if (archivedAnswers || archivedSources) {
      this.appendArchive(id, { ...(archivedAnswers ? { a: archivedAnswers } : {}), ...(archivedSources ? { s: archivedSources } : {}) });
      for (const key of answerSpill) delete data.answers[key];
      for (const key of sourceSpill) delete data.sources[key];
    }
    const inputKeys = Object.keys(data.inputs);
    if (inputKeys.length > HOT_INPUTS_LIMIT) {
      const removable = inputKeys.filter(key => key !== data.turnId);
      for (const key of removable.slice(0, Math.max(0, removable.length - HOT_INPUTS_LIMIT))) delete data.inputs[key];
    }
    const pendingKeys = Object.keys(data.pending);
    if (pendingKeys.length > HOT_PENDING_LIMIT) {
      for (const key of pendingKeys.slice(0, pendingKeys.length - HOT_PENDING_LIMIT)) delete data.pending[key];
    }
  }
  atomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(temporary, file);
  }
  save(id) {
    const data = this.read(id);
    this.compact(id, data);
    this.atomic(path.join(this.directory, `${id}.json`), data);
  }
  getQuestion(id) {
    if (!/^q-[a-f0-9-]{36}$/.test(id || "")) throw new Error("Choose an existing question ID");
    if (!this.questionCache.has(id)) {
      const file = path.join(this.questionDirectory, `${id}.json`);
      if (!fs.existsSync(file)) throw new Error("Question is no longer available");
      const question = JSON.parse(fs.readFileSync(file, "utf8"));
      if (question.id !== id || !question.summary || !question.sources?.length) throw new Error("Invalid question state");
      this.questionCache.set(id, question);
    }
    return this.questionCache.get(id);
  }
  describeQuestion(id) {
    const question = this.getQuestion(id), parents = [], seen = new Set([id]); let parent = question.parentQuestionId;
    while (parent && parents.length < 8 && !seen.has(parent)) {
      seen.add(parent); const row = this.getQuestion(parent); parents.unshift({ id: row.id, summary: row.summary }); parent = row.parentQuestionId;
    }
    return { ...question, parents };
  }
  current(id, turnId) {
    const data = this.read(id);
    if (turnId !== undefined && data.turnId !== turnId) return null;
    if (!data.focus.questionIds.length) return data.legacyContext || null;
    const { questionIds, ...task } = data.focus;
    return { ...task, questions: questionIds.map(questionId => this.describeQuestion(questionId)) };
  }
  forTask(id, turnId) { const context = this.current(id, turnId); return context?.questions?.length ? context : null; }
  taskBinding(taskId, phaseId) {
    if (taskId == null) { if (phaseId) throw new Error("A phase needs a task ID"); return {}; }
    const task = this.options.task?.(requiredText(taskId, "task"));
    if (!task) throw new Error("Task is no longer available");
    const phase = phaseId ? task.phases.find(phase => phase.id === phaseId) : null;
    if (phaseId && !phase) throw new Error("Task phase is no longer available");
    return { taskId: task.id, taskTitle: task.title, ...(phase ? { phaseId: phase.id, phaseTitle: phase.title } : {}) };
  }
  bindTask(id, row, turnId, phaseId) {
    const data = this.read(id);
    if (!this.forTask(id, turnId)) return;
    data.focus = { ...data.focus, taskId: row.id, taskTitle: row.title, ...(phaseId ? this.taskBinding(row.id, phaseId) : {}) }; this.save(id);
  }
  sources(id) {
    const data = this.read(id), inputIds = data.inputs[data.turnId] || [];
    const current = inputIds.map(inputId => data.sources[inputId]).filter(Boolean);
    return uniqueSources(current.length ? current : [...Object.values(data.sources).slice(-12), ...(data.legacyContext?.sources || [])]);
  }
  async context(id, args = {}) {
    const data = this.read(id);
    if (!this.sources(id).length && this.options.recent) {
      for (const item of await this.options.recent(id)) {
        const source = item.role === "user" && sourceOf(id, item);
        if (source) data.sources[item.id] = source;
      }
      this.save(id);
    }
    const definitions = args.questions || [];
    if (!Array.isArray(definitions) || definitions.length > 8) throw new Error("Define up to eight questions");
    if (args.answering !== undefined && (!Array.isArray(args.answering) || !args.answering.length || args.answering.length > 8)) throw new Error("Select one to eight questions");
    if (!definitions.length && !args.answering) return this.state(id);
    const task = this.taskBinding(args.taskId, args.phaseId), prepared = new Map(), aliases = new Map();
    let requestId, hash;
    if (definitions.length) {
      requestId = requiredText(args.requestId, "question request ID", 160);
      if (["__proto__", "constructor", "prototype"].includes(requestId)) throw new Error("Invalid question request ID");
      hash = crypto.createHash("sha256").update(JSON.stringify(args)).digest("hex");
      const previous = data.requests[requestId];
      if (previous) {
        if (previous.hash !== hash) throw new Error("Question request ID conflict");
        return { ...this.state(id), opened: previous.opened };
      }
    }
    for (const definition of definitions) {
      const key = requiredText(definition.key, "question key", 32), summary = requiredText(definition.summary, "question summary", 180);
      if (aliases.has(key)) throw new Error("Question keys must be unique");
      if (controlText(summary)) throw new Error("A continuation instruction is not a question summary");
      const parentId = aliases.get(definition.parentQuestionId) || definition.parentQuestionId;
      const parent = parentId ? prepared.get(parentId) || this.getQuestion(parentId) : null;
      let sources = parent?.sources || [];
      if (definition.source) {
        const source = definition.source;
        for (const field of ["threadId", "turnId", "itemId"]) requiredText(source[field], "source " + field);
        let actual = source.threadId === id ? data.sources[`${source.turnId}:${source.itemId}`] : null;
        if (!actual && source.threadId === id && this.hasArchive(id)) {
          actual = this.readArchive(id).sources[`${source.turnId}:${source.itemId}`] || null;
        }
        if (!actual && this.options.source) actual = await this.options.source(source);
        if (!actual || controlText(actual.excerpt || "")) throw new Error("Choose an original user message, not a control prompt");
        sources = uniqueSources([...sources, actual]);
      } else if (!parent) {
        const candidates = this.sources(id);
        if (candidates.length !== 1) throw new Error("The original message is ambiguous. Read question_context and choose an exact source from recentSources.");
        sources = candidates;
      } else {
        const current = this.sources(id).filter(source => source.threadId === id && source.turnId === data.turnId);
        if (current.length === 1) sources = uniqueSources([...sources, current[0]]);
      }
      const question = { id: `q-${crypto.randomUUID()}`, summary, sources: sources.length > 4 ? [sources[0], ...sources.slice(-3)] : sources,
        ...(parent ? { parentQuestionId: parent.id } : {}), createdBy: id, createdAt: Date.now() };
      aliases.set(key, question.id); prepared.set(question.id, question);
    }
    const selection = args.answering || [...prepared.keys()];
    const questionIds = [...new Set(selection.map(key => aliases.get(key) || key))];
    for (const questionId of questionIds) if (!prepared.has(questionId)) this.getQuestion(questionId);
    for (const question of prepared.values()) {
      this.atomic(path.join(this.questionDirectory, `${question.id}.json`), question); this.questionCache.set(question.id, question);
    }
    data.focus = { questionIds, ...task }; delete data.legacyContext;
    data.known = [...new Set([...data.known, ...prepared.keys(), ...questionIds])].slice(-64);
    const opened = Object.fromEntries(aliases);
    if (requestId) {
      data.requests[requestId] = { hash, opened };
      for (const old of Object.keys(data.requests).slice(0, -128)) delete data.requests[old];
    }
    this.save(id);
    return { ...this.state(id), opened };
  }
  recentKnownForModel(id, selected) {
    const data = this.read(id);
    const picked = [];
    const seenSummaries = new Set();
    for (let index = data.known.length - 1; index >= 0 && picked.length < KNOWN_QUESTIONS_MODEL_LIMIT; index -= 1) {
      const questionId = data.known[index];
      if (selected.has(questionId)) continue;
      let question;
      try { question = this.getQuestion(questionId); } catch { continue; }
      if (isTrivialQuestionSummary(question.summary)) continue;
      const normalizedSummary = question.summary.replace(/\s+/g, " ").trim().toLowerCase();
      if (seenSummaries.has(normalizedSummary)) continue;
      seenSummaries.add(normalizedSummary);
      picked.push({ id: question.id, summary: question.summary });
    }
    return picked.reverse();
  }
  autoBindSingleSource(id, data) {
    if (!data.turnId || data.focus.questionIds.length || data.legacyContext) return null;
    const inputIds = data.inputs[data.turnId] || [];
    const currentSources = uniqueSources(inputIds.map(inputId => data.sources[inputId]).filter(Boolean));
    if (currentSources.length !== 1) return null;
    const source = currentSources[0];
    const summary = summarizeSource(source.excerpt);
    if (!summary) return null;
    const key = sourceKey(source);
    let question = null;
    for (let index = data.known.length - 1; index >= 0; index -= 1) {
      try {
        const existing = this.getQuestion(data.known[index]);
        if (!existing.parentQuestionId && existing.sources.length === 1 && sourceKey(existing.sources[0]) === key) {
          question = existing;
          break;
        }
      } catch { /* Ignore missing question files during lookup. */ }
    }
    if (!question) {
      question = {
        id: `q-${crypto.randomUUID()}`,
        summary,
        sources: [source],
        createdBy: id,
        createdAt: Date.now(),
      };
      this.atomic(path.join(this.questionDirectory, `${question.id}.json`), question);
      this.questionCache.set(question.id, question);
    }
    data.focus = { questionIds: [question.id] };
    data.known = [...new Set([...data.known, question.id])].slice(-64);
    delete data.legacyContext;
    this.options.onAutoBind?.(id, question);
    return this.current(id, data.turnId);
  }
  state(id) {
    const data = this.read(id);
    return { answering: data.focus.questionIds, context: this.current(id),
      knownQuestions: data.known.slice(-12).map(questionId => { const question = this.getQuestion(questionId); return { id: question.id, summary: question.summary, parentQuestionId: question.parentQuestionId, sources: question.sources.map(source => ({ ...source, excerpt: clipText(source.excerpt, 160).content })) }; }),
      recentSources: this.sources(id) };
  }
  forModel(id, requestId) {
    const state = this.state(id);
    const incoming = requestId && this.read(id).pending[requestId]?.context;
    if (incoming) {
      state.context = incoming;
      state.answering = (incoming.questions || []).map(question => question.id);
    }
    const question = ({ id, summary }) => ({ id, summary });
    const selected = new Set(state.answering);
    const knownQuestions = this.recentKnownForModel(id, selected);
    // Exact provenance and ancestry stay in stored/UI records. Keep the short
    // selection index so choosing a known Q never needs a discovery query.
    return { answering: state.answering,
      context: state.context ? { ...Object.fromEntries(["taskId", "taskTitle", "phaseId", "phaseTitle"].filter(key => state.context[key] !== undefined).map(key => [key, state.context[key]])),
        questions: (state.context.questions || []).map(question),
        ...(Array.isArray(state.context.deliveries) ? { deliveries: state.context.deliveries.map(compactDeliveryForModel) } : {}) } : null,
      ...(knownQuestions.length ? { knownQuestions } : {}),
      // Unique sources resolve directly in context(). Multiple candidates still
      // need exact IDs and excerpts so the agent can disambiguate in one call.
      ...(!selected.size && state.recentSources.length > 1 ? { recentSources: state.recentSources.map(({ threadId, turnId, itemId, excerpt }) => ({ threadId, turnId, itemId, excerpt: clipText(excerpt, 160).content })) } : {}),
    };
  }
  prepare(id, requestId, context, kind = "handoff") {
    if (!context && kind === "user") return;
    if (["__proto__", "constructor", "prototype"].includes(requestId)) throw new Error("Invalid send identity");
    const data = this.read(id); data.pending[requestId] = { kind, context };
    this.save(id);
  }
  record(id, item, clientId) {
    if (!item.turnId || !["user", "assistant"].includes(item.role)) return;
    const data = this.read(id);
    if (item.role === "user") {
      if ((data.inputs[item.turnId] || []).includes(item.id)) return;
      const pending = clientId && data.pending[clientId];
      if (pending) delete data.pending[clientId];
      data.turnId = item.turnId; (data.inputs[item.turnId] ||= []).push(item.id);
      if (pending?.kind === "continue" || pending?.kind === "handoff") {
        const context = pending.context;
        if (context?.questions?.length) {
          data.focus = { questionIds: context.questions.map(question => this.getQuestion(question.id).id),
            ...(context.taskId ? { taskId: context.taskId, taskTitle: context.taskTitle } : {}),
            ...(context.phaseId ? { phaseId: context.phaseId, phaseTitle: context.phaseTitle } : {}),
            ...(context.deliveries ? { deliveries: context.deliveries } : {}) };
          data.known = [...new Set([...data.known, ...data.focus.questionIds])].slice(-64); delete data.legacyContext;
        } else if (pending.kind === "handoff") { data.focus = { questionIds: [] }; data.legacyContext = context; }
        // A continuation without metadata never becomes a new Q or source.
      } else {
        const source = sourceOf(id, item);
        if (source) { data.sources[item.id] = source; data.focus = { questionIds: [] }; delete data.legacyContext; }
      }
    } else {
      if (Object.hasOwn(data.answers, item.id)) return;
      if (item.turnId !== data.turnId && this.hasArchive(id) && Object.hasOwn(this.readArchive(id).answers, item.id)) return;
      let current = this.current(id, item.turnId);
      if (!current && item.turnId === data.turnId) current = this.autoBindSingleSource(id, data);
      data.answers[item.id] = current || { questions: [] };
    }
    this.save(id);
  }
  decorate(id, messages) {
    // Resolve display codes for historical replies without changing saved or model context.
    const withCode = entry => {
      const taskCode = entry.taskId && this.options.taskCode?.(entry.taskId);
      return taskCode ? { ...entry, taskCode } : entry;
    };
    const data = this.read(id);
    let archive;
    return messages.map(item => {
      if (item.role !== "assistant") return item;
      let replyContext = data.answers[item.id];
      if (!replyContext && this.hasArchive(id)) {
        archive ||= this.readArchive(id);
        replyContext = archive.answers[item.id];
      }
      if (!replyContext) return item;
      if (!replyContext.taskId && replyContext.deliveries?.length) {
        return { ...item, replyContext: { ...replyContext, deliveries: replyContext.deliveries.map(withCode) } };
      }
      return { ...item, replyContext: withCode(replyContext) };
    });
  }
}

function taskReplyContext(row, candidate, phaseId) {
  const phase = phaseId && row.phases.find(p => p.id === phaseId);
  const original = row.replyContext || {}, roots = new Set((original.questions || []).map(question => question.id));
  const relevant = candidate?.questions?.filter(question => candidate.taskId === row.id || roots.has(question.id) || question.parents?.some(parent => roots.has(parent.id))) || [];
  const questions = relevant.length ? relevant : original.questions || [];
  return { taskId: row.id, taskTitle: row.title, questions,
    ...(candidate?.taskId === row.id && candidate.phaseId ? { phaseId: candidate.phaseId, phaseTitle: candidate.phaseTitle } : {}),
    ...(phase ? { phaseId: phase.id, phaseTitle: phase.title } : {}),
    ...(!questions.length ? { sources: uniqueSources(original.sources || []) } : {}) };
}

module.exports = { OfficeReplyContext, taskReplyContext, compactDeliveryForModel, sourceOf, summarizeSource, isTrivialQuestionSummary, KNOWN_QUESTIONS_MODEL_LIMIT };
