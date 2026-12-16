import assert from "node:assert/strict";
import test from "node:test";
import {
  formatFileCitation,
  isDroppedImagePath,
  resolveDroppedPathForHost,
} from "./droppedFiles.ts";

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
