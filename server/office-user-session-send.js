"use strict";
const crypto = require("node:crypto");

// Direct user RPC path. Agent delivery keeps its existing durable inbox route.
// The runtime owns validation, request identity and duplicate receipts before
// this callback is allowed to replace a native conversation.
function createUserSessionSend({ store, runtime, refresh, automaticRefresh, userUsage, buffer }) {
  return async (p, message) => {
    const inputRoute = runtime.userRoute?.(p);
    const queued = buffer?.queueUser(p.threadId, message, p.requestId, p.attachments || [], { references: p.references || [],
      userSend: { sourcePurpose: p.sourcePurpose ?? null, acknowledgeUnconfirmed: p.acknowledgeUnconfirmed === true },
      beforeQueue: () => runtime.requireInputAccount(p.threadId, inputRoute?.provider),
    });
    if (queued) return queued;
    const admission = refresh.inputBoundary(p.threadId);
    await runtime.requireInputAccount(p.threadId, inputRoute?.provider);
    if (!p.refreshIntent) refresh.assertInputBoundary(p.threadId, admission);
    let pending = p.refreshIntent ? [] : store.pendingQuestions(p.threadId).map(q => q.requestId);
    const result = await runtime.send(p.threadId, message, p.requestId, p.attachments, {
      inputRoute, references: p.references || [], usage: userUsage(p.sourcePurpose),
      userSend: { sourcePurpose: p.sourcePurpose ?? null, acknowledgeUnconfirmed: p.acknowledgeUnconfirmed === true },
      ...(p.refreshIntent ? { beforeUserSend: async () => {
        refresh.assertInputBoundary(p.threadId, admission);
        const result = await automaticRefresh(p.threadId, p.refreshIntent, p.requestId, crypto.createHash("sha256").update(JSON.stringify({ message: p.message, attachments: p.attachments || [], references: p.references || [], sourcePurpose: p.sourcePurpose ?? null })).digest("hex"));
        pending = store.pendingQuestions(p.threadId).map(q => q.requestId);
        return result;
      } } : {}),
    });
    store.clearQuestions(p.threadId, pending);
    return result;
  };
}
module.exports = { createUserSessionSend };
