/**
 * Pure TypeScript math delimiter detection and splitting for AntiCode's
 * MarkdownMessage parser.
 *
 * Supports:
 * - Block math: `$$...$$`, `\[...\]` (single-line and multi-line)
 * - Inline math: `$...$`, `\(...\)`, and inline `$$...$$`
 *
 * Strictly excludes non-math usages:
 * - Currency values & ranges (`$100`, `$50 - $80`, `$50-$80`, `price is $5 and $10`)
 * - Shell environment variables (`$PATH`, `$HOME`, `$PATH:$HOME`, `` `$PATH` ``)
 * - Escaped delimiters (`\$`, `\\(`, `\\[`)
 * - Code blocks (fenced `` ``` `` / `~~~`) and inline code spans (`` `...` ``)
 * - Empty or whitespace-only formulas (`$$$$`, `$ $`, `\(\)`, `\[\]`)
 */

export type BlockMathDelimiter = "$$" | "\\[";
export type InlineMathDelimiter = "$" | "$$" | "\\(";

export interface BlockMathMatch {
  tex: string;
  raw: string;
  delimiter: BlockMathDelimiter;
  nextIndex: number;
}

export type BlockMathSegment =
  | { type: "text"; content: string }
  | { type: "math"; tex: string; raw: string; delimiter: BlockMathDelimiter };

export interface InlineMathMatch {
  tex: string;
  raw: string;
  display: boolean;
  delimiter: InlineMathDelimiter;
  nextIndex: number;
}

export type InlineMathSegment =
  | { type: "text"; value: string }
  | {
      type: "math";
      tex: string;
      raw: string;
      display: boolean;
      delimiter: InlineMathDelimiter;
    };

const CURRENCY_ONLY_RE =
  /^\d[\d,.\s]*(?:[kKmMbBtT万亿%元]?|USD|CNY|RMB|EUR|GBP|JPY)?$/;
