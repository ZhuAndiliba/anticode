/**
 * Streaming Markdown stabilizer for AntiCode.
 *
 * Completes or hides unfinished Markdown / LaTeX delimiters at the tail of an
 * in-progress streaming assistant message so raw syntax tokens (`**`, `~~`,
 * `` ` ``, `[label](url`, `![alt](url`, `$$`, `\[`, `\(`, partial GFM table
 * separators, dangling block prefixes) never flicker on screen while tokens
 * are still arriving.
 *
 * Only invoked when `streaming === true`; finished messages are parsed verbatim.
 */

export const STREAMING_LINK_HREF = "#anticode-streaming-link";

export function isStreamingLinkHref(href: string): boolean {
  return href.trim() === STREAMING_LINK_HREF;
}

export interface OpenFenceInfo {
  inFence: boolean;
  char: "`" | "~" | "";
  len: number;
  lang: string;
  /** Character offset of the opening fence line start (or -1 if not in fence). */
  openLineStart: number;
  /** Character offset immediately after the last closed fence (or 0 if none). */
  afterLastClose: number;
}

export interface StreamingMarkdownOptions {
  /**
   * Optional LaTeX validator (e.g. wrapping KaTeX `renderToString` once lazily
   * loaded) used to step back if an exotic mid-token TeX construct still fails
   * to parse. Pure structural stabilization works with zero external deps when
   * omitted.
   */
  validateTex?: (tex: string, displayMode: boolean) => boolean;
}

const WHITESPACE_RE = /\s/;

// Common zero-argument LaTeX symbols/operators that are valid at EOF without
// needing trailing arguments, so we preserve them instead of stripping them as
// incomplete commands.
const SAFE_ZERO_ARG_TEX_CMDS = new Set([
  "alpha", "beta", "gamma", "delta", "epsilon", "varepsilon", "zeta", "eta",
  "theta", "vartheta", "iota", "kappa", "lambda", "mu", "nu", "xi", "pi",
  "varpi", "rho", "varrho", "sigma", "varsigma", "tau", "upsilon", "phi",
  "varphi", "chi", "psi", "omega",
  "Gamma", "Delta", "Theta", "Lambda", "Xi", "Pi", "Sigma", "Upsilon", "Phi",
  "Psi", "Omega",
  "infty", "pm", "mp", "times", "div", "cdot", "cdots", "ldots", "dots",
  "vdots", "ddots", "le", "leq", "ge", "geq", "ne", "neq", "approx", "equiv",
  "sim", "simeq", "cong", "propto", "to", "rightarrow", "leftarrow",
  "leftrightarrow", "Rightarrow", "Leftarrow", "Leftrightarrow", "iff",
  "mapsto", "in", "notin", "ni", "subset", "subseteq", "supset", "supseteq",
  "cup", "cap", "setminus", "emptyset", "varnothing", "forall", "exists",
  "nexists", "neg", "lnot", "land", "lor", "nabla", "partial", "sum", "prod",
  "coprod", "int", "iint", "iiint", "oint", "sin", "cos", "tan", "cot", "sec",
  "csc", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "log", "ln",
  "exp", "max", "min", "lim", "limsup", "liminf", "sup", "inf", "det", "deg",
  "gcd", "arg", "dim", "ker", "Pr", "quad", "qquad", "dots", "ell", "hbar",
  "Re", "Im", "aleph", "wp", "perp", "parallel", "angle", "triangle", "star",
  "ast", "circ", "bullet", "oplus", "otimes", "dagger", "ddagger",
]);

/**
 * Normalizes an in-progress streaming Markdown prefix so the Markdown parser
 * renders clean output without leaking unfinished syntax tokens.
 */
export function completeStreamingMarkdown(
  raw: string,
  options?: StreamingMarkdownOptions,
): string {
  if (!raw) return raw;

  const text = raw.includes("\r") ? raw.replace(/\r\n?/g, "\n") : raw;

  // 1. Scan fenced code blocks across the entire document.
  const fence = scanFenceState(text);
  if (fence.inFence) {
    // Never auto-close an open code fence (so MermaidBlock / code blocks know
    // the fence is still streaming). Only hide a partial closing fence line at EOF.
    return stripPartialClosingFence(text, fence.char, fence.len);
  }

  // Only inspect and repair the tail after the last closed fenced code block.
  const prefix = text.slice(0, fence.afterLastClose);
  let tail = text.slice(fence.afterLastClose);
  if (!tail) return text;

  // 2. Complete an in-progress GFM table delimiter row (or drop a lone trailing `|`).
  //    Run before dangling block stripping so `| a | b |\n---` isn't stripped as `---`.
  tail = completeStreamingTable(tail);

  // 3. Strip bare dangling block openers on the very last line (###, >, ---, ``, ...).
  tail = stripDanglingBlockTail(tail);
  if (!tail) return prefix;

  // 4. Stabilize unclosed display math (`$$`, `\[`) across the tail.
  const blockMath = completeBlockMath(tail, options?.validateTex);
  if (blockMath.handled) {
    return prefix + blockMath.text;
  }
  tail = blockMath.text;

  // 5. Operate on the trailing paragraph (after the last blank line) for
  //    inline images, links, inline math, inline code, and emphasis.
  const paraIdx = findLastParagraphStart(tail);
  const beforePara = tail.slice(0, paraIdx);
  let para = tail.slice(paraIdx);
  if (!para) return prefix + beforePara;

  // 5a0. Hide an unclosed `<plugin-card` tag at the streaming tail (outside code/math).
  para = hideIncompletePluginCardTail(para);
  if (!para) return prefix + beforePara.trimEnd();

  // 5a. Hide incomplete image `![...` or stabilize incomplete link `[label](url`.
  para = stabilizeLinksAndImages(para);

  // 5b. Close unclosed inline math (`\(...` or non-currency `$...`) on the last line.
  para = completeInlineMath(para, options?.validateTex);

  // 5c. Balance unclosed inline code, strikethrough, and emphasis in LIFO order.
  para = completeInlineDelimiters(para);

  return prefix + beforePara + para;
}

