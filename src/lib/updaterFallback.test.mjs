import assert from "node:assert/strict";
import test from "node:test";
import {
  extractUpdaterErrorDetail,
  resolveUpdateCheck,
  shouldSurfaceUpdaterStatus,
} from "./updaterFallback.ts";

test("resolveUpdateCheck returns signed update when plugin-updater succeeds with candidate", async () => {
  let fallbackCalled = false;
  const candidate = { version: "0.4.0", body: "Signed release" };
  const outcome = await resolveUpdateCheck({
    checkSigned: async () => candidate,
    checkFallback: async () => {
      fallbackCalled = true;
      throw new Error("should not call fallback");
    },
    currentVersion: "0.3.4",
  });

  assert.equal(fallbackCalled, false);
  assert.deepEqual(outcome, { kind: "signed", update: candidate });
});

test("resolveUpdateCheck returns upToDate without fallback when signed updater says no update", async () => {
  let fallbackCalled = false;
  const outcome = await resolveUpdateCheck({
    checkSigned: async () => null,
    checkFallback: async () => {
      fallbackCalled = true;
      throw new Error("should not call fallback");
    },
    currentVersion: "0.3.4",
  });

  assert.equal(fallbackCalled, false);
  assert.deepEqual(outcome, { kind: "upToDate", version: "0.3.4" });
});

test("resolveUpdateCheck falls back to GitHub release check on unsigned 404 error", async () => {
  const outcome = await resolveUpdateCheck({
    checkSigned: async () => {
      throw new Error("404 latest.json not found");
    },
    checkFallback: async () => ({
      status: "updateAvailable",
      currentVersion: "0.3.4",
      latestVersion: "0.3.5",
      releaseUrl: "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.3.5",
      notes: "Bug fixes",
    }),
    currentVersion: "0.3.4",
  });

  assert.deepEqual(outcome, {
    kind: "manual",
    update: {
      version: "0.3.5",
      releaseUrl: "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.3.5",
      notes: "Bug fixes",
    },
  });
});

test("resolveUpdateCheck returns upToDate when fallback confirms current version is latest", async () => {
  const outcome = await resolveUpdateCheck({
    checkSigned: async () => {
      throw new Error("404 latest.json not found");
    },
    checkFallback: async () => ({
      status: "upToDate",
      currentVersion: "0.3.4",
      latestVersion: "0.3.4",
      releaseUrl: "https://github.com/ZhuAndiliba/anticode/releases/tag/v0.3.4",
      notes: null,
    }),
    currentVersion: "0.3.4",
  });

  assert.deepEqual(outcome, { kind: "upToDate", version: "0.3.4" });
});

test("resolveUpdateCheck returns error with detail when both signed updater and GitHub fallback fail", async () => {
  const outcome = await resolveUpdateCheck({
    checkSigned: async () => {
      throw new Error("404");
    },
    checkFallback: async () => {
      throw new Error("连接 GitHub 超时，请检查网络或代理设置后重试。");
    },
    currentVersion: "0.3.4",
  });

  assert.deepEqual(outcome, {
    kind: "error",
    detail: "连接 GitHub 超时，请检查网络或代理设置后重试。",
  });

  const blankErrOutcome = await resolveUpdateCheck({
    checkSigned: async () => {
      throw new Error("404");
    },
    checkFallback: async () => {
      throw "";
    },
    currentVersion: "0.3.4",
  });
  assert.deepEqual(blankErrOutcome, { kind: "error" });
  assert.equal(extractUpdaterErrorDetail("  HTTP 503  \n  retry  "), "HTTP 503 retry");
});

test("shouldSurfaceUpdaterStatus stays silent on background auto-check", () => {
  assert.equal(shouldSurfaceUpdaterStatus({ manual: false, isPanel: false, dialogOpen: false }), false);
  assert.equal(shouldSurfaceUpdaterStatus({ manual: true, isPanel: false, dialogOpen: false }), true);
  assert.equal(shouldSurfaceUpdaterStatus({ manual: false, isPanel: true, dialogOpen: false }), true);
  assert.equal(shouldSurfaceUpdaterStatus({ manual: false, isPanel: false, dialogOpen: true }), true);
});

test("resolveUpdateCheck preserves dev channel metadata on signed update", async () => {
  const candidate = {
    updateId: 7,
    currentVersion: "0.4.0",
    version: "0.4.1-dev.12",
    body: "dev macos-arm64 build",
    channel: "dev",
  };
  const outcome = await resolveUpdateCheck({
    checkSigned: async () => candidate,
    checkFallback: async () => {
      throw new Error("should not call fallback");
    },
    currentVersion: "0.4.0",
  });

  assert.deepEqual(outcome, { kind: "signed", update: candidate });
});
