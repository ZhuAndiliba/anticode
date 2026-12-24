// Jupyter Notebook (.ipynb) 安全解析器（纯函数，无 DOM / 浏览器依赖）

export type NotebookCellType = "markdown" | "code" | "raw";

export type NotebookOutput =
  | {
      kind: "stream";
      name: "stdout" | "stderr";
      text: string;
    }
  | {
      kind: "image";
      mime: "image/png" | "image/jpeg";
      dataUrl: string;
    }
  | {
      kind: "svg";
      svg: string;
    }
  | {
      kind: "markdown";
      text: string;
    }
  | {
      kind: "html";
      /** 经安全剥离标签后的可读纯文本摘要（绝不作为原始 HTML 注入） */
      text: string;
      rawLength: number;
    }
  | {
      kind: "text";
      text: string;
    }
  | {
      kind: "error";
      ename: string;
      evalue: string;
      traceback: string;
    };

export type NotebookCell = {
  index: number;
  id?: string;
  cellType: NotebookCellType;
  source: string;
  executionCount: number | null;
  outputs: NotebookOutput[];
};

export type NotebookMetadata = {
  kernelName: string;
  language: string;
  nbformat: number | null;
  nbformatMinor: number | null;
};

export type NotebookStats = {
  total: number;
  code: number;
  markdown: number;
  raw: number;
};

export type NotebookParseResult =
  | {
      ok: true;
      metadata: NotebookMetadata;
      cells: NotebookCell[];
      stats: NotebookStats;
    }
  | {
      ok: false;
      error: string;
      metadata: NotebookMetadata;
      cells: NotebookCell[];
      stats: NotebookStats;
    };

const EMPTY_METADATA: NotebookMetadata = {
  kernelName: "",
  language: "python",
  nbformat: null,
  nbformatMinor: null,
};

const EMPTY_STATS: NotebookStats = {
  total: 0,
  code: 0,
  markdown: 0,
  raw: 0,
};

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

// 剥离 CSI、OSC 及单字符 ESC 控制序列
const ANSI_OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_SINGLE_RE = /\u001b[@-Z\\-_]/g;

/**
 * 将 `.ipynb` 中常见的 `string | string[]` 字段安全合并为单个字符串。
 */
export function joinNotebookText(input: unknown): string {
  if (typeof input === "string") return input;
  if (Array.isArray(input)) {
    let out = "";
    for (const part of input) {
      if (typeof part === "string") {
        out += part;
      } else if (typeof part === "number" || typeof part === "boolean") {
        out += String(part);
      }
    }
    return out;
  }
  return "";
}

/**
 * 剥离终端 ANSI 转义符，并统一换行符为 `\n`。
 */
export function stripAnsi(text: string): string {
  if (!text) return "";
  return text
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_SINGLE_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

/**
 * 校验并规范化图片输出中的 Base64 数据载荷，返回安全的 `data:` URL。
 */
export function buildSafeImageDataUrl(
  mime: "image/png" | "image/jpeg",
  raw: unknown,
): string | null {
  const joined = joinNotebookText(raw).trim();
  if (!joined) return null;

  // 若上游已携带匹配 MIME 的 data URL，提取其 Base64 载荷部分统一校验
  const prefix = `data:${mime};base64,`;
  const payload = joined.toLowerCase().startsWith(prefix)
    ? joined.slice(prefix.length)
    : joined;

  const cleaned = payload.replace(/\s+/g, "");
  if (!cleaned || !BASE64_PATTERN.test(cleaned)) return null;
  return `data:${mime};base64,${cleaned}`;
}

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

/**
 * 将 Notebook 的 `text/html` 输出降级为安全纯文本摘要：
 * 彻底剥离 script/style/注释与所有 HTML 标签，保留基础表格与段落换行结构。
 */
export function summarizeHtmlOutput(rawHtml: string): string {
  if (!rawHtml) return "";
  const stripped = rawHtml
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:tr|p|div|li|h[1-6]|pre|blockquote|section|article|header|footer|table|thead|tbody)>/gi, "\n")
    .replace(/<\/(?:td|th)>/gi, "\t")
    .replace(/<[^>]+>/g, "");

  const decoded = decodeBasicHtmlEntities(stripped)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \f\v]+/g, " ").replace(/\t+/g, "\t").trim())
    .filter((line) => line.length > 0);

  return decoded.join("\n").trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeExecutionCount(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  return null;
}

