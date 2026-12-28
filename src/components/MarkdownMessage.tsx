import { invoke, localInvoke } from "../lib/backend";
import { isLocalLoopbackUrl } from "../lib/browserLocalPorts";
import { ArrowUpRight, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Copy, CornerDownRight, Eye, GitFork, Image as ImageIcon, LayoutGrid, Loader2, MessageSquare, Pencil, Puzzle, Quote, Sparkles } from "lucide-solid";
import { For, Index, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { childReadingFolds, type ReadingFolds } from "../lib/readingPosition";
import { Portal } from "solid-js/web";
import "./MarkdownMessage.css";
import { commonText, lightboxText, markdownMessageText as zh } from "../locales/zh-CN";
import { copyText } from "../lib/clipboard";
import {
  bindHoverPreviewDismiss,
  createHoverPreviewController,
  isHoverAnchorAlive,
} from "../lib/hoverPreview";
import { ChatComposer, type ChatComposerProps, type ComposerSendPayload } from "./ChatComposer";
import { composerDraftFromMessageEdit, type ComposerDraft } from "../lib/composerDraft";
import {
  extractUserDirectives,
  lookupSlashCommandDescription,
  type ExtractedSkillTag,
  type ExtractedSlashCommand,
  type SlashCommandMeta,
} from "../lib/slashCommand";
import { completeStreamingMarkdown, isStreamingLinkHref } from "../lib/streamMarkdown";
import { extractPluginCardSegments, parseCustomizationHref } from "../lib/lsMarketplace";
import { isBlockMathStart, matchBlockMath, matchInlineMath } from "../lib/math";
import { LightboxModal, type LightboxItem } from "./LightboxModal";
import { LsPluginCard } from "./LsPluginCard";
import {
  DEFAULT_MERMAID_BLOCK_LABELS,
  MermaidBlock,
  type MermaidBlockLabels,
  type MermaidFallbackMeta,
} from "./MermaidBlock";
import { ICON_SIZE } from "./ui";

export type FileLinkInfo = {
  label: string;
  path: string;
  lineRange?: string;
  startLine?: number;
  endLine?: number;
};

export type MessageImage = {
  index: number;
  name: string;
  mimeType: string;
  dataUrl: string;
  path?: string;
};

export type MarkdownMessageProps = {
  readingFolds?: ReadingFolds;
  text: string;
  streaming?: boolean;
  showSuggestions?: boolean;
  onSelectSuggestion?: (text: string) => void;
  onOpenFile?: (path: string) => void;
  // Phase 2 optional upgrades
  host?: string;
  project?: string;
  role?: "user" | "assistant" | "system";
  images?: readonly MessageImage[];
  slashCommands?: readonly SlashCommandMeta[];
  codeCollapseLineThreshold?: number;
  onOpenFileAtLine?: (info: FileLinkInfo) => void;
  onFileLinkContextMenu?: (info: FileLinkInfo, event: MouseEvent) => void;
  onOpenSwarm?: (target?: string) => void;
  onOpenConversation?: (conversationId: string) => void;
  onOpenCustomization?: (pluginId: string) => void;
  disablePluginCards?: boolean;
  onOpenInBrowser?: (url: string) => void;
  showActions?: boolean;
  onCopyMarkdown?: (text: string) => void;
  onQuote?: (text: string) => void;
  onAskBtw?: (text: string) => void;
  onForkHere?: () => void;
  onEditResend?: (payload: ComposerSendPayload) => void;
  editComposerContext?: Pick<ChatComposerProps, "slashCommands" | "fileCandidates" | "mentionScope" | "mentionConversationKey" | "mentionConversations" | "longPasteThreshold" | "onOpenFileCitation">;
  // Phase 3 optional upgrades
  onOpenLightbox?: (item: LightboxItem) => void;
  mermaidLabels?: MermaidBlockLabels;
};

const DEFAULT_CODE_COLLAPSE_LINES = 25;

// Lazy-loaded KaTeX module (loaded only when a message actually renders math)
type KatexApi = {
  renderToString: (
    tex: string,
    options?: { displayMode?: boolean; throwOnError?: boolean; strict?: boolean | string },
  ) => string;
};

const [katexModule, setKatexModule] = createSignal<KatexApi | null>(null);
let katexLoadPromise: Promise<KatexApi | null> | null = null;

function ensureKatexLoaded(): void {
  if (katexModule() || katexLoadPromise) return;
  katexLoadPromise = Promise.all([
    import("katex"),
    import("katex/dist/katex.min.css"),
  ])
    .then(([mod]) => {
      const api = (mod.default ?? mod) as KatexApi;
      setKatexModule(() => api);
      return api;
    })
    .catch(() => {
      katexLoadPromise = null;
      return null;
    });
}

function resolveMermaidFallbackHint(
  meta?: MermaidFallbackMeta,
  labels?: MermaidBlockLabels,
): string | undefined {
  if (!meta) return undefined;
  if (meta.reason === "too-large") {
    return labels?.fallbackTooLarge ?? DEFAULT_MERMAID_BLOCK_LABELS.fallbackTooLarge;
  }
  if (meta.reason === "parse-error") {
    return labels?.fallbackParseError ?? DEFAULT_MERMAID_BLOCK_LABELS.fallbackParseError;
  }
  return undefined;
}

type ParsedActionLink = {
  kind: "swarm" | "sidecar" | "conversation" | "customization";
  target: string;
  rawUrl: string;
};

function parseActionHref(raw: string, label = ""): ParsedActionLink | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (/^swarm:\/\//i.test(trimmed) || /^antigravity:\/\/swarm/i.test(trimmed)) {
    return { kind: "swarm", target: trimmed, rawUrl: trimmed };
  }
  if (/^sidecar:\/\//i.test(trimmed)) {
    const isSwarm = /swarm/i.test(trimmed) || /swarm|蜂群/i.test(label);
    return {
      kind: isSwarm ? "swarm" : "sidecar",
      target: trimmed.slice("sidecar://".length),
      rawUrl: trimmed,
    };
  }
  if (/^conversation:\/\//i.test(trimmed)) {
    const id = trimmed.slice("conversation://".length).replace(/^\/+/, "").trim();
    if (id) return { kind: "conversation", target: id, rawUrl: trimmed };
  }
  const customizationId = parseCustomizationHref(trimmed);
  if (customizationId) {
    return { kind: "customization", target: customizationId, rawUrl: trimmed };
  }
  return null;
}

function normalizeActionDirectives(raw: string): string {
  if (!raw) return raw;
  return raw
    .replace(
      /<(?:swarm-ui-pill|swarm-ui-button|open-swarm-ui|ui-plugin-pill)[^>]*>([\s\S]*?)<\/(?:swarm-ui-pill|swarm-ui-button|open-swarm-ui|ui-plugin-pill)>/gi,
      (_m, inner: string) => {
        const lbl = inner.trim() || "Open the Swarm UI";
        return `[${lbl}](swarm://board)`;
      },
    )
    .replace(/^([ \t]*)(Open the Swarm UI)[ \t]*$/gm, "$1[$2](swarm://board)");
}

// Safe URL validation (strictly http:, https:, mailto:)
function sanitizeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Reject control characters or whitespace-smuggled protocols
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

type ParsedFileLink = {
  path: string;
  lineRange?: string;
  startLine?: number;
  endLine?: number;
};

function parseFileHref(raw: string): ParsedFileLink | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;

  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "file:") return null;
      let decoded = decodeURIComponent(parsed.pathname);
      // Normalize /D:/path -> D:/path on Windows drive URIs
      if (/^\/[a-zA-Z]:\//.test(decoded)) {
        decoded = decoded.slice(1);
      }
      if (!decoded) return null;
      const hash = parsed.hash ? parsed.hash.replace(/^#/, "") : "";
      const lineMatch = hash.match(/^L(\d+)(?:-L?(\d+))?$/i);
      if (lineMatch) {
        const startLine = Number.parseInt(lineMatch[1], 10);
        const endLine = lineMatch[2] ? Number.parseInt(lineMatch[2], 10) : undefined;
        return {
          path: decoded,
          lineRange: hash,
          startLine: Number.isFinite(startLine) ? startLine : undefined,
          endLine: endLine !== undefined && Number.isFinite(endLine) ? endLine : undefined,
        };
      }
      return { path: decoded };
    } catch {
      return null;
    }
  }

  // Also recognize bare absolute file paths (e.g. /root/.gemini/.../brain/doc.md or ~/... or C:/...)
  if (
    (trimmed.startsWith("/") && !trimmed.startsWith("//")) ||
    trimmed.startsWith("~/") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed)
  ) {
    const hashIdx = trimmed.indexOf("#");
    const rawPath = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const hash = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : "";
    let decoded = rawPath;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      // Keep rawPath if not valid percent encoding
    }
    if (!decoded) return null;
    const lineMatch = hash.match(/^L(\d+)(?:-L?(\d+))?$/i);
    if (lineMatch) {
      const startLine = Number.parseInt(lineMatch[1], 10);
      const endLine = lineMatch[2] ? Number.parseInt(lineMatch[2], 10) : undefined;
      return {
        path: decoded,
        lineRange: hash,
        startLine: Number.isFinite(startLine) ? startLine : undefined,
        endLine: endLine !== undefined && Number.isFinite(endLine) ? endLine : undefined,
      };
    }
    return { path: decoded };
  }

  return null;
}

function fileChipBadge(labelOrPath: string): { tag: string; tone: string } {
  const clean = labelOrPath.toLowerCase();
  if (clean.endsWith(".tsx") || clean.endsWith(".jsx")) return { tag: "TSX", tone: "react" };
  if (clean.endsWith(".ts")) return { tag: "TS", tone: "ts" };
  if (clean.endsWith(".js") || clean.endsWith(".mjs") || clean.endsWith(".cjs")) return { tag: "JS", tone: "js" };
  if (clean.endsWith(".css") || clean.endsWith(".scss")) return { tag: "{}", tone: "css" };
  if (clean.endsWith(".rs")) return { tag: "RS", tone: "rust" };
  if (clean.endsWith(".json") || clean.endsWith(".toml") || clean.endsWith(".yaml") || clean.endsWith(".yml")) {
    return { tag: "{}", tone: "data" };
  }
  if (clean.endsWith(".md")) return { tag: "MD", tone: "doc" };
  if (clean.endsWith(".html") || clean.endsWith(".htm")) return { tag: "HTML", tone: "react" };
  if (/\.(?:png|jpe?g|webp|gif|svg|bmp|ico)$/.test(clean)) return { tag: "IMG", tone: "react" };
  if (clean.endsWith(".exe") || clean.endsWith(".sh") || clean.endsWith(".ps1")) return { tag: "BIN", tone: "bin" };
  return { tag: "FILE", tone: "plain" };
}

// Lightweight Regex Syntax Highlighter (zero-dependency, linear time)
type TokKind = "plain" | "comment" | "string" | "keyword" | "number" | "type" | "fn" | "op";
type CodeToken = { kind: TokKind; text: string };

const PLAIN_LANGS = new Set(["", "text", "txt", "plain", "plaintext", "log", "output"]);

const HASH_COMMENT_LANGS = new Set([
  "py",
  "python",
  "sh",
  "bash",
  "zsh",
  "fish",
  "shell",
  "yaml",
  "yml",
  "toml",
  "rb",
  "ruby",
  "perl",
  "r",
  "dockerfile",
  "docker",
  "makefile",
  "make",
  "ini",
  "conf",
  "env",
  "powershell",
  "ps1",
  "nix",
]);

const DASH_COMMENT_LANGS = new Set(["sql", "lua", "haskell", "hs"]);

