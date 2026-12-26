#!/usr/bin/env node
// Universal zero-dependency Plugin API 4 validator & deterministic `.agplugin` packager.
// Produces standard ZIP archives compatible with `src-tauri/src/plugins/store.rs`.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

export const SUPPORTED_PLUGIN_API_VERSION = 4;
export const MAX_ARCHIVE_FILES = 2_000;
export const MAX_ARCHIVE_UNPACKED_BYTES = 50 * 1024 * 1024;

const ALLOWED_SLOTS = new Set([
  "wallpaper",
  "sidebar.section",
  "composer.status",
  "settings.panel",
  "browser.panel",
]);

const SKIPPED_BASENAMES = new Set([".DS_Store", "Thumbs.db"]);
const OPTIONAL_ROOT_FILES = ["LICENSE", "LICENSE.md", "LICENSE.txt"];
const DETERMINISTIC_MTIME = new Date(Date.UTC(2020, 0, 1, 0, 0, 0));

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const PERMISSION_RE = /^[a-z][a-z0-9._-]{1,63}$/;
export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

// Standard IEEE 802.3 CRC-32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTimeUtc(date = DETERMINISTIC_MTIME) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosTime =
    ((date.getUTCHours() & 0x1f) << 11) |
    ((date.getUTCMinutes() & 0x3f) << 5) |
    ((date.getUTCSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getUTCMonth() + 1) & 0x0f) << 5) |
    (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

function compareUtf8(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

export function validatePluginId(id) {
  if (typeof id !== "string" || !PLUGIN_ID_RE.test(id)) {
    throw new Error(
      `Invalid plugin id '${String(id)}': must match ^[a-z0-9][a-z0-9._-]{2,63}$.`,
    );
  }
  if (id.includes("..") || id.includes("/") || id.includes("\\")) {
    throw new Error(`Invalid plugin id '${id}': path traversal characters are forbidden.`);
  }
}

export function validateSemver(raw, fieldName) {
  if (typeof raw !== "string" || !SEMVER_RE.test(raw.trim())) {
    throw new Error(
      `Invalid ${fieldName} '${String(raw)}': must be a valid SemVer string (e.g. 0.1.0).`,
    );
  }
  return raw.trim();
}

export function validateRelativePluginPath(rel, fieldName) {
  if (typeof rel !== "string") {
    throw new Error(`Invalid ${fieldName}: path must be a string.`);
  }
  const trimmed = rel.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${fieldName}: path cannot be empty.`);
  }
  if (trimmed.includes("\0") || trimmed.includes("\\") || trimmed.startsWith("/")) {
    throw new Error(`Invalid ${fieldName} '${rel}': must be a clean relative POSIX path.`);
  }
  const parts = trimmed.split("/").filter((seg) => seg !== "" && seg !== ".");
  if (parts.length === 0 || parts.some((seg) => seg === "..")) {
    throw new Error(`Invalid ${fieldName} '${rel}': path traversal is forbidden.`);
  }
  return parts.join("/");
}

export function validatePermissionName(perm) {
  if (typeof perm !== "string" || !PERMISSION_RE.test(perm)) {
    throw new Error(
      `Invalid permission '${String(perm)}': must match ^[a-z][a-z0-9._-]{1,63}$.`,
    );
  }
}

function dedupStrings(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * Validates `plugin.json` against the Plugin API 4 contract (matching `src-tauri/src/plugins/manifest.rs`).
 */
export function validatePluginManifest(manifest) {
  if (!isPlainObject(manifest)) {
    throw new Error("Manifest must be a JSON object.");
  }
  if (manifest.apiVersion !== SUPPORTED_PLUGIN_API_VERSION) {
    throw new Error(
      `Unsupported plugin apiVersion ${String(manifest.apiVersion)}: expected ${SUPPORTED_PLUGIN_API_VERSION}.`,
    );
  }
  validatePluginId(manifest.id);

  if (typeof manifest.name !== "string" || !manifest.name.trim()) {
    throw new Error("Manifest 'name' must be a non-empty string.");
  }
  const version = validateSemver(manifest.version, "manifest.version");

  let minHostVersion = null;
  if (manifest.minHostVersion !== undefined && manifest.minHostVersion !== null) {
    minHostVersion = validateSemver(manifest.minHostVersion, "manifest.minHostVersion");
  }

  if (!isPlainObject(manifest.entry)) {
    throw new Error("Manifest 'entry' must be an object with 'frontend'.");
  }
  const entryFrontend = validateRelativePluginPath(manifest.entry.frontend, "entry.frontend");
  const entryExt = path.posix.extname(entryFrontend).toLowerCase();
  if (entryExt !== ".mjs" && entryExt !== ".js") {
    throw new Error(
      `Invalid entry.frontend '${manifest.entry.frontend}': must point to a .mjs or .js ES module.`,
    );
  }

  const rawPerms = manifest.permissions ?? [];
  if (!Array.isArray(rawPerms)) {
    throw new Error("Manifest 'permissions' must be an array of strings.");
  }
  for (const perm of rawPerms) {
    validatePermissionName(perm);
  }
  const permissions = dedupStrings(rawPerms);

  const contributes = manifest.contributes ?? {};
  if (!isPlainObject(contributes)) {
    throw new Error("Manifest 'contributes' must be a JSON object.");
  }
  if (contributes.slots !== undefined) {
    if (!Array.isArray(contributes.slots)) {
      throw new Error("Manifest 'contributes.slots' must be an array.");
    }
    for (const slot of contributes.slots) {
      if (typeof slot !== "string" || !ALLOWED_SLOTS.has(slot)) {
        throw new Error(`Unsupported slot '${String(slot)}' in contributes.slots.`);
      }
    }
  }
  if (contributes.views !== undefined) {
    if (!Array.isArray(contributes.views)) {
      throw new Error("Manifest 'contributes.views' must be an array.");
    }
    for (const view of contributes.views) {
      if (
        !isPlainObject(view) ||
        typeof view.id !== "string" ||
        !view.id.trim() ||
        typeof view.title !== "string" ||
        !view.title.trim()
      ) {
        throw new Error("Each entry in 'contributes.views' must have non-empty 'id' and 'title'.");
      }
    }
  }
  if (contributes.settingsSchema !== undefined) {
    if (
      !isPlainObject(contributes.settingsSchema) ||
      contributes.settingsSchema.type !== "object" ||
      !isPlainObject(contributes.settingsSchema.properties)
    ) {
      throw new Error(
        "Manifest 'contributes.settingsSchema' must be an object schema with 'type: \"object\"' and 'properties'.",
      );
    }
  }

  const publisher =
    isPlainObject(manifest.trust) && typeof manifest.trust.publisher === "string"
      ? manifest.trust.publisher.trim() || null
      : null;

  return {
    id: manifest.id,
    name: manifest.name.trim(),
    version,
    apiVersion: SUPPORTED_PLUGIN_API_VERSION,
    minHostVersion,
    description: typeof manifest.description === "string" ? manifest.description.trim() || null : null,
    category: typeof manifest.category === "string" ? manifest.category.trim() || null : null,
    entryFrontend,
    permissions,
    publisher,
    contributes,
  };
}

function isInsideRoot(canonicalRoot, targetPath) {
  const rel = path.relative(canonicalRoot, targetPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function collectFilesStrict(dirAbs, canonicalRoot, outMap) {
  const dirStat = fs.lstatSync(dirAbs);
  if (dirStat.isSymbolicLink()) {
    throw new Error(`Disallowed symlink inside plugin directory: ${dirAbs}`);
  }
  if (!dirStat.isDirectory()) return;

  const entries = fs.readdirSync(dirAbs).sort(compareUtf8);
  for (const name of entries) {
    if (SKIPPED_BASENAMES.has(name)) continue;
    const abs = path.join(dirAbs, name);
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) {
      throw new Error(`Disallowed symlink inside plugin archive: ${path.relative(canonicalRoot, abs)}`);
    }
    if (stat.isDirectory()) {
      collectFilesStrict(abs, canonicalRoot, outMap);
    } else if (stat.isFile()) {
      const canonicalFile = fs.realpathSync(abs);
      if (!isInsideRoot(canonicalRoot, canonicalFile)) {
        throw new Error(`File escapes plugin root: ${abs}`);
      }
      const rel = path.relative(canonicalRoot, canonicalFile).split(path.sep).join("/");
      validateRelativePluginPath(rel, "archive entry");
      outMap.set(rel, canonicalFile);
    }
  }
}

function buildDeterministicZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const { dosTime, dosDate } = dosDateTimeUtc(DETERMINISTIC_MTIME);

  for (const { rel, data } of entries) {
    const nameBuf = Buffer.from(rel, "utf8");
    const crc = crc32(data);
    const compressed = zlib.deflateRawSync(data, { level: zlib.constants.Z_BEST_COMPRESSION });
    const useDeflate = compressed.length < data.length;
    const payload = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, payload);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by: MS-DOS 2.0 (non-symlink)
    cdh.writeUInt16LE(20, 6); // version needed: 2.0
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export function loadAndValidatePluginDir(pluginDir) {
  if (!pluginDir || !fs.existsSync(pluginDir)) {
    throw new Error(`Plugin directory does not exist: ${pluginDir}`);
  }
  const canonicalRoot = fs.realpathSync(pluginDir);
  if (!fs.statSync(canonicalRoot).isDirectory()) {
    throw new Error(`Plugin path is not a directory: ${pluginDir}`);
  }

  const manifestPath = path.join(canonicalRoot, "plugin.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing plugin.json at ${manifestPath}`);
  }
  if (fs.lstatSync(manifestPath).isSymbolicLink()) {
    throw new Error("plugin.json must not be a symlink.");
  }

  let rawManifest;
  try {
    rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(`Invalid JSON in ${manifestPath}: ${err.message}`);
  }

  const normalized = validatePluginManifest(rawManifest);

  const entryAbs = path.join(canonicalRoot, ...normalized.entryFrontend.split("/"));
  if (!fs.existsSync(entryAbs)) {
    throw new Error(
      `Declared entry.frontend '${normalized.entryFrontend}' does not exist in ${canonicalRoot}.`,
    );
  }
  if (fs.lstatSync(entryAbs).isSymbolicLink()) {
    throw new Error(`Declared entry.frontend '${normalized.entryFrontend}' must not be a symlink.`);
  }
  const canonicalEntry = fs.realpathSync(entryAbs);
  if (!isInsideRoot(canonicalRoot, canonicalEntry)) {
    throw new Error(`Declared entry.frontend '${normalized.entryFrontend}' escapes plugin root.`);
  }
  if (!fs.statSync(canonicalEntry).isFile()) {
    throw new Error(`Declared entry.frontend '${normalized.entryFrontend}' is not a regular file.`);
  }

  return {
    canonicalRoot,
    manifestPath,
    entryPath: canonicalEntry,
    manifest: normalized,
  };
}

