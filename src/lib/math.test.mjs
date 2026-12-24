import assert from "node:assert/strict";
import test from "node:test";
import {
  isBlockMathStart,
  isLikelyCurrencyText,
  isLikelyEnvVarText,
  matchBlockMath,
  matchInlineMath,
  normalizeMathDelimiters,
  splitBlockMath,
  splitInlineMath,
} from "./math.ts";

test("1. matches single-line and multi-line $$ block math", () => {
  const single = ["$$\\bar{x} = \\frac{1}{n}$$"];
  assert.equal(isBlockMathStart(single, 0), true);
  const m1 = matchBlockMath(single, 0);
  assert.deepEqual(m1, {
    tex: "\\bar{x} = \\frac{1}{n}",
    raw: "$$\\bar{x} = \\frac{1}{n}$$",
    delimiter: "$$",
    nextIndex: 1,
  });

  const multi = ["$$", "a^2 + b^2 = c^2", "$$", "正文"];
  assert.equal(isBlockMathStart(multi, 0), true);
  const m2 = matchBlockMath(multi, 0);
  assert.equal(m2?.tex, "a^2 + b^2 = c^2");
  assert.equal(m2?.nextIndex, 3);
  assert.equal(m2?.delimiter, "$$");
});

test("2. matches single-line and multi-line \\[...\\] block math", () => {
  const single = ["  \\[ E = mc^2 \\]  "];
  const m1 = matchBlockMath(single, 0);
  assert.equal(m1?.tex, "E = mc^2");
  assert.equal(m1?.delimiter, "\\[");
  assert.equal(m1?.nextIndex, 1);

  const multi = ["\\[", "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}", "\\]"];
  const m2 = matchBlockMath(multi, 0);
  assert.equal(m2?.tex, "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}");
  assert.equal(m2?.delimiter, "\\[");
  assert.equal(m2?.nextIndex, 3);
});

test("3. splits block math across a document while preserving fenced code blocks", () => {
  const doc = [
    "前言",
    "$$",
    "x = 1",
    "$$",
    "```latex",
    "$$not_math$$",
    "\\[also_not_math\\]",
    "```",
    "~~~tex",
    "$$tilde_fence$$",
    "~~~",
    "\\[ y = 2 \\]",
  ].join("\n");

  const segs = splitBlockMath(doc);
  const mathSegs = segs.filter((s) => s.type === "math");
  assert.equal(mathSegs.length, 2);
  assert.equal(mathSegs[0].tex, "x = 1");
  assert.equal(mathSegs[1].tex, "y = 2");

  const textCombined = segs
    .filter((s) => s.type === "text")
    .map((s) => s.content)
    .join("\n");
  assert.ok(textCombined.includes("$$not_math$$"));
  assert.ok(textCombined.includes("\\[also_not_math\\]"));
  assert.ok(textCombined.includes("$$tilde_fence$$"));
});

test("4. rejects unclosed, trailing-prose, or empty block math delimiters", () => {
  assert.equal(matchBlockMath(["$$$$"], 0), null);
  assert.equal(matchBlockMath(["$$   $$"], 0), null);
  assert.equal(matchBlockMath(["\\[\\]"], 0), null);
  assert.equal(matchBlockMath(["\\[   \\]"], 0), null);
  assert.equal(matchBlockMath(["$$", "   ", "$$"], 0), null);
  assert.equal(matchBlockMath(["$$", "unclosed formula"], 0), null);
  // Single-line `$$x$$` with trailing prose on the same line is not a standalone block
  assert.equal(matchBlockMath(["$$x^2$$ 后面还有字"], 0), null);
});

