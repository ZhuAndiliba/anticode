#!/usr/bin/env node
// Plugin registry index (`registry.json`, schemaVersion 1) manager and validator.
// Supports `init`, `upsert`, and `validate` subcommands with SemVer sorting and immutability guards.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SEMVER_RE,
  SUPPORTED_PLUGIN_API_VERSION,
  validatePermissionName,
  validatePluginId,
  validateSemver,
} from "./pack-plugin.mjs";

export const REGISTRY_SCHEMA_VERSION = 1;
const SHA256_RE = /^[a-f0-9]{64}$/;
const NUMERIC_ID_RE = /^(0|[1-9]\d*)$/;

function compareUtf8(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

export function parseSemver(version) {
  const trimmed = validateSemver(version, "version");
  const m = SEMVER_RE.exec(trimmed);
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
    build: m[5] ?? null,
    raw: trimmed,
  };
}

/**
 * Standard SemVer 2.0.0 precedence comparator. Returns <0, 0, or >0.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1; // stable > prerelease
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;

    const aNum = NUMERIC_ID_RE.test(ai);
    const bNum = NUMERIC_ID_RE.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return compareUtf8(ai, bi);
  }
  return 0;
}

export function isPrerelease(version) {
  return parseSemver(version).prerelease.length > 0;
}

export function pickLatestVersion(sortedReleasesDesc) {
  const stable = sortedReleasesDesc.find((rel) => !isPrerelease(rel.version));
  return stable ? stable.version : sortedReleasesDesc[0]?.version ?? null;
}

export function createEmptyRegistry(updatedAt = new Date().toISOString()) {
  return {
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    updatedAt,
    plugins: [],
  };
}

function validateIsoTimestamp(raw, fieldName) {
  if (typeof raw !== "string" || !raw.trim() || Number.isNaN(Date.parse(raw))) {
    throw new Error(`Invalid ${fieldName}: expected ISO-8601 timestamp.`);
  }
}

function validateHttpsUrl(raw, fieldName) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Invalid ${fieldName}: URL must be a non-empty string.`);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid ${fieldName}: '${raw}' is not a valid URL.`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Invalid ${fieldName}: '${raw}' must use https://.`);
  }
}

function validatePermissionsArray(perms, fieldName) {
  if (!Array.isArray(perms)) {
    throw new Error(`Invalid ${fieldName}: must be an array.`);
  }
  for (const p of perms) {
    validatePermissionName(p);
  }
}

export function validateRegistry(registry, options = {}) {
  const { requireSignature = false } = options;
  if (!isPlainObject(registry)) {
    throw new Error("Registry must be a JSON object.");
  }
  if (registry.schemaVersion !== REGISTRY_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported registry schemaVersion ${String(registry.schemaVersion)}: expected ${REGISTRY_SCHEMA_VERSION}.`,
    );
  }
  validateIsoTimestamp(registry.updatedAt, "registry.updatedAt");

  if (!Array.isArray(registry.plugins)) {
    throw new Error("registry.plugins must be an array.");
  }

  const seenPluginIds = new Set();
  for (const plugin of registry.plugins) {
    if (!isPlainObject(plugin)) {
      throw new Error("Every item in registry.plugins must be an object.");
    }
    validatePluginId(plugin.id);
    if (seenPluginIds.has(plugin.id)) {
      throw new Error(`Duplicate plugin id '${plugin.id}' in registry.`);
    }
    seenPluginIds.add(plugin.id);

    if (typeof plugin.name !== "string" || !plugin.name.trim()) {
      throw new Error(`Plugin '${plugin.id}' has empty name.`);
    }
    if (plugin.apiVersion !== SUPPORTED_PLUGIN_API_VERSION) {
      throw new Error(
        `Plugin '${plugin.id}' has unsupported apiVersion ${String(plugin.apiVersion)}.`,
      );
    }
    validatePermissionsArray(plugin.permissions ?? [], `${plugin.id}.permissions`);
    validateSemver(plugin.latest, `${plugin.id}.latest`);

    if (!Array.isArray(plugin.releases) || plugin.releases.length === 0) {
      throw new Error(`Plugin '${plugin.id}' must have at least one release.`);
    }

    const seenVersions = new Set();
    for (const rel of plugin.releases) {
      if (!isPlainObject(rel)) {
        throw new Error(`Plugin '${plugin.id}' contains invalid release entry.`);
      }
      const ver = validateSemver(rel.version, `${plugin.id}.releases[].version`);
      if (seenVersions.has(ver)) {
        throw new Error(`Plugin '${plugin.id}' has duplicate release version '${ver}'.`);
      }
      seenVersions.add(ver);

      if (rel.apiVersion !== SUPPORTED_PLUGIN_API_VERSION) {
        throw new Error(
          `Plugin '${plugin.id}@${ver}' has unsupported apiVersion ${String(rel.apiVersion)}.`,
        );
      }
      if (rel.minHostVersion !== null && rel.minHostVersion !== undefined) {
        validateSemver(rel.minHostVersion, `${plugin.id}@${ver}.minHostVersion`);
      }
      validatePermissionsArray(rel.permissions ?? [], `${plugin.id}@${ver}.permissions`);

      if (typeof rel.assetName !== "string" || !rel.assetName.endsWith(".agplugin")) {
        throw new Error(`Plugin '${plugin.id}@${ver}' has invalid assetName '${String(rel.assetName)}'.`);
      }
      validateHttpsUrl(rel.url, `${plugin.id}@${ver}.url`);

      if (typeof rel.sha256 !== "string" || !SHA256_RE.test(rel.sha256)) {
        throw new Error(`Plugin '${plugin.id}@${ver}' has invalid sha256.`);
      }
      if (!Number.isInteger(rel.size) || rel.size <= 0) {
        throw new Error(`Plugin '${plugin.id}@${ver}' has invalid byte size.`);
      }
      if (requireSignature && (typeof rel.signature !== "string" || !rel.signature.trim())) {
        throw new Error(`Plugin '${plugin.id}@${ver}' is missing a signature.`);
      }
      if (rel.signature !== null && rel.signature !== undefined && typeof rel.signature !== "string") {
        throw new Error(`Plugin '${plugin.id}@${ver}' signature must be a string or null.`);
      }
      validateIsoTimestamp(rel.publishedAt, `${plugin.id}@${ver}.publishedAt`);
    }

    if (!seenVersions.has(plugin.latest)) {
      throw new Error(
        `Plugin '${plugin.id}' latest '${plugin.latest}' is not present in releases.`,
      );
    }
  }

  return true;
}

/**
 * Merges a packed plugin release into an existing registry (immutable copy returned).
 */