function normalizeCellType(value: unknown): NotebookCellType {
  if (value === "markdown" || value === "code" || value === "raw") {
    return value;
  }
  return "raw";
}

function extractRichDataOutput(data: Record<string, unknown>): NotebookOutput | null {
  if (data["image/png"] !== undefined) {
    const url = buildSafeImageDataUrl("image/png", data["image/png"]);
    if (url) return { kind: "image", mime: "image/png", dataUrl: url };
  }

  if (data["image/jpeg"] !== undefined) {
    const url = buildSafeImageDataUrl("image/jpeg", data["image/jpeg"]);
    if (url) return { kind: "image", mime: "image/jpeg", dataUrl: url };
  }

  if (data["image/svg+xml"] !== undefined) {
    const svg = joinNotebookText(data["image/svg+xml"]).trim();
    if (svg) return { kind: "svg", svg };
  }

  if (data["text/markdown"] !== undefined) {
    const text = joinNotebookText(data["text/markdown"]).trim();
    if (text) return { kind: "markdown", text };
  }

  if (data["text/plain"] !== undefined) {
    const text = stripAnsi(joinNotebookText(data["text/plain"]));
    if (text.length > 0) return { kind: "text", text };
  }

  if (data["text/html"] !== undefined) {
    const rawHtml = joinNotebookText(data["text/html"]);
    if (rawHtml.trim().length > 0) {
      return {
        kind: "html",
        text: summarizeHtmlOutput(rawHtml),
        rawLength: rawHtml.length,
      };
    }
  }

  return null;
}

/**
 * 归一化单个单元格的 outputs 列表（支持 stream / execute_result / display_data / error 及 v3 兼容字段）。
 */
export function normalizeNotebookOutputs(rawOutputs: unknown): NotebookOutput[] {
  if (!Array.isArray(rawOutputs)) return [];
  const results: NotebookOutput[] = [];

  for (const item of rawOutputs) {
    if (!isRecord(item)) continue;
    const outputType = typeof item.output_type === "string" ? item.output_type : "";

    if (outputType === "stream") {
      const name = item.name === "stderr" || item.stream === "stderr" ? "stderr" : "stdout";
      const text = stripAnsi(joinNotebookText(item.text));
      if (text.length > 0) {
        results.push({ kind: "stream", name, text });
      }
      continue;
    }

    if (outputType === "error" || outputType === "pyerr") {
      const ename = typeof item.ename === "string" && item.ename.trim() ? item.ename.trim() : "Error";
      const evalue = typeof item.evalue === "string" ? stripAnsi(item.evalue) : "";
      const rawTb = Array.isArray(item.traceback)
        ? item.traceback.map((line) => (typeof line === "string" ? line : "")).join("\n")
        : typeof item.traceback === "string"
          ? item.traceback
          : "";
      const traceback = stripAnsi(rawTb).trim() || (evalue ? `${ename}: ${evalue}` : ename);
      results.push({ kind: "error", ename, evalue, traceback });
      continue;
    }

    if (outputType === "execute_result" || outputType === "display_data" || outputType === "pyout") {
      if (isRecord(item.data)) {
        const rich = extractRichDataOutput(item.data);
        if (rich) {
          results.push(rich);
          continue;
        }
      }

      // nbformat v3 扁平字段兜底
      const v3Data: Record<string, unknown> = {};
      if (item.png !== undefined) v3Data["image/png"] = item.png;
      if (item.jpeg !== undefined) v3Data["image/jpeg"] = item.jpeg;
      if (item.svg !== undefined) v3Data["image/svg+xml"] = item.svg;
      if (item.text !== undefined) v3Data["text/plain"] = item.text;
      if (item.html !== undefined) v3Data["text/html"] = item.html;
      const fallback = extractRichDataOutput(v3Data);
      if (fallback) {
        results.push(fallback);
      }
    }
  }

  return results;
}

