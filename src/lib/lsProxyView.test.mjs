import test from "node:test";
import assert from "node:assert/strict";
import {
  computeLsProxyFingerprint,
  effectiveLsProxyConfig,
  isLoopbackProxyUrl,
  isLsProxyPendingRestart,
  normalizeHostLsProxies,
  normalizeNoProxyList,
  redactProxyUrl,
  redactSettingsForExport,
  validateLsProxyUrl,
} from "./lsProxyView.ts";

test("validateLsProxyUrl accepts http/https/socks5/socks5h and rejects invalid inputs", () => {
  assert.deepEqual(validateLsProxyUrl("http://127.0.0.1:7890"), {
    valid: true,
    trimmed: "http://127.0.0.1:7890",
  });
  assert.deepEqual(validateLsProxyUrl("  socks5h://user:pass@127.0.0.1:7891  "), {
    valid: true,
    trimmed: "socks5h://user:pass@127.0.0.1:7891",
  });
  assert.equal(validateLsProxyUrl("https://proxy.example.com:8443").valid, true);
  assert.equal(validateLsProxyUrl("socks5://[::1]:1080").valid, true);

  assert.equal(validateLsProxyUrl("").reason, "empty");
  assert.equal(validateLsProxyUrl("http://127.0.0.1:7890 extra").reason, "whitespace");
  assert.equal(validateLsProxyUrl("ftp://127.0.0.1:21").reason, "invalidProtocol");
  assert.equal(validateLsProxyUrl("127.0.0.1:7890").reason, "invalidProtocol");
});

test("normalizeNoProxyList splits commas/whitespace and deduplicates case-insensitively", () => {
  assert.equal(
    normalizeNoProxyList(" *.corp.local , 10.0.0.0/8  *.CORP.LOCAL,  internal.lan "),
    "*.corp.local,10.0.0.0/8,internal.lan",
  );
  assert.equal(normalizeNoProxyList("bad\nline"), "");
});

test("redactProxyUrl and redactSettingsForExport strip passwords while keeping host info", () => {
  assert.equal(
    redactProxyUrl("http://alice:s3cr3t@127.0.0.1:7890"),
    "http://alice:***@127.0.0.1:7890",
  );
  assert.equal(
    redactProxyUrl("socks5h://bob:p@ss@proxy.local:1080"),
    "socks5h://bob:***@proxy.local:1080",
  );
  assert.equal(redactProxyUrl("http://127.0.0.1:7890"), "http://127.0.0.1:7890");

  const exported = redactSettingsForExport({
    browserDownloadProxy: "http://u:pw@127.0.0.1:8080",
    hostLsProxies: {
      local: { mode: "custom", url: "socks5h://me:secret@127.0.0.1:7891", noProxy: "corp.local" },
      prod: { mode: "direct", url: "", noProxy: "" },
    },
  });
  assert.equal(exported.browserDownloadProxy, "http://u:***@127.0.0.1:8080");
  assert.equal(exported.hostLsProxies?.local?.url, "socks5h://me:***@127.0.0.1:7891");
  assert.equal(exported.hostLsProxies?.prod?.mode, "direct");
});

test("computeLsProxyFingerprint matches Rust FNV-1a vectors and detects password changes", () => {
  // Known FNV-1a 64-bit vectors matching Rust ssh::LsProxyConfig::fingerprint
  assert.equal(computeLsProxyFingerprint({ mode: "system" }), "bfb559c71c56b4fc");
  assert.equal(computeLsProxyFingerprint({ mode: "direct" }), "1ef2d34570fda3fc");
  assert.equal(
    computeLsProxyFingerprint({
      mode: "custom",
      url: "http://127.0.0.1:7890",
      noProxy: "internal.corp",
    }),
    "b9a751138b88a96c",
  );

  const fp1 = computeLsProxyFingerprint({
    mode: "custom",
    url: "http://user:pass1@127.0.0.1:7890",
    noProxy: "corp.local",
  });
  const fp2 = computeLsProxyFingerprint({
    mode: "custom",
    url: "http://user:pass2@127.0.0.1:7890",
    noProxy: "corp.local",
  });
  assert.notEqual(fp1, fp2);

  // Invalid custom URL falls back to system effective config
  assert.equal(
    effectiveLsProxyConfig({ mode: "custom", url: "not-a-url" }).mode,
    "system",
  );
  assert.equal(
    computeLsProxyFingerprint({ mode: "custom", url: "not-a-url" }),
    computeLsProxyFingerprint({ mode: "system" }),
  );
});

test("isLsProxyPendingRestart detects runtime mismatch only while connected", () => {
  const sysRuntime = {
    mode: "system",
    fingerprint: computeLsProxyFingerprint({ mode: "system" }),
  };
  assert.equal(isLsProxyPendingRestart("offline", sysRuntime, { mode: "direct" }), false);
  assert.equal(isLsProxyPendingRestart("connecting", sysRuntime, { mode: "direct" }), false);
  assert.equal(isLsProxyPendingRestart("online", sysRuntime, { mode: "system" }), false);
  assert.equal(isLsProxyPendingRestart("online", sysRuntime, { mode: "direct" }), true);
  assert.equal(
    isLsProxyPendingRestart("online", sysRuntime, {
      mode: "custom",
      url: "http://127.0.0.1:7890",
    }),
    true,
  );
});

test("isLoopbackProxyUrl and normalizeHostLsProxies handle edge cases", () => {
  assert.equal(isLoopbackProxyUrl("http://127.0.0.1:7890"), true);
  assert.equal(isLoopbackProxyUrl("socks5h://localhost:1080"), true);
  assert.equal(isLoopbackProxyUrl("http://[::1]:7890"), true);
  assert.equal(isLoopbackProxyUrl("http://192.168.1.5:7890"), false);

  const normalized = normalizeHostLsProxies({
    " local ": { mode: "system", url: "", noProxy: "" },
    prod: { mode: "direct" },
    dev: { mode: "custom", url: "  http://127.0.0.1:7890 ", noProxy: "a.com, A.COM" },
  });
  assert.deepEqual(normalized, {
    prod: { mode: "direct", url: "", noProxy: "" },
    dev: { mode: "custom", url: "http://127.0.0.1:7890", noProxy: "a.com" },
  });
});