// --- 1. Fenced code block scanner -------------------------------------------

interface FenceLineMatch {
  char: "`" | "~";
  len: number;
  lang: string;
  restEmpty: boolean;
}

function matchFenceLine(line: string): FenceLineMatch | null {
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
  const lang = rest ? rest.split(/\s+/)[0].toLowerCase() : "";
  return { char: ch, len, lang, restEmpty: rest === "" };
}

export function scanFenceState(text: string): OpenFenceInfo {
  const normalized = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
  let inFence = false;
  let fenceChar: "`" | "~" | "" = "";
  let fenceLen = 0;
  let fenceLang = "";
  let openLineStart = -1;
  let afterLastClose = 0;
  let pos = 0;

  while (pos < normalized.length) {
    let nl = normalized.indexOf("\n", pos);
    const hasNl = nl >= 0;
    if (!hasNl) nl = normalized.length;
    const line = normalized.slice(pos, nl);
    const m = matchFenceLine(line);
    if (m) {
      if (!inFence) {
        inFence = true;
        fenceChar = m.char;
        fenceLen = m.len;
        fenceLang = m.lang;
        openLineStart = pos;
      } else if (m.char === fenceChar && m.len >= fenceLen && m.restEmpty) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        fenceLang = "";
        openLineStart = -1;
        afterLastClose = hasNl ? nl + 1 : normalized.length;
      }
    }
    if (!hasNl) break;
    pos = nl + 1;
  }

  return {
    inFence,
    char: fenceChar,
    len: fenceLen,
    lang: fenceLang,
    openLineStart,
    afterLastClose,
  };
}

export function hasOpenCodeFence(text: string): boolean {
  return scanFenceState(text).inFence;
}

/**
 * Checks whether the fenced code block spanning `[start, end)` in `source` is
 * still open (extends to EOF without a matching closing fence line).
 */
export function isFenceOpenAt(source: string, start: number, end: number): boolean {
  if (start < 0 || end <= start || start >= source.length) return false;
  const normalized = source.includes("\r") ? source.replace(/\r\n?/g, "\n") : source;
  if (end < normalized.trimEnd().length) return false;
  const slice = normalized.slice(start, end);
  const firstNl = slice.indexOf("\n");
  const openLine = firstNl >= 0 ? slice.slice(0, firstNl) : slice;
  const open = matchFenceLine(openLine);
  if (!open) return false;
  if (firstNl < 0) return true;
  const lines = slice.trimEnd().split("\n");
  if (lines.length < 2) return true;
  const last = matchFenceLine(lines[lines.length - 1]);
  if (!last) return true;
  return !(last.char === open.char && last.len >= open.len && last.restEmpty);
}

function stripPartialClosingFence(text: string, fenceChar: string, fenceLen: number): string {
  const lastNl = text.lastIndexOf("\n");
  if (lastNl < 0) return text;
  const lastLine = text.slice(lastNl + 1);
  const trimmed = lastLine.replace(/^ {0,3}/, "").replace(/[ \t]+$/, "");
  if (
    trimmed.length > 0 &&
    trimmed.length < fenceLen &&
    isAllChar(trimmed, fenceChar)
  ) {
    return text.slice(0, lastNl + 1);
  }
  return text;
}

function isAllChar(s: string, ch: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== ch) return false;
  }
  return s.length > 0;
}

// --- 2. GFM table streaming stabilization -----------------------------------

function countTableColumns(line: string): number {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return 0;
  let inner = trimmed;
  if (inner.startsWith("|")) inner = inner.slice(1);
  if (inner.endsWith("|") && !inner.endsWith("\\|")) inner = inner.slice(0, -1);
  if (!inner.trim()) return 0;
  let cols = 1;
  let inCode = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      i++;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      continue;
    }
    if (ch === "|" && !inCode) cols++;
  }
  return cols;
}

function isCompleteDelimiterRow(line: string, expectedCols: number): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-") || !trimmed.includes("|")) return false;
  let inner = trimmed;
  if (inner.startsWith("|")) inner = inner.slice(1);
  if (inner.endsWith("|")) inner = inner.slice(0, -1);
  const cells = inner.split("|");
  if (cells.length !== expectedCols) return false;
  // Matches MarkdownMessage.tsx `isTableSeparatorLine` which requires `-{2,}`.
  return cells.every((c) => /^[ \t]*:?-{2,}:?[ \t]*$/.test(c));
}

function isPartialDelimiterRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
  return /^\|?(?:[ \t]*:?-{0,}:?[ \t]*\|)*[ \t]*:?-{0,}:?[ \t]*$/.test(trimmed);
}

