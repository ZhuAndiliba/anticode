// Vite 原生 Web Worker：离主线程完成 CSV/TSV 索引扫描、按需行解码、排序与 TSV 复制导出。
// 所有核心算法复用 src/lib/csvParse.ts，不持有全表二维字符串数组以控制大文件内存占用。

import {
  DEFAULT_SAMPLE_ROWS,
  buildSortOrder,
  decodeDataSlice,
  decodeRows,
  detectDelimiter,
  exportSelectionAsTsv,
  indexCsvRows,
  inferColumnMetadata,
  type CsvRowIndex,
  type CsvSelection,
  type SortDirection,
} from "../lib/csvParse";

export type TableSortState = {
  column: number;
  direction: "asc" | "desc";
} | null;

export type TableSelection = CsvSelection;

export type TableWorkerRequest =
  | {
      type: "load";
      requestId: number;
      text: string;
      path?: string;
      delimiter?: string;
    }
  | {
      type: "slice";
      requestId: number;
      generation: number;
      startRow: number;
      endRow: number;
    }
  | {
      type: "sort";
      requestId: number;
      generation: number;
      column: number;
      direction: SortDirection;
    }
  | {
      type: "copy";
      requestId: number;
      generation: number;
      selection: TableSelection;
    }
  | {
      type: "dispose";
    };

export type TableWorkerResponse =
  | {
      type: "loaded";
      requestId: number;
      generation: number;
      totalRows: number;
      columnCount: number;
      headers: string[];
      numericColumns: boolean[];
      estimatedWidths: number[];
      delimiter: string;
      sampleRows: string[][];
    }
  | {
      type: "sliced";
      requestId: number;
      generation: number;
      startRow: number;
      endRow: number;
      rows: string[][];
      sourceRows: number[];
    }
  | {
      type: "sorted";
      requestId: number;
      generation: number;
      sort: TableSortState;
    }
  | {
      type: "copied";
      requestId: number;
      generation: number;
      text: string;
      kind: TableSelection["kind"];
    }
  | {
      type: "error";
      requestId: number;
      message: string;
    };

interface WorkerScopeLike {
  postMessage: (message: TableWorkerResponse) => void;
  onmessage: ((event: MessageEvent<TableWorkerRequest>) => void) | null;
}

const workerScope = globalThis as unknown as WorkerScopeLike;

let currentText = "";
let currentIndex: CsvRowIndex | null = null;
let currentOrder: Uint32Array | null = null;
let currentSort: TableSortState = null;
let currentColumnCount = 0;
let currentGeneration = 0;

function resetState() {
  currentText = "";
  currentIndex = null;
  currentOrder = null;
  currentSort = null;
  currentColumnCount = 0;
}

function post(message: TableWorkerResponse) {
  workerScope.postMessage(message);
}

function handleLoad(requestId: number, text: string, path?: string, explicitDelimiter?: string) {
  currentGeneration += 1;
  currentText = text;
  currentOrder = null;
  currentSort = null;

  const delimiter = explicitDelimiter ?? detectDelimiter(text, path);
  const index = indexCsvRows(text, delimiter);
  currentIndex = index;

  const headers =
    index.totalLines > 0 ? decodeRows(text, index.offsets, 0, 1, delimiter)[0] ?? [] : [];
  const sampleSlice = decodeDataSlice(
    text,
    index.offsets,
    0,
    Math.min(index.dataRowCount, DEFAULT_SAMPLE_ROWS),
    delimiter,
    null,
  );
  const meta = inferColumnMetadata(headers, sampleSlice.rows);
  currentColumnCount = meta.columnCount;

  post({
    type: "loaded",
    requestId,
    generation: currentGeneration,
    totalRows: index.dataRowCount,
    columnCount: meta.columnCount,
    headers,
    numericColumns: meta.numericColumns,
    estimatedWidths: meta.estimatedWidths,
    delimiter,
    sampleRows: sampleSlice.rows,
  });
}

function handleSlice(requestId: number, generation: number, startRow: number, endRow: number) {
  if (!currentIndex || generation !== currentGeneration) return;
  const decoded = decodeDataSlice(
    currentText,
    currentIndex.offsets,
    startRow,
    endRow,
    currentIndex.delimiter,
    currentOrder,
  );
  post({
    type: "sliced",
    requestId,
    generation: currentGeneration,
    startRow: Math.max(0, Math.floor(startRow)),
    endRow: Math.max(0, Math.floor(startRow)) + decoded.rows.length,
    rows: decoded.rows,
    sourceRows: decoded.sourceRows,
  });
}

function handleSort(
  requestId: number,
  generation: number,
  column: number,
  direction: SortDirection,
) {
  if (!currentIndex || generation !== currentGeneration) return;
  currentGeneration += 1;

  if (direction === "none") {
    currentOrder = null;
    currentSort = null;
  } else {
    currentOrder = buildSortOrder(
      currentText,
      currentIndex.offsets,
      column,
      direction,
      currentIndex.delimiter,
    );
    currentSort = { column, direction };
  }

  post({
    type: "sorted",
    requestId,
    generation: currentGeneration,
    sort: currentSort,
  });
}

function handleCopy(requestId: number, generation: number, selection: TableSelection) {
  if (!currentIndex || generation !== currentGeneration) return;
  const text = exportSelectionAsTsv(
    currentText,
    currentIndex.offsets,
    currentIndex.delimiter,
    selection,
    {
      order: currentOrder,
      columnCount: currentColumnCount,
    },
  );
  post({
    type: "copied",
    requestId,
    generation: currentGeneration,
    text,
    kind: selection.kind,
  });
}

workerScope.onmessage = (event: MessageEvent<TableWorkerRequest>) => {
  const req = event.data;
  if (!req) return;

  try {
    switch (req.type) {
      case "load":
        handleLoad(req.requestId, req.text, req.path, req.delimiter);
        break;
      case "slice":
        handleSlice(req.requestId, req.generation, req.startRow, req.endRow);
        break;
      case "sort":
        handleSort(req.requestId, req.generation, req.column, req.direction);
        break;
      case "copy":
        handleCopy(req.requestId, req.generation, req.selection);
        break;
      case "dispose":
        resetState();
        break;
    }
  } catch (err) {
    const requestId = "requestId" in req ? req.requestId : 0;
    const message = err instanceof Error ? err.message : String(err);
    post({ type: "error", requestId, message });
  }
};
