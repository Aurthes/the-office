"use strict";
// Public, already generated progress only. Never pass raw reasoning here.
function shortProgress(value) {
  if (typeof value !== "string") return undefined;
  const prose = value.slice(0, 8192).replace(/```[\s\S]*?(?:```|$)/g, "").replace(/`[^`\n]*`/g, "").replace(/\*\*([^*]+)\*\*/g, "$1");
  const line = prose.split(/\r?\n/).map(s => s.replace(/^\s*(?:#{1,6}\s+|[-*]\s+)/, "").trim()).find(Boolean);
  if (!line) return undefined;
  const sentence = line.split(/(?<=[。！？])|(?<=[.!?])\s/)[0].replace(/\s+/g, " ").trim().slice(0, 512);
  if (!sentence || /[\x00-\x1f\x7f`$<>{}|]|\b(?:bearer\s|sk-[\w-]+|AKIA[A-Z0-9]{16}|eyJ[\w-]{12,}\.[\w-]+\.[\w-]+)|\b(?:password|secret|token|api[_ -]?key|authorization)\s*[:=]|\/(?:Users|home|private|etc)\/|[a-z][a-z0-9+.-]{0,15}:\/\/\S*[@?]|(?:^|\s)--?[A-Za-z]/i.test(sentence)) return undefined;
  if (/^(?:node|python\d?|bash|sh|zsh|rg|git|npm|curl|ssh)\s/i.test(sentence)) return undefined;
  const chars = [...sentence]; return chars.length > 160 ? chars.slice(0, 159).join("") + "…" : sentence;
}
function publicProgress(item) {
  let source, text;
  if (item.type === "agentMessage" && item.phase === "commentary") { source = "commentary"; text = item.text; }
  else if (item.type === "plan") { source = "plan"; text = item.text; }
  else if (item.type === "reasoning") { source = "summary"; text = Array.isArray(item.summary) ? item.summary.filter(v => typeof v === "string").slice(0, 16).join("\n") : undefined; }
  const short = shortProgress(text); return short ? { source, text: short } : null;
}
function latestProgress(items) {
  return [...items].reverse().find(item => item.publicProgress)?.publicProgress || null;
}
module.exports = { shortProgress, publicProgress, latestProgress };
