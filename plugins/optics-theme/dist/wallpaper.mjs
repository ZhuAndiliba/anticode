// AntiCode Theme & Wallpaper Plugin — Smart Palette-Extracting Wallpaper Engine
// Renders built-in vector ambient wallpapers or persisted HD custom images inside `.ag-wallpaper-slot`.
// Zero external dependencies.

import { DEFAULT_WALLPAPER_SWATCHES } from "./presets.mjs";

export const CUSTOM_WALLPAPER_KEY = "customWallpaper";
export const MAX_RAW_IMAGE_BYTES = 12 * 1024 * 1024; // 12 MB raw upload guard
export const MAX_STORED_DATAURL_BYTES = 3.5 * 1024 * 1024; // within 5 MB kv.json limit
export const MAX_IMAGE_EDGE_PX = 2560;

export const WALLPAPER_STYLE_ID = "ag-optics-wallpaper-styles";

export const BUILTIN_WALLPAPERS = Object.freeze([
  {
    id: "none",
    name: "无壁纸",
    subtitle: "纯净纯色画布",
    preview: {
      dark: "linear-gradient(135deg, #121722 0%, #192030 100%)",
      light: "linear-gradient(135deg, #f5f7fb 0%, #eaedf5 100%)",
    },
  },
  {
    id: "aurora-mesh",
    name: "极光流雾",
    subtitle: "柔和流动的青紫极光渐变",
    preview: {
      dark: "radial-gradient(circle at 20% 25%, #2dd4bf 0%, transparent 55%), radial-gradient(circle at 80% 70%, #818cf8 0%, transparent 58%), #080d14",
      light: "radial-gradient(circle at 20% 25%, #5eead4 0%, transparent 55%), radial-gradient(circle at 80% 70%, #c4b5fd 0%, transparent 58%), #f2faf8",
    },
  },
  {
    id: "orbital-rings",
    name: "星轨几何",
    subtitle: "精密同心矢量星轨与微光节点",
    preview: {
      dark: "radial-gradient(circle at 68% 36%, rgba(126, 156, 216, 0.34) 0%, transparent 52%), #16161d",
      light: "radial-gradient(circle at 68% 36%, rgba(45, 79, 103, 0.22) 0%, transparent 52%), #f4efe1",
    },
  },
  {
    id: "topographic-grid",
    name: "等高地形",
    subtitle: "建筑感等高线与精密坐标网格",
    preview: {
      dark: "linear-gradient(145deg, #1e2326 0%, #2e383c 100%)",
      light: "linear-gradient(145deg, #f5f1e6 0%, #e6dfcd 100%)",
    },
  },
  {
    id: "warm-grain",
    name: "暖纸肌理",
    subtitle: "手工棉纸光晕与细腻胶片颗粒",
    preview: {
      dark: "radial-gradient(circle at 75% 22%, rgba(238, 182, 120, 0.34) 0%, transparent 56%), #101010",
      light: "radial-gradient(circle at 75% 22%, rgba(161, 98, 7, 0.22) 0%, transparent 56%), #faf8f5",
    },
  },
]);

function svgToDataUri(svg) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.trim())}`;
}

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

export function buildOrbitalSvgUri(mode) {
  const isDark = mode !== "light";
  const strokeMain = isDark ? "rgba(148,185,255,0.22)" : "rgba(59,91,219,0.18)";
  const strokeFine = isDark ? "rgba(148,185,255,0.10)" : "rgba(59,91,219,0.09)";
  const dotColor = isDark ? "#7be1ff" : "#3b82f6";
  const dotSecondary = isDark ? "#a78bfa" : "#6366f1";
  return svgToDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice">
  <defs>
    <radialGradient id="og" cx="72%" cy="32%" r="60%">
      <stop offset="0%" stop-color="${isDark ? "rgba(86,214,255,0.18)" : "rgba(59,130,246,0.14)"}" />
      <stop offset="55%" stop-color="${isDark ? "rgba(129,140,248,0.09)" : "rgba(124,58,237,0.07)"}" />
      <stop offset="100%" stop-color="rgba(0,0,0,0)" />
    </radialGradient>
  </defs>
  <rect width="1440" height="900" fill="url(#og)" />
  <g fill="none" transform="translate(1020 300)">
    <circle r="140" stroke="${strokeMain}" stroke-width="1" />
    <circle r="245" stroke="${strokeFine}" stroke-width="1" stroke-dasharray="5 9" />
    <circle r="360" stroke="${strokeMain}" stroke-width="1" />
    <circle r="490" stroke="${strokeFine}" stroke-width="1" stroke-dasharray="2 10" />
    <circle r="630" stroke="${strokeFine}" stroke-width="1" />
    <line x1="-680" y1="0" x2="680" y2="0" stroke="${strokeFine}" stroke-width="0.8" />
    <line x1="0" y1="-520" x2="0" y2="520" stroke="${strokeFine}" stroke-width="0.8" />
    <circle cx="-140" cy="0" r="3.5" fill="${dotColor}" opacity="0.85" />
    <circle cx="173" cy="173" r="4.2" fill="${dotSecondary}" opacity="0.8" />
    <circle cx="-298" cy="202" r="3" fill="${dotColor}" opacity="0.7" />
    <circle cx="240" cy="-268" r="2.8" fill="${dotSecondary}" opacity="0.7" />
  </g>
</svg>`);
}