function completeStreamingTable(text: string): string {
  const lines = text.split("\n");
  if (lines.length < 2) return text;
  const last = lines[lines.length - 1];
  const prev = lines[lines.length - 2];

  // Case A: bare `|` at the start of a new table row right after an active table.
  if (lines.length >= 3 && /^[ \t]*\|[ \t]*$/.test(last) && prev.includes("|")) {
    const headerCols = countTableColumns(lines[lines.length - 3]);
    if (
      headerCols >= 1 &&
      (isCompleteDelimiterRow(prev, headerCols) || prev.trim().startsWith("|"))
    ) {
      lines.pop();
      return lines.join("\n");
    }
  }

  // Case B: header row followed by an in-progress delimiter row (`|`, `|-`, `| --- | --`).
  const headerCols = countTableColumns(prev);
  const prevLooksLikeHeader =
    headerCols >= 1 && (prev.trim().startsWith("|") || (headerCols >= 2 && last.trim().includes("|")));
  if (
    prevLooksLikeHeader &&
    isPartialDelimiterRow(last) &&
    !isCompleteDelimiterRow(last, headerCols)
  ) {
    let inner = last.trim();
    if (inner.startsWith("|")) inner = inner.slice(1);
    if (inner.endsWith("|")) inner = inner.slice(0, -1);
    const rawCells = inner ? inner.split("|") : [];
    const cells: string[] = [];
    for (let i = 0; i < headerCols; i++) {
      const cell = rawCells[i]?.trim() ?? "";
      if (/^:?-{2,}:?$/.test(cell)) {
        cells.push(cell);
      } else if (cell.startsWith(":") && cell.endsWith(":") && cell.length >= 2) {
        cells.push(":---:");
      } else if (cell.startsWith(":")) {
        cells.push(":---");
      } else if (cell.endsWith(":")) {
        cells.push("---:");
      } else {
        cells.push("---");
      }
    }
    lines[lines.length - 1] = `| ${cells.join(" | ")} |`;
    return lines.join("\n");
  }

  return text;
}

// --- 3. Dangling block-start prefixes on the last line ----------------------

// Matches bare block-start prefixes at EOF with no trailing content yet:
// `#`..`######`, `` ` ``..`` `` ``, `~`..`~~`, `-`..`---`, `*`..`***`, `_`..`___`, `>` / `> >`.
// Once a newline arrives after `---`, `lastLine` becomes `""` so completed `<hr>` lines stay intact.
const DANGLING_BLOCK_RE =
  /^[ \t]{0,3}(?:#{1,6}|`{1,2}|~{1,2}|-{1,3}|\*{1,3}|_{1,3}|>(?:[ \t]*>)*)[ \t]*$/;

function stripDanglingBlockTail(text: string): string {
  const lastNl = text.lastIndexOf("\n");
  const lastLine = lastNl >= 0 ? text.slice(lastNl + 1) : text;
  if (!DANGLING_BLOCK_RE.test(lastLine)) return text;
  return lastNl >= 0 ? text.slice(0, lastNl) : "";
}

// --- 4. Block & inline math stabilization -----------------------------------

export function stabilizePartialTex(
  tex: string,
  displayMode = false,
  validateTex?: (candidate: string, display: boolean) => boolean,
): string {
  const candidate = repairTexOnce(tex);
  if (!validateTex) return candidate;
  if (candidate && validateTex(candidate, displayMode)) {
    return candidate;
  }
  let cut = tex;
  for (let attempt = 0; attempt < 8 && cut.length > 0; attempt++) {
    const nextCut = trimLastIncompleteTexChunk(cut);
    if (nextCut.length >= cut.length) break;
    cut = nextCut;
    if (!cut.trim()) return "";
    const repaired = repairTexOnce(cut);
    if (repaired && validateTex(repaired, displayMode)) {
      return repaired;
    }
  }
  return "";
}

function trimLastIncompleteTexChunk(tex: string): string {
  const s = tex.trimEnd();
  if (!s) return "";
  for (let i = s.length - 1; i >= 0; i--) {
    const ch = s[i];
    if (
      ch === "\\" ||
      ch === "{" ||
      ch === "[" ||
      ch === " " ||
      ch === "\n" ||
      ch === "&" ||
      ch === "^" ||
      ch === "_"
    ) {
      return s.slice(0, i);
    }
  }
  return "";
}

function repairTexOnce(tex: string): string {
  let s = tex;

  // Iteratively strip trailing incomplete commands/scripts so partial TeX never
  // triggers KaTeX errors mid-token.
  for (let pass = 0; pass < 6; pass++) {
    const prev = s;
    // Strip incomplete `\begin{env` or `\end{env` without closing `}`
    s = s.replace(/\\(?:begin|end)\{[a-zA-Z*]*[ \t]*$/, "");
    // Strip incomplete optional bracket argument like `\sqrt[3`
    s = s.replace(/\\[a-zA-Z]+\[[^\]\n]*$/, "");
    // Strip trailing `\left` / `\right` missing its delimiter or with lone `\`
    s = s.replace(/\\(?:left|right)[ \t]*\\?[ \t]*$/, "");
    // Strip trailing incomplete control sequence `\foo` unless it is a known
    // zero-argument TeX symbol/operator (like `\pi`, `\infty`, `\approx`).
    const cmdMatch = s.match(/(^|[^\\])(\\\\)*\\([a-zA-Z]*)[ \t]*$/);
    if (cmdMatch) {
      const cmdName = cmdMatch[3];
      if (!cmdName || !SAFE_ZERO_ARG_TEX_CMDS.has(cmdName)) {
        const trailingStart = s.length - (cmdMatch[0].length - cmdMatch[1].length - (cmdMatch[2]?.length ?? 0));
        s = s.slice(0, trailingStart);
      }
    }
    // Strip dangling script/alignment operators (`^`, `_`, `&`).
    s = s.replace(/[\^_&][ \t]*$/, "");
    if (s === prev) break;
  }

  // Balance unclosed `{` groups first so nested `\sqrt{\frac{` becomes `\sqrt{\frac{}}`.
  let braceDepth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") {
      i++;
      continue;
    }
    if (s[i] === "{") braceDepth++;
    else if (s[i] === "}" && braceDepth > 0) braceDepth--;
  }
  if (braceDepth > 0) s += "}".repeat(braceDepth);

  // Pad 2-argument commands (`\frac{num}`, `\binom{n}`, `\overset{a}`, `\underset{a}`)
  // missing their second `{...}` group.
  s = padIncompleteTwoArgCmds(s);

  // Auto-close unclosed `\begin{env}` environments (matrices, cases, aligned, ...).
  s = closeOpenTexEnvironments(s);

  // Balance unmatched `\left` delimiters with invisible `\right.`.
  const leftCount = (s.match(/\\left(?![a-zA-Z])/g) ?? []).length;
  const rightCount = (s.match(/\\right(?![a-zA-Z])/g) ?? []).length;
  if (leftCount > rightCount) {
    s += " \\right.".repeat(leftCount - rightCount);
  }

  // Drop any dangling script operator left exposed at EOF.
  s = s.replace(/[\^_][ \t]*$/, "");
  return s.trim();
}

