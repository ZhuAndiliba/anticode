import test from "node:test";
import assert from "node:assert/strict";
import {
  buildUnifiedLsVersions,
  compareSemverDesc,
  formatInstalledDisplayName,
  formatLsVersion,
  isDataDirModePendingReconnect,
  isLocalLsMissingError,
  lsSourceLabel,
  needsLocalLsSetup,
  resolveImportedMatchedVersion,
} from "./lsVersionView.ts";

const VERIFIED_RELEASES = [
  { version: "2.40.1", executionId: "exec-2401", verified: true, recommended: false },
  { version: "2.43.0", executionId: "exec-2430", verified: true, recommended: true },
  { version: "2.42.0", executionId: "exec-2420", verified: true, recommended: false },
];

function makeStatus(overrides = {}) {
  return {
    host: "local",
    platform: "darwin/arm64",
    supported: true,
    unsupportedReason: null,
    activeVersion: null,
    customPath: null,
    installed: [],
    officialCandidates: [],
    verifiedReleases: VERIFIED_RELEASES,
    ...overrides,
  };
}

test("formatLsVersion formats custom, numeric, prefixed, and hash versions", () => {
  assert.equal(formatLsVersion("custom"), "自定义路径");
  assert.equal(formatLsVersion("2.43.0"), "v2.43.0");
  assert.equal(formatLsVersion("v2.43.0"), "v2.43.0");
  assert.equal(formatLsVersion("imported-a1b2c3d4"), "imported-a1b2c3d4");
});

test("compareSemverDesc sorts semantic versions descending", () => {
  assert.ok(compareSemverDesc("2.43.0", "2.42.0") < 0);
  assert.ok(compareSemverDesc("2.42.0", "2.43.0") > 0);
  assert.ok(compareSemverDesc("2.10.0", "2.2.0") < 0);
  assert.equal(compareSemverDesc("2.43.0", "2.43.0"), 0);
  const sorted = ["2.40.1", "2.43.0", "2.42.0", "2.44.0"].sort(compareSemverDesc);
  assert.deepEqual(sorted, ["2.44.0", "2.43.0", "2.42.0", "2.40.1"]);
});

test("lsSourceLabel maps all source values to friendly Chinese labels", () => {
  assert.equal(lsSourceLabel("managed"), "在线下载");
  assert.equal(lsSourceLabel("imported"), "官方副本");
  assert.equal(lsSourceLabel("custom"), "自定义");
});

test("resolveImportedMatchedVersion & formatInstalledDisplayName match by exact size or sole imported candidate", () => {
  const hashItem = {
    version: "imported-deadbeef",
    path: "/tmp/ls",
    sizeBytes: 51200,
    active: true,
    source: "imported",
  };

  assert.equal(
    resolveImportedMatchedVersion(hashItem, [
      { matchedVersion: "2.42.0", sizeBytes: 40000, alreadyImported: true },
      { matchedVersion: "2.43.0", sizeBytes: 51200, alreadyImported: true },
    ]),
    "2.43.0",
  );
  assert.equal(
    formatInstalledDisplayName(hashItem, [
      { matchedVersion: "2.43.0", sizeBytes: 51200, alreadyImported: true },
    ]),
    "v2.43.0",
  );

  // Sole imported candidate fallback when size differs
  assert.equal(
    resolveImportedMatchedVersion(hashItem, [
      { matchedVersion: "2.42.0", sizeBytes: 99999, alreadyImported: true },
      { matchedVersion: "2.43.0", sizeBytes: 51200, alreadyImported: false },
    ]),
    "2.42.0",
  );

  // Ambiguous imported candidates with no size match returns null
  assert.equal(
    resolveImportedMatchedVersion(hashItem, [
      { matchedVersion: "2.42.0", sizeBytes: 11111, alreadyImported: true },
      { matchedVersion: "2.43.0", sizeBytes: 22222, alreadyImported: true },
    ]),
    null,
  );
  assert.equal(formatInstalledDisplayName(hashItem, []), "imported-deadbeef");
});

