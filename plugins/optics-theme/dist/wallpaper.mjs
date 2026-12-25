// AntiCode Theme & Wallpaper Plugin — Smart Palette-Extracting HD Wallpaper Engine
// Renders persisted custom HD images with adaptive contrast scrim inside `.ag-wallpaper-slot`.
// Zero external dependencies.

import { DEFAULT_WALLPAPER_SWATCHES } from "./presets.mjs";

export const CUSTOM_WALLPAPER_KEY = "customWallpaper";
export const MAX_RAW_IMAGE_BYTES = 12 * 1024 * 1024; // 12 MB raw upload guard
export const MAX_STORED_DATAURL_BYTES = 3.5 * 1024 * 1024; // within 5 MB kv.json limit
export const MAX_IMAGE_EDGE_PX = 2560;

export const WALLPAPER_STYLE_ID = "ag-optics-wallpaper-styles";

export function hslToHex(hDeg, sPct, lPct) {
  const hNorm = ((hDeg % 360) + 360) % 360;
  const s = Math.max(0, Math.min(1, sPct / 100));
  const l = Math.max(0, Math.min(1, lPct / 100));
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hNorm / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hNorm < 60) {
    r = c;
    g = x;
  } else if (hNorm < 120) {
    r = x;
    g = c;
  } else if (hNorm < 180) {
    g = c;
    b = x;
  } else if (hNorm < 240) {
    g = x;
    b = c;
  } else if (hNorm < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  const toHex = (v) => Math.round((v + m) * 255).toString(16).padStart(2, "0").toUpperCase();
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function hueNameFor(deg) {
  const d = ((deg % 360) + 360) % 360;
  if (d < 22 || d >= 340) return "暮色绯樱";
  if (d < 55) return "散景流金";
  if (d < 90) return "琥珀暖金";
  if (d < 165) return "冷翠青岚";
  if (d < 215) return "月光冰银";
  if (d < 260) return "深海雾蓝";
  return "星云鸢紫";
}

/**
 * Pure 12-hue-bucket palette extractor operating on RGBA byte arrays.
 * Returns 3 distinct, high-contrast dual-mode swatches + average brightness tone ("light" | "dark").
 */
export function extractPaletteFromRgba(data, fallbackList = DEFAULT_WALLPAPER_SWATCHES) {
  const buckets = Array.from({ length: 12 }, (_, idx) => ({ idx, weight: 0, hSum: 0, sSum: 0 }));
  let lumTotal = 0;
  let lumCount = 0;

  for (let i = 0; i + 3 < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha < 64) continue;
    const r = data[i] / 255;
    const g = data[i + 1] / 255;
    const b = data[i + 2] / 255;
    lumTotal += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lumCount += 1;

    if (alpha < 128) continue;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    const d = max - min;
    if (d < 0.05 || l < 0.08 || l > 0.94) continue;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (s < 0.08) continue;

    let hue = 0;
    if (max === r) hue = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) hue = ((b - r) / d + 2) * 60;
    else hue = ((r - g) / d + 4) * 60;

    const bIdx = Math.floor(((hue % 360) + 360) % 360 / 30) % 12;
    const w = (0.35 + s * 0.65) * (1 - Math.min(0.85, Math.abs(l - 0.56) * 1.4));
    buckets[bIdx].weight += w;
    buckets[bIdx].hSum += hue * w;
    buckets[bIdx].sSum += s * 100 * w;
  }

  const tone = lumCount > 0 && lumTotal / lumCount >= 0.52 ? "light" : "dark";
  const ranked = buckets.filter((b) => b.weight > 0.25).sort((a, b) => b.weight - a.weight);
  if (!ranked.length) {
    return { tone, swatches: fallbackList.map((s) => ({ ...s })) };
  }

  const chosen = [];
  for (const cand of ranked) {
    const hue = cand.hSum / cand.weight;
    const farEnough = chosen.every((prev) => {
      const diff = Math.abs(prev.hue - hue);
      return Math.min(diff, 360 - diff) >= 28;
    });
    if (farEnough) {
      chosen.push({ hue, sat: Math.max(44, Math.min(78, cand.sSum / cand.weight)) });
    }
    if (chosen.length >= 3) break;
  }

  while (chosen.length < 3) {
    const base = chosen[0] || { hue: 205, sat: 48 };
    chosen.push({
      hue: (base.hue + (chosen.length === 1 ? 145 : 230)) % 360,
      sat: Math.max(42, base.sat * 0.9),
    });
  }

  const swatches = chosen.map((item, idx) => {
    const partner = chosen[(idx + 1) % chosen.length];
    return {
      label: hueNameFor(item.hue),
      primary: hslToHex(item.hue, item.sat, 72),
      lightPrimary: hslToHex(item.hue, Math.min(82, item.sat + 8), 36),
      aura2: hslToHex(partner.hue, partner.sat, 70),
      lightAura2: hslToHex(partner.hue, Math.min(80, partner.sat + 6), 40),
    };
  });

  return { tone, swatches };
}

