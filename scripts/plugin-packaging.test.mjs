import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import {
  packPlugin,
  validatePluginManifest,
} from "./pack-plugin.mjs";
import {
  compareSemver,
  createEmptyRegistry,
  upsertPluginRelease,
  validateRegistry,
} from "./plugin-registry.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readZipEntries(zipBuf) {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, "ZIP EOCD record must exist");
  const count = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const entries = [];
  let cursor = cdOffset;
  for (let i = 0; i < count; i += 1) {
    assert.equal(zipBuf.readUInt32LE(cursor), 0x02014b50);
    const method = zipBuf.readUInt16LE(cursor + 10);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);
    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");

    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50);
    const lNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const payload = zipBuf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(payload) : payload;
    entries.push({ name, data });

    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function createSamplePluginDir(dir, overrides = {}) {
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });

  const manifest = {
    apiVersion: 4,
    id: "com.test.sample-pack",
    name: "Sample Pack Plugin",
    version: "0.1.0",
    minHostVersion: "0.3.0",
    description: "Sample plugin for packaging tests",
    category: "tools",
    entry: { frontend: "dist/index.mjs" },
    permissions: ["storage.plugin", "telemetry.read"],
    contributes: {
      slots: ["composer.status"],
      views: [{ id: "main", title: "Sample" }],
      settingsSchema: {
        type: "object",
        properties: {
          enabled: { type: "boolean", default: true },
        },
      },
    },
    trust: { publisher: "antigravity-official" },
    ...overrides,
  };

  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(dir, "dist/index.mjs"), "export default { activate() {} };\n");
  fs.writeFileSync(path.join(dir, "assets/icon.svg"), "<svg></svg>\n");
  fs.writeFileSync(path.join(dir, "dist/.DS_Store"), "junk");
  fs.writeFileSync(path.join(dir, "test/ignored.test.mjs"), "// should not be packed\n");
}

// ============================================================================
// 1. Manifest validation (matching Rust manifest.rs)
// ============================================================================

test("validatePluginManifest accepts valid v4 manifest and rejects invalid fields", () => {
  const valid = {
    apiVersion: 4,
    id: "com.acme.sample_1-a",
    name: "Sample",
    version: "1.2.3-beta.1",
    minHostVersion: "0.3.5",
    entry: { frontend: "dist/index.mjs" },
    permissions: ["storage.plugin", "theme.tokens", "storage.plugin"],
    contributes: {
      slots: ["wallpaper", "settings.panel"],
      views: [{ id: "panel", title: "Panel" }],
    },
    trust: { publisher: "acme" },
  };
  const res = validatePluginManifest(valid);
  assert.equal(res.id, "com.acme.sample_1-a");
  assert.deepEqual(res.permissions, ["storage.plugin", "theme.tokens"]);
  assert.equal(res.publisher, "acme");

  assert.throws(() => validatePluginManifest({ ...valid, apiVersion: 3 }), /apiVersion/);
  assert.throws(() => validatePluginManifest({ ...valid, id: "Bad.Upper" }), /Invalid plugin id/);
  assert.throws(() => validatePluginManifest({ ...valid, id: "a..b" }), /traversal/);
  assert.throws(() => validatePluginManifest({ ...valid, version: "v1.0.0" }), /SemVer/);
  assert.throws(() => validatePluginManifest({ ...valid, minHostVersion: "0.3" }), /SemVer/);
  assert.throws(
    () => validatePluginManifest({ ...valid, entry: { frontend: "../escape.mjs" } }),
    /traversal/,
  );
  assert.throws(
    () => validatePluginManifest({ ...valid, entry: { frontend: "dist/index.html" } }),
    /\.mjs or \.js/,
  );
  assert.throws(
    () => validatePluginManifest({ ...valid, permissions: ["BadPerm"] }),
    /Invalid permission/,
  );
  assert.throws(
    () => validatePluginManifest({ ...valid, contributes: { slots: ["unknown.slot"] } }),
    /Unsupported slot/,
  );
});

// ============================================================================
// 2. Universal deterministic packager & security guards
// ============================================================================

