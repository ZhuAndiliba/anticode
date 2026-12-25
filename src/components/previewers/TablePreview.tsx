import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  Copy,
  Loader2,
  RefreshCw,
  Table2,
} from "lucide-solid";
import {
  For,
  Show,
  batch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
  type JSX,
} from "solid-js";
import { copyText } from "../../lib/clipboard";
import {
  DEFAULT_MIN_COL_WIDTH,
  DEFAULT_SAMPLE_ROWS,
  buildSortOrder,
  decodeDataSlice,
  decodeRows,
  detectDelimiter,
  estimateTextPixelWidth,
  exportSelectionAsTsv,
  indexCsvRows,
  inferColumnMetadata,
  type CsvRowIndex,
  type SortDirection,
} from "../../lib/csvParse";
import { followDrag } from "../../lib/followDrag";
import type { PreviewFileDescriptor, PreviewerProps } from "../../lib/previewRegistry";
import type {
  TableSelection,
  TableSortState,
  TableWorkerRequest,
  TableWorkerResponse,
} from "../../workers/tableWorker";
import { Button, EmptyState, ICON_SIZE, IconButton } from "../ui";
import "./TablePreview.css";

const ROW_HEIGHT = 26;
const HEADER_HEIGHT = 28;
const BLOCK_SIZE = 200;
const MAX_CACHED_BLOCKS = 48;
const OVERSCAN_ROWS = 8;
const OVERSCAN_COLS = 2;
/** 避免超百万行撑破浏览器元素最大像素高度，超出后按比例映射滚动条位置。 */
const MAX_CANVAS_HEIGHT = 8_000_000;
const MAX_DRAG_COL_WIDTH = 960;
const MAX_AUTOFIT_COL_WIDTH = 640;

export interface TablePreviewLabels {
  loading?: string;
  sorting?: string;
  emptyFile?: string;
  emptyRows?: string;
  loadFailed?: string;
  rowColSummary?: (rows: number, cols: number) => string;
  delimiterLabel?: (delimiterName: string) => string;
  delimiterComma?: string;
  delimiterTab?: string;
  delimiterSemicolon?: string;
  sortedAsc?: string;
  sortedDesc?: string;
  sortHint?: string;
  resizeHint?: string;
  copiedCell?: string;
  copiedRow?: string;
  copyFailed?: string;
  copySelection?: string;
  refresh?: string;
  sourceLineTooltip?: (line: number) => string;
  fallbackNotice?: string;
  gridAriaLabel?: string;
}

const DEFAULT_LABELS: Required<TablePreviewLabels> = {
  loading: "正在解析表格…",
  sorting: "正在排序…",
  emptyFile: "空表格文件",
  emptyRows: "仅有表头，暂无数据行",
  loadFailed: "无法解析表格内容",
  rowColSummary: (rows, cols) => `${rows.toLocaleString()} 行 × ${cols} 列`,
  delimiterLabel: (name) => `分隔符：${name}`,
  delimiterComma: "逗号 (,)",
  delimiterTab: "制表符 (Tab)",
  delimiterSemicolon: "分号 (;)",
  sortedAsc: "升序",
  sortedDesc: "降序",
  sortHint: "点击表头排序（升序 / 降序 / 原序）",
  resizeHint: "拖拽调整列宽，双击自适应内容宽度",
  copiedCell: "已复制单元格",
  copiedRow: "已复制整行 (TSV)",
  copyFailed: "无法写入剪贴板",
  copySelection: "复制所选内容 (TSV)",
  refresh: "刷新表格",
  sourceLineTooltip: (line) => `源文件第 ${line} 行`,
  fallbackNotice: "已切换至主线程解析模式",
  gridAriaLabel: "数据表格预览",
};

export interface TablePreviewProps extends Partial<PreviewerProps> {
  file?: PreviewFileDescriptor;
  path?: string;
  content?: string | null;
  labels?: TablePreviewLabels;
}

interface TableLoadedMeta {
  generation: number;
  totalRows: number;
  columnCount: number;
  headers: string[];
  numericColumns: boolean[];
  estimatedWidths: number[];
  delimiter: string;
  sampleRows: string[][];
}

interface RowBlock {
  rows: string[][];
  sourceRows: number[];
}

interface ViewportMetrics {
  scrollTop: number;
  scrollLeft: number;
  width: number;
  height: number;
}

interface TableEngine {
  mode: "worker" | "main";
  load: (text: string, path: string) => void;
  slice: (generation: number, startRow: number, endRow: number) => void;
  sort: (generation: number, column: number, direction: SortDirection) => void;
  copy: (generation: number, selection: TableSelection) => void;
  dispose: () => void;
}

let measureCtx: CanvasRenderingContext2D | null = null;
function measureTextPx(text: string, font: string, fallbackCharWidth: number): number {
  if (typeof document !== "undefined") {
    if (!measureCtx) {
      try {
        measureCtx = document.createElement("canvas").getContext("2d");
      } catch {
        measureCtx = null;
      }
    }
    if (measureCtx) {
      measureCtx.font = font;
      const sample = text.length > 200 ? text.slice(0, 200) : text;
      return measureCtx.measureText(sample).width;
    }
  }
  return estimateTextPixelWidth(text, fallbackCharWidth);
}

