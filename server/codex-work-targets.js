"use strict";
const { shellTokens } = require("./bounded-command-tokens");
// Short display data only; never emit arbitrary argument objects or shell text.
function safeText(value, limit = 68) {
  if (typeof value !== "string" || !value.trim() || value.length > 4000) return undefined;
  if (/[\r\n`$;{}<>|]/.test(value) || /(?:bearer\s|\bsk-[\w-]+|\b(?:password|passwd|secret|token|api[_ -]?key|access[_ -]?token|authorization)\s*[:=]|BEGIN .*PRIVATE KEY|\/(?:Users|home|private|etc)\/|\/\.ssh\/|[a-z]+:\/\/[^\s]*[@?])/i.test(value)
    || /\b[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\b/i.test(value)) return undefined;
  if (/\b(?:AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/.test(value)) return undefined;
  const text = value.replace(/[\x00-\x1f\x7f]/g, "").replace(/\s+/g, " ").trim();
  const chars = [...text]; return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : text || undefined;
}
function fileTarget(value) {
  if (typeof value !== "string" || value.length > 4096) return undefined;
  const parts = value.replace(/\\/g, "/").split("/").filter(Boolean), last = parts.at(-1);
  if (!last || !/^[\p{L}\p{N}_. -]+$/u.test(last)) return undefined;
  const name = /^(?:index|page|route)\.[\w.]+$/.test(last) && parts.length > 1 ? parts.slice(-2).join("/") : last;
  return safeText(name, 56);
}
function targets(values, limit = 2) {
  const names = [...new Set(values.filter(Boolean))];
  return names.length ? safeText(names.slice(0, limit).join(" · ") + (names.length > limit ? ` · +${names.length - limit}` : ""), 96) : undefined;
}
function shellAction(source, depth = 0) {
  if (typeof source !== "string" || source.length > 65536 || depth > 2) return null;
  const tokens = shellTokens(source); if (!tokens || tokens.some(t => t.dynamic)) return null;
  const groups = []; let group = [];
  for (const t of tokens) {
    if (t.op) { if (![";", "&&", "||", "|"].includes(t.op)) return null; if (group.length) groups.push(group); group = []; }
    else group.push(t.value);
  }
  if (group.length) groups.push(group);
  if (!groups.length || groups.length > 8) return null;
  const results = [];
  for (let words of groups) {
    while (/^[A-Za-z_]\w*=/.test(words[0] || "")) words = words.slice(1);
    if (!words.length) continue;
    const bin = words[0].split("/").at(-1), args = words.slice(1);
    if (args.includes("--help") || args.includes("--version")) return null;
    if (["bash", "sh", "zsh"].includes(bin) && ["-lc", "-c"].includes(args[0]) && args.length === 2 && groups.length === 1) return shellAction(args[1], depth + 1);
    if (["echo", "printf", "eval", "exec", "source"].includes(bin)) return null;
    if (["vitest", "pytest", "unittest", "playwright", "tsc", "eslint"].includes(bin) || bin === "npx" && ["vitest", "playwright", "tsc", "eslint"].includes(args[0]) || bin === "npm" && (args[0] === "test" || args[0] === "run" && ["test", "typecheck", "lint"].includes(args[1])) || ["python", "python3"].includes(bin) && args[0] === "-m" && ["pytest", "unittest"].includes(args[1])) {
      const key = bin === "tsc" || args.includes("typecheck") || args[0] === "tsc" ? "Checking types" : bin === "eslint" || args.includes("lint") || args[0] === "eslint" ? "Checking code style" : "Running checks";
      results.push({ key, target: targets(args.filter(x => /(?:\.test\.[cm]?[jt]sx?|test_[\w-]+\.py)$/.test(x)).map(fileTarget)) });
    } else if (bin === "npm" && args[0] === "run" && ["build", "build:office"].includes(args[1])) results.push({ key: "Building the app" });
    else if (["rg", "grep"].includes(bin)) {
      const values = []; let query, explicit = false;
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (["-e", "--regexp"].includes(arg)) { query = safeText(args[++i], 48); explicit = true; }
        else if (["-g", "--glob", "-t", "--type", "-A", "-B", "-C", "--max-count", "-m"].includes(arg)) i++;
        else if (!arg.startsWith("-")) values.push(arg);
      }
      if (!explicit) query = safeText(values.shift(), 48);
      results.push({ key: "Searching files", target: targets([query, ...values.map(fileTarget)]) });
    } else if (bin === "sed") {
      const a = args[0] === "-n" ? args.slice(1) : args;
      if (!/^\d+(?:,\d+)?p$/.test(a[0] || "") || a.length < 2 || a.slice(1).some(x => x.startsWith("-"))) return null;
      results.push({ key: "Reading files", target: targets(a.slice(1).map(fileTarget)) });
    } else if (["cat", "head", "tail", "ls", "pwd"].includes(bin)) {
      const files = [];
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (["-n", "-c"].includes(arg) && ["head", "tail"].includes(bin)) { i++; continue; }
        if (!arg.startsWith("-")) files.push(fileTarget(arg));
      }
      if (!["ls", "pwd"].includes(bin) && !files.length) return null;
      results.push({ key: bin === "pwd" ? "Checking working directory" : bin === "ls" ? "Listing files" : "Reading files", target: targets(files) });
    } else if (["python", "python3", "node"].includes(bin) && args.length && !args[0].startsWith("-") && /\.(?:py|cjs|mjs|js)$/.test(args[0])) results.push({ key: "Running a script", target: fileTarget(args[0]) });
    else if (bin === "git") {
      const a = [...args]; let repo;
      if (a[0] === "-C" && a.length > 2) { repo = fileTarget(a[1]); a.splice(0, 2); }
      if (a[0] === "worktree") {
        const sub = a[1];
        const pathArg = ["add", "remove", "move", "lock", "unlock"].includes(sub) ? a.slice(2).find(x => !x.startsWith("-")) : undefined;
        results.push({ key: "Managing worktrees", target: targets([fileTarget(pathArg), repo]) });
      } else {
        const key = { status: "Checking source changes", diff: "Checking source changes", show: "Inspecting source history", log: "Inspecting source history", branch: "Inspecting source history", "rev-parse": "Inspecting source history", add: "Staging source changes", commit: "Committing source changes", push: "Publishing source changes", fetch: "Fetching source updates", merge: "Merging source updates" }[a[0]];
        if (!key) return null; results.push({ key, target: repo });
      }
    } else return null;
  }
  if (!results.length) return null;
  const keys = new Set(results.map(x => x.key));
  if (keys.size > 1 && ![...keys].every(k => ["Reading files", "Searching files", "Listing files"].includes(k))) return null;
  return { key: keys.size === 1 ? results[0].key : "Inspecting files", ...(targets(results.map(x => x.target)) ? { target: targets(results.map(x => x.target)) } : {}) };
}
// Retain literal values rather than deleting them. This is a bounded recognizer,
// not a JS evaluator: indirect calls, control flow, regex/template code and
// object spreads are deliberately unknown. Computed values are never evaluated.
function wrapperCalls(source) {
  if (typeof source !== "string" || source.length > 65536 || source.includes("`")) return null;
  const tokens = []; let code = "";
  for (let i = 0; i < source.length;) {
    const c = source[i];
    if (/\s/.test(c)) { i++; continue; }
    if (source.slice(i, i + 2) === "//") { while (i < source.length && source[i] !== "\n") i++; continue; }
    if (source.slice(i, i + 2) === "/*") { const end = source.indexOf("*/", i + 2); if (end < 0) return null; i = end + 2; continue; }
    if (c === '"' || c === "'") {
      const q = c; let text = "", closed = false; i++;
      while (i < source.length) { const ch = source[i++]; if (ch === q) { closed = true; break; } if (ch === "\\") { const n = source[i++]; const escapes = { n: "\n", r: "\r", t: "\t", "\\": "\\", '"': '"', "'": "'" }; if (!Object.hasOwn(escapes, n)) return null; text += escapes[n]; } else text += ch; }
      if (!closed) return null; tokens.push({ kind: "literal", value: text }); code += " __literal__ ";
    } else { const m = source.slice(i).match(/^[A-Za-z_$][\w$]*|^-?\d+(?:\.\d+)?/); const value = m ? m[0] : c; tokens.push({ kind: m && /^-?\d/.test(value) ? "number" : "word", value }); code += value + " "; i += value.length; }
    if (tokens.length > 8192) return null;
  }
  if (/\b(?:if|for|while|switch|function|class|eval|import|throw|return|break|continue|try|catch)\b|[/?]|=\s*>|\|\s*\||&\s*&/.test(code)) return null;
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i].kind === "literal") continue;
    if (tokens[i].value === "tools" && tokens[i + 1]?.value === "[") return null;
    if (tokens[i + 1]?.value !== "(") continue;
    const name = tokens[i].value, owner = tokens[i - 1]?.value === "." ? tokens[i - 2]?.value : null;
    if (owner === "tools" || owner === "JSON" && name === "stringify" || !owner && ["text", "notify"].includes(name)) continue;
    return null;
  }
  let pos = 0;
  function value(depth = 0) {
    if (depth > 5) throw Error();
    const t = tokens[pos++]; if (!t) throw Error();
    if (t.kind === "literal") return t.value;
    if (t.kind === "number") return Number(t.value);
    if (["true", "false", "null"].includes(t.value)) return JSON.parse(t.value);
    if (t.value === "{" || t.value === "[") {
      const object = t.value === "{", result = object ? Object.create(null) : [], end = object ? "}" : "]"; let count = 0;
      while (tokens[pos]?.value !== end) {
        if (++count > 32) throw Error(); let key;
        if (object) { const k = tokens[pos++]; if (!k || !/^[\w]+$/.test(k.value) || ["__proto__", "constructor", "prototype"].includes(k.value) || tokens[pos++]?.value !== ":") throw Error(); key = k.value; }
        const v = value(depth + 1); if (object) result[key] = v; else result.push(v);
        if (tokens[pos]?.value === ",") pos++; else if (tokens[pos]?.value !== end) throw Error();
      }
      pos++; return result;
    }
    // A simple variable is an unknown value. Do not interpret an expression.
    if ([",", "}", "]", ")"].includes(tokens[pos]?.value)) return undefined;
    throw Error();
  }
  const calls = [];
  for (let i = 0; i < tokens.length - 3; i++) {
    if (tokens[i].kind === "literal" || tokens[i].value !== "tools" || tokens[i + 1]?.value !== "." || tokens[i + 3]?.value !== "(") continue;
    const name = tokens[i + 2].value; pos = i + 4; let args;
    try { args = value(); if (tokens[pos]?.value !== ")") args = undefined; } catch { args = undefined; }
    calls.push({ name, args });
  }
  return calls.length && calls.length <= 8 ? calls : null;
}
module.exports = { safeText, fileTarget, targets, shellAction, wrapperCalls };
