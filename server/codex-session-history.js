"use strict";
const PAGE_ENTRIES = 100;
const PAGE_TEXT_BYTES = 128 * 1024;
const { sessionItem, realtimeSessionItem, clipText } = require("./codex-session-items");

// Cap only the large entries. Proportional scaling also clips tiny messages.
function fitCaps(sizes, budget) {
  let low = 0, high = sizes.reduce((max, size) => Math.max(max, size), 0);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (sizes.reduce((sum, size) => sum + Math.min(size, middle), 0) <= budget) low = middle;
    else high = middle - 1;
  }
  return sizes.map(size => Math.min(size, low));
}

// The native timeline contains ordinary chat and committed voice dialogue in
// one order. Its opaque cursor walks backwards; each page is already ascending.
async function loadSessionHistoryPage(call, row, cursor, replyContext, conversationVersion, nativeThreadId, workContext) {
  if (cursor !== undefined && (typeof cursor !== "string" || !cursor || cursor.length > 4096))
    throw new Error("Invalid history cursor");
  const result = await call("thread/timeline/list", {
    threadId: row.id, limit: PAGE_ENTRIES, ...(conversationVersion === undefined ? {} : { conversationVersion }),
    ...(cursor === undefined ? {} : { cursor }),
  });
  const visible = result.data.flatMap(entry => {
    const item = entry.type === "item" ? sessionItem(entry.item, entry.turnId, nativeThreadId, workContext)
      : entry.type === "realtime" ? realtimeSessionItem(entry.item) : null;
    // Older entries may have no recorded time. A session update is not a
    // message timestamp, and must not make every historical message look new.
    return item ? [item] : [];
  });
  return { threadId: row.id, messages: boundHistoryMessages(replyContext ? replyContext.decorate(row.id, visible) : visible), nextCursor: result.nextCursor || null };
}

function boundHistoryMessages(visible) {
  let metadataBytes = 0;
  visible = visible.map(item => {
    if (!item.collaboration) return item;
    const bytes = Buffer.byteLength(JSON.stringify(item.collaboration));
    metadataBytes += bytes;
    return metadataBytes <= 48 * 1024 ? item : { ...item, collaboration: { ...item.collaboration, prompt: "", agents: [], truncated: true } };
  });
  // Conversation text has priority over the collapsed work log.
  const primary = item => item.role !== "tool" && item.phase !== "commentary";
  const mainCaps = fitCaps(visible.map(item => primary(item) ? Buffer.byteLength(item.content) : 0), PAGE_TEXT_BYTES);
  const remaining = PAGE_TEXT_BYTES - mainCaps.reduce((sum, size) => sum + size, 0);
  const workCaps = fitCaps(visible.map(item => primary(item) ? 0 : Math.min(Buffer.byteLength(item.content), item.role === "tool" ? 160 : 512)), remaining);
  return visible.map((item, i) => ({ ...item, ...clipText(item.content, mainCaps[i] + workCaps[i]) }));
}

// Recruitment creates the employee before its first native conversation.
// Validate the directory, but do not select or invent a native generation.
function initialEmptyHistory(deps, row, cursor, selectedVersion) {
  const { conversations } = require("./codex-conversations");
  const directory = conversations(row);
  if (row.codexThreadId || directory.length || cursor !== undefined || selectedVersion !== undefined) return null;
  return { threadId: row.id, messages: [], nextCursor: null, historyEpoch: deps.controls.state(row.id).historyEpoch, readOnly: false };
}

