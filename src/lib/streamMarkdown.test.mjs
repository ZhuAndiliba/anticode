import assert from "node:assert/strict";
import test from "node:test";
import {
  STREAMING_LINK_HREF,
  completeStreamingMarkdown,
  hasOpenCodeFence,
  isFenceOpenAt,
  isStreamingLinkHref,
  scanFenceState,
  stabilizePartialTex,
} from "./streamMarkdown.ts";

test("1. auto-closes unclosed bold, italic, bold+italic, underline, and strikethrough", () => {
  assert.equal(
    completeStreamingMarkdown("根据数据，**华东区营收同比"),
    "根据数据，**华东区营收同比**",
  );
  assert.equal(completeStreamingMarkdown("这是 *斜体文本"), "这是 *斜体文本*");
  assert.equal(completeStreamingMarkdown("这是 ***重点强调"), "这是 ***重点强调***");
  assert.equal(completeStreamingMarkdown("旧口径 ~~已废弃"), "旧口径 ~~已废弃~~");
  assert.equal(completeStreamingMarkdown("英文 __bold text"), "英文 __bold text__");
  assert.equal(completeStreamingMarkdown("英文 _italic text"), "英文 _italic text_");
});

test("2. handles partial closing emphasis/strikethrough delimiters without doubling", () => {
  assert.equal(completeStreamingMarkdown("**华东区*"), "**华东区**");
  assert.equal(completeStreamingMarkdown("***强调**"), "***强调***");
  assert.equal(completeStreamingMarkdown("***强调*"), "***强调***");
  assert.equal(completeStreamingMarkdown("~~旧数据~"), "~~旧数据~~");
  assert.equal(completeStreamingMarkdown("__bold_"), "__bold__");
});

test("3. hides bare dangling inline openers at EOF to prevent raw token or <hr> flash", () => {
  assert.equal(completeStreamingMarkdown("结果：**"), "结果：");
  assert.equal(completeStreamingMarkdown("结果：*"), "结果：");
  assert.equal(completeStreamingMarkdown("结果：***"), "结果：");
  assert.equal(completeStreamingMarkdown("结果：~~"), "结果：");
  assert.equal(completeStreamingMarkdown("结果：**   "), "结果：");
  assert.equal(completeStreamingMarkdown("脚本 `"), "脚本 ");
});

test("4. preserves CJK punctuation, intraword underscores, list bullets, ~ ranges, and math operators", () => {
  assert.equal(
    completeStreamingMarkdown("**结论：**后面**重点"),
    "**结论：**后面**重点**",
  );
  assert.equal(completeStreamingMarkdown("看**「这个」**之后**待续"), "看**「这个」**之后**待续**");
  assert.equal(completeStreamingMarkdown("- 列表项\n* 第二项"), "- 列表项\n* 第二项");
  assert.equal(
    completeStreamingMarkdown("查看 sales_q3_2026 和 user_id"),
    "查看 sales_q3_2026 和 user_id",
  );
  assert.equal(completeStreamingMarkdown("增幅约 5~10%"), "增幅约 5~10%");
  assert.equal(completeStreamingMarkdown("计算 2 * 3"), "计算 2 * 3");
});

test("5. closes nested inline code and emphasis in strict LIFO order", () => {
  assert.equal(
    completeStreamingMarkdown("**运行 `python3 monthly.py"),
    "**运行 `python3 monthly.py`**",
  );
  assert.equal(
    completeStreamingMarkdown("嵌套 ``a ` b"),
    "嵌套 ``a ` b``",
  );
  assert.equal(
    completeStreamingMarkdown("半截 ``code`"),
    "半截 ``code``",
  );
});

test("6. keeps open code fences open (never auto-closes) and exposes fence state helpers", () => {
  const openMermaid = "流程：\n\n```mermaid\nflowchart TD\n  A --> B";
  const stabilized = completeStreamingMarkdown(openMermaid);
  assert.equal(stabilized, openMermaid);
  assert.equal(hasOpenCodeFence(stabilized), true);

  const info = scanFenceState(stabilized);
  assert.equal(info.inFence, true);
  assert.equal(info.char, "`");
  assert.equal(info.len, 3);
  assert.equal(info.lang, "mermaid");
  assert.equal(isFenceOpenAt(stabilized, info.openLineStart, stabilized.length), true);
});