function extractMetadata(root: Record<string, unknown>): NotebookMetadata {
  const meta = isRecord(root.metadata) ? root.metadata : {};
  const kernelspec = isRecord(meta.kernelspec) ? meta.kernelspec : {};
  const langInfo = isRecord(meta.language_info) ? meta.language_info : {};

  const displayName = typeof kernelspec.display_name === "string" ? kernelspec.display_name.trim() : "";
  const kernelId = typeof kernelspec.name === "string" ? kernelspec.name.trim() : "";
  const langFromKernel = typeof kernelspec.language === "string" ? kernelspec.language.trim() : "";
  const langFromInfo = typeof langInfo.name === "string" ? langInfo.name.trim() : "";

  const language = (langFromKernel || langFromInfo || "python").toLowerCase();
  const kernelName = displayName || kernelId || langFromInfo || language;

  const nbformat = typeof root.nbformat === "number" && Number.isFinite(root.nbformat)
    ? Math.trunc(root.nbformat)
    : null;
  const nbformatMinor = typeof root.nbformat_minor === "number" && Number.isFinite(root.nbformat_minor)
    ? Math.trunc(root.nbformat_minor)
    : null;

  return { kernelName, language, nbformat, nbformatMinor };
}

function resolveRawCells(root: Record<string, unknown>): unknown[] | null {
  if (Array.isArray(root.cells)) return root.cells;
  // 兼容 nbformat v3 的 worksheets[0].cells 结构
  if (Array.isArray(root.worksheets)) {
    const merged: unknown[] = [];
    let foundCells = false;
    for (const sheet of root.worksheets) {
      if (isRecord(sheet) && Array.isArray(sheet.cells)) {
        foundCells = true;
        merged.push(...sheet.cells);
      }
    }
    if (foundCells) return merged;
  }
  return null;
}

/**
 * 安全解析 `.ipynb` JSON 文本，对畸形数据与缺失字段做全面容错。
 */
export function parseNotebook(raw: string): NotebookParseResult {
  const input = typeof raw === "string" ? raw.trim() : "";
  if (!input) {
    return {
      ok: false,
      error: "Notebook 文件内容为空",
      metadata: { ...EMPTY_METADATA },
      cells: [],
      stats: { ...EMPTY_STATS },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `JSON 解析失败：${reason}`,
      metadata: { ...EMPTY_METADATA },
      cells: [],
      stats: { ...EMPTY_STATS },
    };
  }

  if (!isRecord(parsed)) {
    return {
      ok: false,
      error: "Notebook 根节点必须为 JSON 对象",
      metadata: { ...EMPTY_METADATA },
      cells: [],
      stats: { ...EMPTY_STATS },
    };
  }

  const metadata = extractMetadata(parsed);
  const rawCells = resolveRawCells(parsed);
  if (!rawCells) {
    return {
      ok: false,
      error: "Notebook 缺少有效的 cells 数组字段",
      metadata,
      cells: [],
      stats: { ...EMPTY_STATS },
    };
  }

  const cells: NotebookCell[] = [];
  const stats: NotebookStats = { total: 0, code: 0, markdown: 0, raw: 0 };

  for (const entry of rawCells) {
    if (!isRecord(entry)) continue;
    const cellType = normalizeCellType(entry.cell_type);
    const source = joinNotebookText(entry.source ?? entry.input);
    const executionCount = cellType === "code"
      ? normalizeExecutionCount(entry.execution_count ?? entry.prompt_number)
      : null;
    const outputs = cellType === "code" ? normalizeNotebookOutputs(entry.outputs) : [];
    const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : undefined;

    cells.push({
      index: cells.length,
      id,
      cellType,
      source,
      executionCount,
      outputs,
    });

    stats.total += 1;
    stats[cellType] += 1;
  }

  return {
    ok: true,
    metadata,
    cells,
    stats,
  };
}
