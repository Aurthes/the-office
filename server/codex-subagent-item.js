"use strict";
const statuses = new Set(["pendingInit", "running", "interrupted", "completed", "errored", "shutdown", "notFound"]);
const identity = value => typeof value === "string" && value.length > 0 && value.length <= 200;
function collaboration(item) {
  if (item?.type !== "collabAgentToolCall" || !identity(item.senderThreadId) || !identity(item.id)) return null;
  const receivers = [...new Set((Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []).filter(identity))];
  return { parentThreadId: item.senderThreadId, itemId: item.id, tool: String(item.tool || ""),
    callStatus: item.status, prompt: typeof item.prompt === "string" ? item.prompt.slice(0, 240) : "",
    agents: receivers.slice(0, 32).map(threadId => ({ threadId,
      status: statuses.has(item.agentsStates?.[threadId]?.status) ? item.agentsStates[threadId].status : "unknown" })),
    truncated: receivers.length > 32 };
}
module.exports = { collaboration, identity };