export function buildTopographicSvgUri(mode) {
  const isDark = mode !== "light";
  const line = isDark ? "rgba(167,192,128,0.18)" : "rgba(90,130,51,0.16)";
  const grid = isDark ? "rgba(148,163,184,0.06)" : "rgba(15,23,42,0.05)";
  return svgToDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice">
  <defs>
    <pattern id="tg" width="48" height="48" patternUnits="userSpaceOnUse">
      <path d="M 48 0 L 0 0 0 48" fill="none" stroke="${grid}" stroke-width="1" />
    </pattern>
  </defs>
  <rect width="1440" height="900" fill="url(#tg)" />
  <g fill="none" stroke="${line}" stroke-width="1.25">
    <path d="M-80 700 C 160 590, 340 780, 620 640 C 890 505, 1100 660, 1520 520" />
    <path d="M-80 620 C 190 500, 370 700, 650 560 C 920 425, 1120 570, 1520 430" />
    <path d="M-80 540 C 210 420, 410 610, 680 480 C 960 350, 1140 480, 1520 340" />
    <path d="M-80 455 C 240 335, 440 515, 720 390 C 990 270, 1180 390, 1520 250" />
    <path d="M-80 365 C 260 255, 470 425, 760 305 C 1020 195, 1220 295, 1520 165" />
    <path d="M-80 270 C 280 175, 510 330, 810 215 C 1070 115, 1260 205, 1520 80" />
  </g>
</svg>`);
}

export function buildWarmGrainSvgUri(mode) {
  const isDark = mode !== "light";
  const glowA = isDark ? "rgba(238,182,120,0.20)" : "rgba(161,98,7,0.16)";
  const glowB = isDark ? "rgba(180,98,54,0.14)" : "rgba(217,119,6,0.10)";
  const grainOpacity = isDark ? "0.09" : "0.06";
  return svgToDataUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice">
  <defs>
    <radialGradient id="wa" cx="80%" cy="18%" r="58%">
      <stop offset="0%" stop-color="${glowA}" />
      <stop offset="100%" stop-color="rgba(0,0,0,0)" />
    </radialGradient>
    <radialGradient id="wb" cx="16%" cy="84%" r="55%">
      <stop offset="0%" stop-color="${glowB}" />
      <stop offset="100%" stop-color="rgba(0,0,0,0)" />
    </radialGradient>
    <filter id="wn">
      <feTurbulence type="fractalNoise" baseFrequency="0.78" numOctaves="3" stitchTiles="stitch" />
      <feColorMatrix type="saturate" values="0" />
    </filter>
  </defs>
  <rect width="1440" height="900" fill="url(#wa)" />
  <rect width="1440" height="900" fill="url(#wb)" />
  <rect width="1440" height="900" filter="url(#wn)" opacity="${grainOpacity}" />
</svg>`);
}