test("7. strips partial closing fence markers at EOF for ``` and ~~~ fences", () => {
  assert.equal(
    completeStreamingMarkdown("```python\nprint(1)\n`"),
    "```python\nprint(1)\n",
  );
  assert.equal(
    completeStreamingMarkdown("```python\nprint(1)\n``"),
    "```python\nprint(1)\n",
  );
  assert.equal(
    completeStreamingMarkdown("~~~bash\necho hi\n~~"),
    "~~~bash\necho hi\n",
  );
  // Closed fence stays closed
  const closed = "```mermaid\nflowchart LR\n  A --> B\n```";
  assert.equal(hasOpenCodeFence(closed), false);
  assert.equal(isFenceOpenAt(closed, 0, closed.length), false);
});

test("8. handles nested fences (4-backtick outer fence containing 3-backtick lines)", () => {
  const nestedOpen = "````markdown\n```js\nconst x = 1\n```";
  assert.equal(hasOpenCodeFence(nestedOpen), true);
  // 3 backticks at EOF inside a 4-backtick fence is treated as partial closing fence
  const stabilized = completeStreamingMarkdown(nestedOpen);
  assert.equal(stabilized, "````markdown\n```js\nconst x = 1\n");
  assert.equal(hasOpenCodeFence(stabilized), true);

  const nestedClosed = "````markdown\n```js\nconst x = 1\n```\n````\n\n**说明";
  assert.equal(hasOpenCodeFence(nestedClosed), false);
  assert.equal(
    completeStreamingMarkdown(nestedClosed),
    "````markdown\n```js\nconst x = 1\n```\n````\n\n**说明**",
  );
});

test("9. does not mutate markdown or math tokens inside open fenced code blocks", () => {
  const insideCode = '```python\n# **not bold**\nx = "[link](https://a"\ny = "$x + y"\n';
  assert.equal(completeStreamingMarkdown(insideCode), insideCode);
});

test("10. stabilizes trailing text written after a closed fenced code block", () => {
  const afterCode = "```ts\nconst a = 1;\n```\n\n**总结：华东区";
  assert.equal(
    completeStreamingMarkdown(afterCode),
    "```ts\nconst a = 1;\n```\n\n**总结：华东区**",
  );
});

test("11. strips bare dangling block prefixes on the last line while preserving completed blocks", () => {
  assert.equal(completeStreamingMarkdown("正文\n###"), "正文");
  assert.equal(completeStreamingMarkdown("正文\n###   "), "正文");
  assert.equal(completeStreamingMarkdown("正文\n>"), "正文");
  assert.equal(completeStreamingMarkdown("正文\n> >"), "正文");
  assert.equal(completeStreamingMarkdown("正文\n---"), "正文");
  assert.equal(completeStreamingMarkdown("正文\n--"), "正文");
  assert.equal(completeStreamingMarkdown("正文\n``"), "正文");
  // Once newline or content arrives, block syntax is preserved
  assert.equal(completeStreamingMarkdown("正文\n---\n"), "正文\n---\n");
  assert.equal(completeStreamingMarkdown("正文\n### 标题"), "正文\n### 标题");
  assert.equal(completeStreamingMarkdown("正文\n> 引用"), "正文\n> 引用");
});

test("12. completes in-progress GFM table delimiter rows and preserves alignment", () => {
  assert.equal(
    completeStreamingMarkdown("| 月份 | 营收 | 环比 |\n| --- |"),
    "| 月份 | 营收 | 环比 |\n| --- | --- | --- |",
  );
  assert.equal(
    completeStreamingMarkdown("| a | b |\n| ---"),
    "| a | b |\n| --- | --- |",
  );
  assert.equal(
    completeStreamingMarkdown("| a | b | c |\n| :--- | :---: | -"),
    "| a | b | c |\n| :--- | :---: | --- |",
  );
  assert.equal(
    completeStreamingMarkdown("| a | b |\n|"),
    "| a | b |\n| --- | --- |",
  );
  // Escaped pipes and inline code pipes inside header do not inflate column count
  assert.equal(
    completeStreamingMarkdown("| `a|b` | c\\|d |\n| -"),
    "| `a|b` | c\\|d |\n| --- | --- |",
  );
});

