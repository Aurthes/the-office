// Run with the session's CLAUDE_CONFIG_DIR. Never change the gateway's
// process-wide SDK home or fall back to a personal Claude login.
import { listSubagents, getSubagentMessages } from "@anthropic-ai/claude-agent-sdk";

const [parent, child] = process.argv.slice(2);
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
    if (content) messages.push({ id: record.uuid, role: record.type, content: content.slice(0, 8000), assets: [] });
  }
  process.stdout.write(JSON.stringify(messages.slice(-50)));
}