const KEYWORDS = new Set([
  // JS / TS
  "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
  "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally",
  "for", "from", "function", "get", "if", "implements", "import", "in", "instanceof",
  "interface", "let", "new", "null", "of", "package", "private", "protected", "public",
  "readonly", "return", "set", "static", "super", "switch", "this", "throw", "true",
  "try", "type", "typeof", "undefined", "var", "void", "while", "with", "yield", "as",
  "keyof", "infer", "satisfies", "declare", "namespace", "abstract", "override",
  // Rust
  "fn", "pub", "mod", "use", "struct", "trait", "impl", "match", "mut", "ref", "move",
  "where", "loop", "crate", "self", "Self", "unsafe", "extern", "dyn", "Some", "None",
  "Ok", "Err",
  // Python
  "def", "lambda", "elif", "except", "pass", "raise", "and", "or", "not", "is",
  "True", "False", "None", "global", "nonlocal", "assert", "del", "print",
  // Go / C / Java
  "func", "go", "chan", "defer", "select", "range", "map", "var", "struct", "fallthrough",
  "goto", "include", "define", "sizeof", "typedef", "union", "volatile", "final",
  // Shell
  "echo", "cd", "export", "local", "then", "fi", "done", "esac", "elif", "exit", "source",
  // SQL
  "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE",
  "CREATE", "TABLE", "ALTER", "DROP", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "ON",
  "GROUP", "BY", "ORDER", "LIMIT", "OFFSET", "AND", "OR", "NOT", "AS", "DISTINCT",
  "NULL", "PRIMARY", "KEY", "INDEX", "VALUES", "UNION", "HAVING",
]);

const BUILTIN_TYPES = new Set([
  "string", "number", "boolean", "unknown", "never", "any", "object", "symbol", "bigint",
  "i8", "i16", "i32", "i64", "i128", "isize", "u8", "u16", "u32", "u64", "u128", "usize",
  "f32", "f64", "bool", "char", "str", "int", "float", "double", "long", "short", "byte",
  "void", "auto", "error", "rune",
]);

function normalizeLang(raw: string): string {
  const clean = raw.trim().toLowerCase().replace(/[^a-z0-9_+#.-]/g, "");
  return clean || "text";
}

function tokenizeCode(code: string, lang: string): CodeToken[] {
  const norm = normalizeLang(lang);
  if (PLAIN_LANGS.has(norm)) {
    return [{ kind: "plain", text: code }];
  }

  // Diff language gets clean line-based highlighting
  if (norm === "diff" || norm === "patch") {
    const tokens: CodeToken[] = [];
    const lines = code.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const suffix = i < lines.length - 1 ? "\n" : "";
      if (line.startsWith("+++") || line.startsWith("---")) {
        tokens.push({ kind: "type", text: line + suffix });
      } else if (line.startsWith("@@")) {
        tokens.push({ kind: "keyword", text: line + suffix });
      } else if (line.startsWith("+")) {
        tokens.push({ kind: "string", text: line + suffix });
      } else if (line.startsWith("-")) {
        tokens.push({ kind: "number", text: line + suffix });
      } else {
        tokens.push({ kind: "plain", text: line + suffix });
      }
    }
    return tokens;
  }

  const isHashComment = HASH_COMMENT_LANGS.has(norm);
  const isDashComment = DASH_COMMENT_LANGS.has(norm);
  const isMarkup = norm === "html" || norm === "xml" || norm === "svg" || norm === "vue" || norm === "svelte";
  const isJson = norm === "json" || norm === "jsonc";
  const isCss = norm === "css" || norm === "scss" || norm === "less";

  const tokens: CodeToken[] = [];
  const push = (kind: TokKind, text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += text;
    } else {
      tokens.push({ kind, text });
    }
  };

  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1] ?? "";

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\n") {
      let j = i + 1;
      while (j < len && (code[j] === " " || code[j] === "\t" || code[j] === "\n")) j++;
      push("plain", code.slice(i, j));
      i = j;
      continue;
    }

    // HTML/XML comment <!-- ... -->
    if (isMarkup && code.startsWith("<!--", i)) {
      const end = code.indexOf("-->", i + 4);
      const stop = end >= 0 ? end + 3 : len;
      push("comment", code.slice(i, stop));
      i = stop;
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      const stop = end >= 0 ? end + 2 : len;
      push("comment", code.slice(i, stop));
      i = stop;
      continue;
    }

    // Line comment // ...
    if (ch === "/" && next === "/") {
      const end = code.indexOf("\n", i + 2);
      const stop = end >= 0 ? end : len;
      push("comment", code.slice(i, stop));
      i = stop;
      continue;
    }

    // Hash line comment # ...
    if (isHashComment && ch === "#") {
      const end = code.indexOf("\n", i + 1);
      const stop = end >= 0 ? end : len;
      push("comment", code.slice(i, stop));
      i = stop;
      continue;
    }

    // SQL/Lua line comment -- ...
    if (isDashComment && ch === "-" && next === "-") {
      const end = code.indexOf("\n", i + 2);
      const stop = end >= 0 ? end : len;
      push("comment", code.slice(i, stop));
      i = stop;
      continue;
    }

    // CSS custom property --foo-bar
    if (isCss && ch === "-" && next === "-") {
      let j = i + 2;
      while (j < len && /[a-zA-Z0-9_-]/.test(code[j])) j++;
      push("type", code.slice(i, j));
      i = j;
      continue;
    }

    // Strings: "...", '...', `...`
    if (ch === '"' || ch === "'" || ch === "`") {
      // Avoid treating Rust lifetime 'a as string
      if (ch === "'" && (norm === "rust" || norm === "rs") && /[a-zA-Z_]/.test(next) && code[i + 2] !== "'") {
        let j = i + 2;
        while (j < len && /[a-zA-Z0-9_]/.test(code[j])) j++;
        push("type", code.slice(i, j));
        i = j;
        continue;
      }

      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (code[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j++;
          break;
        }
        if (quote !== "`" && code[j] === "\n") {
          break;
        }
        j++;
      }
      const rawStr = code.slice(i, j);
      // In JSON, keys followed by ':' look better as type/fn accent
      if (isJson) {
        let k = j;
        while (k < len && (code[k] === " " || code[k] === "\t")) k++;
        push(code[k] === ":" ? "type" : "string", rawStr);
      } else {
        push("string", rawStr);
      }
      i = j;
      continue;
    }

    // Decorators / CSS at-rules (@media, @Component)
    if (ch === "@" && /[a-zA-Z_]/.test(next)) {
      let j = i + 2;
      while (j < len && /[a-zA-Z0-9_-]/.test(code[j])) j++;
      push(isCss ? "keyword" : "type", code.slice(i, j));
      i = j;
      continue;
    }

    // Hex colors in CSS (#4560f5)
    if (isCss && ch === "#" && /[0-9a-fA-F]/.test(next)) {
      let j = i + 2;
      while (j < len && /[0-9a-fA-F]/.test(code[j])) j++;
      push("number", code.slice(i, j));
      i = j;
      continue;
    }

    // Numbers (hex, bin, oct, float, CSS units)
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(next))) {
      const rest = code.slice(i);
      const m = rest.match(/^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)(?:px|rem|em|vh|vw|ms|s|deg|%|fr)?/);
      if (m) {
        push("number", m[0]);
        i += m[0].length;
        continue;
      }
    }

    // Identifiers, keywords, types, function calls
    if (/[a-zA-Z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && (isCss ? /[a-zA-Z0-9_-]/ : /[a-zA-Z0-9_$]/).test(code[j])) j++;
      const ident = code.slice(i, j);

      // Rust macro invocation like println!
      if ((norm === "rust" || norm === "rs") && code[j] === "!") {
        push("fn", ident + "!");
        i = j + 1;
        continue;
      }

      // Peek for function call '('
      let k = j;
      while (k < len && code[k] === " ") k++;
      const isCall = code[k] === "(";

      if (isCss && code[k] === ":") {
        push("fn", ident);
      } else if (KEYWORDS.has(ident)) {
        push("keyword", ident);
      } else if (BUILTIN_TYPES.has(ident) || /^[A-Z][a-zA-Z0-9_]*$/.test(ident)) {
        push("type", ident);
      } else if (isCall) {
        push("fn", ident);
      } else {
        push("plain", ident);
      }
      i = j;
      continue;
    }

    // Multi-char & single-char operators / punctuation
    const opMatch = code.slice(i).match(/^(?:===|!==|=>|->|::|\.\.\.|&&|\|\||\?\?|<=|>=|==|!=|\+=|-=|\*=|\/=|<<|>>|[=+\-*/%&|^~!<>?:;,.()[\]{}])/);
    if (opMatch) {
      push("op", opMatch[0]);
      i += opMatch[0].length;
      continue;
    }

    // Fallback: advance by 1 character (guaranteed progress)
    push("plain", ch);
    i += 1;
  }

  return tokens;
}

// Inline Markdown AST & Parser
type InlineNode =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "strong"; children: InlineNode[] }
  | { type: "em"; children: InlineNode[] }
  | { type: "del"; children: InlineNode[] }
  | { type: "link"; href: string; children: InlineNode[] }
  | { type: "pendingLink"; children: InlineNode[] }
  | { type: "math"; tex: string; raw: string; display: boolean }
  | {
      type: "fileLink";
      label: string;
      path: string;
      lineRange?: string;
      startLine?: number;
      endLine?: number;
    }
  | {
      type: "actionLink";
      kind: "swarm" | "sidecar" | "conversation" | "customization";
      label: string;
      target: string;
      rawUrl: string;
    }
  | { type: "imageRef"; index: number }
  | { type: "mdImage"; alt: string; src: string; title?: string }
  | { type: "br" };

