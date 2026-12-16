import { describe, expect, it } from "vitest";
import { normalizeLiteralNewlines } from "@/lib/text/literal-newlines";

describe("normalizeLiteralNewlines", () => {
  it("converts double-escaped literal \\n and \\r\\n in prose into real newlines", () => {
    expect(
      normalizeLiteralNewlines("- Stage: impl\\n- Done: code\\n- Next: verify"),
    ).toBe("- Stage: impl\n- Done: code\n- Next: verify");

    expect(
      normalizeLiteralNewlines("- First\\r\\n- Second\\r\\n\\r\\nSummary"),
    ).toBe("- First\n- Second\n\nSummary");

    expect(
      normalizeLiteralNewlines("Line 1\\nLine 2\\nupdated tests"),
    ).toBe("Line 1\nLine 2\nupdated tests");
  });

  it("preserves inline code spans and fenced code blocks", () => {
    expect(
      normalizeLiteralNewlines("Use `\\n` and `` `\\r\\n` `` in strings\\nNext line"),
    ).toBe("Use `\\n` and `` `\\r\\n` `` in strings\nNext line");

    const fenced = [
      "- Note: check\\n- Detail: ok",
      "```ts",
      'const sep = "\\n";',
      'const crlf = "\\r\\n";',
      "```",
      "After\\nDone",
    ].join("\n");
    expect(normalizeLiteralNewlines(fenced)).toBe(
      [
        "- Note: check\n- Detail: ok",
        "```ts",
        'const sep = "\\n";',
        'const crlf = "\\r\\n";',
        "```",
        "After\nDone",
      ].join("\n"),
    );

    const tildeFenced = "~~~\nprintf(\"hi\\n\");\n~~~\nDone\\nNext";
    expect(normalizeLiteralNewlines(tildeFenced)).toBe(
      "~~~\nprintf(\"hi\\n\");\n~~~\nDone\nNext",
    );
  });

  it("preserves LaTeX math spans and bare LaTeX \\n commands", () => {
    expect(
      normalizeLiteralNewlines("Inline $a \\neq b + \\nu$ and display $$\\nabla f \\newline g$$\\nNext"),
    ).toBe("Inline $a \\neq b + \\nu$ and display $$\\nabla f \\newline g$$\nNext");

    expect(
      normalizeLiteralNewlines("TeX \\(x \\neq y\\) and \\[\\nu \\nabla\\]\\nNext"),
    ).toBe("TeX \\(x \\neq y\\) and \\[\\nu \\nabla\\]\nNext");

    expect(
      normalizeLiteralNewlines("Bare LaTeX \\neq/\\nu, \\nabla, \\newline stay intact\\nSecond line"),
    ).toBe("Bare LaTeX \\neq/\\nu, \\nabla, \\newline stay intact\nSecond line");
  });

  it("preserves Windows paths and escaped backslashes", () => {
    expect(
      normalizeLiteralNewlines("Path C:\\new and D:\\notes\\new.txt and \\\\server\\new\\nNext"),
    ).toBe("Path C:\\new and D:\\notes\\new.txt and \\\\server\\new\nNext");

    expect(
      normalizeLiteralNewlines("- Path: C:\\new\\n- Done: ok"),
    ).toBe("- Path: C:\\new\n- Done: ok");

    expect(
      normalizeLiteralNewlines("Escaped \\\\n stays literal\\nNext"),
    ).toBe("Escaped \\\\n stays literal\nNext");
  });

  it("does not misclassify currency dollar signs as math", () => {
    expect(
      normalizeLiteralNewlines("Cost is $5 and $10\\nNext item"),
    ).toBe("Cost is $5 and $10\nNext item");
  });
});