function padIncompleteTwoArgCmds(tex: string): string {
  const cmdRe = /\\(?:d|t)?(?:frac|binom)|\\(?:overset|underset|stackrel)(?![a-zA-Z])/g;
  let out = tex;
  for (let pass = 0; pass < 4; pass++) {
    cmdRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    const inserts: number[] = [];
    while ((m = cmdRe.exec(out)) !== null) {
      let i = m.index + m[0].length;
      while (i < out.length && (out[i] === " " || out[i] === "\t")) i++;
      const arg1End = readTexGroupEnd(out, i);
      if (arg1End < 0) continue;
      let j = arg1End;
      while (j < out.length && (out[j] === " " || out[j] === "\t")) j++;
      if (j >= out.length || out[j] === "}") {
        inserts.push(j);
      }
    }
    if (inserts.length === 0) break;
    for (let k = inserts.length - 1; k >= 0; k--) {
      const at = inserts[k];
      out = out.slice(0, at) + "{\\phantom{0}}" + out.slice(at);
    }
  }
  return out;
}

function closeOpenTexEnvironments(tex: string): string {
  const envRe = /\\(begin|end)\{([a-zA-Z*]+)\}/g;
  const open: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = envRe.exec(tex)) !== null) {
    if (m[1] === "begin") {
      open.push(m[2]);
    } else if (open.length > 0 && open[open.length - 1] === m[2]) {
      open.pop();
    }
  }
  if (open.length === 0) return tex;
  let out = tex.replace(/\\\\[ \t]*$/, "");
  for (let i = open.length - 1; i >= 0; i--) {
    out += `\n\\end{${open[i]}}`;
  }
  return out;
}

function readTexGroupEnd(s: string, start: number): number {
  if (start >= s.length) return -1;
  if (s[start] !== "{") return start + 1;
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === "\\") {
      i++;
      continue;
    }
    if (s[i] === "{") depth++;
    else if (s[i] === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function completeBlockMath(
  text: string,
  validateTex?: (tex: string, displayMode: boolean) => boolean,
): { handled: boolean; text: string } {
  let inCode = 0;
  let dollarOpenAt = -1;
  let bracketOpenAt = -1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "`") {
      let run = 0;
      while (i < text.length && text[i] === "`") {
        run++;
        i++;
      }
      i--;
      if (inCode === 0) inCode = run;
      else if (inCode === run) inCode = 0;
      continue;
    }
    if (inCode > 0) continue;

    if (ch === "\\" && i + 1 < text.length) {
      const next = text[i + 1];
      if (dollarOpenAt < 0) {
        if (next === "[" && bracketOpenAt < 0) {
          bracketOpenAt = i;
          i++;
          continue;
        }
        if (next === "]" && bracketOpenAt >= 0) {
          bracketOpenAt = -1;
          i++;
          continue;
        }
      }
      i++;
      continue;
    }

    if (ch === "$" && text[i + 1] === "$" && bracketOpenAt < 0) {
      if (dollarOpenAt < 0) dollarOpenAt = i;
      else dollarOpenAt = -1;
      i++;
    }
  }

  if (dollarOpenAt >= 0) {
    const before = text.slice(0, dollarOpenAt);
    // Strip a partial closing `$` at EOF (first char of closing `$$`).
    const rawInner = text.slice(dollarOpenAt + 2);
    const inner = endsWithUnescapedChar(rawInner, "$") ? rawInner.slice(0, -1) : rawInner;
    const stabilized = stabilizePartialTex(inner, true, validateTex);
    if (!stabilized) {
      return { handled: true, text: before.trimEnd() };
    }
    const prefixNl = before.length > 0 && !before.endsWith("\n") ? "\n" : "";
    return { handled: true, text: `${before}${prefixNl}$$\n${stabilized}\n$$` };
  }

  if (bracketOpenAt >= 0) {
    const before = text.slice(0, bracketOpenAt);
    const rawInner = text.slice(bracketOpenAt + 2);
    const inner = endsWithUnescapedChar(rawInner, "\\") ? rawInner.slice(0, -1) : rawInner;
    const stabilized = stabilizePartialTex(inner, true, validateTex);
    if (!stabilized) {
      return { handled: true, text: before.trimEnd() };
    }
    return { handled: true, text: `${before}\\[${stabilized}\\]` };
  }

  return { handled: false, text };
}