/** 主线程安全降级引擎：在 Worker 不可用或运行异常时提供完全等价的协议与结果。 */
function createMainThreadEngine(onMessage: (res: TableWorkerResponse) => void): TableEngine {
  let reqSeq = 0;
  let generation = 0;
  let text = "";
  let index: CsvRowIndex | null = null;
  let order: Uint32Array | null = null;
  let sortState: TableSortState = null;
  let columnCount = 0;
  let disposed = false;

  const emit = (res: TableWorkerResponse) => {
    if (!disposed) onMessage(res);
  };

  return {
    mode: "main",
    load(rawText, filePath) {
      if (disposed) return;
      const requestId = ++reqSeq;
      try {
        generation += 1;
        text = rawText;
        order = null;
        sortState = null;
        const delimiter = detectDelimiter(rawText, filePath);
        index = indexCsvRows(rawText, delimiter);
        const headers =
          index.totalLines > 0 ? decodeRows(rawText, index.offsets, 0, 1, delimiter)[0] ?? [] : [];
        const sampleSlice = decodeDataSlice(
          rawText,
          index.offsets,
          0,
          Math.min(index.dataRowCount, DEFAULT_SAMPLE_ROWS),
          delimiter,
          null,
        );
        const meta = inferColumnMetadata(headers, sampleSlice.rows);
        columnCount = meta.columnCount;

        emit({
          type: "loaded",
          requestId,
          generation,
          totalRows: index.dataRowCount,
          columnCount: meta.columnCount,
          headers,
          numericColumns: meta.numericColumns,
          estimatedWidths: meta.estimatedWidths,
          delimiter,
          sampleRows: sampleSlice.rows,
        });
      } catch (err) {
        emit({
          type: "error",
          requestId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
    slice(gen, startRow, endRow) {
      if (disposed || !index || gen !== generation) return;
      const requestId = ++reqSeq;
      const decoded = decodeDataSlice(text, index.offsets, startRow, endRow, index.delimiter, order);
      const safeStart = Math.max(0, Math.floor(startRow));
      emit({
        type: "sliced",
        requestId,
        generation,
        startRow: safeStart,
        endRow: safeStart + decoded.rows.length,
        rows: decoded.rows,
        sourceRows: decoded.sourceRows,
      });
    },
    sort(gen, column, direction) {
      if (disposed || !index || gen !== generation) return;
      const requestId = ++reqSeq;
      generation += 1;
      if (direction === "none") {
        order = null;
        sortState = null;
      } else {
        order = buildSortOrder(text, index.offsets, column, direction, index.delimiter);
        sortState = { column, direction };
      }
      emit({
        type: "sorted",
        requestId,
        generation,
        sort: sortState,
      });
    },
    copy(gen, selection) {
      if (disposed || !index || gen !== generation) return;
      const requestId = ++reqSeq;
      const copied = exportSelectionAsTsv(text, index.offsets, index.delimiter, selection, {
        order,
        columnCount,
      });
      emit({
        type: "copied",
        requestId,
        generation,
        text: copied,
        kind: selection.kind,
      });
    },
    dispose() {
      disposed = true;
      text = "";
      index = null;
      order = null;
      sortState = null;
    },
  };
}

/** Web Worker 引擎：离主线程解析、切片、排序与导出，异常时通知宿主无缝降级。 */
function createWorkerEngine(
  onMessage: (res: TableWorkerResponse) => void,
  onFatalError: () => void,
): TableEngine | null {
  if (typeof Worker === "undefined") return null;

  let worker: Worker;
  try {
    worker = new Worker(new URL("../../workers/tableWorker.ts", import.meta.url), {
      type: "module",
    });
  } catch {
    return null;
  }

  let reqSeq = 0;
  let disposed = false;

  worker.onmessage = (event: MessageEvent<TableWorkerResponse>) => {
    if (disposed) return;
    onMessage(event.data);
  };

  worker.onerror = (event) => {
    if (disposed) return;
    event.preventDefault?.();
    onFatalError();
  };

  worker.onmessageerror = () => {
    if (disposed) return;
    onFatalError();
  };

  const post = (req: TableWorkerRequest) => {
    if (disposed) return;
    try {
      worker.postMessage(req);
    } catch {
      onFatalError();
    }
  };

  return {
    mode: "worker",
    load(text, path) {
      post({ type: "load", requestId: ++reqSeq, text, path });
    },
    slice(generation, startRow, endRow) {
      post({ type: "slice", requestId: ++reqSeq, generation, startRow, endRow });
    },
    sort(generation, column, direction) {
      post({ type: "sort", requestId: ++reqSeq, generation, column, direction });
    },
    copy(generation, selection) {
      post({ type: "copy", requestId: ++reqSeq, generation, selection });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      try {
        worker.postMessage({ type: "dispose" } satisfies TableWorkerRequest);
      } catch {
        // 忽略终止前发送失败
      }
      worker.terminate();
    },
  };
}

export function TablePreview(props: TablePreviewProps) {
  const txt = createMemo<Required<TablePreviewLabels>>(() => ({
    ...DEFAULT_LABELS,
    ...props.labels,
  }));

  const filePath = createMemo(() => props.file?.path ?? props.path ?? "");
  const fileName = createMemo(() => {
    if (props.file?.name) return props.file.name;
    const p = filePath();
    const slash = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
    return slash >= 0 ? p.slice(slash + 1) : p;
  });

  const [meta, setMeta] = createSignal<TableLoadedMeta | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [sorting, setSorting] = createSignal(false);
  const [sortState, setSortState] = createSignal<TableSortState>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [fallbackActive, setFallbackActive] = createSignal(false);
  const [cacheTick, setCacheTick] = createSignal(0);
  const [customWidths, setCustomWidths] = createSignal<Record<number, number>>({});
  const [selection, setSelection] = createSignal<TableSelection | null>(null);
  const [copyFeedback, setCopyFeedback] = createSignal<{
    tone: "success" | "error";
    text: string;
  } | null>(null);
  const [view, setView] = createSignal<ViewportMetrics>({
    scrollTop: 0,
    scrollLeft: 0,
    width: 0,
    height: 0,
  });
  const [scrollerRef, setScrollerRef] = createSignal<HTMLDivElement | undefined>(undefined);

  let rootEl: HTMLDivElement | undefined;
  let engine: TableEngine | null = null;
  let activeGeneration = 0;
  let latestSourceText = "";
  let latestSourcePath = "";
  let feedbackTimer: ReturnType<typeof setTimeout> | undefined;
  let scrollRaf = 0;
  let dragRaf = 0;
  let cancelActiveDrag: (() => void) | null = null;

  const blockCache = new Map<number, RowBlock>();
  const pendingBlocks = new Set<number>();

  const clearBlockCache = () => {
    blockCache.clear();
    pendingBlocks.clear();
  };

  const showCopyFeedback = (tone: "success" | "error", text: string) => {
    if (feedbackTimer !== undefined) clearTimeout(feedbackTimer);
    setCopyFeedback({ tone, text });
    feedbackTimer = setTimeout(() => {
      feedbackTimer = undefined;
      setCopyFeedback(null);
    }, 1800);
  };

  const handleEngineResponse = (res: TableWorkerResponse) => {
    switch (res.type) {
      case "loaded": {
        activeGeneration = res.generation;
        clearBlockCache();
        // 预填充首批样本块（第 0 块），首屏立即展示零额外往返
        if (res.sampleRows.length > 0) {
          const initialCount = Math.min(res.sampleRows.length, BLOCK_SIZE);
          const rows = res.sampleRows.slice(0, initialCount);
          const sourceRows = Array.from({ length: initialCount }, (_, i) => i);
          blockCache.set(0, { rows, sourceRows });
        }
        batch(() => {
          setMeta({
            generation: res.generation,
            totalRows: res.totalRows,
            columnCount: res.columnCount,
            headers: res.headers,
            numericColumns: res.numericColumns,
            estimatedWidths: res.estimatedWidths,
            delimiter: res.delimiter,
            sampleRows: res.sampleRows,
          });
          setSortState(null);
          setSorting(false);
          setError(null);
          setLoading(false);
          setSelection(null);
          setCacheTick((t) => t + 1);
        });
        break;
      }
      case "sliced": {
        if (res.generation !== activeGeneration) return;
        const blockIdx = Math.floor(res.startRow / BLOCK_SIZE);
        pendingBlocks.delete(blockIdx);
        blockCache.set(blockIdx, { rows: res.rows, sourceRows: res.sourceRows });
        if (blockCache.size > MAX_CACHED_BLOCKS) {
          const oldest = blockCache.keys().next().value;
          if (oldest !== undefined) blockCache.delete(oldest);
        }
        setCacheTick((t) => t + 1);
        break;
      }
      case "sorted": {
        activeGeneration = res.generation;
        clearBlockCache();
        batch(() => {
          setSortState(res.sort);
          setSorting(false);
          setSelection(null);
          setCacheTick((t) => t + 1);
        });
        break;
      }
      case "copied": {
        if (res.generation !== activeGeneration) return;
        void copyText(res.text).then((ok) => {
          const labels = txt();
          if (ok) {
            showCopyFeedback(
              "success",
              res.kind === "row" ? labels.copiedRow : labels.copiedCell,
            );
          } else {
            showCopyFeedback("error", labels.copyFailed);
          }
        });
        break;
      }
      case "error": {
        batch(() => {
          setLoading(false);
          setSorting(false);
          setError(res.message || txt().loadFailed);
        });
        break;
      }
    }
  };

  const switchToMainThreadFallback = () => {
    if (engine?.mode === "main") return;
    engine?.dispose();
    engine = createMainThreadEngine(handleEngineResponse);
    setFallbackActive(true);
    engine.load(latestSourceText, latestSourcePath);
  };

  const ensureEngine = (): TableEngine => {
    if (engine) return engine;
    const workerEngine = createWorkerEngine(handleEngineResponse, switchToMainThreadFallback);
    if (workerEngine) {
      engine = workerEngine;
      setFallbackActive(false);
    } else {
      engine = createMainThreadEngine(handleEngineResponse);
      setFallbackActive(true);
    }
    return engine;
  };

  // 文件路径切换时重置自定义列宽与滚动位置
  let lastPath = "";
  createEffect(() => {
    const path = filePath();
    if (path !== lastPath) {
      lastPath = path;
      setCustomWidths({});
      setSelection(null);
      const scroller = untrack(scrollerRef);
      if (scroller) {
        scroller.scrollTop = 0;
        scroller.scrollLeft = 0;
      }
    }
  });

  // 文本或路径变化时交由 Worker（或主线程降级引擎）建立索引
  createEffect(() => {
    const raw = props.content;
    const path = filePath();
    if (raw == null) {
      setLoading(true);
      setMeta(null);
      setError(null);
      return;
    }
    latestSourceText = raw;
    latestSourcePath = path;
    setLoading(true);
    setError(null);
    const activeEngine = ensureEngine();
    activeEngine.load(raw, path);
  });

  // 监听滚动容器尺寸与滚动位置（随 <Show> 挂载/卸载自动绑定与清理）
  createEffect(() => {
    const el = scrollerRef();
    if (!el) return;

    const readViewport = () => {
      setView({
        scrollTop: el.scrollTop,
        scrollLeft: el.scrollLeft,
        width: el.clientWidth,
        height: el.clientHeight,
      });
    };

    readViewport();

    const onScroll = () => {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        readViewport();
      });
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(readViewport) : null;
    ro?.observe(el);

    onCleanup(() => {
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      if (scrollRaf) {
        cancelAnimationFrame(scrollRaf);
        scrollRaf = 0;
      }
    });
  });

  onCleanup(() => {
    cancelActiveDrag?.();
    cancelActiveDrag = null;
    if (dragRaf) {
      cancelAnimationFrame(dragRaf);
      dragRaf = 0;
    }
    if (feedbackTimer !== undefined) {
      clearTimeout(feedbackTimer);
      feedbackTimer = undefined;
    }
    engine?.dispose();
    engine = null;
    clearBlockCache();
  });

  // 列宽与横向累计偏移
  const columnCount = createMemo(() => meta()?.columnCount ?? 0);
  const totalRows = createMemo(() => meta()?.totalRows ?? 0);

  const colWidths = createMemo<number[]>(() => {
    const m = meta();
    if (!m) return [];
    const custom = customWidths();
    const out = new Array<number>(m.columnCount);
    for (let c = 0; c < m.columnCount; c += 1) {
      out[c] = custom[c] ?? m.estimatedWidths[c] ?? 120;
    }
    return out;
  });

  const colLefts = createMemo<number[]>(() => {
    const ws = colWidths();
    const out = new Array<number>(ws.length + 1);
    out[0] = 0;
    for (let c = 0; c < ws.length; c += 1) {
      out[c + 1] = out[c] + ws[c];
    }
    return out;
  });

  const rowNumWidth = createMemo(() => {
    const digits = Math.max(3, totalRows().toLocaleString().length);
    return Math.max(44, digits * 8 + 18);
  });

  const totalWidth = createMemo(() => {
    const lefts = colLefts();
    return rowNumWidth() + (lefts[lefts.length - 1] ?? 0);
  });

  // 同步全部 CSS 变量到根容器（含 --col-w-<idx> / --col-x-<idx>）
  const gridCssVars = createMemo<JSX.CSSProperties>(() => {
    const ws = colWidths();
    const lefts = colLefts();
    const numW = rowNumWidth();
    const vars: Record<string, string> = {
      "--table-num-w": `${numW}px`,
      "--table-total-w": `${numW + (lefts[lefts.length - 1] ?? 0)}px`,
      "--table-row-h": `${ROW_HEIGHT}px`,
      "--table-head-h": `${HEADER_HEIGHT}px`,
    };
    for (let c = 0; c < ws.length; c += 1) {
      vars[`--col-w-${c}`] = `${ws[c]}px`;
      vars[`--col-x-${c}`] = `${numW + lefts[c]}px`;
    }
    return vars as JSX.CSSProperties;
  });

  // 纵向虚拟化计算（含超长表比例缩放）
  const verticalWindow = createMemo(() => {
    const rows = totalRows();
    const v = view();
    const bodyHeight = Math.max(0, v.height - HEADER_HEIGHT);
    const totalHeight = rows * ROW_HEIGHT;
    const canvasHeight = Math.min(totalHeight, MAX_CANVAS_HEIGHT);
    const ratio =
      totalHeight > canvasHeight && canvasHeight > bodyHeight
        ? (totalHeight - bodyHeight) / (canvasHeight - bodyHeight)
        : 1;
    const virtualOffset = v.scrollTop * ratio;
    const firstRow = Math.max(0, Math.floor(virtualOffset / ROW_HEIGHT) - OVERSCAN_ROWS);
    const endRow = Math.min(rows, Math.ceil((virtualOffset + bodyHeight) / ROW_HEIGHT) + OVERSCAN_ROWS);
    return {
      bodyHeight,
      canvasHeight,
      ratio,
      virtualOffset,
      scrollTop: v.scrollTop,
      firstRow,
      endRow,
    };
  });

  // 横向虚拟化计算（二分查找首个可视列）
  const horizontalWindow = createMemo(() => {
    const cols = columnCount();
    if (cols === 0) return { firstCol: 0, endCol: 0, dataWidth: 0 };
    const v = view();
    const lefts = colLefts();
    const dataWidth = Math.max(0, v.width - rowNumWidth());

    let lo = 0;
    let hi = cols - 1;
    let firstCol = cols;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lefts[mid + 1] <= v.scrollLeft) {
        lo = mid + 1;
      } else {
        firstCol = mid;
        hi = mid - 1;
      }
    }
    if (firstCol >= cols) firstCol = Math.max(0, cols - 1);

    let endCol = firstCol;
    while (endCol < cols && lefts[endCol] < v.scrollLeft + dataWidth) {
      endCol += 1;
    }

    return {
      firstCol: Math.max(0, firstCol - OVERSCAN_COLS),
      endCol: Math.min(cols, endCol + OVERSCAN_COLS),
      dataWidth,
    };
  });

  // 视口变化或缓存重置后按需向 Worker 批量请求缺失区块
  createEffect(() => {
    const m = meta();
    const _tick = cacheTick();
    if (!m || m.totalRows === 0 || sorting()) return;
    const win = verticalWindow();
    if (win.endRow <= win.firstRow) return;

    const startBlock = Math.floor(win.firstRow / BLOCK_SIZE);
    const endBlock = Math.floor((win.endRow - 1) / BLOCK_SIZE);
    const activeEngine = engine;
    if (!activeEngine) return;

    for (let b = startBlock; b <= endBlock; b += 1) {
      if (!blockCache.has(b) && !pendingBlocks.has(b)) {
        pendingBlocks.add(b);
        activeEngine.slice(activeGeneration, b * BLOCK_SIZE, (b + 1) * BLOCK_SIZE);
      }
    }
  });

  const visibleRowIndices = createMemo<number[]>(() => {
    const win = verticalWindow();
    const count = Math.max(0, win.endRow - win.firstRow);
    const out = new Array<number>(count);
    for (let i = 0; i < count; i += 1) out[i] = win.firstRow + i;
    return out;
  });

  const visibleColIndices = createMemo<number[]>(() => {
    const win = horizontalWindow();
    const count = Math.max(0, win.endCol - win.firstCol);
    const out = new Array<number>(count);
    for (let i = 0; i < count; i += 1) out[i] = win.firstCol + i;
    return out;
  });

  const getCachedRow = (rowIndex: number): { cells: string[]; sourceRow: number } | undefined => {
    cacheTick();
    const blockIdx = Math.floor(rowIndex / BLOCK_SIZE);
    const block = blockCache.get(blockIdx);
    if (!block) return undefined;
    const offset = rowIndex - blockIdx * BLOCK_SIZE;
    if (offset < 0 || offset >= block.rows.length) return undefined;
    return {
      cells: block.rows[offset],
      sourceRow: block.sourceRows[offset],
    };
  };

  const rowTopPx = (rowIndex: number): number => {
    const win = verticalWindow();
    return HEADER_HEIGHT + win.scrollTop + rowIndex * ROW_HEIGHT - win.virtualOffset;
  };

  const revealRow = (rowIndex: number) => {
    const el = untrack(scrollerRef);
    if (!el) return;
    const win = untrack(verticalWindow);
    const top = rowIndex * ROW_HEIGHT;
    let nextOffset = win.virtualOffset;
    if (top < win.virtualOffset) {
      nextOffset = top;
    } else if (top + ROW_HEIGHT > win.virtualOffset + win.bodyHeight) {
      nextOffset = Math.max(0, top + ROW_HEIGHT - win.bodyHeight);
    }
    if (nextOffset !== win.virtualOffset) {
      el.scrollTop = Math.round(nextOffset / win.ratio);
    }
  };

  const revealCol = (colIndex: number) => {
    const el = untrack(scrollerRef);
    if (!el) return;
    const lefts = untrack(colLefts);
    const v = untrack(view);
    const dataW = Math.max(0, v.width - untrack(rowNumWidth));
    const colStart = lefts[colIndex] ?? 0;
    const colEnd = lefts[colIndex + 1] ?? colStart;
    if (colStart < v.scrollLeft) {
      el.scrollLeft = colStart;
    } else if (colEnd > v.scrollLeft + dataW) {
      el.scrollLeft = Math.min(colStart, Math.max(0, colEnd - dataW));
    }
  };

  const selectAndReveal = (next: TableSelection | null) => {
    setSelection(next);
    if (!next) return;
    if (next.kind === "cell") {
      revealRow(next.row);
      revealCol(next.col);
    } else if (next.kind === "row") {
      revealRow(next.row);
    }
  };

  // 表头点击循环排序：asc -> desc -> none
  const handleToggleSort = (colIndex: number) => {
    if (loading() || sorting() || !meta() || totalRows() === 0) return;
    const cur = sortState();
    let nextDir: SortDirection;
    if (!cur || cur.column !== colIndex) {
      nextDir = "asc";
    } else if (cur.direction === "asc") {
      nextDir = "desc";
    } else {
      nextDir = "none";
    }
    setSorting(true);
    engine?.sort(activeGeneration, colIndex, nextDir);
  };

  // 列边拖拽调整列宽：实时写 CSS 变量 --col-w-<idx>，松手后提交状态
  const handleColumnResizeStart = (event: PointerEvent, colIndex: number) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();

    const el = rootEl;
    const cols = columnCount();
    const numW = rowNumWidth();
    const initialWidths = colWidths().slice();
    const initialLefts = colLefts().slice();
    const startW = initialWidths[colIndex] ?? 120;
    let currentW = startW;

    const flushCssVars = () => {
      dragRaf = 0;
      if (!el) return;
      const delta = currentW - startW;
      el.style.setProperty(`--col-w-${colIndex}`, `${currentW}px`);
      for (let k = colIndex + 1; k < cols; k += 1) {
        el.style.setProperty(`--col-x-${k}`, `${numW + initialLefts[k] + delta}px`);
      }
      el.style.setProperty("--table-total-w", `${numW + initialLefts[cols] + delta}px`);
    };

    cancelActiveDrag?.();
    cancelActiveDrag = followDrag(event, {
      axis: "x",
      cursor: "col-resize",
      onMove(payload) {
        currentW = Math.round(
          Math.max(DEFAULT_MIN_COL_WIDTH, Math.min(MAX_DRAG_COL_WIDTH, startW + payload.totalDeltaX)),
        );
        if (!dragRaf) {
          dragRaf = requestAnimationFrame(flushCssVars);
        }
      },
      onEnd() {
        cancelActiveDrag = null;
        if (dragRaf) {
          cancelAnimationFrame(dragRaf);
          dragRaf = 0;
        }
        flushCssVars();
        if (currentW !== startW) {
          setCustomWidths((prev) => ({ ...prev, [colIndex]: currentW }));
        }
      },
    });
  };

  // 双击列边自适应内容宽度（表头 + 当前已解码可见/缓存行 + 样本行）
  const handleColumnAutoFit = (colIndex: number) => {
    const m = meta();
    if (!m) return;
    const computed = rootEl ? getComputedStyle(rootEl) : null;
    const bodyFont = computed
      ? `${computed.fontWeight || "400"} ${computed.fontSize || "12px"} ${computed.fontFamily || "sans-serif"}`
      : "400 12px sans-serif";
    const headFont = computed
      ? `600 ${computed.fontSize || "12px"} ${computed.fontFamily || "sans-serif"}`
      : "600 12px sans-serif";

    let maxW = measureTextPx(m.headers[colIndex] ?? "", headFont, 8.2) + 40;
    const inspectRows = (rows: readonly (readonly string[])[]) => {
      for (let i = 0; i < rows.length; i += 1) {
        const cell = rows[i][colIndex] ?? "";
        if (!cell) continue;
        const w = measureTextPx(cell, bodyFont, 7.6) + 24;
        if (w > maxW) maxW = w;
      }
    };

    inspectRows(m.sampleRows);
    for (const block of blockCache.values()) {
      inspectRows(block.rows);
    }

    const clamped = Math.round(
      Math.max(DEFAULT_MIN_COL_WIDTH, Math.min(MAX_AUTOFIT_COL_WIDTH, maxW)),
    );
    setCustomWidths((prev) => ({ ...prev, [colIndex]: clamped }));
  };

  const triggerCopySelection = () => {
    const sel = selection();
    if (!sel || !engine) return;
    engine.copy(activeGeneration, sel);
  };

  // 键盘导航与 ⌘C / Ctrl+C 复制
  const handleGridKeyDown: JSX.EventHandler<HTMLDivElement, KeyboardEvent> = (event) => {
    const key = event.key;
    const isMetaOrCtrl = event.metaKey || event.ctrlKey;

    if (isMetaOrCtrl && key.toLowerCase() === "c") {
      if (typeof window !== "undefined" && window.getSelection()?.toString()) {
        return;
      }
      if (selection()) {
        event.preventDefault();
        triggerCopySelection();
      }
      return;
    }

    const rows = totalRows();
    const cols = columnCount();
    if (rows === 0 || cols === 0) return;

    const current = selection();
    if (!current) {
      if (
        key === "ArrowDown" ||
        key === "ArrowUp" ||
        key === "ArrowLeft" ||
        key === "ArrowRight" ||
        key === "Home" ||
        key === "End"
      ) {
        event.preventDefault();
        selectAndReveal({ kind: "cell", row: key === "End" ? rows - 1 : 0, col: 0 });
      }
      return;
    }

    const curRow = current.kind === "range" ? current.startRow : current.row;
    const curCol = current.kind === "cell" ? current.col : null;
    const lastRow = rows - 1;
    const lastCol = cols - 1;
    const pageRows = Math.max(1, Math.floor((verticalWindow().bodyHeight || 360) / ROW_HEIGHT) - 1);

    let next: TableSelection | null | undefined;
    switch (key) {
      case "ArrowDown":
        next =
          curCol == null
            ? { kind: "row", row: Math.min(lastRow, curRow + 1) }
            : { kind: "cell", row: Math.min(lastRow, curRow + 1), col: curCol };
        break;
      case "ArrowUp":
        next =
          curCol == null
            ? { kind: "row", row: Math.max(0, curRow - 1) }
            : { kind: "cell", row: Math.max(0, curRow - 1), col: curCol };
        break;
      case "ArrowRight":
        next = {
          kind: "cell",
          row: curRow,
          col: curCol == null ? 0 : Math.min(lastCol, curCol + 1),
        };
        break;
      case "ArrowLeft":
        next =
          curCol == null || curCol === 0
            ? { kind: "row", row: curRow }
            : { kind: "cell", row: curRow, col: curCol - 1 };
        break;
      case "PageDown":
        next =
          curCol == null
            ? { kind: "row", row: Math.min(lastRow, curRow + pageRows) }
            : { kind: "cell", row: Math.min(lastRow, curRow + pageRows), col: curCol };
        break;
      case "PageUp":
        next =
          curCol == null
            ? { kind: "row", row: Math.max(0, curRow - pageRows) }
            : { kind: "cell", row: Math.max(0, curRow - pageRows), col: curCol };
        break;
      case "Home":
        next = isMetaOrCtrl
          ? curCol == null
            ? { kind: "row", row: 0 }
            : { kind: "cell", row: 0, col: curCol }
          : { kind: "cell", row: curRow, col: 0 };
        break;
      case "End":
        next = isMetaOrCtrl
          ? curCol == null
            ? { kind: "row", row: lastRow }
            : { kind: "cell", row: lastRow, col: curCol }
          : { kind: "cell", row: curRow, col: lastCol };
        break;
      case "Escape":
        next = null;
        break;
      default:
        return;
    }

    event.preventDefault();
    selectAndReveal(next);
  };

  const delimiterText = createMemo(() => {
    const delim = meta()?.delimiter;
    const labels = txt();
    if (delim === "\t") return labels.delimiterTab;
    if (delim === ";") return labels.delimiterSemicolon;
    return labels.delimiterComma;
  });

  const isEmptyFile = createMemo(() => {
    const m = meta();
    return Boolean(!loading() && m && m.headers.length === 0 && m.totalRows === 0);
  });

  const gridMeta = createMemo<TableLoadedMeta | null>(() => {
    if (error() || isEmptyFile()) return null;
    return meta();
  });

  return (
    <div
      ref={rootEl}
      class="ag-table-preview"
      style={gridCssVars()}
      data-worker-mode={fallbackActive() ? "main" : "worker"}
    >
      <div class="ag-table-toolbar">
        <div class="ag-table-toolbar-meta">
          <Table2 size={ICON_SIZE.sm} class="ag-table-toolbar-icon" aria-hidden="true" />
          <Show when={fileName()}>
            <span class="ag-table-toolbar-name" title={filePath()}>
              {fileName()}
            </span>
          </Show>
          <Show
            when={meta()}
            fallback={<span class="ag-table-meta-text">{txt().loading}</span>}
          >
            {(m) => (
              <>
                <span class="ag-table-meta-text">
                  {txt().rowColSummary(m().totalRows, m().columnCount)}
                </span>
                <span class="ag-badge ag-badge--muted">{txt().delimiterLabel(delimiterText())}</span>
                <Show when={sorting()}>
                  <span class="ag-table-status-inline">
                    <Loader2 size={ICON_SIZE.xs} class="ag-table-spin" />
                    <span>{txt().sorting}</span>
                  </span>
                </Show>
                <Show when={fallbackActive()}>
                  <span class="ag-badge ag-badge--muted">{txt().fallbackNotice}</span>
                </Show>
              </>
            )}
          </Show>
        </div>

        <div class="ag-table-toolbar-actions">
          <Show when={copyFeedback()}>
            {(fb) => (
              <span
                class="ag-pill"
                classList={{
                  "ag-pill--success": fb().tone === "success",
                  "ag-pill--danger": fb().tone === "error",
                }}
                role="status"
                aria-live="polite"
              >
                <Show when={fb().tone === "success"}>
                  <Check size={ICON_SIZE.xs} />
                </Show>
                <span>{fb().text}</span>
              </span>
            )}
          </Show>

          <Show when={selection() != null}>
            <IconButton
              size="sm"
              variant="ghost"
              aria-label={txt().copySelection}
              title={txt().copySelection}
              onClick={triggerCopySelection}
            >
              <Copy size={ICON_SIZE.sm} />
            </IconButton>
          </Show>

          <Show when={props.onRefresh}>
            <IconButton
              size="sm"
              variant="ghost"
              aria-label={txt().refresh}
              title={txt().refresh}
              onClick={() => props.onRefresh?.()}
            >
              <RefreshCw size={ICON_SIZE.sm} />
            </IconButton>
          </Show>
        </div>
      </div>

      <Show when={error()}>
        {(msg) => (
          <div class="ag-table-state" role="alert">
            <EmptyState
              class="ag-table-error-card"
              icon={<AlertCircle size={ICON_SIZE.lg} aria-hidden="true" />}
              title={txt().loadFailed}
              description={msg() !== txt().loadFailed ? msg() : undefined}
              actions={
                <Show when={props.onRefresh}>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => props.onRefresh?.()}
                  >
                    <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                    <span>{txt().refresh}</span>
                  </Button>
                </Show>
              }
            />
          </div>
        )}
      </Show>

      <Show when={!error() && loading() && !meta()}>
        <div class="ag-table-state">
          <Loader2 size={ICON_SIZE.md} class="ag-table-spin" />
          <span>{txt().loading}</span>
        </div>
      </Show>

      <Show when={!error() && isEmptyFile()}>
        <div class="ag-table-state">
          <EmptyState
            icon={<Table2 size={ICON_SIZE.lg} aria-hidden="true" />}
            title={txt().emptyFile}
          />
        </div>
      </Show>

      <Show when={gridMeta()}>
        {(m) => (
          <div
            ref={setScrollerRef}
            class="ag-table-scroller"
            tabIndex={0}
            role="grid"
            aria-label={fileName() || txt().gridAriaLabel}
            aria-rowcount={m().totalRows + 1}
            aria-colcount={m().columnCount + 1}
            onKeyDown={handleGridKeyDown}
          >
            <div
              class="ag-table-canvas"
              style={{
                height: `${HEADER_HEIGHT + verticalWindow().canvasHeight}px`,
                width: `${totalWidth()}px`,
              }}
            >
              {/* 吸顶表头行 */}
              <div class="ag-table-head" role="row" aria-rowindex={1}>
                <div class="ag-table-num ag-table-corner" role="columnheader" aria-label="#">
                  #
                </div>
                <For each={visibleColIndices()}>
                  {(colIdx) => {
                    const headerLabel = () => m().headers[colIdx] ?? "";
                    const isNum = () => Boolean(m().numericColumns[colIdx]);
                    const dir = () => {
                      const s = sortState();
                      return s && s.column === colIdx ? s.direction : null;
                    };
                    const isSelectedCol = () => {
                      const sel = selection();
                      return sel?.kind === "cell" && sel.col === colIdx;
                    };
                    return (
                      <div
                        role="columnheader"
                        aria-colindex={colIdx + 2}
                        aria-sort={
                          dir() === "asc"
                            ? "ascending"
                            : dir() === "desc"
                              ? "descending"
                              : "none"
                        }
                        class="ag-table-th"
                        classList={{
                          "is-numeric": isNum(),
                          "is-sorted": dir() != null,
                          "is-active-col": isSelectedCol(),
                        }}
                        style={{
                          left: `var(--col-x-${colIdx})`,
                          width: `var(--col-w-${colIdx})`,
                        }}
                        title={
                          headerLabel()
                            ? `${headerLabel()} — ${txt().sortHint}`
                            : txt().sortHint
                        }
                        onClick={() => handleToggleSort(colIdx)}
                      >
                        <span class="ag-table-th-label">{headerLabel()}</span>
                        <span class="ag-table-sort-icon" aria-hidden="true">
                          <Show
                            when={dir() === "asc"}
                            fallback={
                              <Show
                                when={dir() === "desc"}
                                fallback={
                                  <ArrowUpDown
                                    size={ICON_SIZE.xs}
                                    class="ag-table-sort-idle"
                                  />
                                }
                              >
                                <ArrowDown size={ICON_SIZE.xs} />
                              </Show>
                            }
                          >
                            <ArrowUp size={ICON_SIZE.xs} />
                          </Show>
                        </span>
                        <span
                          class="ag-table-col-resize"
                          classList={{ "is-last": colIdx === m().columnCount - 1 }}
                          title={txt().resizeHint}
                          onPointerDown={(e) => handleColumnResizeStart(e, colIdx)}
                          onClick={(e) => e.stopPropagation()}
                          onDblClick={(e) => {
                            e.stopPropagation();
                            handleColumnAutoFit(colIdx);
                          }}
                        />
                      </div>
                    );
                  }}
                </For>
              </div>

              {/* 仅有表头时的轻量提示 */}
              <Show when={m().totalRows === 0}>
                <div class="ag-table-empty-rows">{txt().emptyRows}</div>
              </Show>

              {/* 虚拟化数据行 */}
              <For each={visibleRowIndices()}>
                {(rowIdx) => {
                  const rowData = () => getCachedRow(rowIdx);
                  const isRowSelected = () => {
                    const sel = selection();
                    if (!sel) return false;
                    if (sel.kind === "row" || sel.kind === "cell") return sel.row === rowIdx;
                    return rowIdx >= sel.startRow && rowIdx <= sel.endRow;
                  };
                  const isWholeRow = () => {
                    const sel = selection();
                    return sel?.kind === "row" && sel.row === rowIdx;
                  };
                  return (
                    <div
                      role="row"
                      aria-rowindex={rowIdx + 2}
                      class="ag-table-row"
                      classList={{
                        "is-selected": isRowSelected(),
                        "is-whole-row": isWholeRow(),
                      }}
                      style={{ transform: `translate3d(0, ${rowTopPx(rowIdx)}px, 0)` }}
                    >
                      <div
                        class="ag-table-num"
                        role="rowheader"
                        title={
                          sortState() && rowData()
                            ? txt().sourceLineTooltip(rowData()!.sourceRow + 2)
                            : undefined
                        }
                        onMouseDown={(e) => {
                          if (e.button !== 0) return;
                          untrack(scrollerRef)?.focus({ preventScroll: true });
                          selectAndReveal({ kind: "row", row: rowIdx });
                        }}
                      >
                        {(() => {
                          const r = rowData();
                          if (!r) return "";
                          return (sortState() ? r.sourceRow + 1 : rowIdx + 1).toLocaleString();
                        })()}
                      </div>

                      <For each={visibleColIndices()}>
                        {(colIdx) => {
                          const cellValue = () => rowData()?.cells[colIdx] ?? "";
                          const isNum = () => Boolean(m().numericColumns[colIdx]);
                          const isCellActive = () => {
                            const sel = selection();
                            return sel?.kind === "cell" && sel.row === rowIdx && sel.col === colIdx;
                          };
                          return (
                            <div
                              role="gridcell"
                              aria-colindex={colIdx + 2}
                              aria-selected={isCellActive() || isWholeRow()}
                              class="ag-table-td"
                              classList={{
                                "is-numeric": isNum(),
                                "is-active": isCellActive(),
                                "is-placeholder": rowData() == null,
                              }}
                              style={{
                                left: `var(--col-x-${colIdx})`,
                                width: `var(--col-w-${colIdx})`,
                              }}
                              title={cellValue().length > 16 ? cellValue() : undefined}
                              onMouseDown={(e) => {
                                if (e.button !== 0) return;
                                untrack(scrollerRef)?.focus({ preventScroll: true });
                                selectAndReveal({ kind: "cell", row: rowIdx, col: colIdx });
                              }}
                            >
                              {cellValue()}
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  );
                }}
              </For>
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}

export default TablePreview;