test("buildUnifiedLsVersions merges imported hash copy into matching verified row without duplication", () => {
  const status = makeStatus({
    activeVersion: "imported-a1b2c3d4",
    installed: [
      {
        version: "imported-a1b2c3d4",
        path: "/Users/me/.antigravity-desktop/versions/imported-a1b2c3d4/language_server",
        sizeBytes: 88_000_000,
        active: true,
        source: "imported",
      },
    ],
    officialCandidates: [
      {
        path: "/Applications/Antigravity.app/Contents/Resources/language_server",
        label: "Antigravity.app",
        matchedVersion: "2.43.0",
        sizeBytes: 88_000_000,
        alreadyImported: true,
      },
      {
        path: "/Applications/Antigravity Beta.app/Contents/Resources/language_server",
        label: "Antigravity Beta",
        matchedVersion: "2.44.0",
        sizeBytes: 90_000_000,
        alreadyImported: false,
      },
    ],
  });

  const view = buildUnifiedLsVersions(status, []);
  assert.equal(view.maxTestedVersion, "2.43.0");
  assert.equal(view.recommendedRelease?.version, "2.43.0");
  assert.equal(view.activeVersion, "2.43.0");
  assert.equal(view.activeSource, "imported");
  assert.equal(view.hasReadyLs, true);
  assert.equal(view.canUpgradeToRecommended, false);
  assert.equal(view.unimportedCandidates.length, 1);
  assert.equal(view.unimportedCandidates[0].label, "Antigravity Beta");

  // Exactly 3 primary rows (2.43.0 merged, 2.42.0, 2.40.1), zero duplicates
  assert.deepEqual(
    view.primaryRows.map((r) => r.version),
    ["2.43.0", "2.42.0", "2.40.1"],
  );
  const top = view.primaryRows[0];
  assert.equal(top.displayName, "v2.43.0");
  assert.equal(top.isRecommended, true);
  assert.equal(top.isVerified, true);
  assert.equal(top.isInstalled, true);
  assert.equal(top.isActive, true);
  assert.equal(top.source, "imported");
  assert.equal(top.activateTarget, "imported-a1b2c3d4");
  assert.equal(top.sizeBytes, 88_000_000);
  assert.equal(top.executionId, "exec-2430");
  assert.ok(top.installedItem);
  assert.ok(top.release);
});

test("buildUnifiedLsVersions places installed experimental/legacy/hash in primaryRows, excludes custom, and puts uninstalled extra releases in moreRows", () => {
  const status = makeStatus({
    activeVersion: "2.42.0",
    installed: [
      {
        version: "custom",
        path: "/usr/local/bin/custom_ls",
        sizeBytes: 1000,
        active: false,
        source: "custom",
      },
      {
        version: "2.42.0",
        path: "/home/.agd/2.42.0/ls",
        sizeBytes: 70_000_000,
        active: true,
        source: "managed",
      },
      {
        version: "2.44.0",
        path: "/home/.agd/2.44.0/ls",
        sizeBytes: 72_000_000,
        active: false,
        source: "managed",
      },
      {
        version: "imported-99887766",
        path: "/home/.agd/imported-99887766/ls",
        sizeBytes: 65_000_000,
        active: false,
        source: "imported",
      },
    ],
  });

  const extraReleases = [
    { version: "2.45.0", executionId: "exec-2450", verified: false, recommended: false },
    { version: "2.44.0", executionId: "exec-2440", verified: false, recommended: false },
    { version: "2.43.0", executionId: "exec-dup", verified: false, recommended: false },
    { version: "2.39.0", executionId: "exec-2390", verified: false, recommended: false },
  ];

  const view = buildUnifiedLsVersions(status, extraReleases);
  assert.equal(view.canUpgradeToRecommended, true);
  assert.equal(view.activeVersion, "2.42.0");
  assert.equal(view.activeSource, "managed");

  // Primary rows: installed 2.44.0 + verified 2.43.0 / 2.42.0 / 2.40.1 + unknown hash at end; no custom
  assert.deepEqual(
    view.primaryRows.map((r) => r.version),
    ["2.44.0", "2.43.0", "2.42.0", "2.40.1", "imported-99887766"],
  );

  const installedExp = view.primaryRows[0];
  assert.equal(installedExp.isInstalled, true);
  assert.equal(installedExp.isVerified, false);
  assert.equal(installedExp.isNewerThanTested, true);
  assert.equal(installedExp.executionId, "exec-2440");

  const unknownHash = view.primaryRows[4];
  assert.equal(unknownHash.displayName, "imported-99887766");
  assert.equal(unknownHash.activateTarget, "imported-99887766");
  assert.equal(unknownHash.source, "imported");
  assert.equal(unknownHash.isNewerThanTested, false);

  // More rows: only uninstalled & not in primaryRows (2.45.0 newer + 2.39.0 legacy)
  assert.deepEqual(
    view.moreRows.map((r) => r.version),
    ["2.45.0", "2.39.0"],
  );
  assert.equal(view.moreRows[0].isNewerThanTested, true);
  assert.equal(view.moreRows[0].isInstalled, false);
  assert.equal(view.moreRows[0].activateTarget, null);
  assert.equal(view.moreRows[1].isNewerThanTested, false);
});