export function ensureWallpaperStyles(doc) {
  if (!doc || !doc.head) return null;
  let styleEl = doc.getElementById?.(WALLPAPER_STYLE_ID);
  if (styleEl) return styleEl;

  styleEl = doc.createElement("style");
  styleEl.id = WALLPAPER_STYLE_ID;
  styleEl.textContent = `
.optics-wp-root {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
}

.optics-wp-backdrop {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center 50%;
  transform: scale(1.12);
  filter: blur(34px) saturate(1.16);
  opacity: 0.86;
  display: block;
}

.optics-wp-img {
  position: relative;
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  transition: filter var(--dur-base, 180ms) ease, object-position var(--dur-fast, 120ms) ease;
}

.optics-wp-scrim {
  position: absolute;
  inset: 0;
  pointer-events: none;
  transition: background var(--dur-base, 180ms) ease;
}

.optics-wp-root[data-optics-motion="reduced"] * {
  animation: none !important;
  transition: none !important;
}
`;
  doc.head.appendChild(styleEl);
  return styleEl;
}

/**
 * Validate, optionally resize, and extract a 3-swatch adaptive color palette
 * from a picked image File or pre-encoded DataURL payload.
 */
export async function prepareCustomWallpaperPayload(input) {
  if (!input) {
    throw new Error("未选择壁纸图片");
  }

  // Direct DataURL payload support (tests or programmatic callers)
  if (typeof input === "string") {
    return validateDataUrlPayload(input, "custom-wallpaper");
  }

  if (typeof input === "object" && typeof input.dataUrl === "string") {
    return validateDataUrlPayload(input.dataUrl, input.name || "custom-wallpaper", {
      tone: input.tone,
      portrait: input.portrait,
      swatches: input.swatches,
    });
  }

  // Browser File / Blob flow
  const file = input;
  const mime = typeof file.type === "string" ? file.type : "";
  if (mime && !mime.startsWith("image/")) {
    throw new Error("请选择图片文件（PNG / JPEG / WebP / GIF / SVG）");
  }
  if (typeof file.size === "number" && file.size > MAX_RAW_IMAGE_BYTES) {
    throw new Error("图片过大（超过 12 MB 上限），请选择更小的图片");
  }

  const name = typeof file.name === "string" && file.name ? file.name : "custom-wallpaper";
  const rawDataUrl = await readBlobAsDataUrl(file);

  if (
    mime === "image/svg+xml" ||
    typeof document === "undefined" ||
    typeof Image === "undefined"
  ) {
    return validateDataUrlPayload(rawDataUrl, name);
  }

  try {
    const analyzed = await processAndExtractWallpaper(rawDataUrl, MAX_IMAGE_EDGE_PX);
    return validateDataUrlPayload(analyzed.dataUrl, name, {
      tone: analyzed.tone,
      portrait: analyzed.portrait,
      swatches: analyzed.swatches,
    });
  } catch {
    return validateDataUrlPayload(rawDataUrl, name);
  }
}