function parseInline(input: string, depth = 0): InlineNode[] {
  if (!input) return [];
  if (depth > 8) return [{ type: "text", value: input }];

  const nodes: InlineNode[] = [];
  const pushText = (value: string) => {
    if (!value) return;
    const prev = nodes[nodes.length - 1];
    if (prev && prev.type === "text") {
      prev.value += value;
    } else {
      nodes.push({ type: "text", value });
    }
  };

  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];

    // Hard/soft newline inside paragraph
    if (ch === "\n") {
      nodes.push({ type: "br" });
      i += 1;
      continue;
    }

    // Inline math: \(...\), $$...$$, $...$ (strictly excludes currency & env vars)
    if ((ch === "\\" && input[i + 1] === "(") || ch === "$") {
      const mathHit = matchInlineMath(input, i);
      if (mathHit) {
        nodes.push({
          type: "math",
          tex: mathHit.tex,
          raw: mathHit.raw,
          display: mathHit.display,
        });
        i = mathHit.nextIndex;
        continue;
      }
    }

    // Backslash escape (includes \$ so escaped dollars render literally)
    if (ch === "\\" && i + 1 < len && /[\\`*_{}[\]()#+\-.!~|>$]/.test(input[i + 1])) {
      pushText(input[i + 1]);
      i += 2;
      continue;
    }

    // Inline code (`...` or ``...``)
    if (ch === "`") {
      let tickCount = 1;
      while (i + tickCount < len && input[i + tickCount] === "`") tickCount++;
      const delim = "`".repeat(tickCount);
      const closeIdx = input.indexOf(delim, i + tickCount);
      if (closeIdx >= 0) {
        let content = input.slice(i + tickCount, closeIdx);
        // Strip single space padding when code starts/ends with backtick
        if (content.length >= 2 && content.startsWith(" ") && content.endsWith(" ") && content.trim().length > 0) {
          content = content.slice(1, -1);
        }
        nodes.push({ type: "code", value: content });
        i = closeIdx + tickCount;
        continue;
      }
      // Unclosed backtick while streaming: emit literally
      pushText(delim);
      i += tickCount;
      continue;
    }

    // Markdown inline image: ![alt](src)
    if (ch === "!" && input[i + 1] === "[") {
      const parsedImg = tryParseMarkdownImage(input, i);
      if (parsedImg) {
        nodes.push(parsedImg.node);
        i = parsedImg.nextIndex;
        continue;
      }
    }

    // Inline image reference: [Image #N] or [Image #N: name]
    if (ch === "[") {
      const imgMatch = input.slice(i).match(/^\[Image #(\d+)(?::[^\]\r\n]+)?\]/);
      if (imgMatch) {
        const idx = Number.parseInt(imgMatch[1], 10);
        if (Number.isInteger(idx) && idx > 0) {
          nodes.push({ type: "imageRef", index: idx });
          i += imgMatch[0].length;
          continue;
        }
      }
      const parsedLink = tryParseLink(input, i, depth);
      if (parsedLink) {
        nodes.push(parsedLink.node);
        i = parsedLink.nextIndex;
        continue;
      }
    }

    // Bold + italic: ***text***
    if (input.startsWith("***", i)) {
      const closeIdx = findClosingDelimiter(input, "***", i + 3);
      if (closeIdx > i + 3) {
        nodes.push({
          type: "strong",
          children: [{ type: "em", children: parseInline(input.slice(i + 3, closeIdx), depth + 1) }],
        });
        i = closeIdx + 3;
        continue;
      }
    }

    // Bold: **text**
    if (input.startsWith("**", i)) {
      const closeIdx = findClosingDelimiter(input, "**", i + 2);
      if (closeIdx > i + 2) {
        nodes.push({ type: "strong", children: parseInline(input.slice(i + 2, closeIdx), depth + 1) });
        i = closeIdx + 2;
        continue;
      }
    }

    // Bold: __text__ (word-boundary safe so snake_case isn't affected)
    if (input.startsWith("__", i) && !isWordChar(input[i - 1])) {
      const closeIdx = findClosingDelimiter(input, "__", i + 2, true);
      if (closeIdx > i + 2) {
        nodes.push({ type: "strong", children: parseInline(input.slice(i + 2, closeIdx), depth + 1) });
        i = closeIdx + 2;
        continue;
      }
    }

    // Strikethrough: ~~text~~
    if (input.startsWith("~~", i)) {
      const closeIdx = findClosingDelimiter(input, "~~", i + 2);
      if (closeIdx > i + 2) {
        nodes.push({ type: "del", children: parseInline(input.slice(i + 2, closeIdx), depth + 1) });
        i = closeIdx + 2;
        continue;
      }
    }

    // Italic: *text* (must not be followed by space)
    if (ch === "*" && input[i + 1] !== "*" && input[i + 1] !== " " && input[i + 1] !== "\n") {
      const closeIdx = findSingleClosing(input, "*", i + 1, false);
      if (closeIdx > i + 1) {
        nodes.push({ type: "em", children: parseInline(input.slice(i + 1, closeIdx), depth + 1) });
        i = closeIdx + 1;
        continue;
      }
    }

    // Italic: _text_ (word-boundary safe)
    if (ch === "_" && input[i + 1] !== "_" && input[i + 1] !== " " && input[i + 1] !== "\n" && !isWordChar(input[i - 1])) {
      const closeIdx = findSingleClosing(input, "_", i + 1, true);
      if (closeIdx > i + 1) {
        nodes.push({ type: "em", children: parseInline(input.slice(i + 1, closeIdx), depth + 1) });
        i = closeIdx + 1;
        continue;
      }
    }

    // Bare autolink: https://... or http://...
    if ((ch === "h" && (input.startsWith("https://", i) || input.startsWith("http://", i))) && !isWordChar(input[i - 1])) {
      const m = input.slice(i).match(/^https?:\/\/[^\s<>()]+/);
      if (m) {
        let rawUrl = m[0];
        while (rawUrl.length > 0 && /[.,;:!?'"\]]$/.test(rawUrl)) {
          rawUrl = rawUrl.slice(0, -1);
        }
        const safe = sanitizeHref(rawUrl);
        if (safe) {
          nodes.push({ type: "link", href: safe, children: [{ type: "text", value: rawUrl }] });
          i += rawUrl.length;
          continue;
        }
      }
    }

    pushText(ch);
    i += 1;
  }

  return nodes;
}

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[a-zA-Z0-9_]/.test(ch));
}

function findClosingDelimiter(input: string, delim: string, start: number, wordSafe = false): number {
  let idx = start;
  while (idx < input.length) {
    const found = input.indexOf(delim, idx);
    if (found < 0) return -1;
    if (input[found - 1] === "\\") {
      idx = found + delim.length;
      continue;
    }
    if (wordSafe && isWordChar(input[found + delim.length])) {
      idx = found + delim.length;
      continue;
    }
    // Reject empty or whitespace-only wraps
    const inner = input.slice(start, found);
    if (inner.trim().length > 0) return found;
    idx = found + delim.length;
  }
  return -1;
}

function findSingleClosing(input: string, delim: string, start: number, wordSafe: boolean): number {
  let idx = start;
  while (idx < input.length) {
    const ch = input[idx];
    if (ch === "\\") {
      idx += 2;
      continue;
    }
    if (ch === "`") {
      const endTick = input.indexOf("`", idx + 1);
      if (endTick >= 0) {
        idx = endTick + 1;
        continue;
      }
    }
    if (ch === delim && input[idx + 1] !== delim && input[idx - 1] !== " " && input[idx - 1] !== "\n") {
      if (!wordSafe || !isWordChar(input[idx + 1])) {
        return idx;
      }
    }
    idx += 1;
  }
  return -1;
}

function tryParseMarkdownImage(
  input: string,
  start: number,
): { node: InlineNode; nextIndex: number } | null {
  if (input[start] !== "!" || input[start + 1] !== "[") return null;
  let bracketDepth = 0;
  let closeBracket = -1;
  for (let j = start + 1; j < input.length; j++) {
    if (input[j] === "\\") {
      j++;
      continue;
    }
    if (input[j] === "\n") return null;
    if (input[j] === "[") bracketDepth++;
    else if (input[j] === "]") {
      bracketDepth--;
      if (bracketDepth === 0) {
        closeBracket = j;
        break;
      }
    }
  }
  if (closeBracket < 0 || input[closeBracket + 1] !== "(") return null;

  let parenDepth = 0;
  let closeParen = -1;
  for (let j = closeBracket + 1; j < input.length; j++) {
    if (input[j] === "\\") {
      j++;
      continue;
    }
    if (input[j] === "\n") return null;
    if (input[j] === "(") parenDepth++;
    else if (input[j] === ")") {
      parenDepth--;
      if (parenDepth === 0) {
        closeParen = j;
        break;
      }
    }
  }
  if (closeParen < 0) return null;

  const alt = input.slice(start + 2, closeBracket).trim();
  let srcRaw = input.slice(closeBracket + 2, closeParen).trim();
  if (!srcRaw) return null;

  // Strip optional Markdown title suffix: ("title") or ('title')
  let title: string | undefined;
  const titleMatch = srcRaw.match(/^(.+?)\s+(?:"([^"]*)"|'([^']*)')\s*$/);
  if (titleMatch) {
    srcRaw = titleMatch[1].trim();
    title = (titleMatch[2] ?? titleMatch[3] ?? "").trim() || undefined;
  }
  if (srcRaw.startsWith("<") && srcRaw.endsWith(">")) {
    srcRaw = srcRaw.slice(1, -1).trim();
  }
  if (!srcRaw || /[\u0000-\u001f\u007f]/.test(srcRaw)) return null;

  return {
    node: { type: "mdImage", alt, src: srcRaw, title },
    nextIndex: closeParen + 1,
  };
}

function tryParseLink(
  input: string,
  start: number,
  depth: number,
): { node: InlineNode; nextIndex: number } | null {
  // Find matching ']' allowing nested brackets and inline code
  let bracketDepth = 0;
  let closeBracket = -1;
  for (let j = start; j < input.length; j++) {
    if (input[j] === "\\") {
      j++;
      continue;
    }
    if (input[j] === "[") bracketDepth++;
    else if (input[j] === "]") {
      bracketDepth--;
      if (bracketDepth === 0) {
        closeBracket = j;
        break;
      }
    }
  }
  if (closeBracket < 0 || input[closeBracket + 1] !== "(") return null;

  // Find matching ')' allowing balanced parens inside URLs like Wikipedia links
  let parenDepth = 0;
  let closeParen = -1;
  for (let j = closeBracket + 1; j < input.length; j++) {
    if (input[j] === "\\") {
      j++;
      continue;
    }
    if (input[j] === "\n") return null;
    if (input[j] === "(") parenDepth++;
    else if (input[j] === ")") {
      parenDepth--;
      if (parenDepth === 0) {
        closeParen = j;
        break;
      }
    }
  }
  if (closeParen < 0) return null;

  const label = input.slice(start + 1, closeBracket);
  let urlRaw = input.slice(closeBracket + 2, closeParen).trim();
  // Strip optional title e.g. (https://example.com "title")
  const spaceIdx = urlRaw.search(/\s/);
  if (spaceIdx > 0) {
    urlRaw = urlRaw.slice(0, spaceIdx);
  }
  if (urlRaw.startsWith("<") && urlRaw.endsWith(">")) {
    urlRaw = urlRaw.slice(1, -1);
  }

  if (isStreamingLinkHref(urlRaw)) {
    return {
      node: {
        type: "pendingLink",
        children: label ? parseInline(label, depth + 1) : [],
      },
      nextIndex: closeParen + 1,
    };
  }

  const fileLink = parseFileHref(urlRaw);
  if (fileLink) {
    const baseName = fileLink.path.split(/[\\/]/).filter(Boolean).pop() || fileLink.path;
    return {
      node: {
        type: "fileLink",
        label: label || baseName,
        path: fileLink.path,
        lineRange: fileLink.lineRange,
        startLine: fileLink.startLine,
        endLine: fileLink.endLine,
      },
      nextIndex: closeParen + 1,
    };
  }

  const actionLink = parseActionHref(urlRaw, label);
  if (actionLink) {
    return {
      node: {
        type: "actionLink",
        kind: actionLink.kind,
        label: label || (actionLink.kind === "swarm" ? zh.tryParseLink : actionLink.target),
        target: actionLink.target,
        rawUrl: actionLink.rawUrl,
      },
      nextIndex: closeParen + 1,
    };
  }

  const safeHref = sanitizeHref(urlRaw);
  if (!safeHref) {
    // Render label safely as plain text rather than broken or unsafe link
    return {
      node: { type: "text", value: label || urlRaw },
      nextIndex: closeParen + 1,
    };
  }

  return {
    node: {
      type: "link",
      href: safeHref,
      children: label ? parseInline(label, depth + 1) : [{ type: "text", value: safeHref }],
    },
    nextIndex: closeParen + 1,
  };
}

// Block Markdown AST & Parser
type TableAlign = "left" | "center" | "right";

type ListItemNode = {
  checked: boolean | null; // null = normal item, boolean = task item
  content: string;
  children: BlockNode[];
};

type BlockNode =
  | { type: "heading"; level: 1 | 2 | 3 | 4; content: string }
  | { type: "paragraph"; content: string }
  | { type: "code"; lang: string; code: string; unclosed: boolean }
  | { type: "math"; tex: string; raw: string }
  | { type: "blockquote"; blocks: BlockNode[] }
  | { type: "hr" }
  | { type: "list"; ordered: boolean; start: number; items: ListItemNode[] }
  | { type: "table"; headers: string[]; aligns: TableAlign[]; rows: string[][] }
  | { type: "pluginCard"; catalogId: string };

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/;
const HR_RE = /^ {0,3}(?:---+|\*\*\*+|___+)\s*$/;
const BLOCKQUOTE_RE = /^ {0,3}>\s?(.*)$/;
const UL_ITEM_RE = /^(\s*)[-*+]\s+(.*)$/;
const OL_ITEM_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\]\s*(.*)$/;

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return false;
  return cells.every((cell) => /^:?-{2,}:?$/.test(cell.trim()));
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i++;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAligns(sepLine: string, count: number): TableAlign[] {
  const cells = splitTableRow(sepLine);
  const aligns: TableAlign[] = [];
  for (let i = 0; i < count; i++) {
    const c = (cells[i] ?? "").trim();
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    if (left && right) aligns.push("center");
    else if (right) aligns.push("right");
    else aligns.push("left");
  }
  return aligns;
}

function isBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (line.trim() === "") return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (isBlockMathStart(lines, idx)) return true;
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (UL_ITEM_RE.test(line) || OL_ITEM_RE.test(line)) return true;
  if (idx + 1 < lines.length && line.includes("|") && isTableSeparatorLine(lines[idx + 1])) return true;
  return false;
}

function parseMarkdown(source: string, disablePluginCards = false): BlockNode[] {
  const normalized = source.replace(/\r\n?/g, "\n");
  if (!disablePluginCards && normalized.toLowerCase().includes("<plugin-card")) {
    const segments = extractPluginCardSegments(normalized);
    const blocks: BlockNode[] = [];
    for (const seg of segments) {
      if (seg.type === "pluginCard") {
        blocks.push({ type: "pluginCard", catalogId: seg.catalogId });
      } else if (seg.content.trim().length > 0) {
        blocks.push(...parseBlocks(seg.content.split("\n"), 0));
      }
    }
    return blocks;
  }
  const lines = normalized.split("\n");
  return parseBlocks(lines, 0);
}

function structurallyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!structurallyEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = Object.keys(ao);
  if (keys.length !== Object.keys(bo).length) return false;
  for (const key of keys) {
    if (!structurallyEqual(ao[key], bo[key])) return false;
  }
  return true;
}

// Streaming re-parses the whole reply on every chunk. Reusing the previous
// node objects for unchanged blocks keeps <Index> from re-rendering them.
function reuseUnchangedBlocks(prev: BlockNode[] | undefined, next: BlockNode[]): BlockNode[] {
  if (!prev || prev.length === 0) return next;
  let allSame = prev.length === next.length;
  const out = next.map((block, i) => {
    const old = prev[i];
    if (old && old.type === block.type) {
      if (structurallyEqual(old, block)) return old;
      if (block.type === "blockquote" && old.type === "blockquote") {
        block.blocks = reuseUnchangedBlocks(old.blocks, block.blocks);
      } else if (block.type === "list" && old.type === "list") {
        block.items = block.items.map((item, j) => {
          const oldItem = old.items[j];
          if (!oldItem) return item;
          if (structurallyEqual(oldItem, item)) return oldItem;
          item.children = reuseUnchangedBlocks(oldItem.children, item.children);
          return item;
        });
      } else if (block.type === "table" && old.type === "table") {
        if (structurallyEqual(old.headers, block.headers)) block.headers = old.headers;
        if (structurallyEqual(old.aligns, block.aligns)) block.aligns = old.aligns;
        block.rows = block.rows.map((row, j) => {
          const oldRow = old.rows[j];
          return oldRow && structurallyEqual(oldRow, row) ? oldRow : row;
        });
      }
    }
    allSame = false;
    return block;
  });
  return allSame ? prev : out;
}

function splitTokensIntoLines(tokens: readonly CodeToken[]): CodeToken[][] {
  const lines: CodeToken[][] = [];
  let current: CodeToken[] = [];
  for (const tok of tokens) {
    if (!tok.text.includes("\n")) {
      current.push(tok);
      continue;
    }
    const parts = tok.text.split("\n");
    for (let i = 0; i < parts.length - 1; i++) {
      current.push({ kind: tok.kind, text: `${parts[i]}\n` });
      lines.push(current);
      current = [];
    }
    const tail = parts[parts.length - 1];
    if (tail) current.push({ kind: tok.kind, text: tail });
  }
  if (current.length > 0 || lines.length === 0) lines.push(current);
  return lines;
}

function sameCodeLine(a: readonly CodeToken[], b: readonly CodeToken[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].kind !== b[i].kind || a[i].text !== b[i].text) return false;
  }
  return true;
}

function reuseUnchangedCodeLines(prev: CodeToken[][] | undefined, next: CodeToken[][]): CodeToken[][] {
  if (!prev || prev.length === 0) return next;
  let allSame = prev.length === next.length;
  const out = next.map((line, i) => {
    const old = prev[i];
    if (old && sameCodeLine(old, line)) return old;
    allSame = false;
    return line;
  });
  return allSame ? prev : out;
}

