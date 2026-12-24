// RFC 4180 CSV/TSV 零 DOM 纯算法内核：
// - 安全检测分隔符（.tsv 默认 \t，否则在前若干条完整记录中推断 , / \t / ;）
// - 索引式行扫描：仅记录每行起止字符偏移（Int32Array 成对存储），避免一次性拆分十万行撑爆内存
// - 按需解码可视行区间、按单列快速提取排序、前 200 行自动推断数值列与初始列宽、选区导出 TSV

export type SortDirection = "asc" | "desc" | "none";

export interface CsvRowIndex {
  /** 成对字符偏移：[start0, end0, start1, end1, ...]，不含行尾 \r\n 或 \n。 */
  offsets: Int32Array;
  /** 逻辑总行数（包含第 0 行表头）。 */
  totalLines: number;
  /** 数据行数（不含第 0 行表头）。 */
  dataRowCount: number;
  delimiter: string;
}

export interface CsvColumnMetadata {
  columnCount: number;
  numericColumns: boolean[];
  estimatedWidths: number[];
}

export interface CsvDecodedSlice {
  rows: string[][];
  /** 每条返回数据行对应的原始 0-based 数据行索引（0 表示表头后的第一条数据）。 */
  sourceRows: number[];
}

export type CsvSelection =
  | { kind: "cell"; row: number; col: number }
  | { kind: "row"; row: number }
  | { kind: "range"; startRow: number; endRow: number; startCol: number; endCol: number };

export const DEFAULT_SAMPLE_ROWS = 200;
export const DEFAULT_MIN_COL_WIDTH = 64;
export const DEFAULT_MAX_COL_WIDTH = 360;

const CHAR_QUOTE = 34; // "
const CHAR_CR = 13; // \r
const CHAR_LF = 10; // \n
const CHAR_BOM = 0xfeff;

const CANDIDATE_DELIMITERS = [",", "\t", ";"] as const;

const NUMERIC_PATTERN_INT_OR_DEC =
  /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?%?$/;
const NUMERIC_PATTERN_LEADING_DOT = /^[+-]?\.\d+(?:[eE][+-]?\d+)?%?$/;

