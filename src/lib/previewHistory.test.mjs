import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyPreviewKind,
  collectArtifactPathsFromText,
  extractPreviewName,
  normalizePreviewPath,
  upsertPreviewEntry,
} from "./previewHistory.ts";

test("normalizePreviewPath strips file:// prefix, decodes URI, normalizes slashes, and trims whitespace", () => {
  assert.equal(
    normalizePreviewPath("  file:///Users/alice/.gemini/antigravity/brain/cid/implementation_plan.md  "),
    "/Users/alice/.gemini/antigravity/brain/cid/implementation_plan.md",
  );
  assert.equal(
    normalizePreviewPath("file://localhost/Users/alice/my%20plan.md#L10-L24"),
    "/Users/alice/my plan.md",
  );
  assert.equal(
    normalizePreviewPath("file:///C:/Users/alice/docs/demo.html?v=2"),
    "C:/Users/alice/docs/demo.html",
  );
  assert.equal(
    normalizePreviewPath("C:\\Users\\alice\\.gemini\\antigravity\\brain\\cid\\task.md"),
    "C:/Users/alice/.gemini/antigravity/brain/cid/task.md",
  );
  assert.equal(
    normalizePreviewPath("/Users/alice/notes.md#L12"),
    "/Users/alice/notes.md",
  );
  assert.equal(
    normalizePreviewPath("   "),
    "",
  );
});

test("extractPreviewName returns readable file names across POSIX, Windows, and file URIs", () => {
  assert.equal(
    extractPreviewName("file:///Users/alice/.gemini/antigravity/brain/cid/walkthrough.md"),
    "walkthrough.md",
  );
  assert.equal(
    extractPreviewName("C:\\Users\\alice\\preview\\index.html"),
    "index.html",
  );
  assert.equal(
    extractPreviewName("/Users/alice/assets/diagram.PNG?raw=1"),
    "diagram.PNG",
  );
  assert.equal(extractPreviewName("README.md"), "README.md");
  assert.equal(extractPreviewName(""), "");
});

test("classifyPreviewKind categorizes artifact, html, image, markdown, and text accurately", () => {
  assert.equal(
    classifyPreviewKind("file:///Users/alice/.gemini/antigravity/brain/cid/implementation_plan.md"),
    "artifact",
  );
  assert.equal(
    classifyPreviewKind("~/.gemini/antigravity/brain/cid/notes.txt"),
    "artifact",
  );
  assert.equal(
    classifyPreviewKind("file:///Users/alice/.gemini/antigravity/brain/cid/preview.html"),
    "html",
  );
  assert.equal(
    classifyPreviewKind("C:\\work\\site\\index.HTM"),
    "html",
  );
  assert.equal(
    classifyPreviewKind("/Users/alice/.gemini/antigravity/brain/cid/screenshot.png"),
    "image",
  );
  assert.equal(
    classifyPreviewKind("/work/project/assets/logo.svg"),
    "image",
  );
  assert.equal(
    classifyPreviewKind("/work/project/docs/README.md"),
    "markdown",
  );
  assert.equal(
    classifyPreviewKind("/work/project/logs/output.log"),
    "text",
  );
});

