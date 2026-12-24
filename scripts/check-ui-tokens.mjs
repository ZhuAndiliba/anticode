#!/usr/bin/env node
// AntiCode 全局 UI 规范静态检查与基线增量防反弹护栏（零外部依赖，纯 Node ESM）
// 用法：
//   node scripts/check-ui-tokens.mjs                   # 增量基线模式（默认，供 npm run lint:ui）
//   node scripts/check-ui-tokens.mjs --update-baseline # 生成/收紧 scripts/ui-tokens-baseline.json
//   node scripts/check-ui-tokens.mjs --strict          # 全量零容忍模式（忽略基线）
//   node scripts/check-ui-tokens.mjs --summary         # 输出按规则与按文件汇总表

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");
export const SRC_DIR = path.join(REPO_ROOT, "src");
export const TOKENS_CSS_PATH = path.join(SRC_DIR, "styles", "tokens.css");
export const PRIMITIVES_CSS_PATH = path.join(SRC_DIR, "styles", "primitives.css");
export const BASELINE_PATH = path.join(__dirname, "ui-tokens-baseline.json");

export const RULE_IDS = [
  "undefined-css-var",
  "hardcoded-font-size",
  "hardcoded-border-radius",
  "nonstandard-icon-size",
];

const RULE_LABELS = {
  "undefined-css-var": "未定义的 CSS 变量",
  "hardcoded-font-size": "硬编码 px 字号",
  "hardcoded-border-radius": "硬编码非标圆角",
  "nonstandard-icon-size": "非标准 Lucide 图标尺寸",
};

// 受控设计标尺前缀：这些前缀的变量只能以 tokens.css / primitives.css 的定义为权威来源
const STRICT_TOKEN_PREFIXES = [
  "--text-",
  "--space-",
  "--control-h-",
  "--topbar-h",
  "--icon-",
  "--radius-",
  "--dur-",
  "--ease-",
  "--shadow-",
  "--bg-",
  "--border-",
  "--accent",
  "--btn-",
  "--success",
  "--warn",
  "--danger",
  "--font-",
  "--line-control",
  "--weight-",
  "--focus-",
  "--tool-panel-",
  "--shimmer-",
  "--chat-font-",
  "--chat-line-",
  "--code-font-",
  "--code-line-",
];

const ALLOWED_ICON_SIZES = new Set([12, 14, 16, 20]);
const ICON_SIZE_SCALE = [
  { px: 12, token: "ICON_SIZE.xs" },
  { px: 14, token: "ICON_SIZE.sm" },
  { px: 16, token: "ICON_SIZE.md" },
  { px: 20, token: "ICON_SIZE.lg" },
];

const EXCLUDED_CSS_REL = new Set([
  "src/styles/tokens.css",
  "src/styles/primitives.css",
]);

const ALLOWED_FONT_KEYWORDS = new Set([
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
  "0",
  "0px",
]);

const ALLOWED_RADIUS_TOKENS = new Set([
  "0",
  "0px",
  "50%",
  "100%",
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
  "none",
]);

function toPosixRel(absPath, root = REPO_ROOT) {
  return path.relative(root, absPath).split(path.sep).join("/");
}

function walkFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(abs, exts, out);
    } else if (exts.some((ext) => ent.name.endsWith(ext))) {
      out.push(abs);
    }
  }
  return out;
}

/**
 * 清除 CSS 注释但保留原字符长度与换行，保证行号与列偏移 100% 精确。
 */
export function stripCssCommentsPreserveLines(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) =>
    match.replace(/[^\n]/g, " "),
  );
}

/**
 * 预计算每行起始偏移，供二分查找快速把字符索引转为 1-based 行号。
 */
function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

/**
 * 从 tokens.css（及可选 primitives.css）提取权威变量定义与像素标尺表。
 */
