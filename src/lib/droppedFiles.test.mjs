import assert from "node:assert/strict";
import test from "node:test";
import { parseFileLocation } from "./paths.ts";
import {
  crossProjectCitation,
  formatFileCitation,
  isDroppedImagePath,
  resolveDroppedPathForHost,
} from "./droppedFiles.ts";

test("cross-project paste only resolves the original reference within the destination root", () => {
  const source = { host: "local", project: "/work/app" };
  const parent = { host: "local", project: "/work" };
  assert.deepEqual(crossProjectCitation('@"src/中 文.ts#L2-L4"', source, parent, parseFileLocation), {
    parent: "app/src", name: "中 文.ts", citation: '@"app/src/中 文.ts#L2-L4"', directory: false,
  });
  assert.equal(crossProjectCitation("@src/index.ts", source, { ...parent, project: "/work/other" }, parseFileLocation), undefined);
  assert.equal(crossProjectCitation("@src/index.ts", source, { ...parent, host: "ssh" }, parseFileLocation), undefined);
  assert.equal(crossProjectCitation("@../private", source, parent, parseFileLocation), undefined);
  assert.equal(crossProjectCitation("@a @b", source, parent, parseFileLocation), undefined);
  assert.equal(crossProjectCitation("@src/", source, parent, parseFileLocation)?.citation, "@app/src/");
});

test("detects image extensions cleanly", () => {
  assert.equal(isDroppedImagePath("C:\\Users\\a\\pic.PNG"), true);
  assert.equal(isDroppedImagePath("/tmp/icon.webp"), true);
  assert.equal(isDroppedImagePath("/code/app/index.html"), false);
});

test("resolves local Windows and POSIX paths inside and outside project", () => {
  const insideWin = resolveDroppedPathForHost(
    "C:\\Code\\MyApp\\src\\main.tsx",
    "local",
    null,
    "c:/code/myapp",
  );
  assert.deepEqual(insideWin, {
    kind: "citation",
    citation: "@src/main.tsx",
    displayPath: "src/main.tsx",
  });

  const outsideWithSpace = resolveDroppedPathForHost(
    "C:\\Users\\Andy\\My Docs\\report.txt",
    "local",
    null,
    "C:\\Code\\MyApp",
  );
  assert.deepEqual(outsideWithSpace, {
    kind: "citation",
    citation: '@"C:/Users/Andy/My Docs/report.txt"',
    displayPath: "C:/Users/Andy/My Docs/report.txt",
  });
});

test("translates WSL UNC paths and Windows drive paths into WSL Linux citations", () => {
  const uncInside = resolveDroppedPathForHost(
    "\\\\wsl.localhost\\Ubuntu-24.04\\code\\antigravity-desktop\\src\\main.tsx",
    "wsl",
    "Ubuntu-24.04",
    "/code/antigravity-desktop",
  );
  assert.deepEqual(uncInside, {
    kind: "citation",
    citation: "@src/main.tsx",
    displayPath: "src/main.tsx",
  });

  const uncOtherDistro = resolveDroppedPathForHost(
    "\\\\wsl.localhost\\Debian\\etc\\hosts",
    "wsl",
    "Ubuntu-24.04",
    "/code/antigravity-desktop",
  );
  assert.equal(uncOtherDistro.kind, "attach_content");

  const winDriveOnWsl = resolveDroppedPathForHost(
    "D:\\Downloads\\error.log",
    "wsl",
    "Ubuntu-24.04",
    "/code/antigravity-desktop",
  );
  assert.deepEqual(winDriveOnWsl, {
    kind: "citation",
    citation: "@/mnt/d/Downloads/error.log",
    displayPath: "/mnt/d/Downloads/error.log",
  });
});

test("routes SSH local dropped files to attach_content mode", () => {
  const sshDrop = resolveDroppedPathForHost(
    "C:\\Users\\Andy\\config.json",
    "ssh",
    null,
    "/home/dev/app",
  );
  assert.deepEqual(sshDrop, { kind: "attach_content", reason: "remote_ssh" });
  assert.equal(formatFileCitation("a b/c.ts"), '@"a b/c.ts"');
});