test("buildUnifiedLsVersions handles customPath active state and undefined status cleanly", () => {
  const customStatus = makeStatus({
    activeVersion: "custom",
    customPath: "/opt/my_ls",
    installed: [
      {
        version: "custom",
        path: "/opt/my_ls",
        sizeBytes: 1234,
        active: true,
        source: "custom",
      },
      {
        version: "2.42.0",
        path: "/home/.agd/2.42.0/ls",
        sizeBytes: 70_000_000,
        active: false,
        source: "managed",
      },
    ],
  });
  const customView = buildUnifiedLsVersions(customStatus, []);
  assert.equal(customView.hasReadyLs, true);
  assert.equal(customView.activeVersion, "custom");
  assert.equal(customView.activeSource, "custom");
  assert.equal(customView.canUpgradeToRecommended, false);
  assert.equal(customView.primaryRows.some((r) => r.isActive), false);
  assert.equal(customView.primaryRows.some((r) => r.version === "custom"), false);

  const emptyView = buildUnifiedLsVersions(undefined, []);
  assert.equal(emptyView.hasReadyLs, false);
  assert.equal(emptyView.activeVersion, null);
  assert.equal(emptyView.activeSource, null);
  assert.deepEqual(emptyView.primaryRows, []);
  assert.deepEqual(emptyView.moreRows, []);
});

test("needsLocalLsSetup returns true only when status exists without customPath or installed versions", () => {
  assert.equal(needsLocalLsSetup(undefined), false);
  assert.equal(needsLocalLsSetup(makeStatus()), true);
  assert.equal(needsLocalLsSetup(makeStatus({ customPath: "/opt/ls" })), false);
  assert.equal(
    needsLocalLsSetup(
      makeStatus({
        installed: [
          {
            version: "2.43.0",
            path: "/tmp/ls",
            sizeBytes: 100,
            active: true,
            source: "managed",
          },
        ],
      }),
    ),
    false,
  );
});

test("isDataDirModePendingReconnect detects active session with mismatched running vs configured mode", () => {
  assert.equal(isDataDirModePendingReconnect("online", "shared", "isolated"), true);
  assert.equal(isDataDirModePendingReconnect("online", "isolated", "shared"), true);
  assert.equal(isDataDirModePendingReconnect("online", "shared", "sharedInsiders"), true);
  assert.equal(isDataDirModePendingReconnect("online", "sharedInsiders", "shared"), true);
  assert.equal(isDataDirModePendingReconnect("online", "sharedInsiders", "isolated"), true);
  assert.equal(isDataDirModePendingReconnect("online", "sharedInsiders", "sharedInsiders"), false);
  assert.equal(isDataDirModePendingReconnect("signIn", "shared", "isolated"), true);
  assert.equal(isDataDirModePendingReconnect("online", "shared", "shared"), false);
  assert.equal(isDataDirModePendingReconnect("offline", "shared", "isolated"), false);
  assert.equal(isDataDirModePendingReconnect("offline", "shared", "sharedInsiders"), false);
  assert.equal(isDataDirModePendingReconnect(undefined, "shared", "isolated"), false);
  assert.equal(isDataDirModePendingReconnect("online", undefined, "isolated"), false);
  assert.equal(
    isDataDirModePendingReconnect("online", "shared", "shared", "antigravity", "antigravity-insiders"),
    true,
  );
  assert.equal(
    isDataDirModePendingReconnect(
      "online",
      "sharedInsiders",
      "sharedInsiders",
      "antigravity-insiders",
      "antigravity-insiders",
    ),
    false,
  );
});

test("isLocalLsMissingError identifies missing local LS errors from strings and Error objects", () => {
  assert.equal(
    isLocalLsMissingError(
      "Language server version 2.43.0 is not installed locally. Open Settings -> Client Management...",
    ),
    true,
  );
  assert.equal(isLocalLsMissingError(new Error("binary not installed locally")), true);
  assert.equal(
    isLocalLsMissingError("Language server version 2.43.0 is not installed on this target."),
    true,
  );
  assert.equal(isLocalLsMissingError("OFFICIAL_LS_CONFLICT:{}"), false);
  assert.equal(isLocalLsMissingError(null), false);
  assert.equal(isLocalLsMissingError(undefined), false);
});
