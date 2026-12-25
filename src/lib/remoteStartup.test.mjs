import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeRemoteStartupMode,
  resolveRemoteStartupAction,
  sortRemoteProfilesForPicker,
} from "./remoteStartup.ts";

function makeProfile(id, name, lastConnectedMs) {
  return {
    id,
    hostId: `host-${id}`,
    name,
    address: `192.168.1.${lastConnectedMs % 200}:47600`,
    fingerprint: "aa:bb:cc",
    lastConnectedMs,
  };
}

function makeStatus(overrides = {}) {
  return {
    hostEnabled: false,
    hostStatus: "offline",
    hostId: "self",
    hostName: "Work-PC",
    listenPort: 47600,
    fingerprint: "00:11",
    localAddrs: [],
    hostConfig: {
      enabled: false,
      port: 47600,
      bindHost: "0.0.0.0",
      publicAddress: "",
      hostName: "",
      allowSnapshotHandoff: true,
    },
    trustedClients: [],
    connectedClients: [],
    clientSession: null,
    savedProfiles: [],
    startupMode: "ask",
    lastTarget: null,
    ...overrides,
  };
}

test("normalizeRemoteStartupMode accepts valid modes and defaults to ask", () => {
  assert.equal(normalizeRemoteStartupMode("ask"), "ask");
  assert.equal(normalizeRemoteStartupMode(" LAST "), "last");
  assert.equal(normalizeRemoteStartupMode("Local"), "local");
  assert.equal(normalizeRemoteStartupMode("unknown"), "ask");
  assert.equal(normalizeRemoteStartupMode(undefined), "ask");
  assert.equal(normalizeRemoteStartupMode(null), "ask");
});

test("resolveRemoteStartupAction boots local without prompt when no profiles saved or mode is local", () => {
  assert.deepEqual(resolveRemoteStartupAction(null), { kind: "local" });
  assert.deepEqual(resolveRemoteStartupAction(makeStatus({ savedProfiles: [] })), { kind: "local" });
  assert.deepEqual(
    resolveRemoteStartupAction(
      makeStatus({
        startupMode: "local",
        savedProfiles: [makeProfile("p1", "Home Mac", 1000)],
        lastTarget: "p1",
      }),
    ),
    { kind: "local" },
  );
});

test("resolveRemoteStartupAction skips prompt when remote session is already connected", () => {
  const res = resolveRemoteStartupAction(
    makeStatus({
      savedProfiles: [makeProfile("p1", "Home Mac", 1000)],
      clientSession: {
        connected: true,
        profileId: "p1",
        hostId: "host-p1",
        hostName: "Home Mac",
        address: "10.0.0.2:47600",
        fingerprint: "aa:bb",
        appVersion: "0.4.1",
        connectedAtMs: 2000,
      },
    }),
  );
  assert.deepEqual(res, { kind: "alreadyConnected" });
});

test("resolveRemoteStartupAction asks with sorted profiles and suggests lastTarget in ask mode", () => {
  const pOld = makeProfile("p1", "Home Mac", 1000);
  const pNew = makeProfile("p2", "Studio Box", 5000);
  const res = resolveRemoteStartupAction(
    makeStatus({
      startupMode: "ask",
      savedProfiles: [pNew, pOld],
      lastTarget: "p1",
    }),
  );
  assert.equal(res.kind, "ask");
  if (res.kind === "ask") {
    assert.equal(res.suggestedProfileId, "p1");
    assert.deepEqual(
      res.profiles.map((p) => p.id),
      ["p1", "p2"],
    );
  }
});

test("resolveRemoteStartupAction auto-connects matching lastTarget in last mode and falls back cleanly", () => {
  const p1 = makeProfile("p1", "Home Mac", 1000);
  const p2 = makeProfile("p2", "Lab Linux", 2000);

  assert.deepEqual(
    resolveRemoteStartupAction(
      makeStatus({
        startupMode: "last",
        savedProfiles: [p1, p2],
        lastTarget: "p2",
      }),
    ),
    { kind: "autoConnect", profile: p2 },
  );

  assert.deepEqual(
    resolveRemoteStartupAction(
      makeStatus({
        startupMode: "last",
        savedProfiles: [p1, p2],
        lastTarget: "local",
      }),
    ),
    { kind: "local" },
  );

  assert.deepEqual(
    resolveRemoteStartupAction(
      makeStatus({
        startupMode: "last",
        savedProfiles: [p1],
        lastTarget: "deleted-profile",
      }),
    ),
    { kind: "local" },
  );
});

test("sortRemoteProfilesForPicker prioritizes active profile, then lastTarget, then recency", () => {
  const a = makeProfile("a", "A", 100);
  const b = makeProfile("b", "B", 500);
  const c = makeProfile("c", "C", 300);
  const sorted = sortRemoteProfilesForPicker([a, b, c], "c", "a");
  assert.deepEqual(
    sorted.map((p) => p.id),
    ["a", "c", "b"],
  );
});
