#!/usr/bin/env node
// Pure zero-dependency packager for Optics Theme plugin -> optics-theme.agplugin (standard ZIP).
// Packages plugin.json and dist/** with POSIX paths and deflate compression.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, "..");

// Standard IEEE 802.3 CRC-32 table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function collectFiles(dir, baseDir) {
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(abs, baseDir));
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, abs).split(path.sep).join("/");
      results.push({ abs, rel });
    }
  }
  return results;
}

function buildZipBuffer(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { rel, data, mtime } of files) {
    const nameBuf = Buffer.from(rel, "utf8");
    const crc = crc32(data);
    const compressed = zlib.deflateRawSync(data);
    const useDeflate = compressed.length < data.length;
    const payload = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;
    const { dosTime, dosDate } = dosDateTime(mtime);

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed: 2.0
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
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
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
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export function packPlugin(pluginRoot = DEFAULT_PLUGIN_ROOT, outPath = null) {
  const manifestPath = path.join(pluginRoot, "plugin.json");
  const distDir = path.join(pluginRoot, "dist");

  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing plugin.json at ${manifestPath}`);
  }
  if (!fs.existsSync(distDir)) {
    throw new Error(`Missing dist/ directory at ${distDir}`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.apiVersion !== 4) {
    throw new Error(`Expected apiVersion 4, got ${manifest.apiVersion}`);
  }
  if (!manifest.id || !manifest.entry?.frontend) {
    throw new Error("Invalid plugin.json: missing id or entry.frontend");
  }
  const entryAbs = path.join(pluginRoot, manifest.entry.frontend);
  if (!fs.existsSync(entryAbs)) {
    throw new Error(`Entry file not found: ${entryAbs}`);
  }

  const fileList = [
    { abs: manifestPath, rel: "plugin.json" },
    ...collectFiles(distDir, pluginRoot),
  ];

  const entries = fileList.map(({ abs, rel }) => {
    const stat = fs.statSync(abs);
    return {
      rel,
      data: fs.readFileSync(abs),
      mtime: stat.mtime,
    };
  });

  const zipBuf = buildZipBuffer(entries);
  const target =
    outPath || path.join(pluginRoot, `${path.basename(pluginRoot)}.agplugin`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, zipBuf);

  return {
    outputPath: target,
    entryNames: entries.map((e) => e.rel),
    sizeBytes: zipBuf.length,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outIdx = process.argv.indexOf("--out");
  const outArg = outIdx >= 0 ? process.argv[outIdx + 1] : null;
  const result = packPlugin(DEFAULT_PLUGIN_ROOT, outArg ? path.resolve(outArg) : null);
  console.log(
    `Packed ${result.outputPath} (${result.sizeBytes} bytes, ${result.entryNames.length} files): ${result.entryNames.join(", ")}`,
  );
}