export function upsertPluginRelease(registryInput, releaseInput, options = {}) {
  const { allowOverwrite = false, now = new Date().toISOString() } = options;
  validateIsoTimestamp(now, "now");

  const base = registryInput
    ? structuredClone(registryInput)
    : createEmptyRegistry(now);
  validateRegistry(base, { requireSignature: false });

  const {
    id,
    name,
    version,
    apiVersion = SUPPORTED_PLUGIN_API_VERSION,
    minHostVersion = null,
    description = null,
    category = null,
    publisher = null,
    permissions = [],
    assetName,
    url,
    sha256,
    size,
    signature = null,
    publishedAt = now,
    notes = "",
  } = releaseInput;

  validatePluginId(id);
  const cleanVersion = validateSemver(version, "release.version");
  if (minHostVersion !== null && minHostVersion !== undefined) {
    validateSemver(minHostVersion, "release.minHostVersion");
  }
  validatePermissionsArray(permissions, "release.permissions");
  validateHttpsUrl(url, "release.url");
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) {
    throw new Error("Invalid release.sha256: expected 64 lowercase hex characters.");
  }
  if (!Number.isInteger(size) || size <= 0) {
    throw new Error("Invalid release.size: expected positive integer.");
  }
  validateIsoTimestamp(publishedAt, "release.publishedAt");

  const releaseRecord = {
    version: cleanVersion,
    apiVersion,
    minHostVersion: minHostVersion ?? null,
    permissions: [...permissions],
    assetName: assetName || `${id}-${cleanVersion}.agplugin`,
    url,
    sha256,
    size,
    signature: typeof signature === "string" && signature.trim() ? signature.trim() : null,
    publishedAt,
    notes: typeof notes === "string" ? notes.trim() : "",
  };

  const existingIdx = base.plugins.findIndex((p) => p.id === id);
  if (existingIdx === -1) {
    base.plugins.push({
      id,
      name: String(name || id).trim(),
      description: description ?? null,
      category: category ?? null,
      publisher: publisher ?? null,
      apiVersion,
      permissions: [...permissions],
      latest: cleanVersion,
      releases: [releaseRecord],
    });
  } else {
    const existing = base.plugins[existingIdx];
    const dupIdx = existing.releases.findIndex((r) => r.version === cleanVersion);
    if (dupIdx !== -1 && !allowOverwrite) {
      throw new Error(
        `Version ${cleanVersion} of plugin '${id}' already exists in registry (pass --force to overwrite).`,
      );
    }

    const prevLatest = existing.latest;
    const nextReleases =
      dupIdx !== -1
        ? existing.releases.map((r, idx) => (idx === dupIdx ? releaseRecord : r))
        : [...existing.releases, releaseRecord];

    nextReleases.sort((a, b) => compareSemver(b.version, a.version));
    const nextLatest = pickLatestVersion(nextReleases);

    // Only update top-level metadata when the new release is >= previous latest
    // (or when overwriting the current latest) so backport patches don't downgrade metadata.
    const shouldRefreshTopMeta =
      !prevLatest ||
      nextLatest === cleanVersion ||
      compareSemver(cleanVersion, prevLatest) >= 0;

    base.plugins[existingIdx] = {
      id,
      name: shouldRefreshTopMeta ? String(name || existing.name).trim() : existing.name,
      description: shouldRefreshTopMeta ? (description ?? null) : (existing.description ?? null),
      category: shouldRefreshTopMeta ? (category ?? null) : (existing.category ?? null),
      publisher: shouldRefreshTopMeta ? (publisher ?? null) : (existing.publisher ?? null),
      apiVersion: shouldRefreshTopMeta ? apiVersion : existing.apiVersion,
      permissions: shouldRefreshTopMeta ? [...permissions] : existing.permissions,
      latest: nextLatest,
      releases: nextReleases,
    };
  }

  base.plugins.sort((a, b) => compareUtf8(a.id, b.id));
  base.updatedAt = now;

  validateRegistry(base, { requireSignature: false });
  return base;
}

