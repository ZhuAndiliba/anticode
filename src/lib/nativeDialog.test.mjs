import assert from "node:assert/strict";
import test from "node:test";
import {
  createNativeDialog,
  expandTildePath,
  isNativeDialogAvailable,
  normalizeDialogFilters,
  pickLocalDirectory,
  pickLocalFile,
} from "./nativeDialog.ts";

test("isNativeDialogAvailable detects Tauri runtimes and rejects browser/Node previews", () => {
  assert.equal(isNativeDialogAvailable(undefined), false);
  assert.equal(isNativeDialogAvailable({}), false);
  assert.equal(isNativeDialogAvailable({ isTauri: true }), true);
  assert.equal(isNativeDialogAvailable({ __TAURI_INTERNALS__: {} }), true);
  assert.equal(isNativeDialogAvailable({ __TAURI__: {} }), true);
});

test("default pickers return null gracefully outside a Tauri runtime", async () => {
  assert.equal(await pickLocalDirectory({ title: "选择目录" }), null);
  assert.equal(
    await pickLocalFile({
      title: "选择文件",
      filters: [{ name: "Plugin", extensions: ["agplugin", "zip"] }],
    }),
    null,
  );
});

test("pickLocalDirectory forwards directory options and handles selection or cancellation", async () => {
  const calls = [];
  const dialog = createNativeDialog({
    isAvailable: () => true,
    openDialog: async (options) => {
      calls.push(options);
      return calls.length === 1 ? "/home/dev/project" : null;
    },
  });

  const picked = await dialog.pickLocalDirectory({
    title: " 选择项目目录 ",
    defaultPath: " /home/dev ",
  });
  assert.equal(picked, "/home/dev/project");
  assert.deepEqual(calls[0], {
    directory: true,
    multiple: false,
    title: "选择项目目录",
    defaultPath: "/home/dev",
  });

  const cancelled = await dialog.pickLocalDirectory({ defaultPath: "   " });
  assert.equal(cancelled, null);
  assert.deepEqual(calls[1], {
    directory: true,
    multiple: false,
  });
});

test("pickLocalFile normalizes filters, expands tilde defaultPath, and supports unfiltered selection", async () => {
  const calls = [];
  const dialog = createNativeDialog({
    isAvailable: () => true,
    getHomeDir: async () => "/home/alice/",
    openDialog: async (options) => {
      calls.push(options);
      if (calls.length === 1) return ["/home/alice/downloads/demo.agplugin"];
      return "/home/alice/.ssh/id_ed25519";
    },
  });

  const pkg = await dialog.pickLocalFile({
    title: "选择插件包",
    filters: [
      { name: "插件包", extensions: [".agplugin", "*.zip", "zip", " "] },
      { name: "空筛选", extensions: [] },
    ],
  });
  assert.equal(pkg, "/home/alice/downloads/demo.agplugin");
  assert.deepEqual(calls[0], {
    directory: false,
    multiple: false,
    title: "选择插件包",
    filters: [{ name: "插件包", extensions: ["agplugin", "zip"] }],
  });

  const sshKey = await dialog.pickLocalFile({
    title: "选择私钥",
    defaultPath: "~/.ssh",
  });
  assert.equal(sshKey, "/home/alice/.ssh/id_ed25519");
  assert.deepEqual(calls[1], {
    directory: false,
    multiple: false,
    title: "选择私钥",
    defaultPath: "/home/alice/.ssh",
  });
});

test("expandTildePath handles root homes, Windows/POSIX separators, non-tilde paths, and home lookup failures", async () => {
  assert.equal(expandTildePath("~", "/Users/dev/"), "/Users/dev");
  assert.equal(expandTildePath("~/.ssh", "/Users/dev/"), "/Users/dev/.ssh");
  assert.equal(expandTildePath("~/.ssh/id_rsa", "C:\\Users\\Alice\\"), "C:\\Users\\Alice\\.ssh\\id_rsa");
  assert.equal(expandTildePath("~\\.ssh", "C:\\Users\\Alice"), "C:\\Users\\Alice\\.ssh");
  assert.equal(expandTildePath("~", "/"), "/");
  assert.equal(expandTildePath("~/.ssh", "/"), "/.ssh");
  assert.equal(expandTildePath("~/", "/"), "/");
  assert.equal(expandTildePath("~", "C:\\"), "C:\\");
  assert.equal(expandTildePath("~/.ssh", "C:\\"), "C:\\.ssh");
  assert.equal(expandTildePath("~\\.ssh\\id_ed25519", "C:\\"), "C:\\.ssh\\id_ed25519");
  assert.equal(expandTildePath("/etc/ssh", "/home/alice"), "/etc/ssh");
  assert.equal(expandTildePath("~bob/.ssh", "/home/alice"), "~bob/.ssh");
  assert.equal(expandTildePath("relative/path", "/home/alice"), "relative/path");
  assert.equal(expandTildePath("~/.ssh", "   "), "");

  const calls = [];
  const dialog = createNativeDialog({
    isAvailable: () => true,
    getHomeDir: async () => {
      throw new Error("permission denied");
    },
    openDialog: async (options) => {
      calls.push(options);
      return "/fallback/id_ed25519";
    },
  });

  const picked = await dialog.pickLocalFile({ defaultPath: "~/.ssh" });
  assert.equal(picked, "/fallback/id_ed25519");
  assert.deepEqual(calls[0], {
    directory: false,
    multiple: false,
  });
});

test("normalizeDialogFilters omits invalid filters and pickers swallow dialog errors gracefully", async () => {
  assert.equal(normalizeDialogFilters([]), undefined);
  assert.equal(normalizeDialogFilters([{ name: " ", extensions: ["zip"] }]), undefined);

  const dialog = createNativeDialog({
    isAvailable: () => true,
    openDialog: async () => {
      throw new Error("native portal unavailable");
    },
  });

  assert.equal(await dialog.pickLocalDirectory(), null);
  assert.equal(await dialog.pickLocalFile(), null);

  const emptyResponses = ["", [], [""]];
  let idx = 0;
  const emptyDialog = createNativeDialog({
    isAvailable: () => true,
    openDialog: async () => emptyResponses[idx++],
  });
  assert.equal(await emptyDialog.pickLocalDirectory({ title: "   " }), null);
  assert.equal(await emptyDialog.pickLocalFile(), null);
  assert.equal(await emptyDialog.pickLocalFile(), null);
});