function extractExtLower(pathOrName?: string): string {
  if (!pathOrName) return "";
  const cleaned = pathOrName.replace(/[\\/]+$/, "");
  const slash = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const base = slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

/** 将单条 RFC 4180 逻辑记录拆分为单元格数组（正确处理引号包裹、"" 转义及引号内换行）。 */
export function parseCsvRecord(record: string, delimiter: string): string[] {
  const out: string[] = [];
  const len = record.length;
  const delimCode = delimiter.charCodeAt(0);
  let i = 0;

  for (;;) {
    if (i < len && record.charCodeAt(i) === CHAR_QUOTE) {
      let field = "";
      i += 1;
      for (;;) {
        const q = record.indexOf('"', i);
        if (q < 0) {
          field += record.slice(i);
          i = len;
          break;
        }
        field += record.slice(i, q);
        if (q + 1 < len && record.charCodeAt(q + 1) === CHAR_QUOTE) {
          field += '"';
          i = q + 2;
        } else {
          i = q + 1;
          break;
        }
      }
      const nextDelim = record.indexOf(delimiter, i);
      if (nextDelim < 0) {
        out.push(i < len ? field + record.slice(i) : field);
        return out;
      }
      out.push(nextDelim > i ? field + record.slice(i, nextDelim) : field);
      i = nextDelim + delimiter.length;
    } else {
      let nextDelim = -1;
      if (delimiter.length === 1) {
        for (let k = i; k < len; k += 1) {
          if (record.charCodeAt(k) === delimCode) {
            nextDelim = k;
            break;
          }
        }
      } else {
        nextDelim = record.indexOf(delimiter, i);
      }

      if (nextDelim < 0) {
        out.push(record.slice(i));
        return out;
      }
      out.push(record.slice(i, nextDelim));
      i = nextDelim + delimiter.length;
    }
  }
}

/** 仅解析记录中的第 targetCol 列（找到后立刻停止扫描，极大加速大表排序）。 */
export function extractCsvCell(record: string, targetCol: number, delimiter: string): string {
  if (targetCol < 0) return "";
  const len = record.length;
  const delimCode = delimiter.charCodeAt(0);
  let i = 0;
  let col = 0;

  for (;;) {
    if (i < len && record.charCodeAt(i) === CHAR_QUOTE) {
      if (col === targetCol) {
        let field = "";
        i += 1;
        for (;;) {
          const q = record.indexOf('"', i);
          if (q < 0) {
            field += record.slice(i);
            return field;
          }
          field += record.slice(i, q);
          if (q + 1 < len && record.charCodeAt(q + 1) === CHAR_QUOTE) {
            field += '"';
            i = q + 2;
          } else {
            i = q + 1;
            break;
          }
        }
        const nextDelim = record.indexOf(delimiter, i);
        return nextDelim < 0
          ? i < len
            ? field + record.slice(i)
            : field
          : nextDelim > i
            ? field + record.slice(i, nextDelim)
            : field;
      }
      // 跳过非目标引号列，不构造中间字符串
      i += 1;
      for (;;) {
        const q = record.indexOf('"', i);
        if (q < 0) return "";
        if (q + 1 < len && record.charCodeAt(q + 1) === CHAR_QUOTE) {
          i = q + 2;
        } else {
          i = q + 1;
          break;
        }
      }
      const nextDelim = record.indexOf(delimiter, i);
      if (nextDelim < 0) return "";
      i = nextDelim + delimiter.length;
      col += 1;
    } else {
      let nextDelim = -1;
      if (delimiter.length === 1) {
        for (let k = i; k < len; k += 1) {
          if (record.charCodeAt(k) === delimCode) {
            nextDelim = k;
            break;
          }
        }
      } else {
        nextDelim = record.indexOf(delimiter, i);
      }

      if (col === targetCol) {
        return nextDelim < 0 ? record.slice(i) : record.slice(i, nextDelim);
      }
      if (nextDelim < 0) return "";
      i = nextDelim + delimiter.length;
      col += 1;
    }
  }
}

/** 扫描文本构建全部逻辑行的起止偏移（[start0, end0, start1, end1, ...]）。 */
export function indexCsvRows(text: string, delimiter: string, maxRows = Number.POSITIVE_INFINITY): CsvRowIndex {
  const len = text.length;
  const startOffset = len > 0 && text.charCodeAt(0) === CHAR_BOM ? 1 : 0;

  if (len <= startOffset) {
    return {
      offsets: new Int32Array(0),
      totalLines: 0,
      dataRowCount: 0,
      delimiter,
    };
  }

  const delimCode = delimiter.charCodeAt(0);
  let capacity = Math.min(4096, Math.max(64, Math.ceil((len - startOffset) / 32) * 2));
  if (capacity % 2 !== 0) capacity += 1;
  let offsets = new Int32Array(capacity);
  let count = 0;

  const pushRow = (start: number, end: number) => {
    const needed = (count + 1) * 2;
    if (needed > offsets.length) {
      const next = new Int32Array(offsets.length * 2);
      next.set(offsets);
      offsets = next;
    }
    const base = count * 2;
    offsets[base] = start;
    offsets[base + 1] = end;
    count += 1;
  };

  let inQuotes = false;
  let atFieldStart = true;
  let rowStart = startOffset;

  for (let i = startOffset; i < len; i += 1) {
    const c = text.charCodeAt(i);
    if (inQuotes) {
      if (c === CHAR_QUOTE) {
        if (i + 1 < len && text.charCodeAt(i + 1) === CHAR_QUOTE) {
          i += 1;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }

    if (c === CHAR_QUOTE && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
      continue;
    }

    if (c === delimCode) {
      atFieldStart = true;
      continue;
    }

    if (c === CHAR_CR || c === CHAR_LF) {
      pushRow(rowStart, i);
      if (c === CHAR_CR && i + 1 < len && text.charCodeAt(i + 1) === CHAR_LF) {
        i += 1;
      }
      rowStart = i + 1;
      atFieldStart = true;
      if (count >= maxRows) {
        return {
          offsets: offsets.subarray(0, count * 2),
          totalLines: count,
          dataRowCount: Math.max(0, count - 1),
          delimiter,
        };
      }
      continue;
    }

    atFieldStart = false;
  }

  if (rowStart < len && count < maxRows) {
    pushRow(rowStart, len);
  }

  return {
    offsets: offsets.subarray(0, count * 2),
    totalLines: count,
    dataRowCount: Math.max(0, count - 1),
    delimiter,
  };
}

/** 自动检测 CSV/TSV 分隔符：.tsv/.tab 默认 \t，否则基于前若干条 RFC 4180 记录安全推断 , / \t / ;。 */
export function detectDelimiter(text: string, pathOrName?: string): string {
  const ext = extractExtLower(pathOrName);
  if (ext === "tsv" || ext === "tab") {
    return "\t";
  }

  const sampleText = text.length > 65536 ? text.slice(0, 65536) : text;
  if (!sampleText.trim()) return ",";

  let bestDelimiter = ",";
  let bestScore = -1;

  for (const delim of CANDIDATE_DELIMITERS) {
    const idx = indexCsvRows(sampleText, delim, 12);
    if (idx.totalLines === 0) continue;

    const counts: number[] = [];
    for (let r = 0; r < idx.totalLines; r += 1) {
      const start = idx.offsets[r * 2];
      const end = idx.offsets[r * 2 + 1];
      const record = sampleText.slice(start, end);
      if (record.trim() === "") continue;
      counts.push(parseCsvRecord(record, delim).length - 1);
    }

    if (counts.length === 0) continue;
    const min = Math.min(...counts);
    const max = Math.max(...counts);
    const sum = counts.reduce((acc, n) => acc + n, 0);

    if (max <= 0) continue;

    let score = 0;
    if (counts.length === 1) {
      // 单行（仅表头）：出现次数多者优先，同分优先顺序为 , > \t > ;
      score = sum;
    } else if (min > 0) {
      const consistent = counts.every((n) => n === counts[0]);
      score = (consistent ? 10000 : 1000) + min * 10 + sum / counts.length;
    } else {
      // 仅部分行出现
      score = sum / counts.length;
    }

    if (score > bestScore) {
      bestScore = score;
      bestDelimiter = delim;
    }
  }

  return bestDelimiter;
}

/**
 * 按需解码指定逻辑行区间 [startRow, endRow)（0-based，第 0 行为表头行）。
 * 绝不提前解码全表，仅切取区间内行。
 */
export function decodeRows(
  text: string,
  offsets: Int32Array | readonly number[],
  startRow: number,
  endRow: number,
  delimiter: string,
): string[][] {
  const totalLines = Math.floor(offsets.length / 2);
  const from = Math.max(0, Math.floor(startRow));
  const to = Math.min(totalLines, Math.max(from, Math.floor(endRow)));
  const out: string[][] = new Array(to - from);

  for (let r = from; r < to; r += 1) {
    const start = offsets[r * 2];
    const end = offsets[r * 2 + 1];
    out[r - from] = parseCsvRecord(text.slice(start, end), delimiter);
  }
  return out;
}

/**
 * 按需解码指定数据行区间 [startDataRow, endDataRow)（0-based，0 表示表头后的第一条数据）。
 * 支持可选排序索引映射 `order`。
 */
export function decodeDataSlice(
  text: string,
  offsets: Int32Array | readonly number[],
  startDataRow: number,
  endDataRow: number,
  delimiter: string,
  order?: Uint32Array | readonly number[] | null,
): CsvDecodedSlice {
  const totalLines = Math.floor(offsets.length / 2);
  const dataRowCount = Math.max(0, totalLines - 1);
  const from = Math.max(0, Math.floor(startDataRow));
  const to = Math.min(dataRowCount, Math.max(from, Math.floor(endDataRow)));
  const count = to - from;
  const rows: string[][] = new Array(count);
  const sourceRows: number[] = new Array(count);

  for (let i = 0; i < count; i += 1) {
    const viewIndex = from + i;
    const dataRow = order && viewIndex < order.length ? order[viewIndex] : viewIndex;
    sourceRows[i] = dataRow;
    const fileRow = dataRow + 1;
    const start = offsets[fileRow * 2];
    const end = offsets[fileRow * 2 + 1];
    rows[i] = parseCsvRecord(text.slice(start, end), delimiter);
  }

  return { rows, sourceRows };
}

/** 解析单元格数值（支持正负号、千分位逗号、小数、科学计数法、百分号）；非数值返回 null。 */
export function parseNumericCell(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (
    !NUMERIC_PATTERN_INT_OR_DEC.test(trimmed) &&
    !NUMERIC_PATTERN_LEADING_DOT.test(trimmed)
  ) {
    return null;
  }
  const normalized = trimmed.replace(/,/g, "").replace(/%$/, "");
  const num = Number(normalized);
  return Number.isFinite(num) ? num : null;
}

/** 估算字符串在常规等宽/无衬线表格中的像素宽度（纯算法，无 DOM 依赖）。 */
export function estimateTextPixelWidth(text: string, charWidth = 7.6): number {
  const limit = Math.min(text.length, 160);
  let width = 0;
  for (let i = 0; i < limit; i += 1) {
    const code = text.charCodeAt(i);
    if (code === CHAR_LF || code === CHAR_CR) {
      width += charWidth * 0.6;
    } else if (code > 0x2e7f) {
      // CJK 及全角符号按约 1.75 倍宽度估算
      width += charWidth * 1.75;
    } else {
      width += charWidth;
    }
  }
  return width;
}

/** 基于表头与前 N 行（默认 200 行）推断每列是否为数值列及初始估算列宽。 */
export function inferColumnMetadata(
  headers: readonly string[],
  sampleRows: readonly (readonly string[])[],
  options: {
    sampleLimit?: number;
    minWidth?: number;
    maxWidth?: number;
  } = {},
): CsvColumnMetadata {
  const sampleLimit = options.sampleLimit ?? DEFAULT_SAMPLE_ROWS;
  const minWidth = options.minWidth ?? DEFAULT_MIN_COL_WIDTH;
  const maxWidth = options.maxWidth ?? DEFAULT_MAX_COL_WIDTH;
  const rowsToInspect =
    sampleRows.length > sampleLimit ? sampleRows.slice(0, sampleLimit) : sampleRows;

  let columnCount = headers.length;
  for (let i = 0; i < rowsToInspect.length; i += 1) {
    if (rowsToInspect[i].length > columnCount) {
      columnCount = rowsToInspect[i].length;
    }
  }

  const numericColumns: boolean[] = new Array(columnCount);
  const estimatedWidths: number[] = new Array(columnCount);

  for (let c = 0; c < columnCount; c += 1) {
    let seenNonEmpty = 0;
    let allNumeric = true;
    const headerText = headers[c] ?? "";
    // 表头额外预留排序箭头与内边距空间
    let width = estimateTextPixelWidth(headerText, 8.2) + 38;

    for (let r = 0; r < rowsToInspect.length; r += 1) {
      const cell = rowsToInspect[r][c] ?? "";
      const cellWidth = estimateTextPixelWidth(cell, 7.6) + 22;
      if (cellWidth > width) width = cellWidth;

      const trimmed = cell.trim();
      if (!trimmed) continue;
      seenNonEmpty += 1;
      if (allNumeric && parseNumericCell(trimmed) === null) {
        allNumeric = false;
      }
    }

    numericColumns[c] = seenNonEmpty > 0 && allNumeric;
    estimatedWidths[c] = Math.round(Math.max(minWidth, Math.min(maxWidth, width)));
  }

  return {
    columnCount,
    numericColumns,
    estimatedWidths,
  };
}

/**
 * 构建数据行排序映射索引（Uint32Array，空值始终置底）。
 * - direction === "none" 返回 null（表示原序）。
 * - 数值列按数值大小排序；非数值列使用 Intl.Collator 自然序排序；相等项按原行号稳定排序。
 */
export function buildSortOrder(
  text: string,
  offsets: Int32Array | readonly number[],
  column: number,
  direction: SortDirection,
  delimiter: string,
): Uint32Array | null {
  if (direction === "none") return null;
  const totalLines = Math.floor(offsets.length / 2);
  const dataRowCount = Math.max(0, totalLines - 1);
  if (dataRowCount <= 1) {
    const trivial = new Uint32Array(dataRowCount);
    for (let i = 0; i < dataRowCount; i += 1) trivial[i] = i;
    return trivial;
  }

  const rawValues: string[] = new Array(dataRowCount);
  let seenNonEmpty = 0;
  let allNumeric = true;

  for (let i = 0; i < dataRowCount; i += 1) {
    const fileRow = i + 1;
    const record = text.slice(offsets[fileRow * 2], offsets[fileRow * 2 + 1]);
    const val = extractCsvCell(record, column, delimiter).trim();
    rawValues[i] = val;
    if (val !== "") {
      seenNonEmpty += 1;
      if (allNumeric && parseNumericCell(val) === null) {
        allNumeric = false;
      }
    }
  }

  const indices = new Array<number>(dataRowCount);
  for (let i = 0; i < dataRowCount; i += 1) indices[i] = i;

  const sign = direction === "asc" ? 1 : -1;

  if (seenNonEmpty > 0 && allNumeric) {
    const nums = new Float64Array(dataRowCount);
    for (let i = 0; i < dataRowCount; i += 1) {
      const v = rawValues[i];
      nums[i] = v === "" ? Number.NaN : (parseNumericCell(v) ?? Number.NaN);
    }
    indices.sort((a, b) => {
      const x = nums[a];
      const y = nums[b];
      const xNaN = Number.isNaN(x);
      const yNaN = Number.isNaN(y);
      if (xNaN && yNaN) return a - b;
      if (xNaN) return 1;
      if (yNaN) return -1;
      if (x !== y) return (x - y) * sign;
      return a - b;
    });
  } else {
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    indices.sort((a, b) => {
      const x = rawValues[a];
      const y = rawValues[b];
      if (x === "" && y === "") return a - b;
      if (x === "") return 1;
      if (y === "") return -1;
      const cmp = collator.compare(x, y);
      if (cmp !== 0) return cmp * sign;
      return a - b;
    });
  }

  return Uint32Array.from(indices);
}

function escapeTsvCell(cell: string): string {
  if (/[\t\r\n"]/.test(cell)) {
    return `"${cell.replace(/"/g, '""')}"`;
  }
  return cell;
}

/** 将整行单元格格式化为 TSV 单行文本。 */
export function formatRowAsTsv(cells: readonly string[], columnCount?: number): string {
  const count = columnCount != null ? Math.max(columnCount, cells.length) : cells.length;
  const parts: string[] = new Array(count);
  for (let c = 0; c < count; c += 1) {
    parts[c] = escapeTsvCell(cells[c] ?? "");
  }
  return parts.join("\t");
}

/** 按选区（单格 / 整行 / 矩形范围）从已索引的 CSV 文本中导出 TSV 文本。 */
export function exportSelectionAsTsv(
  text: string,
  offsets: Int32Array | readonly number[],
  delimiter: string,
  selection: CsvSelection,
  options: {
    order?: Uint32Array | readonly number[] | null;
    columnCount?: number;
  } = {},
): string {
  const totalLines = Math.floor(offsets.length / 2);
  const dataRowCount = Math.max(0, totalLines - 1);
  if (dataRowCount === 0) return "";

  const readRow = (viewRow: number): string[] | null => {
    if (viewRow < 0 || viewRow >= dataRowCount) return null;
    const dataRow =
      options.order && viewRow < options.order.length ? options.order[viewRow] : viewRow;
    const fileRow = dataRow + 1;
    const start = offsets[fileRow * 2];
    const end = offsets[fileRow * 2 + 1];
    return parseCsvRecord(text.slice(start, end), delimiter);
  };

  if (selection.kind === "cell") {
    const cells = readRow(selection.row);
    if (!cells) return "";
    return cells[selection.col] ?? "";
  }

  if (selection.kind === "row") {
    const cells = readRow(selection.row);
    if (!cells) return "";
    return formatRowAsTsv(cells, options.columnCount);
  }

  const r0 = Math.max(0, Math.min(selection.startRow, selection.endRow));
  const r1 = Math.min(dataRowCount - 1, Math.max(selection.startRow, selection.endRow));
  const c0 = Math.max(0, Math.min(selection.startCol, selection.endCol));
  const c1 = Math.max(selection.startCol, selection.endCol);
  if (r0 > r1) return "";

  const lines: string[] = [];
  for (let r = r0; r <= r1; r += 1) {
    const cells = readRow(r);
    if (!cells) continue;
    const cols: string[] = [];
    for (let c = c0; c <= c1; c += 1) {
      cols.push(escapeTsvCell(cells[c] ?? ""));
    }
    lines.push(cols.join("\t"));
  }
  return lines.join("\n");
}
