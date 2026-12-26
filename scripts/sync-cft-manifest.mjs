#!/usr/bin/env node
/**
 * Syncs pinned Chrome for Testing (CfT) version metadata and integrity digests
 * into `src-tauri/src/browser/runtime.rs`.
 *
 * Usage:
 *   node scripts/sync-cft-manifest.mjs                  # fetch official Stable + HEAD sizes/MD5 (fast)
 *   node scripts/sync-cft-manifest.mjs --compute-sha256 # also stream-download all 5 zips to compute true SHA-256
 *   node scripts/sync-cft-manifest.mjs --write          # update src-tauri/src/browser/runtime.rs in-place
 *   node scripts/sync-cft-manifest.mjs --check          # exit non-zero if runtime.rs differs from fetched manifest
 */

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const PLATFORMS = ["mac-arm64", "mac-x64", "win64", "linux64", "linux-arm64"];
const MANIFEST_URLS = [
  "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json",
  "https://cdn.jsdelivr.net/gh/GoogleChromeLabs/chrome-for-testing@main/data/last-known-good-versions-with-downloads.json",
  "https://fastly.jsdelivr.net/gh/GoogleChromeLabs/chrome-for-testing@main/data/last-known-good-versions-with-downloads.json",
];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_RS_PATH = path.resolve(
  __dirname,
  "../src-tauri/src/browser/runtime.rs",
);

const BEGIN_MARKER = "// BEGIN_CFT_PINNED_MANIFEST (managed by scripts/sync-cft-manifest.mjs)";
const END_MARKER = "// END_CFT_PINNED_MANIFEST";

function parseArgs(argv) {
  const flags = new Set(argv.slice(2));
  const versionArg = argv.find((arg) => arg.startsWith("--version="));
  return {
    computeSha256: flags.has("--compute-sha256"),
    write: flags.has("--write"),
    check: flags.has("--check"),
    useMirror: flags.has("--mirror"),
    versionOverride: versionArg ? versionArg.slice("--version=".length).trim() : null,
  };
}

async function fetchJsonWithFallback(urls) {
  let lastErr = null;
  for (const url of urls) {
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
      return await resp.json();
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Failed to fetch Chrome for Testing manifest: ${lastErr}`);
}

function parseGoogMd5Hex(headers) {
  const raw =
    headers.get("x-goog-hash") ??
    headers.get("content-md5") ??
    "";
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("md5=")) {
      return Buffer.from(trimmed.slice(4), "base64").toString("hex");
    }
  }
  const contentMd5 = headers.get("content-md5");
  if (contentMd5) {
    return Buffer.from(contentMd5.trim(), "base64").toString("hex");
  }
  return "";
}

async function probePlatform(version, platform, { computeSha256, useMirror }) {
  const officialUrl = `https://storage.googleapis.com/chrome-for-testing-public/${version}/${platform}/chrome-${platform}.zip`;
  const headResp = await fetch(officialUrl, {
    method: "HEAD",
    signal: AbortSignal.timeout(15_000),
  });
  if (!headResp.ok) {
    throw new Error(`HEAD ${officialUrl} failed with HTTP ${headResp.status}`);
  }
  const sizeBytes = Number(headResp.headers.get("content-length") ?? 0);
  if (!Number.isFinite(sizeBytes) || sizeBytes < 50 * 1024 * 1024) {
    throw new Error(`Unexpected Content-Length (${sizeBytes}) for ${officialUrl}`);
  }
  const md5Hex = parseGoogMd5Hex(headResp.headers);
  if (!/^[0-9a-f]{32}$/.test(md5Hex)) {
    throw new Error(`Missing valid official MD5 header for ${officialUrl}`);
  }

  let sha256Hex = null;
  if (computeSha256) {
    const downloadUrl = useMirror
      ? `https://cdn.npmmirror.com/binaries/chrome-for-testing/${version}/${platform}/chrome-${platform}.zip`
      : officialUrl;
    const resp = await fetch(downloadUrl, { signal: AbortSignal.timeout(600_000) });
    if (!resp.ok || !resp.body) {
      throw new Error(`GET ${downloadUrl} failed with HTTP ${resp.status}`);
    }
    const sha = createHash("sha256");
    const md5 = createHash("md5");
    let total = 0;
    for await (const chunk of resp.body) {
      const buf = Buffer.from(chunk);
      sha.update(buf);
      md5.update(buf);
      total += buf.length;
    }
    if (total !== sizeBytes) {
      throw new Error(`Size mismatch for ${platform}: expected ${sizeBytes}, got ${total}`);
    }
    const actualMd5 = md5.digest("hex");
    if (actualMd5 !== md5Hex) {
      throw new Error(
        `Official MD5 mismatch while computing SHA-256 for ${platform}: expected ${md5Hex}, got ${actualMd5}`,
      );
    }
    sha256Hex = sha.digest("hex");
  }

  return { platform, sizeBytes, md5Hex, sha256Hex };
}

function renderRustBlock(version, entries) {
  const lines = [
    BEGIN_MARKER,
    `pub const PINNED_CFT_VERSION: &str = "${version}";`,
    "",
    "pub const VERIFIED_CFT_PACKAGES: &[PinnedCftPackage] = &[",
  ];
  for (const item of entries) {
    const shaExpr = item.sha256Hex ? `Some("${item.sha256Hex}")` : "None";
    lines.push("    PinnedCftPackage {");
    lines.push(`        platform: "${item.platform}",`);
    lines.push(`        size_bytes: ${item.sizeBytes},`);
    lines.push(`        official_md5_hex: "${item.md5Hex}",`);
    lines.push(`        verified_sha256: ${shaExpr},`);
    lines.push("    },");
  }
  lines.push("];");
  lines.push(END_MARKER);
  return lines.join("\n");
}

async function main() {
  const opts = parseArgs(process.argv);
  let version = opts.versionOverride;
  if (!version) {
    const manifest = await fetchJsonWithFallback(MANIFEST_URLS);
    version = manifest?.channels?.Stable?.version;
    if (!version || typeof version !== "string") {
      throw new Error("Could not resolve channels.Stable.version from CfT manifest");
    }
  }

  console.error(`[sync-cft-manifest] Probing CfT Stable ${version} (${PLATFORMS.length} platforms)...`);
  const entries = [];
  for (const platform of PLATFORMS) {
    const item = await probePlatform(version, platform, opts);
    console.error(
      `  ${platform.padEnd(12)} size=${item.sizeBytes} md5=${item.md5Hex} sha256=${item.sha256Hex ?? "none (use --compute-sha256)"}`,
    );
    entries.push(item);
  }

  const block = renderRustBlock(version, entries);
  if (!opts.write && !opts.check) {
    console.log(block);
    return;
  }

  const src = await readFile(RUNTIME_RS_PATH, "utf8");
  const startIdx = src.indexOf(BEGIN_MARKER);
  const endIdx = src.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(`Could not find manifest markers in ${RUNTIME_RS_PATH}`);
  }
  const nextSrc =
    src.slice(0, startIdx) + block + src.slice(endIdx + END_MARKER.length);

  if (opts.check) {
    if (nextSrc !== src) {
      console.error("[sync-cft-manifest] runtime.rs pinned manifest is out of date.");
      process.exit(1);
    }
    console.error("[sync-cft-manifest] runtime.rs pinned manifest is up to date.");
    return;
  }

  await writeFile(RUNTIME_RS_PATH, nextSrc, "utf8");
  console.error(`[sync-cft-manifest] Updated ${RUNTIME_RS_PATH}`);
}

main().catch((err) => {
  console.error(`[sync-cft-manifest] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