function printUsage() {
  console.log(`Usage:
  node scripts/plugin-registry.mjs init --out <registry.json>
  node scripts/plugin-registry.mjs upsert --meta <meta.json> --url <https://...> [--registry <in.json>] [--out <out.json>] [--sig-file <file.sig> | --signature <sig>] [--notes <text>] [--published-at <iso>] [--force]
  node scripts/plugin-registry.mjs validate --registry <registry.json> [--require-signature]`);
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--force" || arg === "--require-signature") {
      flags[arg.slice(2)] = true;
    } else if (arg.startsWith("--")) {
      const val = argv[++i];
      if (val === undefined) throw new Error(`${arg} requires a value.`);
      flags[arg.slice(2)] = val;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return flags;
}

function writeJsonFile(filePath, data) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return abs;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [cmd, ...rest] = process.argv.slice(2);
    if (!cmd || cmd === "-h" || cmd === "--help") {
      printUsage();
      process.exit(0);
    }

    const flags = parseFlags(rest);

    if (cmd === "init") {
      if (!flags.out) throw new Error("init requires --out <path>.");
      const empty = createEmptyRegistry();
      const outPath = writeJsonFile(flags.out, empty);
      console.log(`Initialized empty plugin registry at ${outPath}`);
    } else if (cmd === "upsert") {
      if (!flags.meta) throw new Error("upsert requires --meta <pack-meta.json>.");
      if (!flags.url) throw new Error("upsert requires --url <download-url>.");

      const meta = JSON.parse(fs.readFileSync(path.resolve(flags.meta), "utf8"));

      let existing = null;
      if (flags.registry && fs.existsSync(path.resolve(flags.registry))) {
        existing = JSON.parse(fs.readFileSync(path.resolve(flags.registry), "utf8"));
      }

      let signature = flags.signature ?? null;
      if (flags["sig-file"]) {
        signature = fs.readFileSync(path.resolve(flags["sig-file"]), "utf8").trim();
      }

      const next = upsertPluginRelease(
        existing,
        {
          ...meta,
          url: flags.url,
          signature,
          notes: flags.notes ?? "",
          publishedAt: flags["published-at"] ?? new Date().toISOString(),
        },
        {
          allowOverwrite: Boolean(flags.force),
        },
      );

      const targetPath = flags.out || flags.registry;
      if (!targetPath) {
        throw new Error("upsert requires --out <path> or --registry <path>.");
      }
      const written = writeJsonFile(targetPath, next);
      console.log(
        `Updated plugin registry (${next.plugins.length} plugins) at ${written}: ${meta.id}@${meta.version}`,
      );
    } else if (cmd === "validate") {
      if (!flags.registry) throw new Error("validate requires --registry <path>.");
      const reg = JSON.parse(fs.readFileSync(path.resolve(flags.registry), "utf8"));
      validateRegistry(reg, { requireSignature: Boolean(flags["require-signature"]) });
      console.log(
        `Valid plugin registry (${reg.plugins.length} plugins, schemaVersion=${reg.schemaVersion})`,
      );
    } else {
      throw new Error(`Unknown subcommand '${cmd}'.`);
    }
  } catch (err) {
    console.error(`[plugin-registry] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