export function ensureWallpaperStyles(doc) {
  if (!doc || !doc.head) return null;
  let styleEl = doc.getElementById?.(WALLPAPER_STYLE_ID);
  if (styleEl) return styleEl;

  styleEl = doc.createElement("style");
  styleEl.id = WALLPAPER_STYLE_ID;
  styleEl.textContent = `
@keyframes optics-aurora-drift {
  0% {
    transform: translate3d(-2%, -1%, 0) scale(1);
  }
  50% {
    transform: translate3d(2.5%, 2%, 0) scale(1.06);
  }
  100% {
    transform: translate3d(-2%, -1%, 0) scale(1);
  }
}

.optics-wp-root {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
  transition: opacity 220ms ease;
}

.optics-wp-layer {
  position: absolute;
  inset: -4%;
  background-size: cover;
  background-position: center;
  background-repeat: no-repeat;
}

.optics-wp-layer--aurora-dark {
  background:
    radial-gradient(52% 46% at 18% 22%, rgba(45, 212, 191, 0.38) 0%, transparent 65%),
    radial-gradient(50% 48% at 82% 24%, rgba(129, 140, 248, 0.36) 0%, transparent 66%),
    radial-gradient(56% 50% at 54% 84%, rgba(16, 185, 129, 0.22) 0%, transparent 68%);
  animation: optics-aurora-drift 22s ease-in-out infinite;
  will-change: transform;
}

.optics-wp-layer--aurora-light {
  background:
    radial-gradient(52% 46% at 18% 22%, rgba(45, 212, 191, 0.28) 0%, transparent 65%),
    radial-gradient(50% 48% at 82% 24%, rgba(129, 140, 248, 0.24) 0%, transparent 66%),
    radial-gradient(56% 50% at 54% 84%, rgba(16, 185, 129, 0.16) 0%, transparent 68%);
  animation: optics-aurora-drift 22s ease-in-out infinite;
  will-change: transform;
}

.optics-wp-backdrop {
  position: absolute;
  inset: -10%;
  width: 120%;
  height: 120%;
  object-fit: cover;
  filter: blur(28px) saturate(1.18);
  opacity: 0.48;
  display: block;
}

.optics-wp-img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  transition: filter 160ms ease, object-position 120ms ease;
}

.optics-wp-root[data-optics-motion="reduced"] *,
.optics-wp-root[data-optics-motion="reduced"] .optics-wp-layer {
  animation: none !important;
  animation-play-state: paused !important;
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
 * Render or update the wallpaper DOM inside `container`.
 */
export function renderWallpaper(container, { settings, resolvedTheme, motionLevel, customWallpaper }) {
  const doc = container.ownerDocument || globalThis.document;
  if (!doc) return;

  ensureWallpaperStyles(doc);
  container.textContent = "";

  const wp = settings.wallpaper;
  if (!wp || wp === "none") {
    return;
  }

  const opacity = Math.max(0, Math.min(1, (Number(settings.wallpaperOpacity) || 0) / 100));
  const blurPx = Math.max(0, Math.min(32, Math.round(Number(settings.wallpaperBlur) || 0)));
  const posY = Math.max(0, Math.min(100, Math.round(Number(settings.wallpaperPosY ?? 50))));
  const mode = resolvedTheme === "light" ? "light" : "dark";
  const motion = motionLevel === "reduced" ? "reduced" : "full";

  const root = doc.createElement("div");
  root.className = "optics-wp-root";
  root.setAttribute("data-optics-wallpaper", wp);
  root.setAttribute("data-optics-theme", mode);
  root.setAttribute("data-optics-motion", motion);
  root.style.opacity = String(opacity);

  if (wp === "custom") {
    const dataUrl = customWallpaper?.dataUrl;
    if (!dataUrl) {
      return;
    }
    const effectiveFit = resolveEffectiveFit(settings.wallpaperFit, customWallpaper);
    root.setAttribute("data-optics-fit", effectiveFit);

    // When showing full image (`contain`), paint a soft blurred backdrop underneath to fill margins.
    if (effectiveFit === "contain") {
      const backdrop = doc.createElement("img");
      backdrop.className = "optics-wp-backdrop";
      backdrop.setAttribute("alt", "");
      backdrop.setAttribute("aria-hidden", "true");
      backdrop.src = dataUrl;
      root.appendChild(backdrop);
    }

    const img = doc.createElement("img");
    img.className = "optics-wp-img";
    img.setAttribute("alt", "");
    img.setAttribute("aria-hidden", "true");
    img.src = dataUrl;
    img.style.objectFit = effectiveFit;
    img.style.objectPosition = effectiveFit === "cover" ? `center ${posY}%` : "center center";
    if (blurPx > 0) {
      img.style.filter = `blur(${blurPx}px)`;
      if (effectiveFit === "cover") {
        img.style.transform = `scale(${(1 + blurPx * 0.004).toFixed(3)})`;
      }
    }
    root.appendChild(img);
    container.appendChild(root);
    return;
  }

  const layer = doc.createElement("div");
  layer.className = "optics-wp-layer";
  if (blurPx > 0) {
    layer.style.filter = `blur(${blurPx}px)`;
  }

  if (wp === "aurora-mesh") {
    layer.className = `optics-wp-layer optics-wp-layer--aurora-${mode}`;
  } else if (wp === "orbital-rings") {
    layer.style.backgroundImage = `url("${buildOrbitalSvgUri(mode)}")`;
  } else if (wp === "topographic-grid") {
    layer.style.backgroundImage = `url("${buildTopographicSvgUri(mode)}")`;
  } else if (wp === "warm-grain") {
    layer.style.backgroundImage = `url("${buildWarmGrainSvgUri(mode)}")`;
  } else {
    return;
  }

  root.appendChild(layer);
  container.appendChild(root);
}