test("13. drops a bare trailing pipe line at the start of a new table data row", () => {
  const partial = "| 月份 | 营收 |\n| --- | --- |\n| 2025-01 | 18万 |\n|";
  assert.equal(
    completeStreamingMarkdown(partial),
    "| 月份 | 营收 |\n| --- | --- |\n| 2025-01 | 18万 |",
  );
});

test("14. hides incomplete image syntax until closing paren arrives", () => {
  assert.equal(completeStreamingMarkdown("趋势图：![营收"), "趋势图：");
  assert.equal(completeStreamingMarkdown("趋势图：![营收趋势]"), "趋势图：");
  assert.equal(
    completeStreamingMarkdown("趋势图：![营收趋势](file:///home/user/chart"),
    "趋势图：",
  );
  assert.equal(
    completeStreamingMarkdown("趋势图：![营收趋势](chart.png)"),
    "趋势图：![营收趋势](chart.png)",
  );
});

test("15. stabilizes incomplete links to streaming placeholder href without breaking completed links or Image refs", () => {
  assert.equal(
    completeStreamingMarkdown("参考 [国家统计局报告](https://www.stats.gov.cn/2026"),
    `参考 [国家统计局报告](${STREAMING_LINK_HREF})`,
  );
  assert.equal(isStreamingLinkHref(STREAMING_LINK_HREF), true);
  assert.equal(isStreamingLinkHref("https://example.com"), false);

  assert.equal(
    completeStreamingMarkdown("参考 [**国家统计局报告**](https://www.stats.gov.cn/2026"),
    `参考 [**国家统计局报告**](${STREAMING_LINK_HREF})`,
  );
  // Completed link URL containing underscores must not open italic
  assert.equal(
    completeStreamingMarkdown("详见 [报告](https://example.com/sales_q3_report) 和 **结论"),
    "详见 [报告](https://example.com/sales_q3_report) 和 **结论**",
  );
  // AntiCode inline image reference stays untouched
  assert.equal(completeStreamingMarkdown("见附件 [Image #1]"), "见附件 [Image #1]");
});

test("16. stabilizes unclosed block math ($$ and \\[) including partial closing delimiter and environments", () => {
  assert.equal(
    completeStreamingMarkdown("公式如下：\n\n$$\n\\bar{x} = \\frac{1}{n"),
    "公式如下：\n\n$$\n\\bar{x} = \\frac{1}{n}\n$$",
  );
  // Partial closing single `$` at EOF
  assert.equal(
    completeStreamingMarkdown("公式：\n\n$$\nx^2 + 1\n$"),
    "公式：\n\n$$\nx^2 + 1\n$$",
  );
  // `\[` unclosed block math
  assert.equal(
    completeStreamingMarkdown("公式如下：\n\\[ \\sum_{i=1}^{n} x_i"),
    "公式如下：\n\\[\\sum_{i=1}^{n} x_i\\]",
  );
  // Unclosed matrix environment auto-closes `\end{pmatrix}`
  assert.equal(
    completeStreamingMarkdown("$$\nA = \\begin{pmatrix} a & b \\\\ c & d"),
    "$$\nA = \\begin{pmatrix} a & b \\\\ c & d\n\\end{pmatrix}\n$$",
  );
  // Bare dangling block math openers are hidden
  assert.equal(completeStreamingMarkdown("见公式\n$$"), "见公式");
  assert.equal(completeStreamingMarkdown("见公式 \\["), "见公式");
});