function endsWithUnescapedChar(s: string, ch: string): boolean {
  if (!s.endsWith(ch)) return false;
  let backslashes = 0;
  for (let i = s.length - 2; i >= 0 && s[i] === "\\"; i--) {
    backslashes++;
  }
  return backslashes % 2 === 0;
}

const CURRENCY_ONLY_RE =
  /^\d[\d,.\s]*(?:[kKmMbBtT万亿%元]?|USD|CNY|RMB|EUR|GBP|JPY)?$/;
// Currency amount followed by prose (CJK or ASCII words), CJK punctuation, or a currency range into `$`
const CURRENCY_PROSE_OR_RANGE_RE =
  /^\d[\d,.]*(?:[kKmMbBtT万亿%元]|USD|CNY|RMB|EUR|GBP|JPY)?(?:\s*(?:[，。、；：;!?\u4e00-\u9fff]|[-–—~～/]\s*\$)|(?:\s+(?![\\+\-*/=<>^_(\[{])[\p{L}$]))/u;
const ENV_VAR_ONLY_RE =
  /^(?:[A-Z_][A-Z0-9_]{1,}|\{[A-Za-z_][A-Za-z0-9_]*\}?)(?:$|[\s:/\\.,;!?，。、；：)\]}>"'])/;

function isLikelyNonMathDollarTail(inner: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return true;
  if (CURRENCY_ONLY_RE.test(trimmed)) return true;
  if (CURRENCY_PROSE_OR_RANGE_RE.test(inner)) return true;
  if (ENV_VAR_ONLY_RE.test(inner) && !/[\\^=+\-*/<>]/.test(inner)) return true;
  return false;
}

function completeInlineMath(
  para: string,
  validateTex?: (tex: string, displayMode: boolean) => boolean,
): string {
  const lastNl = para.lastIndexOf("\n");
  const before = lastNl >= 0 ? para.slice(0, lastNl + 1) : "";
  const line = lastNl >= 0 ? para.slice(lastNl + 1) : para;

  let inCode = 0;
  let parenOpenAt = -1;
  let singleDollarOpenAt = -1;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "`") {
      let run = 0;
      while (i < line.length && line[i] === "`") {
        run++;
        i++;
      }
      i--;
      if (inCode === 0) inCode = run;
      else if (inCode === run) inCode = 0;
      continue;
    }
    if (inCode > 0) continue;

    if (ch === "\\" && i + 1 < line.length) {
      const next = line[i + 1];
      if (singleDollarOpenAt < 0) {
        if (next === "(" && parenOpenAt < 0) {
          parenOpenAt = i;
          i++;
          continue;
        }
        if (next === ")" && parenOpenAt >= 0) {
          parenOpenAt = -1;
          i++;
          continue;
        }
      }
      i++;
      continue;
    }

    if (ch === "$" && parenOpenAt < 0) {
      if (line[i + 1] === "$") {
        i++;
        continue;
      }
      if (singleDollarOpenAt < 0) {
        const prev = i > 0 ? line[i - 1] : undefined;
        const next = line[i + 1];
        // Inline math cannot open right after ASCII alnum or before whitespace.
        if (next && !WHITESPACE_RE.test(next) && !isAsciiWordChar(prev)) {
          // If this `$` clearly introduces a currency amount or env var before
          // another `$` or prose, do not treat it as an inline math opener.
          const rest = line.slice(i + 1);
          if (!isCurrencyOrEnvPrefixInLine(rest)) {
            singleDollarOpenAt = i;
          }
        }
      } else {
        // Close only if previous char is not whitespace (consistent with math.ts).
        const prev = i > 0 ? line[i - 1] : undefined;
        if (prev && !WHITESPACE_RE.test(prev)) {
          singleDollarOpenAt = -1;
        }
      }
    }
  }

  if (parenOpenAt >= 0) {
    const head = line.slice(0, parenOpenAt);
    const rawInner = line.slice(parenOpenAt + 2);
    const inner = endsWithUnescapedChar(rawInner, "\\") ? rawInner.slice(0, -1) : rawInner;
    const stabilized = stabilizePartialTex(inner, false, validateTex);
    if (!stabilized) return before + head.trimEnd();
    return `${before}${head}\\(${stabilized}\\)`;
  }

  if (singleDollarOpenAt >= 0) {
    const head = line.slice(0, singleDollarOpenAt);
    const inner = line.slice(singleDollarOpenAt + 1);
    if (isLikelyNonMathDollarTail(inner)) return para;
    const stabilized = stabilizePartialTex(inner, false, validateTex);
    if (!stabilized) return before + head.trimEnd();
    return `${before}${head}$${stabilized}$`;
  }

  return para;
}