export function loadTokenRegistry(root = REPO_ROOT) {
  const tokenDefs = new Set();
  const fontScale = []; // [{ px, varName }]
  const radiusScale = []; // [{ px, varName }]

  const files = [
    path.join(root, "src/styles/tokens.css"),
    path.join(root, "src/styles/primitives.css"),
  ];

  const seenFontVars = new Set();
  const seenRadiusVars = new Set();

  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const raw = stripCssCommentsPreserveLines(fs.readFileSync(file, "utf8"));
    for (const m of raw.matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}]+);/g)) {
      const name = m[1];
      const val = m[2].trim();
      tokenDefs.add(name);

      if (
        (name.startsWith("--text-") ||
          name === "--chat-font-size" ||
          name === "--code-font-size") &&
        !seenFontVars.has(name)
      ) {
        const pxMatch = val.match(/^(\d+(?:\.\d+)?)px$/);
        if (pxMatch) {
          seenFontVars.add(name);
          fontScale.push({ px: Number(pxMatch[1]), varName: name });
        }
      }

      if (name.startsWith("--radius-") && !seenRadiusVars.has(name)) {
        const pxMatch = val.match(/^(\d+(?:\.\d+)?)px$/);
        if (pxMatch) {
          seenRadiusVars.add(name);
          radiusScale.push({ px: Number(pxMatch[1]), varName: name });
        }
      }
    }
  }

  fontScale.sort((a, b) => a.px - b.px);
  radiusScale.sort((a, b) => a.px - b.px);

  return { tokenDefs, fontScale, radiusScale };
}

/**
 * 收集 src/ 内非标尺局部 CSS 变量定义（含 CSS 内局部赋值和 TS/TSX 中写入的动态布局变量）。
 */