test("17. stabilizes unclosed inline math (\\( and $) with unbalanced braces, \\frac, and \\left", () => {
  assert.equal(
    completeStreamingMarkdown("增长率 $g = \\left(\\frac{238771.95}{182340.50"),
    "增长率 $g = \\left(\\frac{238771.95}{182340.50} \\right.$",
  );
  assert.equal(
    completeStreamingMarkdown("分子未完 $g = \\frac{238771.95}"),
    "分子未完 $g = \\frac{238771.95}{\\phantom{0}}$",
  );
  assert.equal(
    completeStreamingMarkdown("LaTeX 括号 \\(x^2 + y"),
    "LaTeX 括号 \\(x^2 + y\\)",
  );
  // Digit-leading math formula still closes properly
  assert.equal(
    completeStreamingMarkdown("计算 $1 + 2"),
    "计算 $1 + 2$",
  );
  // Zero-arg symbol like `\pi` is preserved while incomplete `\fr` is stripped
  assert.equal(stabilizePartialTex("x = \\pi"), "x = \\pi");
  assert.equal(stabilizePartialTex("x + \\fr"), "x +");
});

test("18. does not misclassify currency amounts or env vars as unclosed math, yet closes real math after them", () => {
  assert.equal(completeStreamingMarkdown("单价 $100"), "单价 $100");
  assert.equal(completeStreamingMarkdown("区间 $50 - $80"), "区间 $50 - $80");
  assert.equal(completeStreamingMarkdown("price is $5 and $10"), "price is $5 and $10");
  assert.equal(completeStreamingMarkdown("营收 $1,200.50 左右"), "营收 $1,200.50 左右");
  assert.equal(completeStreamingMarkdown("查看 $PATH 和 $NODE_ENV"), "查看 $PATH 和 $NODE_ENV");
  // Currency followed by a real unclosed math formula on the same line
  assert.equal(
    completeStreamingMarkdown("预算 $50，公式 $x + y"),
    "预算 $50，公式 $x + y$",
  );
});

test("19. ignores * and _ inside completed inline math spans when balancing emphasis", () => {
  assert.equal(
    completeStreamingMarkdown("公式 $a_i * b_j$ 之后 **重点"),
    "公式 $a_i * b_j$ 之后 **重点**",
  );
  assert.equal(
    completeStreamingMarkdown("公式 \\(a_i * b_j\\) 之后 **重点"),
    "公式 \\(a_i * b_j\\) 之后 **重点**",
  );
});

test("20. supports optional validateTex callback fallback when exotic partial TeX fails validation", () => {
  const result = completeStreamingMarkdown("测试 $a + \\customBrokenCmd{1", {
    validateTex: (tex) => !tex.includes("\\customBrokenCmd"),
  });
  assert.equal(result, "测试 $a +$");
});

test("21. character-by-character streaming simulation never leaves dangling syntax tokens", () => {
  const fullReply = [
    "### 2025 上半年核心结论",
    "",
    "根据 `sales_2025.csv` 统计，**华东区营收**同比提升 **18.4%**，单价 $100，区间 $50 - $80，旧口径 ~~15.2%~~ 已废弃。",
    "",
    "| 月份 | 营收（元） | 环比 |",
    "| --- | ---: | ---: |",
    "| 2025-01 | 182,340.50 | — |",
    "",
    "增长率为 $g = \\left(\\frac{238}{182}\\right) - 1$，方差 \\(\\sigma^2 = x_i\\)，详见 [统计报告](https://example.com/report_2025)。",
    "",
    "$$",
    "\\bar{x} = \\frac{1}{n} \\sum_{i=1}^{n} x_i",
    "$$",
    "",
    "```mermaid",
    "flowchart TD",
    "  A --> B",
    "```",
    "",
    "图示：![趋势图](file:///tmp/trend.png)",
  ].join("\n");

  for (let len = 1; len <= fullReply.length; len++) {
    const prefix = fullReply.slice(0, len);
    const out = completeStreamingMarkdown(prefix);
    assert.equal(typeof out, "string");

    // Outside open code fences, never leak partial URLs or incomplete image openers.
    if (!hasOpenCodeFence(out)) {
      assert.equal(
        /\[[^\]]*\]\(https?:\/\/[^)\s]*$/.test(out),
        false,
        `unclosed link URL leaked at len=${len}: ${JSON.stringify(out.slice(-40))}`,
      );
      assert.equal(
        /!\[[^\]]*(?:\]\([^)]*)?$/.test(out),
        false,
        `incomplete image leaked at len=${len}: ${JSON.stringify(out.slice(-40))}`,
      );
      // Table delimiter row must never stay half-formed right after header row
      assert.equal(
        /\| 月份 \| 营收（元） \| 环比 \|\n\|(?: -+| --- \|)$/.test(out),
        false,
        `incomplete table delimiter at len=${len}: ${JSON.stringify(out.slice(-50))}`,
      );
    }
  }
});

