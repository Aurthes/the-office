"use strict";
const { publicProgress } = require("../src/lib/office/work-progress");
const { workAction } = require("./codex-work-activity");
const { collaboration } = require("./codex-subagent-item");
const { describeSessionAssets } = require("./codex-session-assets");
const { visibleUserText, realtimeDelegation } = require("../src/lib/text/codex-visible-text");

// Preserve native phases. Only public reasoning summaries belong in the UI.
function sessionItem(item, turnId, parentThreadId, workContext) {
  const timestamp = [item.startedAtMs, item.completedAtMs].find(value => Number.isFinite(value) && value >= 0);
  const progress = publicProgress(item);
  const base = { ...(progress ? { publicProgress: progress } : {}), id: `${turnId}:${item.id}`, turnId, ...(timestamp === undefined ? {} : { timestamp }) };
  if (item.type === "userMessage") {
    const content = (item.content || []).filter(p => ["text", "inputText", "input_text"].includes(p.type)).map(p => p.text).join("\n");
    return { ...base, ...(typeof item.clientId === "string" && item.clientId ? { clientId: item.clientId } : {}), ...(realtimeDelegation(content) ? { source: "voice-delegation" } : {}), role: "user", content: visibleUserText(content), assets: describeSessionAssets(content, item.content || []) };
  }
  if (item.type === "agentMessage") return { ...base, role: "assistant", phase: item.phase, content: item.text || "", assets: describeSessionAssets(item.text || "") };
  if (item.type === "plan") return { ...base, role: "assistant", phase: "commentary", content: item.text || "" };
  const collab = collaboration(item, parentThreadId);
  if (collab) return { ...base, role: "tool", content: collab.tool.slice(0, 80), status: item.status, collaboration: collab, workSummary: { key: "Working with another agent" } };
  const text = item.type === "reasoning" ? (item.summary || []).join("\n")
    : item.command || item.tool || item.query || ({ fileChange: "修改文件", webSearch: "搜索网页", mcpToolCall: "调用工具", dynamicToolCall: "调用工具", collabToolCall: "协作任务", contextCompaction: "整理上下文" })[item.type];
  const action = workAction(item, workContext);
  return text || action ? { ...base, role: "tool", content: text || "", status: item.status, ...(action ? { workSummary: action } : {}) } : null;
}

function clipText(text, limit) {
  const bytes = Buffer.from(text, "utf8");
  return { content: new TextDecoder().decode(bytes.subarray(0, limit), { stream: true }), truncated: bytes.length > limit };
}
// These are committed native timeline entries, not copies of browser captions.
function realtimeSessionItem(item) {
  if (["realtimeSessionStarted", "realtimeSessionClosed"].includes(item?.type)) return { id: `realtime:${item.realtimeSessionId}:${item.id}`, source: "voice", voiceCallId: item.realtimeSessionId, voiceItemId: item.id, voiceBoundary: item.type === "realtimeSessionStarted" ? "started" : "closed", role: "tool", content: "", status: "completed" };
  if (item?.type !== "transcriptSegment" || !["user", "assistant"].includes(item.role) || !item.text?.trim()) return null;
  return { id: `realtime:${item.realtimeSessionId}:${item.id}`, source: "voice", voiceCallId: item.realtimeSessionId, voiceItemId: item.id, role: item.role, content: item.text.trim(), status: "completed" };
}
module.exports = { sessionItem, realtimeSessionItem, clipText };
