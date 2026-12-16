const LATEX_N_COMMAND =
  /^\\(?:n(?:eq|e|u|abla|ewline|ot(?:in)?|eg|i|atural|less|gtr|leq|geq|exists|mid|sim|cong|parallel|subseteq|supseteq|oindent|onumber|otag|ormalsize|ewcommand|olimits|obreak|orm|leftarrow|rightarrow|leftrightarrow|Leftarrow|Rightarrow|Leftrightarrow|vdash|vDash|Vdash|VDash|warrow|earrow|triangleleft|triangleright))\b/;

const WINDOWS_DRIVE_PATH =
  /^[A-Za-z]:\\[^\s"'`<>|*?()[\]{},;\\]+(?:\\(?!r\\n)(?!n(?:$|[\s\\\-*#>0-9A-Z]|[^\x00-\x7F]))[^\s"'`<>|*?()[\]{},;\\]+)*/;
const WINDOWS_UNC_PATH =
  /^\\\\[A-Za-z0-9._-]+\\[^\s"'`<>|*?()[\]{},;\\]+(?:\\(?!r\\n)(?!n(?:$|[\s\\\-*#>0-9A-Z]|[^\x00-\x7F]))[^\s"'`<>|*?()[\]{},;\\]+)*/;

function findClosingBackticks(text: string, from: number, tickCount: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "`") {
      let end = i;
      while (end < text.length && text[end] === "`") end++;
      if (end - i === tickCount) return i;
      i = end;
    } else {
      i++;
    }
  }
  return -1;
}

function findUnescaped(text: string, token: string, from: number): number {
  let i = from;
  while (i <= text.length - token.length) {
    if (text.startsWith(token, i)) {
      let backslashes = 0;
      for (let k = i - 1; k >= from && text[k] === "\\"; k--) backslashes++;
      if (backslashes % 2 === 0) return i;
    }
    i++;
  }
  return -1;
}

function findInlineDollarMathEnd(text: string, openIndex: number): number {
  if (openIndex > 0 && (text[openIndex - 1] === "\\" || text[openIndex - 1] === "$")) return -1;
  const next = text[openIndex + 1];
  if (!next || /\s/.test(next) || next === "$") return -1;

  for (let i = openIndex + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") return -1;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "$") {
      const prev = text[i - 1];
      const after = text[i + 1];
      if (!/\s/.test(prev) && (!after || !/[\d$]/.test(after))) {
        return i;
      }
      return -1;
    }
  }
  return -1;
}

function matchFenceOpen(text: string, lineStart: number): { char: "`" | "~"; count: number; lineEnd: number } | null {
  let i = lineStart;
  let spaces = 0;
  while (i < text.length && text[i] === " " && spaces < 3) {
    i++;
    spaces++;
  }
  const ch = text[i];
  if (ch !== "`" && ch !== "~") return null;
  let end = i;
  while (end < text.length && text[end] === ch) end++;
  const count = end - i;
  if (count < 3) return null;

  const nl = text.indexOf("\n", end);
  const lineEnd = nl === -1 ? text.length : nl + 1;
  if (ch === "`" && text.slice(end, lineEnd).includes("`")) return null;
  return { char: ch, count, lineEnd };
}

function findFenceCloseEnd(text: string, from: number, char: "`" | "~", count: number): number {
  let pos = from;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? text.length : nl + 1;
    let i = pos;
    let spaces = 0;
    while (i < lineEnd && text[i] === " " && spaces < 3) {
      i++;
      spaces++;
    }
    if (text[i] === char) {
      let runEnd = i;
      while (runEnd < lineEnd && text[runEnd] === char) runEnd++;
      if (runEnd - i >= count && /^[ \t]*\r?\n?$/.test(text.slice(runEnd, lineEnd))) {
        return lineEnd;
      }
    }
    pos = lineEnd;
  }
  return text.length;
}

/**
 * Normalizes double-escaped literal `\n` and `\r\n` sequences in prose into real
 * newlines while preserving fenced/inline code, LaTeX math and `\n...` commands,
 * escaped backslashes (`\\n`), and Windows file paths (e.g. `C:\new`).
 */
