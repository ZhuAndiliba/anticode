import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSafeImageDataUrl,
  joinNotebookText,
  normalizeNotebookOutputs,
  parseNotebook,
  stripAnsi,
  summarizeHtmlOutput,
} from "./notebookParse.ts";

test("1. 解析标准 Jupyter v4 笔记本：元数据、统计、字符串与数组 source", () => {
  const nb = JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        display_name: "Python 3 (ipykernel)",
        language: "Python",
        name: "python3",
      },
    },
    cells: [
      {
        id: "cell-md-1",
        cell_type: "markdown",
        source: ["# 实验报告\n", "包含公式 $E = mc^2$"],
      },
      {
        id: "cell-code-1",
        cell_type: "code",
        execution_count: 3,
        source: "print('hello')",
        outputs: [],
      },
      {
        cell_type: "raw",
        source: ["raw note"],
      },
    ],
  });

  const res = parseNotebook(nb);
  assert.equal(res.ok, true);
  assert.equal(res.metadata.kernelName, "Python 3 (ipykernel)");
  assert.equal(res.metadata.language, "python");
  assert.equal(res.metadata.nbformat, 4);
  assert.equal(res.metadata.nbformatMinor, 5);
  assert.deepEqual(res.stats, { total: 3, code: 1, markdown: 1, raw: 1 });
  assert.equal(res.cells[0].id, "cell-md-1");
  assert.equal(res.cells[0].source, "# 实验报告\n包含公式 $E = mc^2$");
  assert.equal(res.cells[1].executionCount, 3);
  assert.equal(res.cells[1].source, "print('hello')");
  assert.equal(res.cells[2].cellType, "raw");
  assert.equal(res.cells[2].executionCount, null);
});

test("2. stream 输出区分 stdout/stderr 并彻底剥离 ANSI 转义符", () => {
  const outputs = normalizeNotebookOutputs([
    {
      output_type: "stream",
      name: "stdout",
      text: ["\u001b[32mOK\u001b[0m\r\n", "line 2"],
    },
    {
      output_type: "stream",
      name: "stderr",
      text: "\u001b[1;31mWarning:\u001b[0m deprecated",
    },
  ]);

  assert.deepEqual(outputs, [
    { kind: "stream", name: "stdout", text: "OK\nline 2" },
    { kind: "stream", name: "stderr", text: "Warning: deprecated" },
  ]);
});

test("3. execute_result 与 display_data 安全提取 PNG / JPEG Base64 并过滤非法载荷", () => {
  const outputs = normalizeNotebookOutputs([
    {
      output_type: "display_data",
      data: {
        "image/png": ["iVBORw0KGgo", "\nAAAA==\n"],
        "text/plain": "<Figure size 640x480>",
      },
    },
    {
      output_type: "execute_result",
      data: {
        "image/jpeg": "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
      },
    },
    {
      output_type: "display_data",
      data: {
        "image/png": "not-valid-base64!!!<script>",
        "text/plain": "fallback plain text",
      },
    },
  ]);

  assert.equal(outputs.length, 3);
  assert.deepEqual(outputs[0], {
    kind: "image",
    mime: "image/png",
    dataUrl: "data:image/png;base64,iVBORw0KGgoAAAA==",
  });
  assert.deepEqual(outputs[1], {
    kind: "image",
    mime: "image/jpeg",
    dataUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
  });
  assert.deepEqual(outputs[2], {
    kind: "text",
    text: "fallback plain text",
  });
  assert.equal(buildSafeImageDataUrl("image/png", "   "), null);
});

test("4. 提取 image/svg+xml 与 text/markdown 输出", () => {
  const outputs = normalizeNotebookOutputs([
    {
      output_type: "display_data",
      data: {
        "image/svg+xml": ["<svg viewBox='0 0 10 10'>", "<circle cx='5' cy='5' r='4'/>", "</svg>"],
      },
    },
    {
      output_type: "display_data",
      data: {
        "text/markdown": ["**汇总**：共 `42` 条记录"],
      },
    },
  ]);

  assert.deepEqual(outputs, [
    { kind: "svg", svg: "<svg viewBox='0 0 10 10'><circle cx='5' cy='5' r='4'/></svg>" },
    { kind: "markdown", text: "**汇总**：共 `42` 条记录" },
  ]);
});

