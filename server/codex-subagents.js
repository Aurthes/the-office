"use strict";
const { conversations } = require("./codex-conversations");
const { collaboration, identity } = require("./codex-subagent-item");
const { sessionItem } = require("./codex-session-items");
const { boundHistoryMessages } = require("./codex-session-history");
const { nativeMetadata } = require("./office-usage-adapters");

function parentOf(thread) {
  const declared = thread?.parentThreadId, source = thread?.source?.subAgent?.thread_spawn?.parent_thread_id;
  return declared && source && declared !== source ? null : nativeMetadata(thread)?.parentNativeThreadId;
}
class CodexSubagents {
  constructor(store, native, publish) { Object.assign(this, { store, native, publish }); this.edges = new Map(); this.turns = new Map(); this.states = new Map(); this.revision = 0; this.generation = 0; }
  owner(parent) {
    try {
      const matches = this.store.data.sessions.filter(row => conversations(row).some(c => c.nativeThreadId === parent));
      return matches.length === 1 ? matches[0] : null;
    } catch { return null; } // Optional display metadata must not break chat.
  }
  runtimeStatus(thread) {
    return ({ active: "running", idle: "idle", notLoaded: "notLoaded", systemError: "errored" })[thread?.status?.type] || "unknown";
  }
  update(child, status, title) {
    const previous = this.states.get(child);
    const value = { status, title: title || previous?.title || "", revision: ++this.revision, observedAt: Date.now() };
    this.states.set(child, value);
    if (this.states.size > 1024) { const oldest = this.states.keys().next().value; this.states.delete(oldest); this.turns.delete(oldest); }
    const parent = this.edges.get(child), row = parent && this.owner(parent);
    if (row) this.publish("session.subagent.status", { threadId: row.id, parentThreadId: parent, childThreadId: child, ...value });
    return value;
  }
  async list(p) {
    const row = this.store.get(p.threadId), parents = conversations(row);
    const directory = JSON.stringify(parents.map(c => [c.version, c.nativeThreadId]));
    const started = this.revision, generation = this.generation, agents = new Map();
    const assertOwner = () => {
      if (generation !== this.generation || directory !== JSON.stringify(conversations(this.store.get(row.id)).map(c => [c.version, c.nativeThreadId]))) throw new Error("Subagent conversation changed; reload the list");
    };
    for (const parent of parents) {
      if (this.owner(parent.nativeThreadId)?.id !== row.id) throw new Error("Subagent parent ownership is ambiguous");
      let cursor = null;
      do {
        const result = await this.native.call("thread/list", { parentThreadId: parent.nativeThreadId, useStateDbOnly: true, sourceKinds: ["subAgentThreadSpawn"], limit: 100, cursor });
        assertOwner();
        if (!Array.isArray(result.data)) throw new Error("Current subagent listing is unavailable");
        for (const thread of result.data) {
          if (!identity(thread.id) || parentOf(thread) !== parent.nativeThreadId) throw new Error("Subagent parent proof mismatch");
          this.edges.set(thread.id, parent.nativeThreadId);
          const event = this.states.get(thread.id), nativeStatus = thread.status?.type || "unknown";
          const status = event?.revision > started ? event.status : this.runtimeStatus(thread);
          const title = thread.agentNickname || thread.name || thread.agentRole || "";
          agents.set(thread.id, { parentThreadId: parent.nativeThreadId, childThreadId: thread.id, status, title, nativeStatus, observedAt: Date.now() });
        }
        cursor = result.nextCursor || null;
      } while (cursor);
    }
    assertOwner();
    // A child created while listing may not be included in an earlier DB page.
    for (const [child, event] of this.states) {
      const parent = this.edges.get(child);
      if (event.revision > started && parents.some(c => c.nativeThreadId === parent)) agents.set(child, { parentThreadId: parent, childThreadId: child, ...event });
    }
    return { threadId: row.id, agents: [...agents.values()], observedAt: Date.now() };
  }
  observe(frame) {
    const p = frame.params || {}, item = p.item;
    if (frame.method === "connection/closed") { this.edges.clear(); this.turns.clear(); this.states.clear(); this.generation++; return; }
    if (frame.method === "thread/started") {
      const metadata = nativeMetadata(p.thread);
      if (identity(metadata?.nativeThreadId) && identity(metadata.parentNativeThreadId) && parentOf(p.thread) === metadata.parentNativeThreadId && this.owner(metadata.parentNativeThreadId)) {
        this.edges.set(metadata.nativeThreadId, metadata.parentNativeThreadId);
        this.update(metadata.nativeThreadId, this.runtimeStatus(p.thread), p.thread.agentNickname || p.thread.name || p.thread.agentRole);
      }
    }
    if (frame.method === "thread/status/changed" && identity(p.threadId)) this.update(p.threadId, this.runtimeStatus({ status: p.status }));
    if (frame.method === "thread/closed" && identity(p.threadId)) this.update(p.threadId, "shutdown");
    if (["item/started", "item/completed"].includes(frame.method)) {
      const c = collaboration(item, p.threadId);
      if (c?.tool === "spawnAgent" && c.parentThreadId === p.threadId && this.owner(c.parentThreadId)) {
        for (const agent of c.agents) { this.edges.set(agent.threadId, c.parentThreadId); }
      }
      if (c?.parentThreadId === p.threadId) for (const agent of c.agents) {
        const row = this.owner(c.parentThreadId), previous = this.turns.get(agent.threadId);
        if (!row || this.edges.get(agent.threadId) !== c.parentThreadId || agent.status === "unknown") continue;
        // A parent wait/spawn snapshot cannot restart a known completed turn.
        if (previous?.complete && ["pendingInit", "running"].includes(agent.status) && !["sendInput", "resumeAgent", "followupTask"].includes(c.tool)) continue;
        this.publish("session.subagent.status", { threadId: row.id, parentThreadId: c.parentThreadId, childThreadId: agent.threadId, status: agent.status, observedAt: Date.now(), historicalCall: true });
      }
    }
    while (this.edges.size > 1024) { const key = this.edges.keys().next().value; this.edges.delete(key); this.turns.delete(key); }
    if (!["turn/started", "turn/completed"].includes(frame.method) || !identity(p.turn?.id)) return;
    if (!identity(p.threadId)) return;
    const previous = this.turns.get(p.threadId), complete = frame.method === "turn/completed";
    const completedTurns = previous?.completedTurns || new Set();
    if (!complete && completedTurns.has(p.turn.id) || previous && previous.turnId !== p.turn.id && complete) return;
    if (complete) { completedTurns.add(p.turn.id); if (completedTurns.size > 64) completedTurns.delete(completedTurns.values().next().value); }
    this.turns.set(p.threadId, { turnId: p.turn.id, complete, completedTurns });
    const status = complete ? ({ completed: "completed", failed: "errored", interrupted: "interrupted" })[p.turn.status] || "unknown" : "running";
    this.update(p.threadId, status);
  }
  async history(p) {
    const row = this.store.get(p.threadId);
    const nativeProof = p.proof === "native-parent";
    if (p.proof !== undefined && !nativeProof || ![p.parentThreadId, p.childThreadId, ...(!nativeProof ? [p.turnId, p.itemId] : [])].every(identity)) throw new Error("Invalid subagent source");
    const selected = conversations(row).find(c => c.nativeThreadId === p.parentThreadId);
    if (!selected) throw new Error("Subagent source does not belong to this conversation");
    const assertOwner = () => {
      if (!conversations(this.store.get(p.threadId)).some(c => c.version === selected.version && c.nativeThreadId === p.parentThreadId)) throw new Error("Subagent conversation changed; reopen its source");
    };
    // Proof is re-read for every page. Never trust a browser-supplied native ID
    // or a cached usage association to authorize access to another conversation.
    let c;
    if (!nativeProof) {
      const proof = await this.native.call("thread/items/read", { threadId: p.parentThreadId, turnId: p.turnId, itemIds: [p.itemId] });
      assertOwner();
      const entry = proof.data?.find(e => e.turnId === p.turnId && e.item?.id === p.itemId);
      c = collaboration(entry?.item, p.parentThreadId);
      if (!c || c.parentThreadId !== p.parentThreadId || !c.agents.some(a => a.threadId === p.childThreadId)) throw new Error("This subagent is not linked to the selected collaboration");
    }
    const child = await this.native.call("thread/read", { threadId: p.childThreadId, includeTurns: false });
    assertOwner();
    const metadata = nativeMetadata(child.thread);
    if (nativeProof && parentOf(child.thread) !== p.parentThreadId) throw new Error("This thread is not a child of the selected conversation");
    if (child.thread?.id !== p.childThreadId || metadata?.parentNativeThreadId && metadata.parentNativeThreadId !== p.parentThreadId
      || !metadata?.parentNativeThreadId && (nativeProof || c.tool !== "spawnAgent" || c.source === "activity")) throw new Error("This thread is not a child of the selected conversation");
    let cursor;
    if (p.cursor !== undefined) {
      try {
        if (typeof p.cursor !== "string" || p.cursor.length > 8192) throw new Error();
        const saved = JSON.parse(Buffer.from(p.cursor, "base64url").toString());
        if (saved.parent !== p.parentThreadId || saved.child !== p.childThreadId || (nativeProof ? saved.proof !== "native-parent" || saved.version !== selected.version : saved.proof !== undefined || saved.turn !== p.turnId || saved.item !== p.itemId) || typeof saved.cursor !== "string") throw new Error();
        cursor = saved.cursor;
      } catch { throw new Error("Subagent history cursor belongs to another source"); }
    }
    const page = await this.native.call("thread/timeline/list", { threadId: p.childThreadId, limit: 50, ...(cursor ? { cursor } : {}) });
    assertOwner();
    const latest = await this.native.call("thread/turns/list", { threadId: p.childThreadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
    assertOwner();
    const turn = latest.data?.[0], status = turn ? ({ inProgress: "running", completed: "completed", failed: "errored", interrupted: "interrupted" })[turn.status] || "unknown" : "unknown";
    const messages = (page.data || []).flatMap(e => {
      if (e.type !== "item" || e.item?.type === "reasoning") return [];
      const normalized = sessionItem(e.item, e.turnId);
      // Nested collaboration is visible as text only; it grants no new owner.
      if (normalized) { delete normalized.collaboration; normalized.assets = []; }
      return normalized ? [normalized] : [];
    });
    return { threadId: row.id, parentThreadId: p.parentThreadId, childThreadId: p.childThreadId, conversationVersion: selected.version,
      readOnly: true, status, observedAt: Date.now(), messages: boundHistoryMessages(messages),
      nextCursor: page.nextCursor ? Buffer.from(JSON.stringify({ parent: p.parentThreadId, child: p.childThreadId, ...(nativeProof ? { proof: "native-parent", version: selected.version } : { turn: p.turnId, item: p.itemId }), cursor: page.nextCursor })).toString("base64url") : null };
  }
}
module.exports = { CodexSubagents };
