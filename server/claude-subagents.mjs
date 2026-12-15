// Run with the session's CLAUDE_CONFIG_DIR. Never change the gateway's
// process-wide SDK home or fall back to a personal Claude login.
import { PAGE_TEXT_BYTES } from "./codex-session-history.js";
import { listSubagents, getSubagentMessages } from "@anthropic-ai/claude-agent-sdk";

const [parent, child, before] = process.argv.slice(2);
const ids = (await listSubagents(parent)).filter((id) => /^[\w-]{1,128}$/.test(id));
if (!child) {
  process.stdout.write(JSON.stringify(ids));
} else {
  if (!ids.includes(child)) throw new Error("Unknown child");
  const records = await getSubagentMessages(parent, child);
  const messages = [];
  for (const record of records) {
    if (record.session_id !== parent || !["user", "assistant"].includes(record.type)) continue;
    const blocks = record.message?.content;
    const content =
      typeof blocks === "string"
        ? blocks
        : Array.isArray(blocks)
          ? blocks
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("\n")
          : "";
    // Stable chunks let a long message cross page boundaries without losing
    // its suffix or splitting an astral character.
    if (typeof content !== "string" || !record.uuid) continue;
    for (let offset = 0; offset < content.length; ) {
      let end = Math.min(offset + 16000, content.length);
      if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1])) end--;
      messages.push({
        id: offset ? record.uuid + "_" + offset : record.uuid,
        role: record.type,
        content: content.slice(offset, end),
        assets: [],
      });
      offset = end;
    }
  }
  const end = before ? messages.findIndex((m) => m.id === before) : messages.length;
  if (end < 0) throw Error("Conversation changed");
  let start = end,
    remaining = PAGE_TEXT_BYTES;
  while (start && end - start < 50) {
    const bytes = Buffer.byteLength(messages[start - 1].content);
    if (bytes > remaining) break;
    remaining -= bytes;
    start--;
  }
  process.stdout.write(
    JSON.stringify({ messages: messages.slice(start, end), before: start ? messages[start].id : null }),
  );
}