export function normalizeLiteralNewlines(text: string): string {
  if (!text || !text.includes("\\n")) return text;

  let out = "";
  let i = 0;
  let atLineStart = true;

  while (i < text.length) {
    // 1. Fenced code block at line start
    if (atLineStart) {
      const fence = matchFenceOpen(text, i);
      if (fence) {
        const blockEnd = findFenceCloseEnd(text, fence.lineEnd, fence.char, fence.count);
        out += text.slice(i, blockEnd);
        i = blockEnd;
        atLineStart = i === text.length || text[i - 1] === "\n";
        continue;
      }
    }

    const ch = text[i];

    // 2. Inline code span
    if (ch === "`") {
      let tickEnd = i;
      while (tickEnd < text.length && text[tickEnd] === "`") tickEnd++;
      const tickCount = tickEnd - i;
      const close = findClosingBackticks(text, tickEnd, tickCount);
      if (close !== -1) {
        const spanEnd = close + tickCount;
        out += text.slice(i, spanEnd);
        i = spanEnd;
        atLineStart = false;
        continue;
      }
      out += text.slice(i, tickEnd);
      i = tickEnd;
      atLineStart = false;
      continue;
    }

    // 3. Display math $$...$$ or inline math $...$
    if (ch === "$") {
      if (text[i + 1] === "$") {
        const close = findUnescaped(text, "$$", i + 2);
        if (close !== -1) {
          const end = close + 2;
          out += text.slice(i, end);
          i = end;
          atLineStart = false;
          continue;
        }
      } else {
        const close = findInlineDollarMathEnd(text, i);
        if (close !== -1) {
          out += text.slice(i, close + 1);
          i = close + 1;
          atLineStart = false;
          continue;
        }
      }
    }

    // 4. Windows drive path (e.g. C:\new or C:\dir\new\file.txt)
    if (
      ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z")) &&
      text[i + 1] === ":" &&
      text[i + 2] === "\\" &&
      (i === 0 || !/[A-Za-z0-9_]/.test(text[i - 1]))
    ) {
      const match = WINDOWS_DRIVE_PATH.exec(text.slice(i));
      if (match) {
        out += match[0];
        i += match[0].length;
        atLineStart = false;
        continue;
      }
    }

    // 5. Backslash sequences
    if (ch === "\\") {
      // Windows UNC path (e.g. \\server\new)
      if (text[i + 1] === "\\" && (i === 0 || !/[A-Za-z0-9_\\]/.test(text[i - 1]))) {
        const unc = WINDOWS_UNC_PATH.exec(text.slice(i));
        if (unc) {
          out += unc[0];
          i += unc[0].length;
          atLineStart = false;
          continue;
        }
      }

      // Escaped backslash (e.g. \\n should remain literal \\n)
      if (text[i + 1] === "\\") {
        out += "\\\\";
        i += 2;
        atLineStart = false;
        continue;
      }

      // TeX inline \(...\) and display \[...\] math
      if (text[i + 1] === "(") {
        const close = findUnescaped(text, "\\)", i + 2);
        if (close !== -1) {
          out += text.slice(i, close + 2);
          i = close + 2;
          atLineStart = false;
          continue;
        }
      }
      if (text[i + 1] === "[") {
        const close = findUnescaped(text, "\\]", i + 2);
        if (close !== -1) {
          out += text.slice(i, close + 2);
          i = close + 2;
          atLineStart = false;
          continue;
        }
      }

      // Literal \r\n -> real newline
      if (text.startsWith("\\r\\n", i)) {
        out += "\n";
        i += 4;
        atLineStart = true;
        continue;
      }

      // Literal \n -> check bare LaTeX \n... commands before converting
      if (text[i + 1] === "n") {
        const latex = LATEX_N_COMMAND.exec(text.slice(i));
        if (latex) {
          out += latex[0];
          i += latex[0].length;
          atLineStart = false;
          continue;
        }
        out += "\n";
        i += 2;
        atLineStart = true;
        continue;
      }
    }

    out += ch;
    atLineStart = ch === "\n";
    i++;
  }

  return out;
}
