import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSortOrder,
  decodeDataSlice,
  decodeRows,
  detectDelimiter,
  exportSelectionAsTsv,
  extractCsvCell,
  indexCsvRows,
  inferColumnMetadata,
  parseCsvRecord,
  parseNumericCell,
} from "./csvParse.ts";

test("1. parseCsvRecord handles plain cells, empty fields, and trailing delimiter", () => {
  assert.deepEqual(parseCsvRecord("a,b,,c", ","), ["a", "b", "", "c"]);
  assert.deepEqual(parseCsvRecord("a,b,", ","), ["a", "b", ""]);
  assert.deepEqual(parseCsvRecord("", ","), [""]);
});

test("2. parseCsvRecord handles quoted commas and escaped double quotes", () => {
  assert.deepEqual(parseCsvRecord('"hello, world","say ""hi""",plain', ","), [
    "hello, world",
    'say "hi"',
    "plain",
  ]);
  assert.deepEqual(parseCsvRecord('""""', ","), ['"']);
});

test("3. indexCsvRows preserves LF and CRLF newlines inside quoted fields", () => {
  const csv = 'id,note,val\r\n1,"line1\r\nline2",10\r\n2,"alpha\nbeta",20\r\n';
  const idx = indexCsvRows(csv, ",");
  assert.equal(idx.totalLines, 3);
  assert.equal(idx.dataRowCount, 2);

  const rows = decodeRows(csv, idx.offsets, 0, 3, ",");
  assert.deepEqual(rows, [
    ["id", "note", "val"],
    ["1", "line1\r\nline2", "10"],
    ["2", "alpha\nbeta", "20"],
  ]);
});

test("4. detectDelimiter defaults to tab for .tsv/.tab and sniffs comma/tab/semicolon safely", () => {
  assert.equal(detectDelimiter("a,b,c\n1,2,3\n", "metrics.tsv"), "\t");
  assert.equal(detectDelimiter("a,b,c\n1,2,3\n", "legacy.TAB"), "\t");
  assert.equal(detectDelimiter("a,b,c\n1,2,3\n", "data.csv"), ",");
  assert.equal(detectDelimiter("a\tb\tc\n1\t2\t3\n"), "\t");
  assert.equal(detectDelimiter('a;b;c\n"1,5";2;3\n"2,0";4;5\n'), ";");
  assert.equal(detectDelimiter("single_column\nvalue\n"), ",");
});

test("5. indexCsvRows handles UTF-8 BOM and file without trailing newline", () => {
  const csv = "\uFEFFname,score\nAlice,98\nBob,87";
  const idx = indexCsvRows(csv, ",");
  assert.equal(idx.totalLines, 3);
  assert.equal(idx.dataRowCount, 2);
  const rows = decodeRows(csv, idx.offsets, 0, 3, ",");
  assert.deepEqual(rows[0], ["name", "score"]);
  assert.deepEqual(rows[2], ["Bob", "87"]);
});

test("6. empty file and header-only table edge cases", () => {
  const emptyIdx = indexCsvRows("", ",");
  assert.equal(emptyIdx.totalLines, 0);
  assert.equal(emptyIdx.dataRowCount, 0);
  assert.deepEqual(decodeRows("", emptyIdx.offsets, 0, 10, ","), []);
  assert.equal(
    exportSelectionAsTsv("", emptyIdx.offsets, ",", { kind: "row", row: 0 }),
    "",
  );

  const headerOnly = "colA,colB,colC\n";
  const hIdx = indexCsvRows(headerOnly, ",");
  assert.equal(hIdx.totalLines, 1);
  assert.equal(hIdx.dataRowCount, 0);
  assert.deepEqual(decodeRows(headerOnly, hIdx.offsets, 0, 5, ","), [["colA", "colB", "colC"]]);
  const slice = decodeDataSlice(headerOnly, hIdx.offsets, 0, 10, ",");
  assert.deepEqual(slice.rows, []);
  assert.deepEqual(slice.sourceRows, []);
});

test("7. large row slicing decodes only requested range accurately", () => {
  const lines = ["id,label,amount"];
  const totalDataRows = 25000;
  for (let i = 0; i < totalDataRows; i += 1) {
    lines.push(`${i},item_${i},${(i * 1.5).toFixed(2)}`);
  }
  const csv = lines.join("\n");
  const idx = indexCsvRows(csv, ",");
  assert.equal(idx.totalLines, totalDataRows + 1);
  assert.equal(idx.dataRowCount, totalDataRows);
  assert.equal(idx.offsets.length, (totalDataRows + 1) * 2);

  const midSlice = decodeDataSlice(csv, idx.offsets, 19998, 20002, ",");
  assert.deepEqual(midSlice.sourceRows, [19998, 19999, 20000, 20001]);
  assert.deepEqual(midSlice.rows[0], ["19998", "item_19998", "29997.00"]);
  assert.deepEqual(midSlice.rows[3], ["20001", "item_20001", "30001.50"]);
});