test("5. text/html 安全纯文本降级（清除 script/style/注释，保留表格摘要）及优先级", () => {
  const html = `
    <!-- secret comment -->
    <style>.df { color: red; }</style>
    <script>alert("xss")</script>
    <table>
      <tr><th>Name</th><th>Score</th></tr>
      <tr><td>Alice &amp; Bob</td><td>98</td></tr>
    </table>
  `;
  const summary = summarizeHtmlOutput(html);
  assert.equal(summary.includes("alert"), false);
  assert.equal(summary.includes("color: red"), false);
  assert.equal(summary.includes("secret comment"), false);
  assert.equal(summary, "Name\tScore\nAlice & Bob\t98");

  // 仅有 text/html 时输出 html 摘要
  const onlyHtml = normalizeNotebookOutputs([
    { output_type: "execute_result", data: { "text/html": html } },
  ]);
  assert.equal(onlyHtml.length, 1);
  assert.equal(onlyHtml[0].kind, "html");
  if (onlyHtml[0].kind === "html") {
    assert.equal(onlyHtml[0].text, "Name\tScore\nAlice & Bob\t98");
    assert.equal(onlyHtml[0].rawLength, html.length);
  }

  // 同时存在 text/plain 与 text/html 时优先使用更工整的 text/plain
  const withPlain = normalizeNotebookOutputs([
    {
      output_type: "execute_result",
      data: {
        "text/plain": "   Name  Score\n0  Alice     98",
        "text/html": html,
      },
    },
  ]);
  assert.deepEqual(withPlain, [
    { kind: "text", text: "   Name  Score\n0  Alice     98" },
  ]);
});

test("6. error 输出解析（剥离 traceback ANSI 颜色码 + 缺 traceback 兜底）", () => {
  const outputs = normalizeNotebookOutputs([
    {
      output_type: "error",
      ename: "ZeroDivisionError",
      evalue: "division by zero",
      traceback: [
        "\u001b[0;31m-----------------------------------\u001b[0m",
        "\u001b[0;31mZeroDivisionError\u001b[0m: division by zero",
      ],
    },
    {
      output_type: "error",
      ename: "RuntimeError",
      evalue: "boom",
    },
  ]);

  assert.deepEqual(outputs, [
    {
      kind: "error",
      ename: "ZeroDivisionError",
      evalue: "division by zero",
      traceback: "-----------------------------------\nZeroDivisionError: division by zero",
    },
    {
      kind: "error",
      ename: "RuntimeError",
      evalue: "boom",
      traceback: "RuntimeError: boom",
    },
  ]);
});

test("7. 畸形输入容错：空文本、非 JSON、数组根、缺少 cells 字段", () => {
  const empty = parseNotebook("   ");
  assert.equal(empty.ok, false);
  assert.equal(empty.cells.length, 0);

  const badJson = parseNotebook("{broken json");
  assert.equal(badJson.ok, false);
  assert.match(badJson.error, /JSON/);

  const arrayRoot = parseNotebook("[1, 2, 3]");
  assert.equal(arrayRoot.ok, false);

  const missingCells = parseNotebook(JSON.stringify({ metadata: { language_info: { name: "rust" } } }));
  assert.equal(missingCells.ok, false);
  assert.equal(missingCells.metadata.language, "rust");
});

test("8. 缺字段与异常单元格容错：跳过非对象元素、未知 cell_type 降级 raw、非法 execution_count 置 null", () => {
  const nb = JSON.stringify({
    cells: [
      null,
      "invalid-cell",
      {
        cell_type: "heading",
        source: "Legacy heading",
      },
      {
        cell_type: "code",
        execution_count: -1,
        outputs: "not-an-array",
      },
    ],
  });

  const res = parseNotebook(nb);
  assert.equal(res.ok, true);
  assert.equal(res.cells.length, 2);
  assert.equal(res.cells[0].cellType, "raw");
  assert.equal(res.cells[0].source, "Legacy heading");
  assert.equal(res.cells[1].cellType, "code");
  assert.equal(res.cells[1].source, "");
  assert.equal(res.cells[1].executionCount, null);
  assert.deepEqual(res.cells[1].outputs, []);
});

test("9. 空笔记本合法解析（cells 为空数组）", () => {
  const res = parseNotebook(JSON.stringify({ cells: [], metadata: {} }));
  assert.equal(res.ok, true);
  assert.deepEqual(res.stats, { total: 0, code: 0, markdown: 0, raw: 0 });
  assert.equal(res.metadata.language, "python");
});

test("10. 兼容 nbformat v3 worksheets 结构与扁平输出字段", () => {
  const v3 = JSON.stringify({
    nbformat: 3,
    worksheets: [
      {
        cells: [
          {
            cell_type: "code",
            input: ["x = 1 + 1\n", "x"],
            prompt_number: 7,
            outputs: [
              { output_type: "pyout", text: "2" },
            ],
          },
        ],
      },
    ],
  });

  const res = parseNotebook(v3);
  assert.equal(res.ok, true);
  assert.equal(res.cells.length, 1);
  assert.equal(res.cells[0].executionCount, 7);
  assert.equal(res.cells[0].source, "x = 1 + 1\nx");
  assert.deepEqual(res.cells[0].outputs, [{ kind: "text", text: "2" }]);
});

test("11. stripAnsi 与 joinNotebookText 边界覆盖（OSC 序列与混合类型数组）", () => {
  assert.equal(stripAnsi("\u001b]0;Window Title\u0007hello \u001b[38;5;208m中文\u001b[0m"), "hello 中文");
  assert.equal(joinNotebookText(["a", 1, null, undefined, true, "b"]), "a1trueb");
  assert.equal(joinNotebookText(12345), "");
});