test("5. parses inline $...$ and \\(...\\) formulas accurately", () => {
  const segs = splitInlineMath("给定 $x^2 + y^2 = r^2$ 与 \\(\\alpha + \\beta\\) 成立。");
  assert.deepEqual(segs, [
    { type: "text", value: "给定 " },
    { type: "math", tex: "x^2 + y^2 = r^2", raw: "$x^2 + y^2 = r^2$", display: false, delimiter: "$" },
    { type: "text", value: " 与 " },
    { type: "math", tex: "\\alpha + \\beta", raw: "\\(\\alpha + \\beta\\)", display: false, delimiter: "\\(" },
    { type: "text", value: " 成立。" },
  ]);
});

test("6. parses inline embedded $$...$$ within a sentence", () => {
  const segs = splitInlineMath("结果是 $$\\sqrt{2}$$ 单位");
  assert.deepEqual(segs, [
    { type: "text", value: "结果是 " },
    { type: "math", tex: "\\sqrt{2}", raw: "$$\\sqrt{2}$$", display: true, delimiter: "$$" },
    { type: "text", value: " 单位" },
  ]);
});

test("7. strictly excludes single currency values like $100 and $1,200.50", () => {
  for (const sample of [
    "价格是 $100",
    "营收 $1,200.50 左右",
    "预算 $50k 美元",
    "约 $100 USD",
  ]) {
    const segs = splitInlineMath(sample);
    assert.deepEqual(segs, [{ type: "text", value: sample }], `unexpected math in: ${sample}`);
  }
  assert.equal(isLikelyCurrencyText("100 USD"), true);
  assert.equal(isLikelyCurrencyText("1,200.50"), true);
});

test("8. strictly excludes currency ranges and multiple currency mentions on the same line", () => {
  for (const sample of [
    "$50 - $80",
    "$50-$80",
    "price is $5 and $10",
    "between $1,000 and $2,000",
    "费用在 $50 到 $80 之间",
    "区间 $100~$200 或 $50/$80",
    "($50,$60)",
  ]) {
    const segs = splitInlineMath(sample);
    assert.deepEqual(segs, [{ type: "text", value: sample }], `unexpected math in: ${sample}`);
  }
});

test("9. strictly excludes environment variables ($PATH, $HOME, $PATH:$HOME) in text and inline code", () => {
  for (const sample of [
    "检查 $PATH 配置",
    "echo $PATH and $HOME",
    "PATH=$PATH:$HOME/bin",
    "目录 $HOME/$USER",
    "在 shell 中 `$PATH` 和 `$HOME` 以及 ``$x + y$`` 都是代码",
  ]) {
    const segs = splitInlineMath(sample);
    assert.deepEqual(segs, [{ type: "text", value: sample }], `unexpected math in: ${sample}`);
  }
  assert.equal(isLikelyEnvVarText("PATH"), true);
  assert.equal(isLikelyEnvVarText("NODE_ENV"), true);
  assert.equal(isLikelyEnvVarText("PATH:"), true);
});

test("10. respects escaped delimiters (\\$, \\\\() and allows escaped \\$ inside a formula", () => {
  assert.deepEqual(splitInlineMath("花费 \\$100 和 \\$200"), [
    { type: "text", value: "花费 \\$100 和 \\$200" },
  ]);
  assert.deepEqual(splitInlineMath("字面量 \\$x + y\\$ 不是公式"), [
    { type: "text", value: "字面量 \\$x + y\\$ 不是公式" },
  ]);
  assert.deepEqual(splitInlineMath("双反斜杠 \\\\(x^2\\\\) 不是公式"), [
    { type: "text", value: "双反斜杠 \\\\(x^2\\\\) 不是公式" },
  ]);
  // Escaped `\$` inside math does not prematurely close the formula
  const segs = splitInlineMath("符号 $x + \\$5$ 合法");
  assert.deepEqual(segs, [
    { type: "text", value: "符号 " },
    { type: "math", tex: "x + \\$5", raw: "$x + \\$5$", display: false, delimiter: "$" },
    { type: "text", value: " 合法" },
  ]);
});