const CURRENCY_LEADING_PROSE_RE =
  /^\d[\d,.]*(?:[kKmMbBtT万亿%元]|USD|CNY|RMB|EUR|GBP|JPY)?(?:\s*[，。、；：;!?\u4e00-\u9fff]|\s+(?![\\+\-*/=<>^_(\[{])\p{L}|(?:[kKmMbBtT万亿%元]|USD|CNY|RMB|EUR|GBP|JPY)\s*[-–—~～/])/u;
const CURRENCY_WITH_UNIT_RE =
  /^\d[\d,.\s]*(?:[kKmMbBtT万亿元]|USD|CNY|RMB|EUR|GBP|JPY)$/;
const ENV_VAR_ONLY_RE = /^[A-Z_][A-Z0-9_]{1,}(?:[:/\\.,;-])?$/;
const ENGLISH_ORDINAL_SUFFIX_RE = /^(?:st|nd|rd|th|s)(?:[^a-zA-Z0-9_]|$)/;

function isAsciiDigit(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isAsciiAlpha(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isAsciiAlnum(ch: string | undefined): boolean {
  return isAsciiAlpha(ch) || isAsciiDigit(ch);
}

function isWhitespace(ch: string | undefined): boolean {
  return !ch || /\s/.test(ch);
}

function countPrecedingBackslashes(s: string, index: number): number {
  let count = 0;
  for (let i = index - 1; i >= 0 && s[i] === "\\"; i--) {
    count++;
  }
  return count;
}

function isEscaped(s: string, index: number): boolean {
  return countPrecedingBackslashes(s, index) % 2 === 1;
}

/**
 * Returns true if the text immediately following `$` looks like a currency
 * amount or currency range prefix rather than a mathematical formula.
 */
export function isLikelyCurrencyText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (CURRENCY_WITH_UNIT_RE.test(trimmed)) return true;
  if (CURRENCY_ONLY_RE.test(trimmed) && (trimmed.includes(",") || /[^\d.]/.test(trimmed))) {
    return true;
  }
  if (CURRENCY_LEADING_PROSE_RE.test(text)) return true;
  return false;
}

/**
 * Returns true if the text immediately following `$` looks like a shell
 * environment variable name (e.g. `PATH`, `HOME`, `NODE_ENV`, `PATH:`).
 */
export function isLikelyEnvVarText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("{") && /^\{[A-Za-z_][A-Za-z0-9_]*\}?$/.test(trimmed)) return true;
  return ENV_VAR_ONLY_RE.test(trimmed);
}

// --- Block-level math matching (for MarkdownMessage `parseBlocks`) ----------

function matchFenceLine(line: string): { char: "`" | "~"; len: number; restEmpty: boolean } | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i++;
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return null;
  let j = i;
  while (j < line.length && line[j] === ch) j++;
  const len = j - i;
  if (len < 3) return null;
  const rest = line.slice(j).trim();
  if (ch === "`" && rest.includes("`")) return null;
  return { char: ch, len, restEmpty: rest === "" };
}

/**
 * Fast predicate for `MarkdownMessage.tsx` `isBlockStart(lines, idx)` so
 * paragraphs terminate cleanly before a `$$...$$` or `\[...\]` block equation.
 */
export function isBlockMathStart(lines: readonly string[], index: number): boolean {
  return matchBlockMath(lines, index) !== null;
}

/**
 * Attempts to parse a display math block (`$$...$$` or `\[...\]`) starting at
 * `lines[startIndex]`. Returns `null` if the line does not start a valid,
 * closed, non-empty block math expression.
 */
export function matchBlockMath(
  lines: readonly string[],
  startIndex: number,
): BlockMathMatch | null {
  if (startIndex < 0 || startIndex >= lines.length) return null;
  const firstLine = lines[startIndex];
  const leadingSpaces = firstLine.match(/^ {0,3}/)?.[0].length ?? 0;
  const trimmed = firstLine.slice(leadingSpaces).trimEnd();

  // 1. `$$ ... $$` block math
  if (trimmed.startsWith("$$")) {
    const afterOpen = trimmed.slice(2);
    // Single-line `$$ tex $$` (must occupy the whole line, no trailing prose)
    const closeInFirst = findUnescapedToken(afterOpen, "$$", 0);
    if (closeInFirst >= 0) {
      const trailing = afterOpen.slice(closeInFirst + 2).trim();
      if (trailing !== "") return null;
      const tex = afterOpen.slice(0, closeInFirst).trim();
      if (!tex) return null;
      return {
        tex,
        raw: firstLine,
        delimiter: "$$",
        nextIndex: startIndex + 1,
      };
    }

    // Multi-line `$$ ... \n ... $$`
    const bodyLines: string[] = [];
    if (afterOpen.trim().length > 0) {
      bodyLines.push(afterOpen.trim());
    }
    for (let i = startIndex + 1; i < lines.length; i++) {
      const cur = lines[i];
      const curTrimEnd = cur.trimEnd();
      const closeIdx = findUnescapedToken(curTrimEnd, "$$", 0);
      if (closeIdx >= 0 && curTrimEnd.slice(closeIdx + 2).trim() === "") {
        const beforeClose = curTrimEnd.slice(0, closeIdx).trim();
        if (beforeClose.length > 0) bodyLines.push(beforeClose);
        const tex = bodyLines.join("\n").trim();
        if (!tex) return null;
        return {
          tex,
          raw: lines.slice(startIndex, i + 1).join("\n"),
          delimiter: "$$",
          nextIndex: i + 1,
        };
      }
      bodyLines.push(cur);
    }
    return null;
  }

  // 2. `\[ ... \]` block math
  if (trimmed.startsWith("\\[")) {
    const afterOpen = trimmed.slice(2);
    const closeInFirst = findUnescapedToken(afterOpen, "\\]", 0);
    if (closeInFirst >= 0) {
      const trailing = afterOpen.slice(closeInFirst + 2).trim();
      if (trailing !== "") return null;
      const tex = afterOpen.slice(0, closeInFirst).trim();
      if (!tex) return null;
      return {
        tex,
        raw: firstLine,
        delimiter: "\\[",
        nextIndex: startIndex + 1,
      };
    }

    const bodyLines: string[] = [];
    if (afterOpen.trim().length > 0) {
      bodyLines.push(afterOpen.trim());
    }
    for (let i = startIndex + 1; i < lines.length; i++) {
      const cur = lines[i];
      const curTrimEnd = cur.trimEnd();
      const closeIdx = findUnescapedToken(curTrimEnd, "\\]", 0);
      if (closeIdx >= 0 && curTrimEnd.slice(closeIdx + 2).trim() === "") {
        const beforeClose = curTrimEnd.slice(0, closeIdx).trim();
        if (beforeClose.length > 0) bodyLines.push(beforeClose);
        const tex = bodyLines.join("\n").trim();
        if (!tex) return null;
        return {
          tex,
          raw: lines.slice(startIndex, i + 1).join("\n"),
          delimiter: "\\[",
          nextIndex: i + 1,
        };
      }
      bodyLines.push(cur);
    }
    return null;
  }

  return null;
}

/**
 * Splits a full Markdown document into plain text segments and display math
 * blocks (`$$...$$`, `\[...\]`), while strictly preserving fenced code blocks
 * (`` ``` `` / `~~~`) untouched.
 */
export function splitBlockMath(markdown: string): BlockMathSegment[] {
  if (!markdown) return [];
  const normalized = markdown.includes("\r") ? markdown.replace(/\r\n?/g, "\n") : markdown;
  const lines = normalized.split("\n");
  const segments: BlockMathSegment[] = [];
  let textLines: string[] = [];

  const flushText = () => {
    if (textLines.length === 0) return;
    const content = textLines.join("\n");
    const prev = segments[segments.length - 1];
    if (prev && prev.type === "text") {
      prev.content += "\n" + content;
    } else {
      segments.push({ type: "text", content });
    }
    textLines = [];
  };

  let i = 0;
  let inFence = false;
  let fenceChar: "`" | "~" | "" = "";
  let fenceLen = 0;

  while (i < lines.length) {
    const line = lines[i];
    const fence = matchFenceLine(line);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceChar = fence.char;
        fenceLen = fence.len;
      } else if (fence.char === fenceChar && fence.len >= fenceLen && fence.restEmpty) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      textLines.push(line);
      i++;
      continue;
    }

    if (!inFence) {
      const matched = matchBlockMath(lines, i);
      if (matched) {
        flushText();
        segments.push({
          type: "math",
          tex: matched.tex,
          raw: matched.raw,
          delimiter: matched.delimiter,
        });
        i = matched.nextIndex;
        continue;
      }
    }

    textLines.push(line);
    i++;
  }

  flushText();
  return segments;
}

