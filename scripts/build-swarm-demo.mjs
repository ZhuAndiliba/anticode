import { build } from "vite";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const result = await build({
  root,
  configFile: false,
  logLevel: "warn",
  build: {
    write: false,
    target: "es2022",
    minify: "esbuild",
    lib: { entry: path.join(root, "demos/swarm-3d.ts"), name: "SwarmDemo", formats: ["iife"] },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
const files = (Array.isArray(result) ? result : [result]).flatMap((bundle) => bundle.output);
const script = files.filter((file) => file.type === "chunk").map((file) => file.code).join("\n");
const css = files.filter((file) => file.type === "asset" && file.fileName.endsWith(".css")).map((file) => file.source).join("\n");
const fontLicense = await readFile(path.join(root, "demos/assets/OFL.txt"), "utf8");
const threeLicense = await readFile(path.join(root, "node_modules/three/LICENSE"), "utf8");
const html = `<!doctype html>\n<!-- Noto Sans SC subset font license:\n${fontLicense}\nThree.js license:\n${threeLicense}\n-->\n<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>白日蜂群花园 · Antigravity</title><style>${css}</style></head><body><script>${script.replace(/<\/script/gi, "<\\/script")}</script></body></html>`;
const outputList = [];
let includeWebsite = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--out" && args[i + 1]) {
    outputList.push(path.resolve(root, args[++i]));
  } else if (arg.startsWith("--out=")) {
    const val = arg.slice("--out=".length);
    if (val) outputList.push(path.resolve(root, val));
  } else if (arg === "--website") {
    includeWebsite = true;
  }
}
if (!outputList.length) {
  outputList.push(path.join(root, "dist-demo/swarm-3d.html"));
}
if (includeWebsite) {
  outputList.push(path.join(root, "website/demos/swarm-3d.html"));
}
const uniqueOutputs = [...new Set(outputList)];
const byteLength = Buffer.byteLength(html);
for (const output of uniqueOutputs) {
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, html);
  console.log(`Standalone offline demo: ${output} (${Math.round(byteLength / 1024)} KiB, ${byteLength} bytes)`);
}