test("11. rejects empty, whitespace-padded, or multiline single-$ inline math", () => {
  for (const sample of [
    "空 $$",
    "空白 $ $ 和 $   $",
    "首尾空白 $ x + y $",
    "空括号 \\(\\) 和 \\(   \\)",
    "跨行 $x +\ny$ 不算行内",
    "标识符 foo$bar$baz",
  ]) {
    const segs = splitInlineMath(sample);
    assert.deepEqual(segs, [{ type: "text", value: sample }], `unexpected math in: ${sample}`);
  }
});

test("12. supports CJK adjacent to formulas and currency + formula on the same line", () => {
  const segs1 = splitInlineMath("预算 $50，公式为 $x + y = z$ 结束");
  assert.deepEqual(segs1, [
    { type: "text", value: "预算 $50，公式为 " },
    { type: "math", tex: "x + y = z", raw: "$x + y = z$", display: false, delimiter: "$" },
    { type: "text", value: " 结束" },
  ]);

  const segs2 = splitInlineMath("预算$50，公式$x+y=z$结束");
  assert.deepEqual(segs2, [
    { type: "text", value: "预算$50，公式" },
    { type: "math", tex: "x+y=z", raw: "$x+y=z$", display: false, delimiter: "$" },
    { type: "text", value: "结束" },
  ]);

  const segs3 = splitInlineMath("均值$\\bar{x}=\\frac{1}{n}$为正，其中$\\text{增长率}=5\\%$");
  const mathSegs = segs3.filter((s) => s.type === "math");
  assert.equal(mathSegs.length, 2);
  assert.equal(mathSegs[0].tex, "\\bar{x}=\\frac{1}{n}");
  assert.equal(mathSegs[1].tex, "\\text{增长率}=5\\%");
});

test("13. supports digit-leading math expressions and English ordinal suffixes like $n$th", () => {
  const segs = splitInlineMath("计算 $1 + 2 = 3$，常量 $0$ 与 $1/2$，以及 the $n$th term");
  const mathSegs = segs.filter((s) => s.type === "math");
  assert.deepEqual(
    mathSegs.map((m) => m.tex),
    ["1 + 2 = 3", "0", "1/2", "n"],
  );
});

test("14. supports nested parentheses inside \\(...\\) without premature closing", () => {
  const m = matchInlineMath("\\(f(x) = (a + b)^2\\) ok", 0);
  assert.deepEqual(m, {
    tex: "f(x) = (a + b)^2",
    raw: "\\(f(x) = (a + b)^2\\)",
    display: false,
    delimiter: "\\(",
    nextIndex: 20,
  });
});

test("15. matchInlineMath works directly at cursor positions for MarkdownMessage parseInline", () => {
  const line = "若 $a > 0$ 则 \\(b = 1\\)";
  const dollarPos = line.indexOf("$");
  const m1 = matchInlineMath(line, dollarPos);
  assert.equal(m1?.tex, "a > 0");
  assert.equal(m1?.nextIndex, dollarPos + "$a > 0$".length);

  const parenPos = line.indexOf("\\(");
  const m2 = matchInlineMath(line, parenPos);
  assert.equal(m2?.tex, "b = 1");
  assert.equal(m2?.nextIndex, line.length);

  // Non-math position returns null
  assert.equal(matchInlineMath(line, 0), null);
});

test("16. normalizeMathDelimiters canonicalizes standalone blocks while skipping code", () => {
  assert.equal(
    normalizeMathDelimiters("均值：\n\n$$\\bar{x} = 1$$\n\n完"),
    "均值：\n\n$$\n\\bar{x} = 1\n$$\n\n完",
  );
  assert.equal(
    normalizeMathDelimiters("见 \\(x^2\\) 与\n\\[ y = 1 \\]"),
    "见 $x^2$ 与\n\n$$\ny = 1\n$$\n",
  );
  const withCode = "```\n$$a$$\n\\[b\\]\n```\nand `\\(c\\)`";
  assert.equal(normalizeMathDelimiters(withCode), withCode);
});