// --- Inline math matching (for MarkdownMessage `parseInline`) ---------------

/**
 * Attempts to parse an inline math expression starting at `input[start]`:
 * - `\(...\)` (inline math)
 * - `$$...$$` (inline display math within a single line)
 * - `$...$` (inline math with strict currency & env-var exclusions)
 */
export function matchInlineMath(input: string, start: number): InlineMathMatch | null {
  if (start < 0 || start >= input.length) return null;
  const ch = input[start];

  // 1. `\(...\)`
  if (ch === "\\" && input[start + 1] === "(" && !isEscaped(input, start)) {
    const closeIdx = findInlineParenMathClose(input, start + 2);
    if (closeIdx < 0) return null;
    const tex = input.slice(start + 2, closeIdx).trim();
    if (!tex) return null;
    const nextIndex = closeIdx + 2;
    return {
      tex,
      raw: input.slice(start, nextIndex),
      display: false,
      delimiter: "\\(",
      nextIndex,
    };
  }

  // 2. `$$...$$` on a single line (e.g. embedded in a paragraph)
  if (ch === "$" && input[start + 1] === "$" && !isEscaped(input, start)) {
    // Reject `$$$` runs.
    if (input[start + 2] === "$") return null;
    const closeIdx = findInlineDoubleDollarClose(input, start + 2);
    if (closeIdx < 0) return null;
    const tex = input.slice(start + 2, closeIdx).trim();
    if (!tex) return null;
    const nextIndex = closeIdx + 2;
    return {
      tex,
      raw: input.slice(start, nextIndex),
      display: true,
      delimiter: "$$",
      nextIndex,
    };
  }

  // 3. `$...$` inline math
  if (ch === "$" && input[start + 1] !== "$" && !isEscaped(input, start)) {
    const prev = start > 0 ? input[start - 1] : undefined;
    const next = input[start + 1];
    // Opening `$` cannot be preceded by `$` or ASCII alnum, nor followed by whitespace/newline.
    if (prev === "$" || isAsciiAlnum(prev)) return null;
    if (!next || next === "\n" || isWhitespace(next)) return null;

    const closeIdx = findInlineSingleDollarClose(input, start + 1);
    if (closeIdx < 0) return null;

    const inner = input.slice(start + 1, closeIdx);
    const trimmed = inner.trim();
    if (!trimmed) return null;

    // Closing `$` must not be preceded by whitespace.
    if (isWhitespace(input[closeIdx - 1])) return null;

    // Closing `$` must not be followed immediately by a digit (`$50-$80`, `$50/$80`).
    const afterClose = input[closeIdx + 1];
    if (isAsciiDigit(afterClose)) return null;

    // Reject currency expressions & ranges (`$50，公式$x$`, `$100 USD$`, `$50-$80`).
    if (isLikelyCurrencyText(inner)) return null;

    // Reject shell environment variable pairs (`$PATH:$HOME`, `$HOME/$USER`, `$PATH`).
    if (isLikelyEnvVarText(inner)) return null;
    if (
      isAsciiAlpha(afterClose) &&
      !ENGLISH_ORDINAL_SUFFIX_RE.test(input.slice(closeIdx + 1))
    ) {
      // e.g. `$foo/$bar` or `$50,cost$60` where the second `$` opens another token.
      return null;
    }

    const nextIndex = closeIdx + 1;
    return {
      tex: trimmed,
      raw: input.slice(start, nextIndex),
      display: false,
      delimiter: "$",
      nextIndex,
    };
  }

  return null;
}