function isCurrencyOrEnvPrefixInLine(restAfterDollar: string): boolean {
  if (CURRENCY_PROSE_OR_RANGE_RE.test(restAfterDollar)) return true;
  if (CURRENCY_ONLY_RE.test(restAfterDollar.trim())) return true;
  if (ENV_VAR_ONLY_RE.test(restAfterDollar) && !/[\\^=+\-*/<>]/.test(restAfterDollar.split(/\s/)[0] ?? "")) {
    return true;
  }
  return false;
}

// --- 5a0. Incomplete `<plugin-card` streaming tail suppressor ---------------

const PLUGIN_CARD_TAG_NAME = "plugin-card";
const PLUGIN_CARD_MIN_PREFIX_LEN = 6; // "plugin" inside `<plugin`

type PluginCardScanResult =
  | { kind: "complete"; end: number }
  | { kind: "incomplete" }
  | null;

function scanPluginCardAt(s: string, start: number): PluginCardScanResult {
  if (s[start] !== "<") return null;

  let nameEnd = start + 1;
  while (nameEnd < s.length && /[A-Za-z-]/.test(s[nameEnd])) {
    nameEnd++;
  }
  const tagName = s.slice(start + 1, nameEnd).toLowerCase();
  if (!tagName) return null;

  if (nameEnd === s.length) {
    if (
      tagName.length >= PLUGIN_CARD_MIN_PREFIX_LEN &&
      PLUGIN_CARD_TAG_NAME.startsWith(tagName)
    ) {
      return { kind: "incomplete" };
    }
    return null;
  }

  if (tagName !== PLUGIN_CARD_TAG_NAME) return null;

  const afterName = s[nameEnd];
  if (!WHITESPACE_RE.test(afterName) && afterName !== "/" && afterName !== ">") {
    return null;
  }

  // Scan opening tag until unquoted `>` or EOF.
  let j = nameEnd;
  let quote: "" | "'" | '"' = "";
  let selfClosing = false;
  let openEnd = -1;

  while (j < s.length) {
    const ch = s[j];
    if (quote) {
      if (ch === quote) quote = "";
      j++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      j++;
      continue;
    }
    if (ch === "<") {
      return null;
    }
    if (ch === ">") {
      selfClosing = j > nameEnd && s[j - 1] === "/";
      openEnd = j + 1;
      break;
    }
    j++;
  }

  if (openEnd < 0) {
    return { kind: "incomplete" };
  }
  if (selfClosing) {
    return { kind: "complete", end: openEnd };
  }

  // Scan for matching closing `</plugin-card>`.
  let k = openEnd;
  while (k < s.length) {
    if (s[k] === "<") {
      const rest = s.slice(k);
      const closeMatch = rest.match(/^<\/plugin-card[ \t]*>/i);
      if (closeMatch) {
        return { kind: "complete", end: k + closeMatch[0].length };
      }
      if (/^<plugin-card(?=[\s/>]|$)/i.test(rest)) {
        // Another `<plugin-card` starts before this one closed: abandon the earlier
        // malformed tag so the scanner can evaluate the later trailing tag.
        return null;
      }
    }
    k++;
  }

  return { kind: "incomplete" };
}