test("22. hides unclosed trailing <plugin-card> while streaming and restores immediately once closed", () => {
  // Partial tag name / attributes / opening tag / closing tag are hidden
  assert.equal(completeStreamingMarkdown("推荐插件：\n\n<plugin"), "推荐插件：");
  assert.equal(completeStreamingMarkdown("推荐插件：\n\n<plugin-ca"), "推荐插件：");
  assert.equal(
    completeStreamingMarkdown('推荐插件：<plugin-card catalog-id="antigravity'),
    "推荐插件：",
  );
  assert.equal(
    completeStreamingMarkdown('推荐插件：<plugin-card catalog-id="foo" /'),
    "推荐插件：",
  );
  assert.equal(
    completeStreamingMarkdown('推荐插件：<plugin-card catalog-id="foo">'),
    "推荐插件：",
  );
  assert.equal(
    completeStreamingMarkdown('推荐插件：<plugin-card catalog-id="foo"></plugin-ca'),
    "推荐插件：",
  );
  assert.equal(
    completeStreamingMarkdown('<plugin-card catalog-id="foo">evil'),
    "",
  );

  // Completed paired or self-closing tags are preserved verbatim
  const paired = '推荐插件：<plugin-card catalog-id="antigravity-plugins-official/plugin/github"></plugin-card>';
  assert.equal(completeStreamingMarkdown(paired), paired);

  const selfClosing = '推荐插件：<plugin-card catalog-id="antigravity-plugins-official/plugin/github" />';
  assert.equal(completeStreamingMarkdown(selfClosing), selfClosing);

  // Earlier completed card stays visible while a second trailing card is still streaming
  assert.equal(
    completeStreamingMarkdown('<plugin-card catalog-id="a/b" />\n<plugin-card catalog-id="c/d'),
    '<plugin-card catalog-id="a/b" />',
  );

  // Underscores inside completed <plugin-card catalog-id="..."> never trigger italic emphasis
  assert.equal(
    completeStreamingMarkdown('<plugin-card catalog-id="my_org/_tool"></plugin-card> **安装后'),
    '<plugin-card catalog-id="my_org/_tool"></plugin-card> **安装后**',
  );

  // Unclosed <plugin-card inside fenced code blocks or inline code is NEVER hidden
  const insideFence = '```html\n<plugin-card catalog-id="antigravity';
  assert.equal(completeStreamingMarkdown(insideFence), insideFence);

  assert.equal(
    completeStreamingMarkdown('用法：`<plugin-card catalog-id="foo'),
    '用法：`<plugin-card catalog-id="foo`',
  );

  // Unrelated `<p>` / comparison operators stay untouched
  assert.equal(completeStreamingMarkdown("比较 a < b 且 <p"), "比较 a < b 且 <p");

  // Character-by-character streaming simulation for a full <plugin-card> reply
  const cardReply =
    '请先安装 GitHub 插件：\n\n<plugin-card catalog-id="antigravity-plugins-official/plugin/github"></plugin-card>\n\n安装完成后点击 [GitHub](customization://github)。';
  for (let len = 1; len <= cardReply.length; len++) {
    const out = completeStreamingMarkdown(cardReply.slice(0, len));
    assert.equal(
      /<plugin-card(?![^>]*\/>)(?![\s\S]*<\/plugin-card\s*>)/i.test(out),
      false,
      `unclosed <plugin-card leaked at len=${len}: ${JSON.stringify(out)}`,
    );
  }
});