export function validateDataUrlPayload(dataUrl, name = "custom-wallpaper", meta = {}) {
  if (
    typeof dataUrl !== "string" ||
    !/^data:image\/[a-zA-Z0-9.+-]+;base64,|data:image\/svg\+xml/i.test(dataUrl)
  ) {
    throw new Error("无效的图片 DataURL 格式");
  }
  const byteLength = dataUrl.length;
  if (byteLength > MAX_STORED_DATAURL_BYTES) {
    throw new Error("处理后的图片体积仍超过 3.5 MB 上限，请换一张分辨率更低的图片");
  }
  const cleanName = String(name || "custom-wallpaper").slice(0, 64);
  const swatches =
    Array.isArray(meta.swatches) && meta.swatches.length > 0
      ? meta.swatches.slice(0, 3)
      : DEFAULT_WALLPAPER_SWATCHES.map((s) => ({ ...s }));
  const tone = meta.tone === "light" || meta.tone === "dark" ? meta.tone : "";
  const portrait = typeof meta.portrait === "boolean" ? meta.portrait : null;
  return {
    dataUrl,
    name: cleanName,
    byteLength,
    tone,
    portrait,
    swatches,
    updatedAt: Date.now(),
  };
}

function readBlobAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    if (typeof FileReader === "undefined") {
      reject(new Error("当前环境不支持 FileReader"));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取图片文件失败"));
    reader.readAsDataURL(blob);
  });
}

function processAndExtractWallpaper(dataUrl, maxEdge) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const w = Math.max(1, img.naturalWidth || img.width || 1);
      const h = Math.max(1, img.naturalHeight || img.height || 1);
      const portrait = h > w * 1.05;

      // Sample 48x48 offscreen canvas for brightness & 12-hue palette extraction
      let tone = "";
      let swatches = DEFAULT_WALLPAPER_SWATCHES.map((s) => ({ ...s }));
      try {
        const sampleCanvas = document.createElement("canvas");
        sampleCanvas.width = 48;
        sampleCanvas.height = 48;
        const sCtx = sampleCanvas.getContext("2d");
        if (sCtx) {
          sCtx.drawImage(img, 0, 0, 48, 48);
          const sampleBytes = sCtx.getImageData(0, 0, 48, 48).data;
          const extracted = extractPaletteFromRgba(sampleBytes, DEFAULT_WALLPAPER_SWATCHES);
          tone = extracted.tone;
          swatches = extracted.swatches;
        }
      } catch {
        // Fallback to default swatches if canvas sampling is unavailable.
      }

      const encodeAt = (edge, quality) => {
        const scale = Math.min(1, edge / Math.max(w, h));
        const targetW = Math.max(1, Math.round(w * scale));
        const targetH = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement("canvas");
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx2d = canvas.getContext("2d");
        if (!ctx2d) return dataUrl;
        ctx2d.drawImage(img, 0, 0, targetW, targetH);
        let out = canvas.toDataURL("image/webp", quality);
        if (!out.startsWith("data:image/webp")) {
          out = canvas.toDataURL("image/jpeg", quality);
        }
        return out;
      };

      let finalUrl = dataUrl;
      if (Math.max(w, h) > maxEdge || dataUrl.length > 1.2 * 1024 * 1024) {
        finalUrl = encodeAt(maxEdge, 0.86);
        if (finalUrl.length > 1_650_000) finalUrl = encodeAt(1920, 0.78);
        if (finalUrl.length > 2_400_000) finalUrl = encodeAt(1600, 0.70);
      }

      resolve({ dataUrl: finalUrl, tone, portrait, swatches });
    };
    img.onerror = () => reject(new Error("解码图片失败"));
    img.src = dataUrl;
  });
}

export function resolveEffectiveFit(fitSetting, customWallpaper) {
  if (fitSetting === "contain" || fitSetting === "cover") return fitSetting;
  return customWallpaper?.portrait === true ? "contain" : "cover";
}

/**
 * Compute adaptive light/dark scrim overlay controlled inversely by `wallpaperOpacity`.
 * Higher wallpaperOpacity yields a lighter scrim; cross-tone photos (e.g. bright photo in dark mode)
 * get a gentle contrast floor so foreground text stays legible.
 */