function parseBlocks(lines: string[], depth: number): BlockNode[] {
  const blocks: BlockNode[] = [];
  let i = 0;
  const total = lines.length;

  while (i < total) {
    const line = lines[i];

    // Skip blank lines
    if (line.trim() === "") {
      i++;
      continue;
    }

    // 1. Fenced code block (gracefully handles unclosed fence while streaming)
    const fenceOpen = line.match(FENCE_OPEN_RE);
    if (fenceOpen && !(fenceOpen[1][0] === "`" && fenceOpen[2].includes("`"))) {
      const fenceSeq = fenceOpen[1];
      const fenceChar = fenceSeq[0];
      const fenceLen = fenceSeq.length;
      const rawLang = fenceOpen[2].trim().split(/\s+/)[0] ?? "";
      const codeLines: string[] = [];
      let closed = false;
      i++;
      while (i < total) {
        const closeLine = lines[i].trim();
        if (
          closeLine.length >= fenceLen &&
          closeLine[0] === fenceChar &&
          new RegExp(`^\\${fenceChar}{${fenceLen},}$`).test(closeLine)
        ) {
          closed = true;
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push({
        type: "code",
        lang: normalizeLang(rawLang),
        code: codeLines.join("\n"),
        unclosed: !closed,
      });
      continue;
    }

    // 1b. Display math block ($$...$$ or \[...\])
    const mathBlock = matchBlockMath(lines, i);
    if (mathBlock) {
      blocks.push({ type: "math", tex: mathBlock.tex, raw: mathBlock.raw });
      i = mathBlock.nextIndex;
      continue;
    }

    // 2. Horizontal rule (check before unordered list so `---` or `***` isn't mistaken)
    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // 3. Heading (# to ####, clamping h5/h6 to h4)
    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      const rawLevel = headingMatch[1].length;
      const level = (rawLevel > 4 ? 4 : rawLevel) as 1 | 2 | 3 | 4;
      blocks.push({ type: "heading", level, content: headingMatch[2].trim() });
      i++;
      continue;
    }

    // 4. Blockquote
    if (BLOCKQUOTE_RE.test(line) && depth < 6) {
      const quoteLines: string[] = [];
      while (i < total) {
        const m = lines[i].match(BLOCKQUOTE_RE);
        if (m) {
          quoteLines.push(m[1]);
          i++;
        } else if (lines[i].trim() !== "" && !isBlockStart(lines, i)) {
          // Lazy continuation line inside blockquote
          quoteLines.push(lines[i]);
          i++;
        } else {
          break;
        }
      }
      blocks.push({
        type: "blockquote",
        blocks: parseBlocks(quoteLines, depth + 1),
      });
      continue;
    }

    // 5. GFM Table
    if (i + 1 < total && line.includes("|") && isTableSeparatorLine(lines[i + 1])) {
      const headers = splitTableRow(line);
      const aligns = parseTableAligns(lines[i + 1], headers.length);
      i += 2;
      const rows: string[][] = [];
      while (i < total && lines[i].trim() !== "" && lines[i].includes("|")) {
        if (FENCE_OPEN_RE.test(lines[i])) break;
        const cells = splitTableRow(lines[i]);
        // Normalize column count to header length
        const normalizedRow: string[] = [];
        for (let c = 0; c < headers.length; c++) {
          normalizedRow.push(cells[c] ?? "");
        }
        rows.push(normalizedRow);
        i++;
      }
      blocks.push({ type: "table", headers, aligns, rows });
      continue;
    }

    // 6. Ordered or Unordered (including Task) List
    const ulMatch = line.match(UL_ITEM_RE);
    const olMatch = !ulMatch ? line.match(OL_ITEM_RE) : null;
    if ((ulMatch || olMatch) && depth < 6) {
      const ordered = Boolean(olMatch);
      const baseIndent = (ulMatch ? ulMatch[1] : olMatch![1]).replace(/\t/g, "  ").length;
      const startNum = ordered ? Math.max(1, Number.parseInt(olMatch![2], 10) || 1) : 1;
      const items: ListItemNode[] = [];

      while (i < total) {
        const curLine = lines[i];
        if (curLine.trim() === "") {
          // Peek ahead: if the next non-blank line continues this list at baseIndent, keep going
          let peek = i + 1;
          while (peek < total && lines[peek].trim() === "") peek++;
          if (peek < total) {
            const nextM = ordered ? lines[peek].match(OL_ITEM_RE) : lines[peek].match(UL_ITEM_RE);
            if (nextM && nextM[1].replace(/\t/g, "  ").length === baseIndent) {
              i = peek;
              continue;
            }
          }
          break;
        }

        const curUl = curLine.match(UL_ITEM_RE);
        const curOl = !curUl ? curLine.match(OL_ITEM_RE) : null;
        const curMatch = ordered ? curOl : curUl;

        if (curMatch) {
          const itemIndent = curMatch[1].replace(/\t/g, "  ").length;
          if (itemIndent === baseIndent) {
            let text = ordered ? curMatch[3] : curMatch[2];
            let checked: boolean | null = null;
            if (!ordered) {
              const taskMatch = text.match(TASK_PREFIX_RE);
              if (taskMatch) {
                checked = taskMatch[1].toLowerCase() === "x";
                text = taskMatch[2];
              }
            }
            const subLines: string[] = [];
            i++;

            // Collect indented nested blocks / continuation lines belonging to this list item
            while (i < total) {
              const sub = lines[i];
              if (sub.trim() === "") {
                // Keep blank line only if followed by a deeper indented line
                let peek = i + 1;
                while (peek < total && lines[peek].trim() === "") peek++;
                if (peek < total) {
                  const peekIndent = (lines[peek].match(/^(\s*)/)?.[1] ?? "").replace(/\t/g, "  ").length;
                  if (peekIndent > baseIndent) {
                    subLines.push("");
                    i++;
                    continue;
                  }
                }
                break;
              }

              const subIndent = (sub.match(/^(\s*)/)?.[1] ?? "").replace(/\t/g, "  ").length;
              if (subIndent > baseIndent) {
                subLines.push(sub.replace(/^\t/, "  ").slice(Math.min(subIndent, baseIndent + 2)));
                i++;
                continue;
              }
              // Check if another list item at same or shallower indent or another block starts
              if (isBlockStart(lines, i)) break;
              // Soft continuation of current item text
              text += "\n" + sub.trim();
              i++;
            }

            items.push({
              checked,
              content: text,
              children: subLines.length > 0 ? parseBlocks(subLines, depth + 1) : [],
            });
            continue;
          }
        }
        break;
      }

      if (items.length > 0) {
        blocks.push({ type: "list", ordered, start: startNum, items });
        continue;
      }
    }

    // 7. Paragraph
    const paraLines: string[] = [line];
    i++;
    while (i < total && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push({ type: "paragraph", content: paraLines.join("\n") });
  }

  return blocks;
}

// JSX Renderers
type FileLinkHandlers = {
  host?: string;
  project?: string;
  onOpenFile?: (path: string) => void;
  onOpenFileAtLine?: (info: FileLinkInfo) => void;
  onFileLinkContextMenu?: (info: FileLinkInfo, event: MouseEvent) => void;
  onOpenSwarm?: (target?: string) => void;
  onOpenConversation?: (conversationId: string) => void;
  onOpenCustomization?: (pluginId: string) => void;
  disablePluginCards?: boolean;
  onOpenInBrowser?: (url: string) => void;
  images?: readonly MessageImage[];
  onOpenLightbox?: (item: LightboxItem) => void;
  mermaidLabels?: MermaidBlockLabels;
};

function MathView(props: {
  tex: string;
  raw: string;
  display: boolean;
  inlineContext?: boolean;
}): JSX.Element {
  createEffect(() => {
    if (props.tex) ensureKatexLoaded();
  });

  const renderedHtml = createMemo<string | null>(() => {
    const katex = katexModule();
    if (!katex) return null;
    try {
      return katex.renderToString(props.tex, {
        displayMode: props.display,
        throwOnError: false,
        strict: false,
      });
    } catch {
      return null;
    }
  });

  return (
    <Show
      when={props.display}
      fallback={
        <Show
          when={renderedHtml()}
          fallback={<code class="md-math-inline md-math-fallback">{props.raw}</code>}
        >
          {(html) => <span class="md-math-inline" innerHTML={html()} />}
        </Show>
      }
    >
      <Show
        when={props.inlineContext}
        fallback={
          <Show
            when={renderedHtml()}
            fallback={
              <div class="md-math-block md-math-fallback">
                <code>{props.raw}</code>
              </div>
            }
          >
            {(html) => <div class="md-math-block" innerHTML={html()} />}
          </Show>
        }
      >
        <Show
          when={renderedHtml()}
          fallback={
            <span class="md-math-block md-math-fallback is-inline-display">
              <code>{props.raw}</code>
            </span>
          }
        >
          {(html) => <span class="md-math-block is-inline-display" innerHTML={html()} />}
        </Show>
      </Show>
    </Show>
  );
}

type InlineImagePayload = {
  dataUrl: string;
  mimeType: string;
  sizeBytes: number;
  resolvedPath: string;
};

const INLINE_IMAGE_CACHE = new Map<string, InlineImagePayload>();
const INLINE_IMAGE_CACHE_LIMIT = 60;

function getCachedInlineImage(key: string): InlineImagePayload | undefined {
  const hit = INLINE_IMAGE_CACHE.get(key);
  if (!hit) return undefined;
  INLINE_IMAGE_CACHE.delete(key);
  INLINE_IMAGE_CACHE.set(key, hit);
  return hit;
}

function putCachedInlineImage(key: string, value: InlineImagePayload): void {
  if (INLINE_IMAGE_CACHE.has(key)) INLINE_IMAGE_CACHE.delete(key);
  INLINE_IMAGE_CACHE.set(key, value);
  if (INLINE_IMAGE_CACHE.size > INLINE_IMAGE_CACHE_LIMIT) {
    const oldest = INLINE_IMAGE_CACHE.keys().next().value;
    if (oldest !== undefined) INLINE_IMAGE_CACHE.delete(oldest);
  }
}

function InlineMarkdownImage(props: {
  alt: string;
  src: string;
  title?: string;
  handlers?: FileLinkHandlers;
}): JSX.Element {
  const [data, setData] = createSignal<InlineImagePayload | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const displayName = () => {
    if (props.title?.trim()) return props.title.trim();
    if (props.alt.trim()) return props.alt.trim();
    const cleaned = props.src.replace(/^file:\/\//i, "").replace(/\\/g, "/");
    return cleaned.split("/").filter(Boolean).pop() || props.src;
  };

  createEffect(() => {
    const rawSrc = props.src.trim();
    if (!rawSrc) {
      setData(null);
      setError(zh.text);
      return;
    }

    if (/^data:image\//i.test(rawSrc)) {
      setError(null);
      setLoading(false);
      setData({
        dataUrl: rawSrc,
        mimeType: rawSrc.slice(5, rawSrc.indexOf(";")) || "image/png",
        sizeBytes: rawSrc.length,
        resolvedPath: rawSrc,
      });
      return;
    }

    if (/^https?:\/\//i.test(rawSrc)) {
      setData(null);
      setLoading(false);
      setError(zh.text2);
      return;
    }

    const host = props.handlers?.host?.trim() ?? "";
    const project = props.handlers?.project?.trim() ?? "";
    if (!host) {
      setData(null);
      setLoading(false);
      setError(zh.text3);
      return;
    }

    const cacheKey = `${host}::${project}::${rawSrc}`;
    const cached = getCachedInlineImage(cacheKey);
    if (cached) {
      setError(null);
      setLoading(false);
      setData(cached);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    void invoke<InlineImagePayload>("read_inline_image", {
      host,
      path: rawSrc,
      project: project || null,
    })
      .then((res) => {
        if (cancelled) return;
        putCachedInlineImage(cacheKey, res);
        setData(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setData(null);
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    onCleanup(() => {
      cancelled = true;
    });
  });

  const canOpenLightbox = () => Boolean(props.handlers?.onOpenLightbox);

  function openPreview() {
    const img = data();
    if (!img) return;
    props.handlers?.onOpenLightbox?.({
      kind: "image",
      src: img.dataUrl,
      alt: props.alt.trim() || displayName(),
      title: props.title?.trim() || displayName(),
      filename: displayName(),
    });
  }

  return (
    <Show
      when={data()}
      fallback={
        <Show
          when={loading()}
          fallback={
            <button
              type="button"
              class="md-inline-img-fallback"
              title={error() ? `${props.src}（${error()}）` : props.src}
              onClick={() => {
                if (/^https?:\/\//i.test(props.src)) {
                  window.open(props.src, "_blank", "noopener,noreferrer");
                  return;
                }
                const info: FileLinkInfo = { label: displayName(), path: props.src };
                if (props.handlers?.onOpenFileAtLine) {
                  props.handlers.onOpenFileAtLine(info);
                } else {
                  props.handlers?.onOpenFile?.(props.src);
                }
              }}
            >
              <ImageIcon size={13} />
              <span class="md-inline-img-fallback-name">{displayName()}</span>
              <Show when={error()}>
                <span class="md-inline-img-fallback-err">{error()}</span>
              </Show>
            </button>
          }
        >
          <span class="md-inline-img-loading">
            <Loader2 size={13} class="md-spin" />
            <span>{zh.span}{displayName()}…</span>
          </span>
        </Show>
      }
    >
      {(img) => (
        <figure class="md-inline-figure">
          <button
            type="button"
            class="md-inline-img-frame"
            classList={{ "md-image-zoomable": canOpenLightbox() }}
            title={canOpenLightbox() ? zh.title(displayName()) : displayName()}
            aria-label={canOpenLightbox() ? zh.title(displayName()) : displayName()}
            onClick={openPreview}
          >
            <img src={img().dataUrl} alt={props.alt.trim() || displayName()} loading="lazy" />
          </button>
          <Show when={props.alt.trim()}>
            <figcaption class="md-inline-img-caption">{props.alt.trim()}</figcaption>
          </Show>
        </figure>
      )}
    </Show>
  );
}

function InlineImageChip(props: {
  index: number;
  handlers?: FileLinkHandlers;
}): JSX.Element {
  type HoverState = { left: number; top: number; anchor: HTMLButtonElement };
  const [hoverPos, setHoverPos] = createSignal<HoverState | null>(null);
  const [loadedDataUrl, setLoadedDataUrl] = createSignal("");
  const hoverCtrl = createHoverPreviewController<HoverState>({ onChange: setHoverPos });
  const matched = createMemo(() => {
    const list = props.handlers?.images;
    if (!list || list.length === 0) return undefined;
    return list.find((img) => img.index === props.index) ?? list[props.index - 1];
  });

  function inlineCacheKey(path: string): string {
    const host = props.handlers?.host?.trim() ?? "";
    const project = props.handlers?.project?.trim() ?? "";
    return `${host}::${project}::${path}`;
  }

  async function resolveImageDataUrl(img: MessageImage): Promise<string> {
    const path = img.path?.trim() ?? "";
    const host = props.handlers?.host?.trim() ?? "";
    const project = props.handlers?.project?.trim() ?? "";
    if (path && host) {
      const cacheKey = inlineCacheKey(path);
      const cached = getCachedInlineImage(cacheKey);
      if (cached?.dataUrl) {
        setLoadedDataUrl(cached.dataUrl);
        return cached.dataUrl;
      }
      try {
        const res = await invoke<InlineImagePayload>("read_inline_image", {
          host,
          path,
          project: project || null,
        });
        if (res?.dataUrl) {
          putCachedInlineImage(cacheKey, res);
          setLoadedDataUrl(res.dataUrl);
          return res.dataUrl;
        }
      } catch {
        // Fallback to inline/thumbnail dataUrl below when disk read fails
      }
    }
    return img.dataUrl || loadedDataUrl() || "";
  }

  const displayDataUrl = createMemo(() => {
    const img = matched();
    if (!img) return "";
    const loaded = loadedDataUrl();
    if (loaded) return loaded;
    if (img.path?.trim()) {
      const cached = getCachedInlineImage(inlineCacheKey(img.path.trim()));
      if (cached?.dataUrl) return cached.dataUrl;
    }
    return img.dataUrl || "";
  });

  const canPreview = createMemo(() => {
    const img = matched();
    return Boolean(img && (displayDataUrl() || img.path?.trim()));
  });

  createEffect(() => {
    const img = matched();
    setLoadedDataUrl("");
    if (!img) {
      hoverCtrl.clear();
      return;
    }
    const path = img.path?.trim() ?? "";
    const host = props.handlers?.host?.trim() ?? "";
    const project = props.handlers?.project?.trim() ?? "";
    if (path && host && !img.dataUrl) {
      const cacheKey = inlineCacheKey(path);
      const cached = getCachedInlineImage(cacheKey);
      if (cached?.dataUrl) {
        setLoadedDataUrl(cached.dataUrl);
      } else {
        let cancelled = false;
        void invoke<InlineImagePayload>("read_inline_image", {
          host,
          path,
          project: project || null,
        })
          .then((res) => {
            if (cancelled || !res?.dataUrl) return;
            putCachedInlineImage(cacheKey, res);
            setLoadedDataUrl(res.dataUrl);
          })
          .catch(() => {});
        onCleanup(() => {
          cancelled = true;
        });
      }
    }
    if (hoverPos() || hoverCtrl.hasPendingTimer()) {
      hoverCtrl.syncLiveness();
    }
  });

  createEffect(() => {
    const active = hoverPos();
    if (!active || typeof window === "undefined") return;
    if (!isHoverAnchorAlive(active.anchor)) {
      hoverCtrl.clear();
      return;
    }
    const unbind = bindHoverPreviewDismiss({
      windowObj: window,
      documentObj: document,
      getAnchor: () => hoverPos()?.anchor ?? null,
      onDismiss: () => hoverCtrl.clear(),
    });
    onCleanup(unbind);
  });

  onCleanup(() => {
    hoverCtrl.dispose();
  });

  function handleMouseEnter(event: MouseEvent) {
    const img = matched();
    const anchor = event.currentTarget as HTMLButtonElement;
    if (!img || !displayDataUrl() || !anchor.isConnected) return;
    const rect = anchor.getBoundingClientRect();
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - 260));
    const top = Math.max(12, rect.top - 10);
    hoverCtrl.show({ left, top, anchor });
  }

  return (
    <>
      <button
        type="button"
        class="md-inline-img-chip"
        classList={{ "has-preview": canPreview() }}
        title={canPreview() ? zh.mdInlineImgChip(matched()!.name) : zh.mdInlineImgChip2(props.index)}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={() => hoverCtrl.hide()}
        onBlur={() => hoverCtrl.clear()}
        onClick={() => {
          hoverCtrl.clear();
          const img = matched();
          if (!img) return;
          void resolveImageDataUrl(img).then((src) => {
            if (!src) return;
            props.handlers?.onOpenLightbox?.({
              kind: "image",
              src,
              alt: img.name,
              title: img.index > 0 ? zh.span9(img.index, img.name) : img.name,
              filename: img.name,
            });
          });
        }}
      >
        <Show
          when={displayDataUrl()}
          fallback={<ImageIcon size={12} class="md-inline-img-icon" />}
        >
          {(src) => <img class="md-inline-img-thumb" src={src()} alt={matched()?.name ?? zh.mdInlineImgChip2(props.index)} />}
        </Show>
        <span>{zh.span2}{props.index}</span>
      </button>
      <Show when={displayDataUrl() ? hoverPos() : null}>
        {(pos) => (
          <Portal>
            <div
              class="md-img-hover-popover"
              style={{
                left: `${pos().left}px`,
                top: `${pos().top}px`,
              }}
            >
              <img src={displayDataUrl()} alt={matched()?.name ?? zh.mdInlineImgChip2(props.index)} />
              <div class="md-img-hover-meta">
                <span>{zh.span2}{props.index}</span>
                <span>{matched()?.name ?? ""}</span>
              </div>
            </div>
          </Portal>
        )}
      </Show>
    </>
  );
}

function FileLinkChip(props: {
  label: string;
  path: string;
  lineRange?: string;
  startLine?: number;
  endLine?: number;
  handlers?: FileLinkHandlers;
}): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  const badge = () => fileChipBadge(props.path || props.label);

  onCleanup(() => {
    if (copyTimer !== undefined) clearTimeout(copyTimer);
  });

  function buildInfo(): FileLinkInfo {
    return {
      label: props.label,
      path: props.path,
      lineRange: props.lineRange,
      startLine: props.startLine,
      endLine: props.endLine,
    };
  }

  async function handleClick() {
    const info = buildInfo();
    if (props.handlers?.onOpenFileAtLine) {
      props.handlers.onOpenFileAtLine(info);
    } else if (props.handlers?.onOpenFile) {
      props.handlers.onOpenFile(props.path);
    } else {
      const target = props.lineRange ? `${props.path}#${props.lineRange}` : props.path;
      const ok = await copyText(target);
      if (ok) {
        setCopied(true);
        if (copyTimer !== undefined) clearTimeout(copyTimer);
        copyTimer = setTimeout(() => setCopied(false), 1400);
      }
    }
  }

  function handleContextMenu(event: MouseEvent) {
    if (!props.handlers?.onFileLinkContextMenu) return;
    event.preventDefault();
    props.handlers.onFileLinkContextMenu(buildInfo(), event);
  }

  return (
    <button
      type="button"
      class="md-file-chip"
      title={copied() ? zh.mdFileChip(props.path) : props.lineRange ? `${props.path}#${props.lineRange}` : props.path}
      onClick={() => void handleClick()}
      onContextMenu={handleContextMenu}
    >
      <span class={`md-file-badge tone-${badge().tone}`}>{badge().tag}</span>
      <span class="md-file-label">{props.label}</span>
      <Show when={props.lineRange}>
        <span class="md-file-lines">{props.lineRange}</span>
      </Show>
    </button>
  );
}

function renderInlineNodes(nodes: InlineNode[], handlers?: FileLinkHandlers): JSX.Element {
  return (
    <For each={nodes}>
      {(node) => (
        <Switch>
          <Match when={node.type === "text" && node}>
            {(n) => <>{n().value}</>}
          </Match>
          <Match when={node.type === "br"}>
            <br />
          </Match>
          <Match when={node.type === "code" && node}>
            {(n) => <code class="md-inline-code">{n().value}</code>}
          </Match>
          <Match when={node.type === "strong" && node}>
            {(n) => <strong>{renderInlineNodes(n().children, handlers)}</strong>}
          </Match>
          <Match when={node.type === "em" && node}>
            {(n) => <em>{renderInlineNodes(n().children, handlers)}</em>}
          </Match>
          <Match when={node.type === "del" && node}>
            {(n) => <del>{renderInlineNodes(n().children, handlers)}</del>}
          </Match>
          <Match when={node.type === "link" && node}>
            {(n) => (
              <a
                class="md-link"
                href={n().href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  const href = n().href;
                  if (/^https?:\/\//i.test(href)) {
                    e.preventDefault();
                    if (
                      isLocalLoopbackUrl(href) &&
                      !e.metaKey &&
                      !e.ctrlKey &&
                      handlers?.onOpenInBrowser
                    ) {
                      handlers.onOpenInBrowser(href);
                    } else {
                      void localInvoke("open_external_url", { url: href }).catch(() => {});
                    }
                  }
                }}
              >
                {renderInlineNodes(n().children, handlers)}
              </a>
            )}
          </Match>
          <Match when={node.type === "pendingLink" && node}>
            {(n) => (
              <span class="md-link-pending" aria-disabled="true">
                {renderInlineNodes(n().children, handlers)}
              </span>
            )}
          </Match>
          <Match when={node.type === "math" && node}>
            {(n) => (
              <MathView
                tex={n().tex}
                raw={n().raw}
                display={n().display}
                inlineContext
              />
            )}
          </Match>
          <Match when={node.type === "fileLink" && node}>
            {(n) => (
              <FileLinkChip
                label={n().label}
                path={n().path}
                lineRange={n().lineRange}
                startLine={n().startLine}
                endLine={n().endLine}
                handlers={handlers}
              />
            )}
          </Match>
          <Match when={node.type === "actionLink" && node}>
            {(n) => {
              const displayLabel = () => {
                const raw = n().label.trim();
                if (/^open the swarm ui$/i.test(raw)) return zh.tryParseLink;
                return raw;
              };
              const isConv = () => n().kind === "conversation";
              const isCustomization = () => n().kind === "customization";
              return (
                <button
                  type="button"
                  class="md-action-pill"
                  classList={{
                    "is-swarm": n().kind === "swarm",
                    "is-conv": isConv(),
                    "is-customization": isCustomization(),
                  }}
                  title={
                    isConv()
                      ? zh.mdActionPill(n().target)
                      : isCustomization()
                        ? zh.mdActionPillCustomization(n().target)
                        : zh.mdActionPill2(displayLabel())
                  }
                  onClick={() => {
                    if (isConv()) {
                      handlers?.onOpenConversation?.(n().target);
                    } else if (isCustomization()) {
                      handlers?.onOpenCustomization?.(n().target);
                    } else {
                      handlers?.onOpenSwarm?.(n().target);
                    }
                  }}
                >
                  <Switch fallback={<LayoutGrid size={13} />}>
                    <Match when={isConv()}>
                      <MessageSquare size={13} />
                    </Match>
                    <Match when={isCustomization()}>
                      <Puzzle size={ICON_SIZE.sm} />
                    </Match>
                  </Switch>
                  <span>{displayLabel()}</span>
                  <ArrowUpRight size={12} class="md-action-pill-arrow" />
                </button>
              );
            }}
          </Match>
          <Match when={node.type === "imageRef" && node}>
            {(n) => <InlineImageChip index={n().index} handlers={handlers} />}
          </Match>
          <Match when={node.type === "mdImage" && node}>
            {(n) => (
              <InlineMarkdownImage
                alt={n().alt}
                src={n().src}
                title={n().title}
                handlers={handlers}
              />
            )}
          </Match>
        </Switch>
      )}
    </For>
  );
}

function StreamCursor(): JSX.Element {
  return <span class="md-stream-cursor" aria-hidden="true" />;
}

function CodeBlockCard(props: {
  readingFolds?: ReadingFolds;
  lang: string;
  code: string;
  streamingCursor: boolean;
  collapseThreshold: number;
  headerHint?: string;
  extraHeaderAction?: JSX.Element;
}): JSX.Element {
  const [copied, setCopied] = createSignal(false);
  const [localExpanded, setLocalExpanded] = createSignal(false);
  const expanded = () => props.readingFolds?.read("code") ?? localExpanded();
  const toggleExpanded = () => {
    if (props.readingFolds) props.readingFolds.write("code", !expanded());
    else setLocalExpanded((prev) => !prev);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    if (timer !== undefined) clearTimeout(timer);
  });

  const codeLines = createMemo<CodeToken[][]>((prev) =>
    reuseUnchangedCodeLines(prev, splitTokensIntoLines(tokenizeCode(props.code, props.lang))),
  );
  const lineCount = createMemo(() => (props.code ? props.code.split("\n").length : 0));
  const isCollapsible = createMemo(
    () => !props.streamingCursor && lineCount() > props.collapseThreshold,
  );
  const isCollapsed = createMemo(() => isCollapsible() && !expanded());

  async function handleCopy() {
    const ok = await copyText(props.code);
    if (!ok) return;
    setCopied(true);
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => setCopied(false), 1800);
  }

  return (
    <div class="md-code-card" classList={{ "is-collapsed": isCollapsed() }}>
      <div class="md-code-header">
        <div class="md-code-meta">
          <span class="md-code-lang">{props.lang || "text"}</span>
          <Show when={lineCount() > 1}>
            <span class="md-code-lines">{lineCount()}{zh.mdCodeLines}</span>
          </Show>
          <Show when={props.headerHint}>
            <span class="md-code-hint">{props.headerHint}</span>
          </Show>
        </div>
        <div class="md-code-header-actions">
          <Show when={props.extraHeaderAction}>
            {props.extraHeaderAction}
          </Show>
          <Show when={isCollapsible()}>
            <button
              type="button"
              class="md-code-copy"
              onClick={toggleExpanded}
              aria-expanded={!isCollapsed()}
            >
              <Show when={isCollapsed()} fallback={<ChevronUp size={13} />}>
                <ChevronDown size={13} />
              </Show>
              <span>{isCollapsed() ? commonText.expand : commonText.collapse}</span>
            </button>
          </Show>
          <button
            type="button"
            class="md-code-copy"
            classList={{ copied: copied() }}
            onClick={() => void handleCopy()}
            aria-label={copied() ? zh.mdCodeCopy : zh.mdCodeCopy2}
            title={copied() ? commonText.copied : commonText.copy}
          >
            <Show when={copied()} fallback={<Copy size={13} />}>
              <Check size={13} />
            </Show>
            <span>{copied() ? commonText.copied : commonText.copy}</span>
          </button>
        </div>
      </div>

      <div class="md-code-body" classList={{ "is-collapsed": isCollapsed() }}>
        <pre class="md-code-pre">
          <code class="md-code-content">
            <Index each={codeLines()}>
              {(line) => (
                <For each={line()}>
                  {(tok) =>
                    tok.kind === "plain" ? (
                      <>{tok.text}</>
                    ) : (
                      <span class={`tok-${tok.kind}`}>{tok.text}</span>
                    )
                  }
                </For>
              )}
            </Index>
            <Show when={props.streamingCursor}>
              <StreamCursor />
            </Show>
          </code>
        </pre>
        <Show when={isCollapsed()}>
          <div class="md-code-fade" aria-hidden="true" />
        </Show>
      </div>

      <Show when={isCollapsible()}>
        <button
          type="button"
          class="md-code-collapse-toggle"
          onClick={toggleExpanded}
          aria-expanded={!isCollapsed()}
        >
          <Show
            when={isCollapsed()}
            fallback={
              <>
                <ChevronUp size={13} />
                <span>{zh.span5}</span>
              </>
            }
          >
            <ChevronDown size={13} />
            <span>{zh.span6}{lineCount()}{zh.mdCodeLines}</span>
          </Show>
        </button>
      </Show>
    </div>
  );
}

function CarouselBlockCard(props: {
  readingFolds?: ReadingFolds;
  code: string;
  handlers?: FileLinkHandlers;
  codeCollapseThreshold: number;
}): JSX.Element {
  const slides = createMemo(() =>
    props.code
      .split(/^\s*<!--\s*slide\s*-->\s*$/im)
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
  const [active, setActive] = createSignal(0);

  createEffect(() => {
    const total = slides().length;
    if (total > 0 && active() >= total) {
      setActive(total - 1);
    }
  });

  const currentBlocks = createMemo(() => {
    const list = slides();
    if (list.length === 0) return [];
    const idx = Math.max(0, Math.min(active(), list.length - 1));
    return parseMarkdown(list[idx], Boolean(props.handlers?.disablePluginCards));
  });

  return (
    <div class="md-carousel">
      <div class="md-carousel-head">
        <span class="md-carousel-title">
          {zh.mdCarouselTitle}{slides().length > 0 ? active() + 1 : 0} / {slides().length})
        </span>
        <Show when={slides().length > 1}>
          <div class="md-carousel-nav">
            <button
              type="button"
              class="md-carousel-btn"
              disabled={active() <= 0}
              aria-label={zh.ariaLabel}
              onClick={() => setActive((i) => Math.max(0, i - 1))}
            >
              <ChevronLeft size={14} />
            </button>
            <button
              type="button"
              class="md-carousel-btn"
              disabled={active() >= slides().length - 1}
              aria-label={zh.ariaLabel2}
              onClick={() => setActive((i) => Math.min(slides().length - 1, i + 1))}
            >
              <ChevronRight size={14} />
            </button>
          </div>
        </Show>
      </div>
      <div class="md-carousel-stage">
        <BlockList
          blocks={currentBlocks()}
          readingFolds={childReadingFolds(props.readingFolds, `slide:${active()}`)}
          handlers={props.handlers}
          codeCollapseThreshold={props.codeCollapseThreshold}
        />
      </div>
      <Show when={slides().length > 1}>
        <div class="md-carousel-dots" role="tablist" aria-label={zh.ariaLabel3}>
          <For each={slides()}>
            {(_, idx) => (
              <button
                type="button"
                class="md-carousel-dot"
                classList={{ "is-active": active() === idx() }}
                aria-label={zh.ariaLabel4(idx() + 1)}
                onClick={() => setActive(idx())}
              />
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

function asBlock<T extends BlockNode["type"]>(
  block: BlockNode,
  type: T,
): Extract<BlockNode, { type: T }> | undefined {
  return block.type === type ? (block as Extract<BlockNode, { type: T }>) : undefined;
}

function BlockList(props: {
  readingFolds?: ReadingFolds;
  blocks: BlockNode[];
  showTrailingCursor?: boolean;
  streaming?: boolean;
  handlers?: FileLinkHandlers;
  codeCollapseThreshold: number;
}): JSX.Element {
  return (
    <Index each={props.blocks}>
      {(block, index) => {
        const folds = () => childReadingFolds(props.readingFolds, `block:${index}`);
        const isLast = () => Boolean(props.showTrailingCursor) && index === props.blocks.length - 1;
        return (
          <Switch>
            <Match when={asBlock(block(), "heading")}>
              {(b) => {
                const content = createMemo(() => b().content);
                const inline = () => renderInlineNodes(parseInline(content()), props.handlers);
                return (
                  <Switch>
                    <Match when={b().level === 1}>
                      <h1 class="md-h1">
                        {inline()}
                        <Show when={isLast()}><StreamCursor /></Show>
                      </h1>
                    </Match>
                    <Match when={b().level === 2}>
                      <h2 class="md-h2">
                        {inline()}
                        <Show when={isLast()}><StreamCursor /></Show>
                      </h2>
                    </Match>
                    <Match when={b().level === 3}>
                      <h3 class="md-h3">
                        {inline()}
                        <Show when={isLast()}><StreamCursor /></Show>
                      </h3>
                    </Match>
                    <Match when={b().level === 4}>
                      <h4 class="md-h4">
                        {inline()}
                        <Show when={isLast()}><StreamCursor /></Show>
                      </h4>
                    </Match>
                  </Switch>
                );
              }}
            </Match>

            <Match when={asBlock(block(), "paragraph")}>
              {(b) => {
                const content = createMemo(() => b().content);
                return (
                  <p class="md-p">
                    {renderInlineNodes(parseInline(content()), props.handlers)}
                    <Show when={isLast()}><StreamCursor /></Show>
                  </p>
                );
              }}
            </Match>

            <Match when={asBlock(block(), "code")}>
              {(b) => {
                const normalizedLang = () => b().lang.trim().toLowerCase();
                return (
                  <Switch
                    fallback={
                      <CodeBlockCard
                        readingFolds={folds()}
                        lang={b().lang}
                        code={b().code}
                        streamingCursor={isLast()}
                        collapseThreshold={props.codeCollapseThreshold}
                      />
                    }
                  >
                    <Match when={normalizedLang() === "carousel"}>
                      <CarouselBlockCard
                        readingFolds={folds()}
                        code={b().code}
                        handlers={props.handlers}
                        codeCollapseThreshold={props.codeCollapseThreshold}
                      />
                    </Match>
                    <Match when={normalizedLang() === "mermaid"}>
                      <MermaidBlock
                        code={b().code}
                        streaming={props.streaming}
                        fenceOpen={Boolean(b().unclosed && props.streaming)}
                        labels={props.handlers?.mermaidLabels}
                        onOpenLightbox={props.handlers?.onOpenLightbox}
                        renderFallbackCode={(code, meta) => {
                          const viewDiagramLabel = () =>
                            props.handlers?.mermaidLabels?.viewDiagram ??
                            DEFAULT_MERMAID_BLOCK_LABELS.viewDiagram;
                          return (
                            <CodeBlockCard
                              readingFolds={folds()}
                              lang="mermaid"
                              code={code}
                              streamingCursor={isLast()}
                              collapseThreshold={props.codeCollapseThreshold}
                              headerHint={resolveMermaidFallbackHint(
                                meta,
                                props.handlers?.mermaidLabels,
                              )}
                              extraHeaderAction={
                                meta?.canViewDiagram ? (
                                  <button
                                    type="button"
                                    class="md-code-copy"
                                    onClick={() => meta.onViewDiagram()}
                                    title={viewDiagramLabel()}
                                  >
                                    <Eye size={ICON_SIZE.sm} />
                                    <span>{viewDiagramLabel()}</span>
                                  </button>
                                ) : undefined
                              }
                            />
                          );
                        }}
                      />
                    </Match>
                  </Switch>
                );
              }}
            </Match>

            <Match when={asBlock(block(), "math")}>
              {(b) => (
                <>
                  <MathView tex={b().tex} raw={b().raw} display={true} />
                  <Show when={isLast()}><StreamCursor /></Show>
                </>
              )}
            </Match>

            <Match when={asBlock(block(), "blockquote")}>
              {(b) => (
                <blockquote class="md-blockquote">
                  <BlockList
                    blocks={b().blocks}
                    readingFolds={folds()}
                    showTrailingCursor={isLast()}
                    streaming={props.streaming}
                    handlers={props.handlers}
                    codeCollapseThreshold={props.codeCollapseThreshold}
                  />
                </blockquote>
              )}
            </Match>

            <Match when={block().type === "hr"}>
              <>
                <hr class="md-hr" />
                <Show when={isLast()}><StreamCursor /></Show>
              </>
            </Match>

            <Match when={asBlock(block(), "list")}>
              {(b) => {
                const renderItems = () => (
                  <Index each={b().items}>
                    {(item, itemIdx) => {
                      const isLastItem = () => isLast() && itemIdx === b().items.length - 1;
                      const hasChildren = () => item().children.length > 0;
                      const content = createMemo(() => item().content);
                      return (
                        <li class="md-li" classList={{ "is-task": item().checked !== null }}>
                          <Show when={item().checked !== null}>
                            <span
                              class="md-task-box"
                              classList={{ checked: Boolean(item().checked) }}
                              aria-label={item().checked ? commonText.completed : zh.mdTaskBox2}
                            >
                              <Show when={item().checked}>
                                <Check size={10} strokeWidth={2.75} />
                              </Show>
                            </span>
                          </Show>
                          <div class="md-li-body">
                            <span class="md-li-text" classList={{ "is-done": item().checked === true }}>
                              {renderInlineNodes(parseInline(content()), props.handlers)}
                              <Show when={isLastItem() && !hasChildren()}><StreamCursor /></Show>
                            </span>
                            <Show when={hasChildren()}>
                              <BlockList
                                blocks={item().children}
                                readingFolds={childReadingFolds(folds(), `item:${itemIdx}`)}
                                showTrailingCursor={isLastItem()}
                                streaming={props.streaming}
                                handlers={props.handlers}
                                codeCollapseThreshold={props.codeCollapseThreshold}
                              />
                            </Show>
                          </div>
                        </li>
                      );
                    }}
                  </Index>
                );

                return (
                  <Show
                    when={b().ordered}
                    fallback={
                      <ul
                        class="md-ul"
                        classList={{ "has-tasks": b().items.some((it) => it.checked !== null) }}
                      >
                        {renderItems()}
                      </ul>
                    }
                  >
                    <ol class="md-ol" start={b().start !== 1 ? b().start : undefined}>
                      {renderItems()}
                    </ol>
                  </Show>
                );
              }}
            </Match>

            <Match when={asBlock(block(), "table")}>
              {(b) => (
                <>
                  <div class="md-table-wrap">
                    <table class="md-table">
                      <thead>
                        <tr>
                          <Index each={b().headers}>
                            {(cell, colIdx) => (
                              <th style={{ "text-align": b().aligns[colIdx] ?? "left" }}>
                                {renderInlineNodes(parseInline(cell()), props.handlers)}
                              </th>
                            )}
                          </Index>
                        </tr>
                      </thead>
                      <tbody>
                        <Index each={b().rows}>
                          {(row) => (
                            <tr>
                              <Index each={row()}>
                                {(cell, colIdx) => (
                                  <td style={{ "text-align": b().aligns[colIdx] ?? "left" }}>
                                    {renderInlineNodes(parseInline(cell()), props.handlers)}
                                  </td>
                                )}
                              </Index>
                            </tr>
                          )}
                        </Index>
                      </tbody>
                    </table>
                  </div>
                  <Show when={isLast()}><StreamCursor /></Show>
                </>
              )}
            </Match>

            <Match when={asBlock(block(), "pluginCard")}>
              {(b) => (
                <div class="md-plugin-card-block">
                  <LsPluginCard
                    host={props.handlers?.host}
                    catalogId={b().catalogId}
                    onOpenCustomization={props.handlers?.onOpenCustomization}
                  />
                  <Show when={isLast()}><StreamCursor /></Show>
                </div>
              )}
            </Match>
          </Switch>
        );
      }}
    </Index>
  );
}

// Next-button suggestion extraction ([next-button:TEXT])
const NEXT_BUTTON_RE = /\[next-button:([^\]\r\n]+)\]/g;
const NEXT_BUTTON_LINE_RE = /^(?:\s*\[next-button:[^\]\r\n]+\])+\s*$/;
const PARTIAL_NEXT_BUTTON_RE = /(?:\s*\[next-button:[^\]\r\n]*)$/;

export function extractNextButtons(
  raw: string,
  streaming = false,
): { body: string; suggestions: string[] } {
  if (!raw || !raw.includes("[next-button:")) return { body: raw, suggestions: [] };

  // Check if we are currently inside an unclosed fenced code block
  let inFence = false;
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
    }
  }
  if (inFence) {
    return { body: raw, suggestions: [] };
  }

  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") {
    end -= 1;
  }
  if (end === 0) {
    return { body: raw, suggestions: [] };
  }

  const lastLine = lines[end - 1];
  const suggestions: string[] = [];
  if (NEXT_BUTTON_LINE_RE.test(lastLine)) {
    for (const match of lastLine.matchAll(NEXT_BUTTON_RE)) {
      const text = match[1]?.trim();
      if (text && !suggestions.includes(text)) {
        suggestions.push(text);
      }
    }
    let bodyEnd = end - 1;
    while (bodyEnd > 0 && lines[bodyEnd - 1].trim() === "") {
      bodyEnd -= 1;
    }
    return {
      body: lines.slice(0, bodyEnd).join("\n"),
      suggestions,
    };
  }

  if (streaming && lastLine.includes("[next-button:")) {
    const cleanedLast = lastLine.replace(NEXT_BUTTON_RE, "").replace(PARTIAL_NEXT_BUTTON_RE, "").trimEnd();
    const nextLines = lines.slice(0, end - 1);
    if (cleanedLast) nextLines.push(cleanedLast);
    return { body: nextLines.join("\n"), suggestions: [] };
  }

  return { body: raw, suggestions: [] };
}