function collectLocalCssVars(root = REPO_ROOT) {
  const localDefs = new Set();
  const srcDir = path.join(root, "src");

  for (const cssFile of walkFiles(srcDir, [".css"])) {
    const clean = stripCssCommentsPreserveLines(fs.readFileSync(cssFile, "utf8"));
    for (const m of clean.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
      localDefs.add(m[1]);
    }
  }

  for (const tsFile of walkFiles(srcDir, [".ts", ".tsx"])) {
    const content = fs.readFileSync(tsFile, "utf8");
    for (const m of content.matchAll(/["'](--[a-zA-Z0-9_-]+)["']/g)) {
      localDefs.add(m[1]);
    }
  }

  return localDefs;
}

function isStrictTokenPrefix(varName) {
  return STRICT_TOKEN_PREFIXES.some((prefix) => varName.startsWith(prefix));
}

function suggestFontToken(pxValue, fontScale) {
  if (fontScale.length === 0) return "var(--text-sm)";
  // 优先匹配常规主阶梯 --text-*（跳过兼容别名 --text-2xs）
  const textTokens = fontScale.filter(
    (item) => item.varName.startsWith("--text-") && item.varName !== "--text-2xs",
  );
  const pool = textTokens.length > 0 ? textTokens : fontScale;

  let best = pool[0];
  let bestDiff = Math.abs(pxValue - best.px);
  for (const item of pool) {
    const diff = Math.abs(pxValue - item.px);
    if (diff < bestDiff) {
      best = item;
      bestDiff = diff;
    }
  }

  const chatToken = fontScale.find((item) => item.varName === "--chat-font-size");
  if (chatToken && Math.abs(pxValue - chatToken.px) <= 0.6) {
    return `var(--chat-font-size)（正文阅读）或 var(${best.varName})`;
  }
  return `var(${best.varName}) (${best.px}px)`;
}

function suggestRadiusToken(pxValue, radiusScale) {
  if (pxValue >= 99) return "var(--radius-pill)";
  if (radiusScale.length === 0) return "var(--radius-sm)";
  const finite = radiusScale.filter((item) => item.px < 99);
  const pool = finite.length > 0 ? finite : radiusScale;

  let best = pool[0];
  let bestDiff = Math.abs(pxValue - best.px);
  for (const item of pool) {
    const diff = Math.abs(pxValue - item.px);
    if (diff < bestDiff) {
      best = item;
      bestDiff = diff;
    }
  }
  return `var(${best.varName}) (${best.px}px)`;
}

function suggestUndefinedVar(varName, tokenDefs) {
  if (varName === "--text-2xs" && tokenDefs.has("--text-xs")) {
    return "var(--text-xs)";
  }
  const prefixMatch = varName.match(/^(--[a-z]+-)/);
  if (prefixMatch) {
    const prefix = prefixMatch[1];
    const candidates = [...tokenDefs].filter((v) => v.startsWith(prefix)).slice(0, 5);
    if (candidates.length > 0) {
      return `tokens.css 中可用变量：${candidates.join(", ")}`;
    }
  }
  return "请检查拼写或在 src/styles/tokens.css 中正式定义该变量";
}

function suggestIconSize(pxValue) {
  let best = ICON_SIZE_SCALE[0];
  let bestDiff = Math.abs(pxValue - best.px);
  for (const item of ICON_SIZE_SCALE) {
    const diff = Math.abs(pxValue - item.px);
    if (diff < bestDiff) {
      best = item;
      bestDiff = diff;
    }
  }
  return `size={${best.px}} 或 size={${best.token}}`;
}

/**
 * 校验单个 CSS 文件，返回违规数组。
 */
export function scanCssContent(relPath, content, registry, localDefs) {
  const violations = [];
  const clean = stripCssCommentsPreserveLines(content);
  const lineStarts = buildLineStarts(clean);

  // 规则 1：禁止未定义的 CSS 变量
  for (const m of clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
    const varName = m[1];
    const definedInTokens = registry.tokenDefs.has(varName);
    const definedLocally = localDefs.has(varName);

    const isUndefined = isStrictTokenPrefix(varName)
      ? !definedInTokens
      : !definedInTokens && !definedLocally;

    if (isUndefined) {
      violations.push({
        file: relPath,
        line: offsetToLine(lineStarts, m.index),
        rule: "undefined-css-var",
        snippet: `var(${varName})`,
        message: `引用了未定义的 CSS 变量 ${varName}`,
        suggestion: suggestUndefinedVar(varName, registry.tokenDefs),
      });
    }
  }

  // 规则 2：禁止硬编码小数像素字号及硬编码 px font-size
  for (const m of clean.matchAll(/(?:^|[;{\s])font-size\s*:\s*([^;{}]+)/g)) {
    const rawVal = m[1].trim().replace(/\s*!important\s*$/i, "").trim();
    const line = offsetToLine(lineStarts, m.index + m[0].indexOf("font-size"));

    if (ALLOWED_FONT_KEYWORDS.has(rawVal)) continue;
    // 允许直接引用 CSS 变量或基于 CSS 变量的 calc()（例如 calc(var(--code-font-size, 13px) * 0.94)）
    if (/^var\(--/.test(rawVal)) continue;
    if (/^calc\([\s\S]*var\(--/.test(rawVal)) continue;
    // 允许纯相对单位（em / rem / % / clamp 不含裸小数 px）
    if (!/\d+(?:\.\d+)?px\b/i.test(rawVal)) continue;

    const decimalPx = rawVal.match(/(\d+\.\d+)px\b/i);
    const anyPx = rawVal.match(/(\d+(?:\.\d+)?)px\b/i);
    const numVal = anyPx ? Number(anyPx[1]) : 13;

    violations.push({
      file: relPath,
      line,
      rule: "hardcoded-font-size",
      snippet: `font-size: ${rawVal}`,
      message: decimalPx
        ? `禁止硬编码小数像素字号 ${decimalPx[0]}`
        : `禁止硬编码 px 字号 ${rawVal}`,
      suggestion: `建议替换为 ${suggestFontToken(numVal, registry.fontScale)}`,
    });
  }

  // 规则 3：禁止硬编码非标 border-radius
  for (const m of clean.matchAll(
    /(?:^|[;{\s])(border(?:-(?:top|bottom)-(?:left|right))?-radius)\s*:\s*([^;{}]+)/g,
  )) {
    const propName = m[1];
    const rawVal = m[2].trim().replace(/\s*!important\s*$/i, "").trim();
    const line = offsetToLine(lineStarts, m.index + m[0].indexOf(propName));

    // 移除合法的 var(--radius-...) / calc(...var(--radius-...)...) 后再检查剩余项
    const withoutVar = rawVal
      .replace(/calc\([^)]*var\(--radius-[a-zA-Z0-9_-]+[^)]*\)[^)]*\)/g, " ")
      .replace(/var\(\s*--radius-[a-zA-Z0-9_-]+(?:\s*,[^)]+)?\)/g, " ")
      .replace(/\//g, " ");

    const leftoverTokens = withoutVar
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);

    const badTokens = leftoverTokens.filter((t) => !ALLOWED_RADIUS_TOKENS.has(t));
    if (badTokens.length === 0) continue;

    // 忽略引用了非 --radius- 变量的表达式（变量存在性已由规则 1 守护）
    const nonVarBad = badTokens.filter((t) => !t.startsWith("var("));
    if (nonVarBad.length === 0) continue;

    const pxMatch = nonVarBad.join(" ").match(/(\d+(?:\.\d+)?)px\b/i);
    const suggestion = pxMatch
      ? `建议替换为 ${suggestRadiusToken(Number(pxMatch[1]), registry.radiusScale)}`
      : "建议替换为 var(--radius-xs / sm / md / lg / xl / pill) 或 0 / 50%";

    violations.push({
      file: relPath,
      line,
      rule: "hardcoded-border-radius",
      snippet: `${propName}: ${rawVal}`,
      message: `禁止硬编码圆角值 ${rawVal}`,
      suggestion,
    });
  }

  return violations;
}

/**
 * 从 TSX 源码中提取从 "lucide-solid" 导入的所有本地组件名。
 */
function extractLucideIconNames(source) {
  const names = new Set();
  const re =
    /import\s+(?!type\b)\{([\s\S]*?)\}\s*from\s*["']lucide-solid["']/g;

  for (const m of source.matchAll(re)) {
    const body = m[1]
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    for (const part of body.split(",")) {
      const cleaned = part.trim();
      if (!cleaned || /^type\s+/.test(cleaned)) continue;
      const asMatch = cleaned.match(/\bas\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
      const localName = asMatch ? asMatch[1] : cleaned.split(/\s+/)[0];
      if (/^[A-Z]/.test(localName)) names.add(localName);
    }
  }
  return names;
}

/**
 * 读取从 `<TagName` 开始的完整 JSX 开标签内容（正确跳过字符串、注释与嵌套 `{...}`）。
 */
function readJsxOpenTagAttrs(source, attrStart) {
  let i = attrStart;
  let braceDepth = 0;
  let quote = null;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      const nl = source.indexOf("\n", i + 2);
      if (nl === -1) return null;
      i = nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) return null;
      i = end + 2;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }

    if (ch === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }

    if (braceDepth === 0 && ch === ">") {
      return {
        attrs: source.slice(attrStart, i),
        end: i + 1,
      };
    }
    i += 1;
  }
  return null;
}

/**
 * 从 JSX 开标签属性串中提取 `size` 属性的值及相对偏移。
 */
function findSizeAttrInTag(attrs) {
  let i = 0;
  let braceDepth = 0;
  let quote = null;

  while (i < attrs.length) {
    const ch = attrs[i];
    if (quote) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }

    if (braceDepth === 0 && attrs.startsWith("size", i)) {
      const prev = i > 0 ? attrs[i - 1] : " ";
      const afterKey = i + 4;
      if (!/[A-Za-z0-9_$-]/.test(prev)) {
        let j = afterKey;
        while (j < attrs.length && /\s/.test(attrs[j])) j += 1;
        if (attrs[j] === "=") {
          j += 1;
          while (j < attrs.length && /\s/.test(attrs[j])) j += 1;
          if (attrs[j] === "{") {
            let depth = 1;
            let k = j + 1;
            let q = null;
            while (k < attrs.length && depth > 0) {
              const c = attrs[k];
              if (q) {
                if (c === "\\") {
                  k += 2;
                  continue;
                }
                if (c === q) q = null;
              } else if (c === '"' || c === "'" || c === "`") {
                q = c;
              } else if (c === "{") {
                depth += 1;
              } else if (c === "}") {
                depth -= 1;
              }
              k += 1;
            }
            return {
              kind: "expr",
              raw: attrs.slice(j + 1, k - 1).trim(),
              offset: i,
            };
          }
          if (attrs[j] === '"' || attrs[j] === "'") {
            const q = attrs[j];
            let k = j + 1;
            while (k < attrs.length && attrs[k] !== q) k += 1;
            return {
              kind: "string",
              raw: attrs.slice(j + 1, k).trim(),
              offset: i,
            };
          }
        }
      }
    }
    i += 1;
  }
  return null;
}

/**
 * 清除 JS/TS 注释（保留字符串与原换行），保证 JSX 扫描不被注释里的示例代码误触发且行号准确。
 */
function stripTsCommentsPreserveLines(source) {
  let out = "";
  let i = 0;
  let quote = null;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * 校验单个 TSX 文件中 lucide-solid 图标的 size 属性。
 */
export function scanTsxContent(relPath, content) {
  if (!content.includes("lucide-solid")) return [];
  const clean = stripTsCommentsPreserveLines(content);
  const iconNames = extractLucideIconNames(clean);
  if (iconNames.size === 0) return [];

  const violations = [];
  const lineStarts = buildLineStarts(clean);
  const tagRe = /<([A-Z][A-Za-z0-9_]*)(?=[\s/>])/g;

  for (const m of clean.matchAll(tagRe)) {
    const iconName = m[1];
    if (!iconNames.has(iconName)) continue;

    const attrStart = m.index + m[0].length;
    const parsed = readJsxOpenTagAttrs(clean, attrStart);
    if (!parsed) continue;

    const sizeAttr = findSizeAttrInTag(parsed.attrs);
    if (!sizeAttr) continue;

    const line = offsetToLine(lineStarts, attrStart + sizeAttr.offset);

    if (sizeAttr.kind === "string") {
      const parsedNum = Number(sizeAttr.raw);
      const suggestion = Number.isFinite(parsedNum)
        ? suggestIconSize(parsedNum)
        : "使用标准 4 档：12 / 14 / 16 / 20 或 ICON_SIZE.{xs,sm,md,lg}";
      violations.push({
        file: relPath,
        line,
        rule: "nonstandard-icon-size",
        snippet: `<${iconName} size="${sizeAttr.raw}" />`,
        message: `Lucide 图标 <${iconName}> 禁止使用字符串字面量 size="${sizeAttr.raw}"`,
        suggestion: `建议替换为 ${suggestion}`,
      });
      continue;
    }

    const expr = sizeAttr.raw;
    // 剔除字符串字面量后再提取表达式中的独立数字字面量
    const exprNoStrings = expr.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, " ");
    const numericLiterals = [
      ...exprNoStrings.matchAll(/(?<![A-Za-z0-9_$.])\d+(?:\.\d+)?(?![A-Za-z0-9_$])/g),
    ].map((numMatch) => Number(numMatch[0]));

    if (numericLiterals.length === 0) continue;

    const badNums = numericLiterals.filter((n) => !ALLOWED_ICON_SIZES.has(n));
    if (badNums.length === 0) continue;

    const suggestions = badNums
      .map((n) => `${n} → ${suggestIconSize(n)}`)
      .join("；");

    violations.push({
      file: relPath,
      line,
      rule: "nonstandard-icon-size",
      snippet: `<${iconName} size={${expr}} />`,
      message: `Lucide 图标 <${iconName}> 使用了非标准尺寸 ${badNums.join(", ")}（仅允许 12 / 14 / 16 / 20 或 ICON_SIZE.*）`,
      suggestion: `建议替换为 ${suggestions}`,
    });
  }

  return violations;
}

/**
 * 全量扫描项目并返回所有违规项。
 */
export function scanProject(root = REPO_ROOT) {
  const registry = loadTokenRegistry(root);
  const localDefs = collectLocalCssVars(root);
  const srcDir = path.join(root, "src");

  const cssFiles = walkFiles(srcDir, [".css"])
    .filter((abs) => !EXCLUDED_CSS_REL.has(toPosixRel(abs, root)))
    .sort();

  const tsxFiles = walkFiles(srcDir, [".tsx"])
    .filter((abs) => !toPosixRel(abs, root).startsWith("src/components/ui/"))
    .sort();

  const violations = [];

  for (const file of cssFiles) {
    const rel = toPosixRel(file, root);
    const content = fs.readFileSync(file, "utf8");
    violations.push(...scanCssContent(rel, content, registry, localDefs));
  }

  for (const file of tsxFiles) {
    const rel = toPosixRel(file, root);
    const content = fs.readFileSync(file, "utf8");
    violations.push(...scanTsxContent(rel, content));
  }

  violations.sort((a, b) => {
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    return RULE_IDS.indexOf(a.rule) - RULE_IDS.indexOf(b.rule);
  });

  return {
    violations,
    scannedFiles: { css: cssFiles.length, tsx: tsxFiles.length },
    registry,
  };
}

/**
 * 统计每个文件各规则的计数映射。
 */
export function aggregateCounts(violations) {
  const byFile = {};
  const byRule = Object.fromEntries(RULE_IDS.map((r) => [r, 0]));

  for (const v of violations) {
    if (!byFile[v.file]) byFile[v.file] = {};
    byFile[v.file][v.rule] = (byFile[v.file][v.rule] || 0) + 1;
    byRule[v.rule] = (byRule[v.rule] || 0) + 1;
  }

  // 稳定排序键名，保证基线文件 diff 干净
  const sortedFiles = {};
  for (const file of Object.keys(byFile).sort()) {
    const orderedRules = {};
    for (const rule of RULE_IDS) {
      if (byFile[file][rule] > 0) orderedRules[rule] = byFile[file][rule];
    }
    sortedFiles[file] = orderedRules;
  }

  return { files: sortedFiles, byRule, total: violations.length };
}

function printSummary(counts, scannedFiles) {
  console.log(
    `\n[lint:ui] 扫描完成：${scannedFiles.css} 个 CSS 文件，${scannedFiles.tsx} 个 TSX 文件，共 ${counts.total} 项存量违规。`,
  );
  console.log("按规则统计：");
  for (const rule of RULE_IDS) {
    console.log(
      `  - ${rule.padEnd(24)} (${RULE_LABELS[rule]}): ${counts.byRule[rule] || 0}`,
    );
  }

  const fileEntries = Object.entries(counts.files)
    .map(([file, rules]) => ({
      file,
      rules,
      sum: Object.values(rules).reduce((acc, n) => acc + n, 0),
    }))
    .sort((a, b) => b.sum - a.sum || (a.file < b.file ? -1 : 1));

  if (fileEntries.length > 0) {
    console.log("\n按文件汇总（按违规数降序）：");
    for (const entry of fileEntries) {
      const detail = RULE_IDS.filter((r) => entry.rules[r] > 0)
        .map((r) => `${r}=${entry.rules[r]}`)
        .join(", ");
      console.log(`  ${String(entry.sum).padStart(4)}  ${entry.file}  (${detail})`);
    }
  }
}

function writeBaseline(counts, baselinePath = BASELINE_PATH) {
  const payload = {
    version: 1,
    description:
      "UI 规范静态检查存量基线（只允许持平或下降，新增违规将被阻断）。运行 `node scripts/check-ui-tokens.mjs --update-baseline` 收紧基线。",
    rules: RULE_IDS,
    files: counts.files,
  };
  fs.writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

function printViolationsList(list) {
  for (const v of list) {
    console.error(`  ${v.file}:${v.line}  [${v.rule}] ${v.message}`);
    console.error(`    原文：${v.snippet}`);
    console.error(`    建议：${v.suggestion}`);
  }
}

function parseCliArgs(argv) {
  const flags = {
    updateBaseline: false,
    strict: false,
    summary: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--update-baseline") flags.updateBaseline = true;
    else if (arg === "--strict") flags.strict = true;
    else if (arg === "--summary") flags.summary = true;
    else if (arg === "--help" || arg === "-h") flags.help = true;
    else {
      console.error(`[lint:ui] 未知参数：${arg}（使用 --help 查看可用参数）`);
      process.exit(2);
    }
  }
  return flags;
}

function printHelp() {
  console.log(`AntiCode UI 规范防反弹检查（scripts/check-ui-tokens.mjs）

用法：
  npm run lint:ui                                    # 增量基线模式：新增或超出基线的违规将失败
  node scripts/check-ui-tokens.mjs --update-baseline # 生成或收紧 scripts/ui-tokens-baseline.json
  node scripts/check-ui-tokens.mjs --strict          # 全量零容忍模式：输出全部存量违规并返回非零退出码
  node scripts/check-ui-tokens.mjs --summary         # 输出按规则与按文件汇总表
`);
}

function main() {
  const flags = parseCliArgs(process.argv.slice(2));
  if (flags.help) {
    printHelp();
    process.exit(0);
  }

  const { violations, scannedFiles } = scanProject(REPO_ROOT);
  const counts = aggregateCounts(violations);

  if (flags.updateBaseline) {
    writeBaseline(counts, BASELINE_PATH);
    console.log(
      `[lint:ui] 已更新基线文件：${toPosixRel(BASELINE_PATH)}（总计 ${counts.total} 项，涉及 ${Object.keys(counts.files).length} 个文件）。`,
    );
    printSummary(counts, scannedFiles);
    process.exit(0);
  }

  if (flags.strict) {
    if (flags.summary) printSummary(counts, scannedFiles);
    if (violations.length === 0) {
      console.log(
        `[lint:ui] --strict 通过：${scannedFiles.css} 个 CSS + ${scannedFiles.tsx} 个 TSX 文件零违规。`,
      );
      process.exit(0);
    }
    console.error(
      `\n[lint:ui] --strict 检测到 ${violations.length} 项 UI 规范违规：\n`,
    );
    printViolationsList(violations);
    process.exit(1);
  }

  if (!fs.existsSync(BASELINE_PATH)) {
    console.error(
      `[lint:ui] 找不到基线文件 ${toPosixRel(BASELINE_PATH)}。请先运行：node scripts/check-ui-tokens.mjs --update-baseline`,
    );
    process.exit(1);
  }

  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"));
  const baselineFiles = baseline?.files || {};

  const regressions = []; // [{ file, rule, current, allowed, items }]
  const improvements = []; // [{ file, rule, current, allowed }]

  const allFiles = new Set([
    ...Object.keys(baselineFiles),
    ...Object.keys(counts.files),
  ]);

  for (const file of [...allFiles].sort()) {
    const curRules = counts.files[file] || {};
    const baseRules = baselineFiles[file] || {};

    for (const rule of RULE_IDS) {
      const current = curRules[rule] || 0;
      const allowed = baseRules[rule] || 0;
      if (current > allowed) {
        regressions.push({
          file,
          rule,
          current,
          allowed,
          items: violations.filter((v) => v.file === file && v.rule === rule),
        });
      } else if (current < allowed) {
        improvements.push({ file, rule, current, allowed });
      }
    }
  }

  if (flags.summary) {
    printSummary(counts, scannedFiles);
  }

  if (regressions.length > 0) {
    const addedCount = regressions.reduce(
      (acc, r) => acc + (r.current - r.allowed),
      0,
    );
    console.error(
      `\n[lint:ui] 失败：检测到 ${regressions.length} 处文件/规则超出基线（净新增 ${addedCount} 项违规）：\n`,
    );
    for (const reg of regressions) {
      const status =
        reg.allowed === 0
          ? `新增 ${reg.current} 项（基线允许 0）`
          : `当前 ${reg.current} 项 > 基线 ${reg.allowed} 项（+${reg.current - reg.allowed}）`;
      console.error(`✖ ${reg.file}  [${reg.rule}]  ${status}`);
      printViolationsList(reg.items);
      console.error("");
    }
    console.error(
      "[lint:ui] 请按上方建议替换为 src/styles/tokens.css 标准 Token 或 ICON_SIZE 档位；请勿随意上调基线。",
    );
    process.exit(1);
  }

  console.log(
    `[lint:ui] 通过：扫描 ${scannedFiles.css} 个 CSS + ${scannedFiles.tsx} 个 TSX 文件，无新增 UI 规范违规（存量 ${counts.total} 项）。`,
  );

  if (improvements.length > 0) {
    const reducedCount = improvements.reduce(
      (acc, item) => acc + (item.allowed - item.current),
      0,
    );
    console.log(
      `[lint:ui] 好消息：已有 ${improvements.length} 处文件/规则低于基线（共清理 ${reducedCount} 项），可运行 \`node scripts/check-ui-tokens.mjs --update-baseline\` 收紧基线！`,
    );
  }
  process.exit(0);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main();
}