export function computeWallpaperScrim(wallpaperOpacity, resolvedTheme = "dark", imageTone = "") {
  const mode = resolvedTheme === "light" ? "light" : "dark";
  const isDark = mode !== "light";
  const raw = Number(wallpaperOpacity);
  const clampedPct = Number.isFinite(raw) ? Math.max(15, Math.min(100, raw)) : 78;
  const wpShow = clampedPct / 100;
  const isCrossTone =
    (isDark && imageTone === "light") || (!isDark && imageTone === "dark");
  const crossBoost = isCrossTone ? (1 - wpShow * 0.5) * 0.14 : 0;
  const scrimAlpha = Math.min(0.86, Math.max(0, (1 - wpShow) * 0.84 + crossBoost)).toFixed(2);
  const edgeAlpha = Math.min(0.92, Math.max(0.04, (1 - wpShow) * 0.96 + 0.04 + crossBoost)).toFixed(2);
  const baseCanvas = isDark ? "#080C12" : "#EAE6DF";
  const background = isDark
    ? `radial-gradient(84% 68% at 50% 50%, rgba(8, 12, 18, ${scrimAlpha}) 0%, rgba(6, 9, 14, ${edgeAlpha}) 100%)`
    : `radial-gradient(84% 68% at 50% 50%, rgba(248, 246, 242, ${scrimAlpha}) 0%, rgba(240, 238, 232, ${edgeAlpha}) 100%)`;
  return {
    mode,
    baseCanvas,
    scrimAlpha,
    edgeAlpha,
    background,
  };
}

/**
 * Render or update the custom wallpaper DOM inside `container`.
 */
export function renderWallpaper(container, { settings, resolvedTheme, motionLevel, customWallpaper }) {
  const doc = container.ownerDocument || globalThis.document;
  if (!doc) return;

  ensureWallpaperStyles(doc);
  container.textContent = "";

  if (settings.wallpaper !== "custom") {
    return;
  }

  const dataUrl = customWallpaper?.dataUrl;
  if (!dataUrl) {
    return;
  }

  const blurPx = Math.max(0, Math.min(32, Math.round(Number(settings.wallpaperBlur) || 0)));
  const posY = Math.max(0, Math.min(100, Math.round(Number(settings.wallpaperPosY ?? 50))));
  const mode = resolvedTheme === "light" ? "light" : "dark";
  const motion = motionLevel === "reduced" ? "reduced" : "full";
  const effectiveFit = resolveEffectiveFit(settings.wallpaperFit, customWallpaper);
  const scrimInfo = computeWallpaperScrim(
    settings.wallpaperOpacity,
    mode,
    customWallpaper?.tone || "",
  );

  const root = doc.createElement("div");
  root.className = "optics-wp-root";
  root.setAttribute("data-optics-wallpaper", "custom");
  root.setAttribute("data-optics-theme", mode);
  root.setAttribute("data-optics-motion", motion);
  root.setAttribute("data-optics-fit", effectiveFit);
  root.style.background = scrimInfo.baseCanvas;

  // In `contain` mode, paint a rich blurred echo backdrop underneath so viewport margins never show black bars.
  if (effectiveFit === "contain") {
    const backdrop = doc.createElement("img");
    backdrop.className = "optics-wp-backdrop";
    backdrop.setAttribute("alt", "");
    backdrop.setAttribute("aria-hidden", "true");
    backdrop.src = dataUrl;
    backdrop.style.filter = `blur(${Math.max(34, blurPx + 30)}px) saturate(1.16)`;
    root.appendChild(backdrop);
  }

  const img = doc.createElement("img");
  img.className = "optics-wp-img";
  img.setAttribute("alt", "");
  img.setAttribute("aria-hidden", "true");
  img.src = dataUrl;
  img.style.objectFit = effectiveFit;
  img.style.objectPosition = effectiveFit === "cover" ? `center ${posY}%` : "center center";
  img.style.filter = blurPx > 0 ? `blur(${blurPx}px) saturate(1.06)` : "saturate(1.04)";
  img.style.transform =
    effectiveFit === "contain"
      ? "none"
      : `scale(${(1.01 + blurPx * 0.004).toFixed(3)})`;
  root.appendChild(img);

  const scrim = doc.createElement("div");
  scrim.className = "optics-wp-scrim";
  scrim.setAttribute("aria-hidden", "true");
  scrim.setAttribute("data-optics-scrim", mode);
  scrim.setAttribute("data-scrim-alpha", scrimInfo.scrimAlpha);
  scrim.style.background = scrimInfo.background;
  root.appendChild(scrim);

  container.appendChild(root);
}
