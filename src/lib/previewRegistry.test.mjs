import assert from "node:assert/strict";
import test from "node:test";
import {
  createPreviewRegistry,
  extractFileExt,
  extractFileName,
  matchByExtensions,
  matchPreviewer,
  normalizePreviewFile,
} from "./previewRegistry.ts";

const DummyComponent = () => null;

function makePreviewer(overrides) {
  return {
    id: "dummy",
    label: "Dummy",
    match: () => 0,
    defaultMode: "preview",
    Component: DummyComponent,
    ...overrides,
  };
}

test("extractFileName and extractFileExt handle POSIX, Windows, dotfiles, and case", () => {
  assert.equal(extractFileName("/a/b/report.CSV"), "report.CSV");
  assert.equal(extractFileName("C:\\Users\\demo\\data.tsv"), "data.tsv");
  assert.equal(extractFileName("/dir/nested/"), "nested");
  assert.equal(extractFileExt("archive.tar.gz"), "gz");
  assert.equal(extractFileExt("/repo/.gitignore"), "");
  assert.equal(extractFileExt("Makefile"), "");
  assert.equal(extractFileExt("photo.PNG"), "png");

  const norm = normalizePreviewFile({ path: "/repo/docs/README.MD" });
  assert.equal(norm.name, "README.MD");
  assert.equal(norm.ext, "md");
});

test("matchByExtensions matches normalized extensions regardless of dot or case", () => {
  const matcher = matchByExtensions([".csv", "TSV", "tab"], 20);
  assert.equal(matcher({ path: "data/sales.CSV" }), 20);
  assert.equal(matcher({ path: "data/raw", name: "metrics.tsv" }), 20);
  assert.equal(matcher({ path: "data/notes.md" }), 0);
});

test("matchPreviewer selects highest score and ignores <= 0 or non-finite scores", () => {
  const registry = createPreviewRegistry([
    makePreviewer({ id: "fallback", label: "通用", match: () => 1 }),
    makePreviewer({ id: "negative", label: "负分", match: () => -5 }),
    makePreviewer({ id: "nan", label: "NaN", match: () => Number.NaN }),
    makePreviewer({ id: "table", label: "表格", match: matchByExtensions(["csv"], 20) }),
    makePreviewer({ id: "text", label: "文本", match: () => 5, defaultMode: "code" }),
  ]);

  const res = matchPreviewer(registry, { path: "/tmp/orders.csv" });
  assert.equal(res.previewer?.id, "table");
  assert.equal(res.score, 20);
  assert.deepEqual(
    res.candidates.map((c) => c.previewer.id),
    ["table", "text", "fallback"],
  );
  assert.equal(res.fallbackReason, undefined);
});

test("matchPreviewer breaks score ties deterministically by registration order", () => {
  const registry = createPreviewRegistry([
    makePreviewer({ id: "first", label: "第一", match: () => 10 }),
    makePreviewer({ id: "second", label: "第二", match: () => 10 }),
    makePreviewer({ id: "third", label: "第三", match: () => 10 }),
  ]);

  const res = registry.match({ path: "foo.md" });
  assert.equal(res.previewer?.id, "first");
  assert.deepEqual(
    res.candidates.map((c) => c.previewer.id),
    ["first", "second", "third"],
  );
});

test("matchPreviewer downgrades when top previewer exceeds maxBytes and reports fallbackReason", () => {
  const MB = 1024 * 1024;
  const registry = createPreviewRegistry([
    makePreviewer({
      id: "markdown",
      label: "Markdown",
      match: matchByExtensions(["md"], 20),
      maxBytes: 2 * MB,
      supportsSplit: true,
    }),
    makePreviewer({
      id: "code",
      label: "源码",
      match: () => 5,
      defaultMode: "code",
    }),
  ]);

  const ok = matchPreviewer(registry, { path: "README.md", sizeBytes: 2 * MB });
  assert.equal(ok.previewer?.id, "markdown");
  assert.equal(ok.previewer?.supportsSplit, true);
  assert.equal(ok.fallbackReason, undefined);
  assert.equal(ok.rejected.length, 0);

  const degraded = matchPreviewer(registry, { path: "BIG.md", sizeBytes: 5 * MB });
  assert.equal(degraded.previewer?.id, "code");
  assert.equal(degraded.fallbackReason, "exceeds-max-bytes");
  assert.equal(degraded.exceededPreviewer?.id, "markdown");
  assert.equal(degraded.rejected.length, 1);
  assert.equal(degraded.rejected[0].maxBytes, 2 * MB);
  assert.equal(degraded.rejected[0].sizeBytes, 5 * MB);
});

test("matchPreviewer returns null previewer with exceeds-max-bytes when all matches exceed maxBytes", () => {
  const registry = createPreviewRegistry([
    makePreviewer({
      id: "table",
      label: "表格",
      match: matchByExtensions(["csv"], 30),
      maxBytes: 1024,
    }),
  ]);

  const res = matchPreviewer(registry, { path: "huge.csv", sizeBytes: 4096 });
  assert.equal(res.previewer, null);
  assert.equal(res.score, 0);
  assert.equal(res.fallbackReason, "exceeds-max-bytes");
  assert.equal(res.exceededPreviewer?.id, "table");
});

test("createPreviewRegistry supports replacing by id, unregistering, and binary/supportsSplit flags", () => {
  const registry = createPreviewRegistry();
  const disposeImage = registry.register(
    makePreviewer({
      id: "image",
      label: "图片",
      match: matchByExtensions(["png"], 20),
      binary: true,
    }),
  );
  registry.register(
    makePreviewer({
      id: "md",
      label: "Markdown",
      match: matchByExtensions(["md"], 20),
      supportsSplit: true,
    }),
  );

  // 同 id 重新注册保留原槽位并更新定义
  registry.register(
    makePreviewer({
      id: "image",
      label: "高清图片",
      match: matchByExtensions(["png", "webp"], 25),
      binary: true,
    }),
  );

  assert.equal(registry.list().length, 2);
  assert.equal(registry.list()[0].id, "image");
  assert.equal(registry.get("image")?.label, "高清图片");
  assert.equal(registry.get("image")?.binary, true);

  const hit = registry.match({ path: "pic.webp" });
  assert.equal(hit.previewer?.id, "image");
  assert.equal(hit.score, 25);

  // 旧 disposer 不误删被替换的新定义
  disposeImage();
  assert.equal(registry.list().length, 2);

  assert.equal(registry.unregister("image"), true);
  assert.equal(registry.unregister("missing"), false);
  assert.equal(registry.list().length, 1);
  assert.equal(registry.match({ path: "pic.webp" }).previewer, null);
});