function resolveOutputPath(canonicalRoot, assetName, outOption) {
  if (!outOption) {
    return path.join(canonicalRoot, assetName);
  }
  const resolved = path.resolve(outOption);
  if (resolved.endsWith(".agplugin") || resolved.endsWith(".zip")) {
    return resolved;
  }
  return path.join(resolved, assetName);
}

/**
 * Validates and packs a Plugin API 4 directory into a deterministic `.agplugin` ZIP archive.
 */
export function packPlugin(pluginDir, options = {}) {
  const { checkOnly = false, out = null, metaOut = null } = options;
  const { canonicalRoot, manifestPath, entryPath, manifest } = loadAndValidatePluginDir(pluginDir);

  const fileMap = new Map();
  fileMap.set("plugin.json", manifestPath);

  const distDir = path.join(canonicalRoot, "dist");
  if (fs.existsSync(distDir)) {
    collectFilesStrict(distDir, canonicalRoot, fileMap);
  }

  const assetsDir = path.join(canonicalRoot, "assets");
  if (fs.existsSync(assetsDir)) {
    collectFilesStrict(assetsDir, canonicalRoot, fileMap);
  }

  // Ensure entry.frontend is always included even if located outside dist/
  if (!fileMap.has(manifest.entryFrontend)) {
    fileMap.set(manifest.entryFrontend, entryPath);
  }

  for (const licenseName of OPTIONAL_ROOT_FILES) {
    const abs = path.join(canonicalRoot, licenseName);
    if (fs.existsSync(abs)) {
      const st = fs.lstatSync(abs);
      if (!st.isSymbolicLink() && st.isFile()) {
        fileMap.set(licenseName, abs);
      }
    }
  }

  const sortedRels = Array.from(fileMap.keys()).sort(compareUtf8);
  if (sortedRels.length > MAX_ARCHIVE_FILES) {
    throw new Error(
      `Plugin archive contains ${sortedRels.length} files (max ${MAX_ARCHIVE_FILES}).`,
    );
  }

  let totalUnpackedBytes = 0;
  const entries = sortedRels.map((rel) => {
    const data = fs.readFileSync(fileMap.get(rel));
    totalUnpackedBytes += data.length;
    if (totalUnpackedBytes > MAX_ARCHIVE_UNPACKED_BYTES) {
      throw new Error(
        `Plugin archive exceeds maximum unpacked size (${MAX_ARCHIVE_UNPACKED_BYTES} bytes).`,
      );
    }
    return { rel, data };
  });

  const assetName = `${manifest.id}-${manifest.version}.agplugin`;
  const zipBuf = buildDeterministicZip(entries);
  const sha256 = crypto.createHash("sha256").update(zipBuf).digest("hex");
  const outputPath = checkOnly ? null : resolveOutputPath(canonicalRoot, assetName, out);

  if (!checkOnly) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, zipBuf);
  }

  const metadata = {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    apiVersion: manifest.apiVersion,
    minHostVersion: manifest.minHostVersion,
    description: manifest.description,
    category: manifest.category,
    publisher: manifest.publisher,
    permissions: manifest.permissions,
    entryFrontend: manifest.entryFrontend,
    assetName,
    outputPath,
    sha256,
    size: zipBuf.length,
    unpackedSize: totalUnpackedBytes,
    entryNames: sortedRels,
  };

  if (metaOut) {
    const metaAbs = path.resolve(metaOut);
    fs.mkdirSync(path.dirname(metaAbs), { recursive: true });
    fs.writeFileSync(metaAbs, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  }

  return metadata;
}