test("8. parseNumericCell supports commas, signs, decimals, scientific notation, and percentages", () => {
  assert.equal(parseNumericCell("1,234,567.89"), 1234567.89);
  assert.equal(parseNumericCell("-42.5"), -42.5);
  assert.equal(parseNumericCell("+0.75"), 0.75);
  assert.equal(parseNumericCell(".5"), 0.5);
  assert.equal(parseNumericCell("85.2%"), 85.2);
  assert.equal(parseNumericCell("1.5e3"), 1500);
  assert.equal(parseNumericCell(""), null);
  assert.equal(parseNumericCell("-"), null);
  assert.equal(parseNumericCell("."), null);
  assert.equal(parseNumericCell("1,23"), null);
  assert.equal(parseNumericCell("abc"), null);
});

test("9. inferColumnMetadata detects numeric columns and estimates bounded widths", () => {
  const headers = ["名称", "销售额", "增长率", "备注"];
  const sample = [
    ["华东大区", "1,250.50", "+12.5%", "正常"],
    ["华南大区", "", "-3.2%", "这是一段比较长的中文备注说明用于测试宽度估算"],
    ["华北大区", "980", "0%", ""],
  ];
  const meta = inferColumnMetadata(headers, sample);
  assert.equal(meta.columnCount, 4);
  assert.deepEqual(meta.numericColumns, [false, true, true, false]);
  for (const w of meta.estimatedWidths) {
    assert.ok(w >= 64 && w <= 360, `width ${w} out of range`);
  }
  assert.ok(meta.estimatedWidths[3] > meta.estimatedWidths[2]);
});

test("10. buildSortOrder sorts numeric columns numerically with empty cells always at bottom", () => {
  const csv = [
    "item,price",
    "a,100",
    "b,20",
    "c,",
    "d,-5.5",
    'e,"1,200"',
    "f,   ",
  ].join("\n");
  const idx = indexCsvRows(csv, ",");

  const asc = buildSortOrder(csv, idx.offsets, 1, "asc", ",");
  assert.ok(asc instanceof Uint32Array);
  const ascSlice = decodeDataSlice(csv, idx.offsets, 0, 6, ",", asc);
  assert.deepEqual(
    ascSlice.rows.map((r) => r[0]),
    ["d", "b", "a", "e", "c", "f"],
  );

  const desc = buildSortOrder(csv, idx.offsets, 1, "desc", ",");
  const descSlice = decodeDataSlice(csv, idx.offsets, 0, 6, ",", desc);
  assert.deepEqual(
    descSlice.rows.map((r) => r[0]),
    ["e", "a", "b", "d", "c", "f"],
  );

  assert.equal(buildSortOrder(csv, idx.offsets, 1, "none", ","), null);
});

test("11. buildSortOrder sorts text columns naturally and keeps empty cells last", () => {
  const csv = [
    "key,name",
    "1,item10",
    "2,",
    "3,item2",
    "4,item1",
  ].join("\n");
  const idx = indexCsvRows(csv, ",");

  const asc = buildSortOrder(csv, idx.offsets, 1, "asc", ",");
  const ascSlice = decodeDataSlice(csv, idx.offsets, 0, 4, ",", asc);
  assert.deepEqual(
    ascSlice.rows.map((r) => r[1]),
    ["item1", "item2", "item10", ""],
  );

  const desc = buildSortOrder(csv, idx.offsets, 1, "desc", ",");
  const descSlice = decodeDataSlice(csv, idx.offsets, 0, 4, ",", desc);
  assert.deepEqual(
    descSlice.rows.map((r) => r[1]),
    ["item10", "item2", "item1", ""],
  );
});

test("12. exportSelectionAsTsv exports cell, whole row, range, and sorted view accurately", () => {
  const csv = [
    "id,name,note",
    '1,Beta,"has\ttab"',
    '2,Alpha,"multi\nline"',
    '3,Gamma,"plain"',
  ].join("\n");
  const idx = indexCsvRows(csv, ",");

  // 单格原样复制
  assert.equal(
    exportSelectionAsTsv(csv, idx.offsets, ",", { kind: "cell", row: 1, col: 2 }),
    "multi\nline",
  );

  // 整行导出为 TSV（含特殊字符自动引号转义）
  assert.equal(
    exportSelectionAsTsv(csv, idx.offsets, ",", { kind: "row", row: 0 }, { columnCount: 3 }),
    '1\tBeta\t"has\ttab"',
  );

  // 排序后的整行与矩形区域导出
  const order = buildSortOrder(csv, idx.offsets, 1, "asc", ",");
  assert.equal(
    exportSelectionAsTsv(
      csv,
      idx.offsets,
      ",",
      { kind: "range", startRow: 0, endRow: 1, startCol: 0, endCol: 1 },
      { order },
    ),
    "2\tAlpha\n1\tBeta",
  );
});

test("13. extractCsvCell extracts specific column accurately including quoted escapes", () => {
  const record = '"a,b","say ""hello""",third,42';
  assert.equal(extractCsvCell(record, 0, ","), "a,b");
  assert.equal(extractCsvCell(record, 1, ","), 'say "hello"');
  assert.equal(extractCsvCell(record, 2, ","), "third");
  assert.equal(extractCsvCell(record, 3, ","), "42");
  assert.equal(extractCsvCell(record, 4, ","), "");
});
