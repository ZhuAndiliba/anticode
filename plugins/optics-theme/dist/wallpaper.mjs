// Optics Wallpaper Engine
// Renders built-in crisp SVG/CSS ambient wallpapers or persisted custom image DataURLs
// inside the host's `.ag-wallpaper-slot`. Zero external dependencies.

export const CUSTOM_WALLPAPER_KEY = "customWallpaper";
export const MAX_RAW_IMAGE_BYTES = 12 * 1024 * 1024; // 12 MB raw upload guard
export const MAX_STORED_DATAURL_BYTES = 3.5 * 1024 * 1024; // well within 5 MB kv.json limit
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
      dark: "radial-gradient(circle at 20% 25%, #38bdf8 0%, transparent 55%), radial-gradient(circle at 80% 70%, #818cf8 0%, transparent 58%), #090f1d",
      light: "radial-gradient(circle at 20% 25%, #7dd3fc 0%, transparent 55%), radial-gradient(circle at 80% 70%, #c4b5fd 0%, transparent 58%), #eff6ff",
    },
  },
  {
    id: "orbital-rings",
    name: "星轨几何",
    subtitle: "精密同心矢量星轨与微光节点",
    preview: {
      dark: "radial-gradient(circle at 68% 36%, rgba(107, 131, 255, 0.34) 0%, transparent 52%), #0c1220",
      light: "radial-gradient(circle at 68% 36%, rgba(69, 96, 245, 0.22) 0%, transparent 52%), #f2f5fc",
    },
  },
  {
    id: "topographic-grid",
    name: "等高地形",
    subtitle: "建筑感等高线与精密坐标网格",
    preview: {
      dark: "linear-gradient(145deg, #0b1420 0%, #102435 100%)",
      light: "linear-gradient(145deg, #f3f7fa 0%, #e4eef5 100%)",
    },
  },
  {
    id: "warm-grain",
    name: "暖纸肌理",
    subtitle: "手工棉纸光晕与细腻胶片颗粒",
    preview: {
      dark: "radial-gradient(circle at 75% 22%, rgba(226, 154, 75, 0.34) 0%, transparent 56%), #18130f",
      light: "radial-gradient(circle at 75% 22%, rgba(217, 138, 59, 0.24) 0%, transparent 56%), #f8f2e8",
    },
  },
]);

function svgToDataUri(svg) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.trim())}`;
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
  const line = isDark ? "rgba(103,232,249,0.16)" : "rgba(2,132,199,0.15)";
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
  const glowA = isDark ? "rgba(226,154,75,0.20)" : "rgba(217,138,59,0.18)";
  const glowB = isDark ? "rgba(180,98,54,0.14)" : "rgba(184,100,26,0.10)";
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
    radial-gradient(52% 46% at 18% 22%, rgba(56, 189, 248, 0.42) 0%, transparent 65%),
    radial-gradient(50% 48% at 82% 24%, rgba(139, 92, 246, 0.38) 0%, transparent 66%),
    radial-gradient(56% 50% at 54% 84%, rgba(16, 185, 129, 0.24) 0%, transparent 68%);
  animation: optics-aurora-drift 22s ease-in-out infinite;
  will-change: transform;
}

.optics-wp-layer--aurora-light {
  background:
    radial-gradient(52% 46% at 18% 22%, rgba(56, 189, 248, 0.32) 0%, transparent 65%),
    radial-gradient(50% 48% at 82% 24%, rgba(139, 92, 246, 0.26) 0%, transparent 66%),
    radial-gradient(56% 50% at 54% 84%, rgba(16, 185, 129, 0.18) 0%, transparent 68%);
  animation: optics-aurora-drift 22s ease-in-out infinite;
  will-change: transform;
}

.optics-wp-img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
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
 * Validate and optionally resize a picked image File (or pre-encoded DataURL payload)
 * so it fits comfortably inside Rust's 5 MB storage.plugin limit.
 */
export async function prepareCustomWallpaperPayload(input) {
  if (!input) {
    throw new Error("未选择壁纸图片");
  }

  // Direct DataURL payload support (used by tests or programmatic callers)
  if (typeof input === "string") {
    return validateDataUrlPayload(input, "custom-wallpaper");
  }

  if (typeof input === "object" && typeof input.dataUrl === "string") {
    return validateDataUrlPayload(input.dataUrl, input.name || "custom-wallpaper");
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

  // SVG or environments without canvas/Image: validate directly
  if (
    mime === "image/svg+xml" ||
    typeof document === "undefined" ||
    typeof Image === "undefined"
  ) {
    return validateDataUrlPayload(rawDataUrl, name);
  }

  try {
    const resized = await downscaleImageDataUrl(rawDataUrl, MAX_IMAGE_EDGE_PX);
    return validateDataUrlPayload(resized, name);
  } catch {
    return validateDataUrlPayload(rawDataUrl, name);
  }
}

export function validateDataUrlPayload(dataUrl, name = "custom-wallpaper") {
  if (typeof dataUrl !== "string" || !/^data:image\/[a-zA-Z0-9.+-]+;base64,|data:image\/svg\+xml/i.test(dataUrl)) {
    throw new Error("无效的图片 DataURL 格式");
  }
  const byteLength = dataUrl.length;
  if (byteLength > MAX_STORED_DATAURL_BYTES) {
    throw new Error("处理后的图片体积仍超过 3.5 MB 上限，请换一张分辨率更低的图片");
  }
  return {
    dataUrl,
    name,
    byteLength,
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

function downscaleImageDataUrl(dataUrl, maxEdge) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const { naturalWidth: w, naturalHeight: h } = img;
      if (!w || !h) {
        resolve(dataUrl);
        return;
      }
      const scale = Math.min(1, maxEdge / Math.max(w, h));
      const targetW = Math.max(1, Math.round(w * scale));
      const targetH = Math.max(1, Math.round(h * scale));

      // Keep original if already small enough and within byte budget
      if (scale === 1 && dataUrl.length <= 1.2 * 1024 * 1024) {
        resolve(dataUrl);
        return;
      }

      const canvas = document.createElement("canvas");
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) {
        resolve(dataUrl);
        return;
      }
      ctx2d.drawImage(img, 0, 0, targetW, targetH);

      let out = canvas.toDataURL("image/webp", 0.86);
      if (!out.startsWith("data:image/webp")) {
        out = canvas.toDataURL("image/jpeg", 0.86);
      }
      resolve(out);
    };
    img.onerror = () => reject(new Error("解码图片失败"));
    img.src = dataUrl;
  });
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
    const img = doc.createElement("img");
    img.className = "optics-wp-img";
    img.setAttribute("alt", "");
    img.setAttribute("aria-hidden", "true");
    img.src = dataUrl;
    root.appendChild(img);
    container.appendChild(root);
    return;
  }

  const layer = doc.createElement("div");
  layer.className = "optics-wp-layer";

  if (wp === "aurora-mesh") {
    layer.className =
      mode === "light"
        ? "optics-wp-layer optics-wp-layer--aurora-light"
        : "optics-wp-layer optics-wp-layer--aurora-dark";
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