function printUsage() {
  console.log(
    "Usage: node scripts/pack-plugin.mjs <plugin-dir> [--out <file-or-dir>] [--meta-out <file>] [--json] [--check-only]",
  );
}

function parseCliArgs(argv) {
  let pluginDir = null;
  let out = null;
  let metaOut = null;
  let json = false;
  let checkOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printUsage();
      process.exit(0);
    } else if (arg === "--out") {
      out = argv[++i];
      if (!out) throw new Error("--out requires a path value.");
    } else if (arg === "--meta-out") {
      metaOut = argv[++i];
      if (!metaOut) throw new Error("--meta-out requires a file path.");
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--check-only") {
      checkOnly = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!pluginDir) {
      pluginDir = arg;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  if (!pluginDir) {
    throw new Error("Missing required <plugin-dir> argument.");
  }

  return { pluginDir, out, metaOut, json, checkOnly };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = packPlugin(opts.pluginDir, opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (opts.checkOnly) {
      console.log(
        `Validated ${result.id}@${result.version} (${result.entryNames.length} files, ${result.size} bytes, sha256=${result.sha256})`,
      );
    } else {
      console.log(
        `Packed ${result.outputPath} (${result.size} bytes, ${result.entryNames.length} files, sha256=${result.sha256})`,
      );
    }
  } catch (err) {
    console.error(`[pack-plugin] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