/**
 * Splits a single paragraph / inline string into `text` and `math` segments,
 * strictly skipping inline code spans (`` `...` ``) and escaped delimiters
 * (`\$`, `\\(`).
 */
export function splitInlineMath(input: string): InlineMathSegment[] {
  if (!input) return [];
  const segments: InlineMathSegment[] = [];

  const pushText = (value: string) => {
    if (!value) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.type === "text") {
      prev.value += value;
    } else {
      segments.push({ type: "text", value });
    }
  };

  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];

    // Skip inline code spans (`...`, ``...``, ...) verbatim.
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < len && input[i + ticks] === "`") ticks++;
      const delim = "`".repeat(ticks);
      const closeIdx = input.indexOf(delim, i + ticks);
      if (closeIdx >= 0) {
        const end = closeIdx + ticks;
        pushText(input.slice(i, end));
        i = end;
        continue;
      }
      pushText(delim);
      i += ticks;
      continue;
    }

    // Preserve escaped `\$` / `\\` / `\(` when escaped by preceding backslash.
    if (ch === "\\" && i + 1 < len) {
      const next = input[i + 1];
      if (next === "(") {
        const matched = matchInlineMath(input, i);
        if (matched) {
          segments.push({
            type: "math",
            tex: matched.tex,
            raw: matched.raw,
            display: matched.display,
            delimiter: matched.delimiter,
          });
          i = matched.nextIndex;
          continue;
        }
      }
      // Keep backslash + next character together so `\$` or `\\(` never triggers math.
      pushText(input.slice(i, i + 2));
      i += 2;
      continue;
    }

    if (ch === "$") {
      const matched = matchInlineMath(input, i);
      if (matched) {
        segments.push({
          type: "math",
          tex: matched.tex,
          raw: matched.raw,
          display: matched.display,
          delimiter: matched.delimiter,
        });
        i = matched.nextIndex;
        continue;
      }
    }

    pushText(ch);
    i++;
  }

  return segments;
}

/**
 * Normalizes standalone `$$...$$`, `\[...\]`, and `\(...\)` math blocks/spans
 * into canonical forms while leaving fenced code blocks and inline code intact.
 */
export function normalizeMathDelimiters(markdown: string): string {
  if (!markdown.includes("$$") && !markdown.includes("\\[") && !markdown.includes("\\(")) {
    return markdown;
  }
  const normalized = markdown.includes("\r") ? markdown.replace(/\r\n?/g, "\n") : markdown;
  const parts = normalized.split(/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part
        .replace(
          /^([ \t]*)\$\$([^\n$]+?)\$\$[ \t]*$/gm,
          (_m, indent: string, tex: string) =>
            tex.trim() ? `${indent}$$\n${indent}${tex.trim()}\n${indent}$$` : _m,
        )
        .replace(/\\\[([\s\S]+?)\\\]/g, (_m, tex: string) =>
          tex.trim() ? `\n$$\n${tex.trim()}\n$$\n` : _m,
        )
        .replace(/\\\(([^\n]+?)\\\)/g, (_m, tex: string) =>
          tex.trim() ? `$${tex.trim()}$` : _m,
        );
    })
    .join("");
}

// --- Internal scanners ------------------------------------------------------

function findUnescapedToken(line: string, token: string, from: number): number {
  let idx = from;
  while (idx < line.length) {
    const found = line.indexOf(token, idx);
    if (found < 0) return -1;
    if (!isEscaped(line, found)) return found;
    idx = found + token.length;
  }
  return -1;
}

function findInlineParenMathClose(input: string, start: number): number {
  for (let i = start; i < input.length; i++) {
    const ch = input[i];
    if (ch === "\n") return -1;
    if (ch === "\\" && i + 1 < input.length) {
      if (input[i + 1] === ")" && !isEscaped(input, i)) {
        return i;
      }
      i++;
    }
  }
  return -1;
}

function findInlineDoubleDollarClose(input: string, start: number): number {
  for (let i = start; i < input.length - 1; i++) {
    const ch = input[i];
    if (ch === "\n") return -1;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "$" && input[i + 1] === "$") {
      return i;
    }
  }
  return -1;
}

function findInlineSingleDollarClose(input: string, start: number): number {
  for (let i = start; i < input.length; i++) {
    const ch = input[i];
    if (ch === "\n") return -1;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "`") {
      // Do not close across an inline code span boundary inside non-math text.
      return -1;
    }
    if (ch === "$") {
      if (input[i + 1] === "$") return -1;
      return i;
    }
  }
  return -1;
}