test("packPlugin produces deterministic archives for optics-theme and excludes test/scripts", () => {
  const tmp = makeTempDir("ag-pack-optics-");
  try {
    const out1 = path.join(tmp, "run1");
    const out2 = path.join(tmp, "run2");
    const opticsDir = path.join(repoRoot, "plugins", "optics-theme");

    const r1 = packPlugin(opticsDir, { out: out1 });
    const r2 = packPlugin(opticsDir, { out: out2 });

    assert.equal(r1.id, "com.antigravity.optics");
    assert.equal(r1.assetName, `com.antigravity.optics-${r1.version}.agplugin`);
    assert.equal(r1.sha256, r2.sha256, "Repeated packs must be byte-for-byte deterministic");
    assert.equal(r1.size, r2.size);
    assert.match(r1.sha256, /^[a-f0-9]{64}$/);

    const buf1 = fs.readFileSync(r1.outputPath);
    const buf2 = fs.readFileSync(r2.outputPath);
    assert.equal(Buffer.compare(buf1, buf2), 0);

    const entries = readZipEntries(buf1);
    const names = entries.map((e) => e.name);
    assert.ok(names.includes("plugin.json"));
    assert.ok(names.includes("dist/index.mjs"));
    assert.ok(names.every((n) => !n.startsWith("test/") && !n.startsWith("scripts/")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("packPlugin packs assets/, skips .DS_Store, supports checkOnly, and rejects symlinks", () => {
  const tmp = makeTempDir("ag-pack-sample-");
  const pluginDir = path.join(tmp, "sample");
  const outDir = path.join(tmp, "out");
  createSamplePluginDir(pluginDir);

  try {
    // checkOnly validates without writing files
    const check = packPlugin(pluginDir, { checkOnly: true });
    assert.equal(check.outputPath, null);
    assert.deepEqual(check.entryNames, [
      "assets/icon.svg",
      "dist/index.mjs",
      "plugin.json",
    ]);

    // Real pack writes archive + metaOut
    const metaOut = path.join(outDir, "meta.json");
    const res = packPlugin(pluginDir, { out: outDir, metaOut });
    assert.ok(fs.existsSync(res.outputPath));
    assert.ok(fs.existsSync(metaOut));
    assert.equal(JSON.parse(fs.readFileSync(metaOut, "utf8")).sha256, res.sha256);

    const names = readZipEntries(fs.readFileSync(res.outputPath)).map((e) => e.name);
    assert.deepEqual(names, ["assets/icon.svg", "dist/index.mjs", "plugin.json"]);

    // Symlink inside dist/ must be rejected
    const outside = path.join(tmp, "outside.mjs");
    fs.writeFileSync(outside, "export const leaked = 1;");
    fs.symlinkSync(outside, path.join(pluginDir, "dist/escape.mjs"));
    assert.throws(() => packPlugin(pluginDir, { out: outDir }), /symlink/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Registry SemVer sorting, backports, prereleases, immutability & validation
// ============================================================================

test("compareSemver follows SemVer 2.0.0 precedence", () => {
  assert.ok(compareSemver("0.2.0", "0.1.9") > 0);
  assert.ok(compareSemver("1.0.0", "1.0.0-rc.1") > 0);
  assert.ok(compareSemver("1.0.0-beta.10", "1.0.0-beta.2") > 0);
  assert.ok(compareSemver("1.0.0-alpha.1", "1.0.0-alpha.beta") < 0);
  assert.equal(compareSemver("1.2.3+build.1", "1.2.3+build.2"), 0);
});

test("upsertPluginRelease keeps history sorted, guards immutability, handles backports and prereleases", () => {
  const baseUrl =
    "https://github.com/ZhuAndiliba/anticode/releases/download/plugins-archive";
  const sha = (c) => c.repeat(64);

  let reg = createEmptyRegistry("2026-12-19T00:00:00Z");

  // 1. First release 0.1.0
  reg = upsertPluginRelease(
    reg,
    {
      id: "com.antigravity.optics",
      name: "Optics 主题",
      description: "v0.1 desc",
      category: "appearance",
      publisher: "antigravity-official",
      version: "0.1.0",
      minHostVersion: "0.3.0",
      permissions: ["theme.tokens"],
      assetName: "com.antigravity.optics-0.1.0.agplugin",
      url: `${baseUrl}/com.antigravity.optics-0.1.0.agplugin`,
      sha256: sha("a"),
      size: 1000,
      signature: "sig-0.1.0",
      publishedAt: "2026-12-19T01:00:00Z",
    },
    { now: "2026-12-19T01:00:00Z" },
  );

  // 2. Duplicate version blocked by default
  assert.throws(
    () =>
      upsertPluginRelease(reg, {
        id: "com.antigravity.optics",
        name: "Optics 主题",
        version: "0.1.0",
        permissions: ["theme.tokens"],
        assetName: "com.antigravity.optics-0.1.0.agplugin",
        url: `${baseUrl}/com.antigravity.optics-0.1.0.agplugin`,
        sha256: sha("b"),
        size: 1001,
        signature: "sig-dup",
      }),
    /already exists/,
  );

  // 3. Upgrade to 0.2.0 updates latest & top-level metadata
  reg = upsertPluginRelease(
    reg,
    {
      id: "com.antigravity.optics",
      name: "Optics 主题与壁纸",
      description: "v0.2 desc",
      category: "appearance",
      publisher: "antigravity-official",
      version: "0.2.0",
      minHostVersion: "0.3.7",
      permissions: ["theme.tokens", "storage.plugin"],
      assetName: "com.antigravity.optics-0.2.0.agplugin",
      url: `${baseUrl}/com.antigravity.optics-0.2.0.agplugin`,
      sha256: sha("b"),
      size: 2000,
      signature: "sig-0.2.0",
      publishedAt: "2026-12-19T02:00:00Z",
    },
    { now: "2026-12-19T02:00:00Z" },
  );

  // 4. Backport patch 0.1.1 inserts in order without downgrading latest or top-level metadata
  reg = upsertPluginRelease(
    reg,
    {
      id: "com.antigravity.optics",
      name: "Old Name",
      description: "old backport desc",
      version: "0.1.1",
      minHostVersion: "0.3.0",
      permissions: ["theme.tokens"],
      assetName: "com.antigravity.optics-0.1.1.agplugin",
      url: `${baseUrl}/com.antigravity.optics-0.1.1.agplugin`,
      sha256: sha("c"),
      size: 1100,
      signature: "sig-0.1.1",
      publishedAt: "2026-12-19T03:00:00Z",
    },
    { now: "2026-12-19T03:00:00Z" },
  );

  // 5. Prerelease 0.3.0-beta.1 sorts at top of releases, while latest remains highest stable 0.2.0
  reg = upsertPluginRelease(
    reg,
    {
      id: "com.antigravity.optics",
      name: "Optics 主题与壁纸",
      description: "v0.3 beta",
      version: "0.3.0-beta.1",
      minHostVersion: "0.4.0",
      permissions: ["theme.tokens", "storage.plugin"],
      assetName: "com.antigravity.optics-0.3.0-beta.1.agplugin",
      url: `${baseUrl}/com.antigravity.optics-0.3.0-beta.1.agplugin`,
      sha256: sha("d"),
      size: 2500,
      signature: "sig-0.3.0-beta.1",
      publishedAt: "2026-12-19T04:00:00Z",
    },
    { now: "2026-12-19T04:00:00Z" },
  );

  const optics = reg.plugins[0];
  assert.equal(optics.latest, "0.2.0");
  assert.equal(optics.name, "Optics 主题与壁纸");
  assert.deepEqual(
    optics.releases.map((r) => r.version),
    ["0.3.0-beta.1", "0.2.0", "0.1.1", "0.1.0"],
  );

  // 6. Explicit allowOverwrite replaces only target version
  reg = upsertPluginRelease(
    reg,
    {
      id: "com.antigravity.optics",
      name: "Optics 主题与壁纸",
      description: "v0.2 hotfix",
      version: "0.2.0",
      minHostVersion: "0.3.7",
      permissions: ["theme.tokens", "storage.plugin"],
      assetName: "com.antigravity.optics-0.2.0.agplugin",
      url: `${baseUrl}/com.antigravity.optics-0.2.0.agplugin`,
      sha256: sha("e"),
      size: 2048,
      signature: "sig-0.2.0-v2",
      publishedAt: "2026-12-19T05:00:00Z",
    },
    { allowOverwrite: true, now: "2026-12-19T05:00:00Z" },
  );
  assert.equal(
    reg.plugins[0].releases.find((r) => r.version === "0.2.0").sha256,
    sha("e"),
  );

  assert.equal(validateRegistry(reg, { requireSignature: true }), true);

  // Missing signature rejected when requireSignature=true
  const unsigned = structuredClone(reg);
  unsigned.plugins[0].releases[0].signature = null;
  assert.throws(
    () => validateRegistry(unsigned, { requireSignature: true }),
    /missing a signature/,
  );
});

// ============================================================================
// 4. End-to-end CLI smoke test: pack-plugin.mjs -> plugin-registry.mjs
// ============================================================================

test("CLI end-to-end: pack optics-theme, upsert into registry, and validate", () => {
  const tmp = makeTempDir("ag-cli-smoke-");
  try {
    const distDir = path.join(tmp, "dist");
    const metaPath = path.join(tmp, "meta.json");
    const sigPath = path.join(tmp, "fake.sig");
    const regPath = path.join(tmp, "registry.json");

    execFileSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "pack-plugin.mjs"),
        path.join(repoRoot, "plugins", "optics-theme"),
        "--out",
        distDir,
        "--meta-out",
        metaPath,
      ],
      { encoding: "utf8" },
    );

    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    assert.ok(fs.existsSync(path.join(distDir, meta.assetName)));
    fs.writeFileSync(sigPath, "dW50cnVzdGVkIGNvbW1lbnQ6IHRlc3Q=", "utf8");

    execFileSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "plugin-registry.mjs"),
        "upsert",
        "--meta",
        metaPath,
        "--url",
        `https://github.com/ZhuAndiliba/anticode/releases/download/plugins-archive/${meta.assetName}`,
        "--sig-file",
        sigPath,
        "--notes",
        "Initial official release",
        "--out",
        regPath,
      ],
      { encoding: "utf8" },
    );

    execFileSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts", "plugin-registry.mjs"),
        "validate",
        "--registry",
        regPath,
        "--require-signature",
      ],
      { encoding: "utf8" },
    );

    const reg = JSON.parse(fs.readFileSync(regPath, "utf8"));
    assert.equal(reg.schemaVersion, 1);
    assert.equal(reg.plugins.length, 1);
    assert.equal(reg.plugins[0].id, "com.antigravity.optics");
    assert.equal(reg.plugins[0].latest, meta.version);
    assert.equal(reg.plugins[0].releases[0].sha256, meta.sha256);
    assert.equal(reg.plugins[0].releases[0].notes, "Initial official release");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