async function loadConversationHistoryPage({ store, controls, replyContext, userSends, journalUnavailable }, id, cursor, epoch, selectedVersion) {
  const { conversation } = require("./codex-conversations");
  const row = store.get(id);
  const empty = initialEmptyHistory({ controls }, row, cursor, selectedVersion);
  if (empty) return empty;
  const selected = conversation(row, selectedVersion), current = selected.current ? controls.state(id).historyEpoch : selected.historyEpoch;
  let nativeCursor = cursor;
  if ((row.previousConversations || []).length && cursor) {
    try { const saved = JSON.parse(Buffer.from(cursor, "base64url").toString());
      if (saved.type !== "office-history-v1" || saved.version !== selected.version || saved.epoch !== current || typeof saved.cursor !== "string") throw new Error();
      nativeCursor = saved.cursor;
    } catch { throw new Error("History cursor belongs to another conversation version. Reload this view."); }
  }
  if (cursor && epoch !== undefined && epoch !== current) throw new Error("History changed. Reload the latest messages.");
  const progressRead = selected.current && nativeCursor === undefined ? controls.beginProgressRead?.(id) : null;
  const result = await loadSessionHistoryPage(store.call.bind(store), row, nativeCursor, replyContext, selected.version, selected.nativeThreadId, controls.options?.workContext);
  if (selected.current && (controls.state(id).historyEpoch !== current || store.get(id).codexThreadId !== selected.nativeThreadId)) throw new Error("History changed during the read. Reload the latest messages.");
  if (selected.current && nativeCursor === undefined) controls.observeHistory?.(id, result.messages, current, progressRead);
  if (selected.current) try { userSends.observe(id, result.messages, current, selected.nativeThreadId); } catch { userSends.unavailable = true; journalUnavailable?.(); }
  const nextCursor = result.nextCursor && (row.previousConversations || []).length ? Buffer.from(JSON.stringify({ type: "office-history-v1", version: selected.version, epoch: current, cursor: result.nextCursor })).toString("base64url") : result.nextCursor;
  return { ...result, nextCursor, historyEpoch: current, conversationVersion: selected.version, readOnly: !selected.current };
}

// One native page per request. Office cursors bind the employee and current
// context generation; they never authorize a caller-selected native thread.
async function loadContinuousHistoryPage(deps, id, cursor) {
  const { conversation, versionChanged } = require("./codex-conversations");
  const row = deps.store.get(id);
  const empty = initialEmptyHistory(deps, row, cursor);
  if (empty) return { ...empty, historyEnd: "start" };
  const root = conversation(row), rootEpoch = deps.controls.state(id).historyEpoch;
  let selectedVersion = root.version, pageCursor;
  if (cursor !== undefined) {
    try {
      if (typeof cursor !== "string" || cursor.length > 16384) throw new Error();
      const saved = JSON.parse(Buffer.from(cursor, "base64url").toString());
      if (saved.type !== "office-continuous-v1" || saved.employee !== id || saved.root !== root.nativeThreadId || saved.rootVersion !== root.version || saved.rootEpoch !== rootEpoch
        || !Number.isSafeInteger(saved.version) || saved.version < 1 || saved.version > root.version || saved.cursor !== null && typeof saved.cursor !== "string") throw new Error();
      selectedVersion = saved.version; pageCursor = saved.cursor ?? undefined;
    } catch { throw versionChanged("Continuous history cursor changed or belongs to another employee. Reload the latest messages."); }
  }
  const selected = conversation(row, selectedVersion);
  const assertCurrent = () => {
    const latest = conversation(deps.store.get(id));
    if (latest.version !== root.version || latest.nativeThreadId !== root.nativeThreadId || deps.controls.state(id).historyEpoch !== rootEpoch) throw versionChanged("Conversation changed during the history read. Reload the latest messages.");
  };
  let page;
  try { page = await loadConversationHistoryPage(deps, id, pageCursor, selected.current ? rootEpoch : selected.historyEpoch, selectedVersion); }
  catch (error) {
    assertCurrent();
    // Missing old storage is an honest terminal, not a successful empty page.
    // Network/permission/unknown failures keep the retry path intact.
    if (!selected.current && (error.code === "THREAD_NOT_FOUND" || /(?:thread|rollout|conversation)[^\n]{0,160}(?:not found|does not exist|has been deleted)/i.test(error.message || "")))
      return { threadId: id, messages: [], nextCursor: null, historyEpoch: rootEpoch, conversationVersion: root.version, pageVersion: selected.version, readOnly: true, historyEnd: "unavailable" };
    throw error;
  }
  assertCurrent();
  const nextVersion = page.nextCursor ? selected.version : selected.version > 1 ? selected.version - 1 : null;
  const nextCursor = nextVersion === null ? null : Buffer.from(JSON.stringify({ type: "office-continuous-v1", employee: id, root: root.nativeThreadId, rootVersion: root.version, rootEpoch, version: nextVersion, cursor: page.nextCursor || null })).toString("base64url");
  return { ...page, messages: page.messages.map(message => ({ ...message, conversationVersion: selected.version, readOnly: !selected.current })),
    nextCursor, nextPageVersion: nextVersion, historyEpoch: rootEpoch, conversationVersion: root.version, pageVersion: selected.version,
    historyEnd: nextCursor ? undefined : "start" };
}

module.exports = { loadContinuousHistoryPage, loadConversationHistoryPage, loadSessionHistoryPage, boundHistoryMessages, PAGE_ENTRIES, PAGE_TEXT_BYTES };