function hideIncompletePluginCardTail(para: string): string {
  if (!para.includes("<")) return para;

  let inCode = 0;
  let i = 0;

  while (i < para.length) {
    const ch = para[i];

    if (ch === "\\" && inCode === 0) {
      if (para[i + 1] === "(") {
        const end = findParenMathEnd(para, i + 2);
        if (end >= 0) {
          i = end + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }

    if (ch === "`") {
      let run = 0;
      while (i < para.length && para[i] === "`") {
        run++;
        i++;
      }
      if (inCode === 0) inCode = run;
      else if (inCode === run) inCode = 0;
      continue;
    }

    if (inCode > 0) {
      i++;
      continue;
    }

    if (ch === "$") {
      if (para[i + 1] === "$") {
        const end = para.indexOf("$$", i + 2);
        if (end >= 0) {
          i = end + 2;
          continue;
        }
        i += 2;
        continue;
      }
      const end = findInlineMathEnd(para, i + 1);
      if (end >= 0) {
        i = end + 1;
        continue;
      }
      i++;
      continue;
    }

    if (ch === "<") {
      const scan = scanPluginCardAt(para, i);
      if (scan) {
        if (scan.kind === "complete") {
          i = scan.end;
          continue;
        }
        return para.slice(0, i).trimEnd();
      }
    }

    i++;
  }

  return para;
}

// --- 5. Incomplete images and links -----------------------------------------

function findLastParagraphStart(text: string): number {
  const idx = text.lastIndexOf("\n\n");
  return idx >= 0 ? idx + 2 : 0;
}

function stabilizeLinksAndImages(para: string): string {
  let inCode = 0;
  let i = 0;

  while (i < para.length) {
    const ch = para[i];
    if (ch === "\\" && inCode === 0) {
      if (para[i + 1] === "(") {
        const end = findParenMathEnd(para, i + 2);
        if (end >= 0) {
          i = end + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (i < para.length && para[i] === "`") {
        run++;
        i++;
      }
      if (inCode === 0) inCode = run;
      else if (inCode === run) inCode = 0;
      continue;
    }
    if (inCode > 0) {
      i++;
      continue;
    }
    if (ch === "$") {
      if (para[i + 1] === "$") {
        const end = para.indexOf("$$", i + 2);
        if (end >= 0) {
          i = end + 2;
          continue;
        }
        i += 2;
        continue;
      }
      const end = findInlineMathEnd(para, i + 1);
      if (end >= 0) {
        i = end + 1;
        continue;
      }
      i++;
      continue;
    }

    // Image opener `![`
    if (ch === "!" && para[i + 1] === "[") {
      const closeBracket = findMatchingBracket(para, i + 1);
      if (closeBracket < 0) {
        return para.slice(0, i).trimEnd();
      }
      if (closeBracket + 1 >= para.length) {
        return para.slice(0, i).trimEnd();
      }
      if (para[closeBracket + 1] === "(") {
        const closeParen = findMatchingParen(para, closeBracket + 1);
        if (closeParen < 0) {
          return para.slice(0, i).trimEnd();
        }
        i = closeParen + 1;
        continue;
      }
      i = closeBracket + 1;
      continue;
    }

    // Link opener `[`
    if (ch === "[") {
      const closeBracket = findMatchingBracket(para, i);
      if (closeBracket < 0) {
        i++;
        continue;
      }
      if (para[closeBracket + 1] === "(") {
        const closeParen = findMatchingParen(para, closeBracket + 1);
        if (closeParen < 0) {
          const head = para.slice(0, closeBracket + 2);
          return `${head}${STREAMING_LINK_HREF})`;
        }
        i = closeParen + 1;
        continue;
      }
      i = closeBracket + 1;
      continue;
    }

    i++;
  }

  return para;
}

function findMatchingBracket(s: string, openPos: number): number {
  let depth = 0;
  let inCode = 0;
  for (let i = openPos; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && inCode === 0) {
      i++;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (i < s.length && s[i] === "`") {
        run++;
        i++;
      }
      i--;
      if (inCode === 0) inCode = run;
      else if (inCode === run) inCode = 0;
      continue;
    }
    if (inCode > 0) continue;
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingParen(s: string, openPos: number): number {
  let depth = 0;
  for (let i = openPos; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// --- 6. Stack-based inline code, strikethrough, and emphasis closer ---------

interface DelimEntry {
  kind: "code" | "*" | "_" | "~";
  len: number;
  start: number;
  contentStart: number;
  partialClose?: boolean;
}

function isAsciiWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isWhitespace(ch: string | undefined): boolean {
  return !ch || WHITESPACE_RE.test(ch);
}

function completeInlineDelimiters(para: string): string {
  const stack: DelimEntry[] = [];
  let i = 0;
  let atLineStart = true;
  let trimEndAt = -1;

  while (i < para.length) {
    const ch = para[i];

    if (ch === "\n") {
      atLineStart = true;
      i++;
      continue;
    }

    // Skip block-level prefixes at the beginning of a line inside the paragraph
    // (list markers `* `, `- `, `+ `, `1. `, headings `## `, blockquotes `> `).
    if (atLineStart) {
      let j = i;
      while (j < para.length && (para[j] === " " || para[j] === "\t")) j++;
      if (j < para.length && para[j] === ">") {
        while (j < para.length && (para[j] === ">" || para[j] === " ")) j++;
      }
      if (j < para.length && para[j] === "#") {
        let h = j;
        while (h < para.length && para[h] === "#") h++;
        if (h - j <= 6 && (h === para.length || para[h] === " " || para[h] === "\t")) {
          i = h;
          atLineStart = false;
          continue;
        }
      }
      if (
        j < para.length &&
        (para[j] === "*" || para[j] === "-" || para[j] === "+") &&
        (para[j + 1] === " " || para[j + 1] === "\t")
      ) {
        i = j + 2;
        atLineStart = false;
        continue;
      }
      if (j < para.length && para[j] >= "0" && para[j] <= "9") {
        let d = j;
        while (d < para.length && para[d] >= "0" && para[d] <= "9") d++;
        if ((para[d] === "." || para[d] === ")") && (para[d + 1] === " " || para[d + 1] === "\t")) {
          i = d + 2;
          atLineStart = false;
          continue;
        }
      }
      atLineStart = false;
    }

    const top = stack.length > 0 ? stack[stack.length - 1] : undefined;

    // Inside inline code: only a matching backtick run closes it.
    if (top?.kind === "code") {
      if (ch === "`") {
        let run = 0;
        while (i + run < para.length && para[i + run] === "`") run++;
        if (run === top.len) {
          stack.pop();
        } else if (i + run === para.length && run < top.len) {
          top.len -= run;
          top.partialClose = true;
        }
        i += run;
        continue;
      }
      i++;
      continue;
    }

    // Skip balanced `\(...\)` inline math so `*`/`_` inside LaTeX never open emphasis.
    if (ch === "\\" && para[i + 1] === "(") {
      const end = findParenMathEnd(para, i + 2);
      if (end >= 0) {
        i = end + 2;
        continue;
      }
    }

    // Backslash escape outside code.
    if (ch === "\\" && i + 1 < para.length) {
      i += 2;
      continue;
    }

    // Inline code opener.
    if (ch === "`") {
      let run = 0;
      while (i + run < para.length && para[i + run] === "`") run++;
      if (i + run === para.length) {
        trimEndAt = i;
        break;
      }
      stack.push({ kind: "code", len: run, start: i, contentStart: i + run });
      i += run;
      continue;
    }

    // Skip balanced inline math spans (`$$...$$` and `$...$`).
    if (ch === "$") {
      if (para[i + 1] === "$") {
        const end = para.indexOf("$$", i + 2);
        if (end >= 0) {
          i = end + 2;
          continue;
        }
      } else {
        const end = findInlineMathEnd(para, i + 1);
        if (end >= 0) {
          i = end + 1;
          continue;
        }
      }
      i++;
      continue;
    }

    // Skip completed `<plugin-card ...>` tags so `_` inside catalog-id never opens emphasis.
    if (ch === "<") {
      const scan = scanPluginCardAt(para, i);
      if (scan && scan.kind === "complete") {
        i = scan.end;
        continue;
      }
    }

    // Skip URL targets of completed links/images `](...)` so `_`/`*` in URLs never open emphasis.
    if (ch === "]" && para[i + 1] === "(") {
      const end = findMatchingParen(para, i + 1);
      if (end >= 0) {
        i = end + 1;
        continue;
      }
    }

    // Strikethrough `~~`
    if (ch === "~") {
      let run = 0;
      while (i + run < para.length && para[i + run] === "~") run++;
      const openIdx = findLastOpen(stack, "~");
      if (run === 2) {
        if (openIdx >= 0) {
          stack.splice(openIdx, 1);
        } else if (i + run === para.length) {
          trimEndAt = i;
          break;
        } else if (!isWhitespace(para[i + run])) {
          stack.push({ kind: "~", len: 2, start: i, contentStart: i + 2 });
        }
      } else if (run === 1 && i + 1 === para.length) {
        if (openIdx >= 0) {
          // Partial closing `~` at EOF for `~~text~` -> only need 1 more `~`.
          stack[openIdx].len = 1;
        }
        // Single `~` is frequently used in Chinese ranges like "5~10%"; keep it.
      }
      i += run;
      continue;
    }

    // Emphasis `*` or `_`
    if (ch === "*" || ch === "_") {
      let run = 0;
      while (i + run < para.length && para[i + run] === ch) run++;
      const before = i > 0 ? para[i - 1] : undefined;
      const after = i + run < para.length ? para[i + run] : undefined;

      if (run <= 3) {
        const openIdx = findLastOpen(stack, ch);
        const onlyWsLeft = para.slice(i + run).trim() === "";

        // Intraword underscore check (`sales_q3_2026`, `user_id` must NOT open/close italic).
        const intrawordOpen = ch === "_" && isAsciiWordChar(before);
        const intrawordClose = ch === "_" && isAsciiWordChar(after);

        if (onlyWsLeft) {
          if (openIdx >= 0) {
            const entry = stack[openIdx];
            if (run >= entry.len) {
              stack.splice(openIdx, 1);
            } else {
              entry.len -= run;
            }
          } else if (!intrawordOpen) {
            trimEndAt = i;
            break;
          }
        } else {
          const canClose = openIdx >= 0 && !isWhitespace(before) && !intrawordClose;
          const canOpen = !isWhitespace(after) && !intrawordOpen;

          if (canClose) {
            let rem = run;
            while (rem > 0) {
              const idx = findLastOpen(stack, ch);
              if (idx < 0) break;
              const entry = stack[idx];
              if (rem >= entry.len) {
                rem -= entry.len;
                stack.splice(idx, 1);
              } else {
                entry.len -= rem;
                rem = 0;
              }
            }
            if (rem > 0 && canOpen) {
              stack.push({ kind: ch, len: rem, start: i + (run - rem), contentStart: i + run });
            }
          } else if (canOpen) {
            stack.push({ kind: ch, len: run, start: i, contentStart: i + run });
          }
        }
      }
      i += run;
      continue;
    }

    i++;
  }

  let out = trimEndAt >= 0 ? para.slice(0, trimEndAt) : para;

  // Pop any top-most open delimiters that have zero non-whitespace content yet
  // so we never emit `****` (`<hr>`) or empty `` `` ``.
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (out.slice(top.contentStart).trim() === "") {
      out = out.slice(0, top.start);
      stack.pop();
    } else {
      break;
    }
  }

  // Close remaining open delimiters in LIFO order.
  for (let k = stack.length - 1; k >= 0; k--) {
    const entry = stack[k];
    if (entry.kind === "code") {
      const pad = !entry.partialClose && out.endsWith("`") ? " " : "";
      out += pad + "`".repeat(entry.len);
    } else {
      out += entry.kind.repeat(entry.len);
    }
  }

  return out;
}

function findLastOpen(stack: DelimEntry[], kind: "*" | "_" | "~"): number {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].kind === kind) return i;
  }
  return -1;
}

function findInlineMathEnd(s: string, start: number): number {
  if (start >= s.length || isWhitespace(s[start])) return -1;
  for (let i = start; i < s.length; i++) {
    if (s[i] === "\\") {
      i++;
      continue;
    }
    if (s[i] === "\n") return -1;
    if (s[i] === "$" && s[i + 1] !== "$") {
      if (i > start && !isWhitespace(s[i - 1])) return i;
      return -1;
    }
  }
  return -1;
}

function findParenMathEnd(s: string, start: number): number {
  for (let i = start; i < s.length; i++) {
    if (s[i] === "\n") return -1;
    if (s[i] === "\\" && i + 1 < s.length) {
      if (s[i + 1] === ")") return i;
      i++;
    }
  }
  return -1;
}