test("upsertPreviewEntry deduplicates by normalized path, moves hit to front, and enforces default/custom limits", () => {
  const initial = [
    {
      path: "/Users/alice/.gemini/antigravity/brain/cid/plan.md",
      name: "plan.md",
      kind: "artifact",
      updatedAt: 100,
    },
    {
      path: "/work/demo.html",
      name: "demo.html",
      kind: "html",
      updatedAt: 90,
    },
  ];

  // 使用 file:// 前缀命中既有条目，应去重并置顶，不修改原数组
  const promoted = upsertPreviewEntry(
    initial,
    "file:///work/demo.html",
    12,
    200,
  );
  assert.equal(initial[0].name, "plan.md");
  assert.deepEqual(
    promoted.map((item) => [item.path, item.name, item.kind, item.updatedAt]),
    [
      ["/work/demo.html", "demo.html", "html", 200],
      ["/Users/alice/.gemini/antigravity/brain/cid/plan.md", "plan.md", "artifact", 100],
    ],
  );

  // 默认最多保留 12 条
  let rolling = [];
  for (let i = 1; i <= 15; i += 1) {
    rolling = upsertPreviewEntry(rolling, `/work/doc-${i}.md`, undefined, i * 10);
  }
  assert.equal(rolling.length, 12);
  assert.equal(rolling[0].name, "doc-15.md");
  assert.equal(rolling[11].name, "doc-4.md");

  // 空路径返回原列表拷贝，自定义 limit 生效
  const unchanged = upsertPreviewEntry(promoted, "   ");
  assert.equal(unchanged.length, 2);
  const capped = upsertPreviewEntry(promoted, "/work/new.png", 2, 300);
  assert.deepEqual(
    capped.map((item) => item.name),
    ["new.png", "demo.html"],
  );
});

test("collectArtifactPathsFromText extracts markdown links and bare brain artifact paths in order without duplicates", () => {
  const reply = [
    "先阅读方案文档 `/Users/alice/.gemini/antigravity/brain/conv-1/implementation_plan.md`。",
    "详细说明见 [任务清单](file:///Users/alice/.gemini/antigravity/brain/conv-1/task.md#L1-L20) 和 [页面预览](<file:///Users/alice/.gemini/antigravity/brain/conv-1/my preview.html>)。",
    "重复引用 [implementation_plan.md](file:///Users/alice/.gemini/antigravity/brain/conv-1/implementation_plan.md) 不应重复。",
    "另附结果截图 ~/.gemini/antigravity/brain/conv-1/result.png 以及 Windows 产物 C:\\Users\\alice\\.gemini\\antigravity\\brain\\conv-1\\walkthrough.md。",
    "普通项目文件 [main.tsx](file:///Users/alice/code/app/src/main.tsx#L10) 不属于 brain 产物。",
  ].join("\n");

  assert.deepEqual(collectArtifactPathsFromText(reply), [
    "/Users/alice/.gemini/antigravity/brain/conv-1/implementation_plan.md",
    "/Users/alice/.gemini/antigravity/brain/conv-1/task.md",
    "/Users/alice/.gemini/antigravity/brain/conv-1/my preview.html",
    "~/.gemini/antigravity/brain/conv-1/result.png",
    "C:/Users/alice/.gemini/antigravity/brain/conv-1/walkthrough.md",
  ]);
});

test("collectArtifactPathsFromText filters invalid, placeholder, traversal, directory, and web URL paths", () => {
  const noisy = [
    "示例占位：[plan](file:///.../brain/...)",
    "模板变量：[doc](file:///Users/alice/.gemini/antigravity/brain/<conversation-id>/plan.md)",
    "环境变量：[doc](file:///$HOME/.gemini/antigravity/brain/conv-1/plan.md)",
    "路径穿越：[secret](file:///Users/alice/.gemini/antigravity/brain/conv-1/../../etc/passwd)",
    "目录路径：[dir](file:///Users/alice/.gemini/antigravity/brain/conv-1/)",
    "会话目录：[dir](file:///Users/alice/.gemini/antigravity/brain/428ab88b-b6ff-419c-8362-7f18390b1535)",
    "远端网址：https://example.com/.gemini/antigravity/brain/conv-1/fake.md",
    "后缀截断：/Users/alice/.gemini/antigravity/brain/conv-1/plan.md.bak",
    "唯一合法：[验证报告](file:///Users/alice/.gemini/antigravity/brain/conv-1/verify(1).md \"Report\")",
  ].join("\n");

  assert.deepEqual(collectArtifactPathsFromText(noisy), [
    "/Users/alice/.gemini/antigravity/brain/conv-1/verify(1).md",
  ]);
});