// Public Component
export function MarkdownMessage(props: MarkdownMessageProps): JSX.Element {
  const [copiedMd, setCopiedMd] = createSignal(false);
  const [editing, setEditing] = createSignal(false);
  const emptyEdit = (): ComposerDraft => ({ rawText: "", images: [], quotes: [], pastedBlocks: [] });
  const [editDraft, setEditDraft] = createSignal<ComposerDraft>(emptyEdit());
  const [fallbackLightboxItem, setFallbackLightboxItem] = createSignal<LightboxItem | null>(null);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const handleOpenLightbox = (item: LightboxItem) => {
    if (props.onOpenLightbox) {
      props.onOpenLightbox(item);
    } else {
      setFallbackLightboxItem(item);
    }
  };

  onCleanup(() => {
    if (copyTimer !== undefined) clearTimeout(copyTimer);
  });

  const parsed = createMemo(() => {
    const raw = props.text ?? "";
    const normalized =
      props.role === "user" ? raw : normalizeActionDirectives(raw);
    return extractNextButtons(normalized, Boolean(props.streaming));
  });
  const skillExtract = createMemo(() =>
    props.role === "user"
      ? extractUserDirectives(parsed().body)
      : {
          slashCommand: null as ExtractedSlashCommand | null,
          skills: [] as ExtractedSkillTag[],
          cleanBody: parsed().body,
          plainCopy: parsed().body,
        },
  );
  const blocks = createMemo<BlockNode[]>((prev) => {
    const cleanBody = skillExtract().cleanBody;
    const isStreaming = Boolean(props.streaming);
    const katex = isStreaming ? katexModule() : null;
    const source = isStreaming
      ? completeStreamingMarkdown(
          cleanBody,
          katex
            ? {
                validateTex: (tex, displayMode) => {
                  try {
                    katex.renderToString(tex, {
                      displayMode,
                      throwOnError: true,
                      strict: false,
                    });
                    return true;
                  } catch {
                    return false;
                  }
                },
              }
            : undefined,
        )
      : cleanBody;
    return reuseUnchangedBlocks(prev, parseMarkdown(source, Boolean(props.disablePluginCards)));
  });
  const suggestions = () =>
    props.showSuggestions && !props.streaming ? parsed().suggestions : [];

  // Stable proxy object so BlockList never re-renders untouched inline blocks when props update during streaming.
  const fileHandlers: FileLinkHandlers = {
    get host() { return props.host; },
    get project() { return props.project; },
    get onOpenFile() { return props.onOpenFile; },
    get onOpenFileAtLine() { return props.onOpenFileAtLine; },
    get onFileLinkContextMenu() { return props.onFileLinkContextMenu; },
    get onOpenSwarm() { return props.onOpenSwarm; },
    get onOpenConversation() { return props.onOpenConversation; },
    get onOpenCustomization() { return props.onOpenCustomization; },
    get disablePluginCards() { return props.disablePluginCards; },
    get onOpenInBrowser() { return props.onOpenInBrowser; },
    get images() { return props.images; },
    get onOpenLightbox() { return handleOpenLightbox; },
    get mermaidLabels() { return props.mermaidLabels; },
  };

  // Only show compact inline chips below text for attached images not already referenced inline as [Image #N].
  const unreferencedImages = createMemo<readonly MessageImage[]>(() => {
    const list = props.images;
    if (!list || list.length === 0) return [];
    const body = parsed().body;
    const inlineNums = new Set<number>();
    for (const m of body.matchAll(/\[Image #(\d+)(?::[^\]\r\n]+)?\]/g)) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isInteger(n) && n > 0) inlineNums.add(n);
    }
    return list.filter((img, i) => !inlineNums.has(img.index) && !inlineNums.has(i + 1));
  });

  const collapseThreshold = () => props.codeCollapseLineThreshold ?? DEFAULT_CODE_COLLAPSE_LINES;

  const isUserRole = () => props.role === "user";

  const canEditResend = createMemo(
    () => Boolean(props.onEditResend) && (props.role === undefined || props.role === "user"),
  );

  const hasActionBar = createMemo(
    () =>
      !props.streaming &&
      (Boolean(props.showActions) ||
        Boolean(props.onCopyMarkdown) ||
        Boolean(props.onQuote) ||
        Boolean(props.onAskBtw) ||
        Boolean(props.onForkHere) ||
        canEditResend()),
  );

  async function handleCopyMarkdown() {
    const raw = skillExtract().plainCopy;
    const ok = await copyText(raw);
    if (ok) {
      setCopiedMd(true);
      if (copyTimer !== undefined) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => setCopiedMd(false), 1800);
    }
    props.onCopyMarkdown?.(raw);
  }

  function startInlineEdit() {
    let nextId = 0;
    const host = props.host?.trim() ?? "";
    const project = props.project?.trim() ?? "";
    const hydratedImages = (props.images ?? []).map((img) => {
      if (img.dataUrl || !img.path?.trim() || !host) return img;
      const cached = getCachedInlineImage(`${host}::${project}::${img.path.trim()}`);
      return cached?.dataUrl ? { ...img, dataUrl: cached.dataUrl } : img;
    });
    const draft = composerDraftFromMessageEdit(skillExtract().plainCopy, hydratedImages, () => `history-image-${++nextId}`);
    setEditDraft(draft);
    setEditing(true);
  }

  function cancelInlineEdit() {
    setEditing(false);
    setEditDraft(emptyEdit());
  }

  function submitInlineEdit(payload: ComposerSendPayload) {
    if (!payload.text.trim() && !payload.images.length) return;
    cancelInlineEdit();
    props.onEditResend?.(payload);
  }

  return (
    <div
      class="md-message"
      classList={{
        "is-user": isUserRole(),
        "is-assistant": props.role === "assistant",
        "is-streaming": Boolean(props.streaming),
        "has-action-bar": hasActionBar(),
        "is-editing": editing(),
      }}
    >
      <Show
        when={!editing()}
        fallback={
          <div class="md-inline-editor">
            <p class="md-inline-editor-hint">{zh.editResendImpact}</p>
            <ChatComposer
              value={editDraft().rawText}
              onInput={(rawText) => setEditDraft((prev) => ({ ...prev, rawText }))}
              ordered={editDraft().ordered}
              onOrderedChange={(ordered) => setEditDraft((prev) => ({ ...prev, ordered }))}
              images={editDraft().images}
              onImagesChange={(images) => setEditDraft((prev) => ({ ...prev, images }))}
              quotes={editDraft().quotes}
              onQuotesChange={(quotes) => setEditDraft((prev) => ({ ...prev, quotes }))}
              pastedBlocks={editDraft().pastedBlocks}
              onPastedBlocksChange={(pastedBlocks) => setEditDraft((prev) => ({ ...prev, pastedBlocks }))}
              onSend={() => {}}
              onSendPayload={submitInlineEdit}
              onCancelEdit={cancelInlineEdit}
              onStop={() => {}}
              disabled={!props.onEditResend}
              canSend={Boolean(editDraft().rawText.trim() || editDraft().images.length || editDraft().pastedBlocks.length || editDraft().quotes.length)}
              pending={false}
              stopping={false}
              models={[]}
              selectedModel=""
              onSelectModel={() => {}}
              slashCommands={props.editComposerContext?.slashCommands}
              fileCandidates={props.editComposerContext?.fileCandidates}
              mentionScope={props.editComposerContext?.mentionScope}
              mentionConversationKey={props.editComposerContext?.mentionConversationKey}
              mentionConversations={props.editComposerContext?.mentionConversations}
              longPasteThreshold={props.editComposerContext?.longPasteThreshold}
              onOpenFileCitation={props.editComposerContext?.onOpenFileCitation}
              sendShortcut="ctrl_enter"
              placeholder={zh.span8}
              inputAriaLabel={zh.span8}
              modelAriaLabel=""
              loadingModelsLabel=""
              sendLabel={zh.span8}
              stopLabel=""
              stoppingLabel=""
              connectionModeLabel=""
              enterHintLabel={zh.mdInlineEditorHint}
              inputRef={(el) => queueMicrotask(() => {
                if (el.isConnected) el.focus();
              })}
            />
          </div>
        }
      >
        <div class="md-message-content">
          <Show when={skillExtract().slashCommand || skillExtract().skills.length > 0}>
            <div class="md-user-skills">
              <Show when={skillExtract().slashCommand}>
                {(cmd) => {
                  const desc = () => lookupSlashCommandDescription(cmd().token, props.slashCommands);
                  return (
                    <span
                      class="md-slash-chip"
                      title={desc() ? `${cmd().token} - ${desc()}` : cmd().token}
                    >
                      <span class="md-slash-chip-slash">/</span>
                      <span class="md-slash-chip-name">{cmd().name}</span>
                    </span>
                  );
                }}
              </Show>
              <For each={skillExtract().skills}>
                {(skill) => (
                  <span
                    class="md-skill-chip"
                    title={skill.path ? zh.mdSkillChip(skill.path) : zh.mdSkillChip2(skill.name)}
                  >
                    <Sparkles size={11} />
                    <span>/{skill.name}</span>
                  </span>
                )}
              </For>
            </div>
          </Show>
          <Show
            when={blocks().length > 0}
            fallback={
              <Show when={props.streaming}>
                <StreamCursor />
              </Show>
            }
          >
            <BlockList
              blocks={blocks()}
              readingFolds={props.readingFolds}
              showTrailingCursor={Boolean(props.streaming)}
              streaming={Boolean(props.streaming)}
              handlers={fileHandlers}
              codeCollapseThreshold={collapseThreshold()}
            />
          </Show>

          <Show when={unreferencedImages().length > 0}>
            <div class="md-image-gallery" aria-label={zh.ariaLabel5}>
              <For each={unreferencedImages()}>
                {(img) => <InlineImageChip index={img.index} handlers={fileHandlers} />}
              </For>
            </div>
          </Show>

          <Show when={suggestions().length > 0}>
            <div class="md-next-buttons" role="group" aria-label={zh.ariaLabel6}>
              <Index each={suggestions()}>
                {(label) => (
                  <button
                    type="button"
                    class="md-next-button"
                    onClick={() => props.onSelectSuggestion?.(label())}
                  >
                    {label()}
                  </button>
                )}
              </Index>
            </div>
          </Show>
        </div>

        <Show when={fallbackLightboxItem()}>
          {(item) => (
            <LightboxModal
              item={item()}
              onClose={() => setFallbackLightboxItem(null)}
              labels={lightboxText}
            />
          )}
        </Show>

        <Show when={hasActionBar()}>
          <div
            class="md-message-actions"
            classList={{ "is-user": isUserRole(), "is-visible": copiedMd() }}
            role="toolbar"
            aria-label={zh.ariaLabel8}
          >
            <button
              type="button"
              class="md-action-icon-btn"
              classList={{ "is-copied": copiedMd() }}
              title={copiedMd() ? commonText.copied : commonText.copy}
              aria-label={copiedMd() ? commonText.copied : commonText.copy}
              onClick={() => void handleCopyMarkdown()}
            >
              <Show when={copiedMd()} fallback={<Copy size={13} strokeWidth={1.9} />}>
                <Check size={13} strokeWidth={2.1} />
              </Show>
            </button>

            <Show when={props.onQuote}>
              <button
                type="button"
                class="md-action-icon-btn"
                title={zh.title2}
                aria-label={zh.title2}
                onClick={() => props.onQuote?.(skillExtract().plainCopy)}
              >
                <Quote size={13} strokeWidth={1.9} />
              </button>
            </Show>

            <Show when={props.onAskBtw}>
              <button
                type="button"
                class="md-action-icon-btn"
                title={zh.title3}
                aria-label={zh.title3}
                onClick={() => props.onAskBtw?.(skillExtract().plainCopy)}
              >
                <CornerDownRight size={13} strokeWidth={1.9} />
              </button>
            </Show>

            <Show when={canEditResend()}>
              <button
                type="button"
                class="md-action-icon-btn"
                title={zh.title4}
                aria-label={zh.title4}
                onClick={startInlineEdit}
              >
                <Pencil size={13} strokeWidth={1.9} />
              </button>
            </Show>

            <Show when={props.onForkHere}>
              <button
                type="button"
                class="md-action-icon-btn"
                title={zh.title5}
                aria-label={zh.title5}
                onClick={() => props.onForkHere?.()}
              >
                <GitFork size={13} strokeWidth={1.9} />
              </button>
            </Show>
          </div>
        </Show>
      </Show>
    </div>
  );
}
