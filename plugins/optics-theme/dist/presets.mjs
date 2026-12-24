// AntiCode Theme & Wallpaper Plugin — Curated Presets & Token Builder
// Strictly maps to host CSS variables defined in src/styles/tokens.css & ALLOWED_THEME_TOKENS.

export const DEFAULT_SETTINGS = Object.freeze({
  preset: "default",
  wallpaper: "none",
  wallpaperOpacity: 78,
  wallpaperBlur: 0,
  wallpaperFit: "auto",
  wallpaperPosY: 50,
  wallpaperSwatch: 0,
  accentTone: "follow",
  cornerStyle: "balanced",
  userBubbleTint: false,
  userBubblePreset: "accent",
  userBubbleColor: "#2F75C3",
  backdropBlur: 0,
  surfaceOpacity: 100,
  codeLigatures: true,
  motionLevel: "full",
});

export const VALID_PRESETS = Object.freeze([
  "default",
  "aurora",
  "vesper",
  "kanagawa",
  "everforest",
  "custom",
]);

export const LEGACY_PRESET_MAP = Object.freeze({
  native: "default",
  "aurora-glass": "aurora",
  "warm-atelier": "vesper",
  "midnight-ocean": "kanagawa",
  "cyber-minimal": "everforest",
});

export const VALID_WALLPAPERS = Object.freeze([
  "none",
  "aurora-mesh",
  "orbital-rings",
  "topographic-grid",
  "warm-grain",
  "custom",
]);

export const VALID_WALLPAPER_FITS = Object.freeze(["auto", "contain", "cover"]);

export const VALID_ACCENT_TONES = Object.freeze([
  "follow",
  "cobalt",
  "iris",
  "amber",
  "emerald",
  "mono",
]);

export const VALID_CORNER_STYLES = Object.freeze(["sharp", "balanced", "soft"]);

export const VALID_BUBBLE_PRESETS = Object.freeze([
  "accent",
  "slate",
  "ocean",
  "sage",
  "sand",
  "plum",
  "custom",
]);

export const DEFAULT_WALLPAPER_SWATCHES = Object.freeze([
  Object.freeze({
    label: "月光冰银",
    primary: "#96BCD8",
    lightPrimary: "#1D4ED8",
    aura2: "#E6B580",
    lightAura2: "#D97706",
  }),
  Object.freeze({
    label: "散景流金",
    primary: "#E8B77D",
    lightPrimary: "#B45309",
    aura2: "#8EB4D0",
    lightAura2: "#0284C7",
  }),
  Object.freeze({
    label: "深海雾蓝",
    primary: "#6BA3CC",
    lightPrimary: "#0369A1",
    aura2: "#C8A882",
    lightAura2: "#92400E",
  }),
]);

export const ACCENT_TONE_OPTIONS = Object.freeze([
  { id: "follow", name: "跟随主题", dark: null, light: null },
  { id: "cobalt", name: "钴蓝", dark: "#669DF6", light: "#2563EB" },
  { id: "iris", name: "鸢尾紫", dark: "#A58AF8", light: "#7C3AED" },
  { id: "amber", name: "琥珀金", dark: "#F2B84B", light: "#D97706" },
  { id: "emerald", name: "翡翠绿", dark: "#34D399", light: "#059669" },
  { id: "mono", name: "极简灰", dark: "#D4D7E0", light: "#334155" },
]);

export const CORNER_STYLE_OPTIONS = Object.freeze([
  { id: "sharp", name: "锐利" },
  { id: "balanced", name: "均衡" },
  { id: "soft", name: "柔和" },
]);

export const USER_BUBBLE_PRESETS = Object.freeze([
  { id: "accent", name: "跟随强调色", color: null },
  { id: "slate", name: "雾岩灰", color: "#52647A" },
  { id: "ocean", name: "深海蓝", color: "#2F6FB8" },
  { id: "sage", name: "松烟绿", color: "#3D7A64" },
  { id: "sand", name: "暖砂棕", color: "#9A6B3C" },
  { id: "plum", name: "暮梅紫", color: "#6F5A8E" },
  { id: "custom", name: "自定义", color: null },
]);

const CORNER_TOKENS = Object.freeze({
  sharp: Object.freeze({
    "--radius-xs": "2px",
    "--radius-sm": "4px",
    "--radius-md": "5px",
    "--radius-lg": "7px",
    "--radius-xl": "10px",
  }),
  soft: Object.freeze({
    "--radius-xs": "6px",
    "--radius-sm": "8px",
    "--radius-md": "11px",
    "--radius-lg": "15px",
    "--radius-xl": "20px",
  }),
});

function clamp(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function rgba(rgb, alpha) {
  const a = Math.round(clamp(alpha, 0, 1, 1) * 1000) / 1000;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a})`;
}

export function hexToRgb(hex) {
  if (typeof hex !== "string") return null;
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function rgbToHex(rgb) {
  return `#${rgb.map((v) => Math.round(clamp(v, 0, 255, 0)).toString(16).padStart(2, "0")).join("")}`;
}

function mixRgb(a, b, ratio) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * ratio),
    Math.round(a[1] + (b[1] - a[1]) * ratio),
    Math.round(a[2] + (b[2] - a[2]) * ratio),
  ];
}

function relativeLuminance(rgb) {
  const [r, g, b] = rgb.map((v) => v / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function accentTokensFromHex(hex, mode) {
  const rgb = hexToRgb(hex);
  if (!rgb) return {};
  const isDark = mode !== "light";
  const hoverRgb = isDark ? mixRgb(rgb, [255, 255, 255], 0.14) : mixRgb(rgb, [0, 0, 0], 0.14);
  const textOnAccent = relativeLuminance(rgb) > 0.62 ? "#0F172A" : "#FFFFFF";
  return {
    "--accent": hex,
    "--accent-hover": rgbToHex(hoverRgb),
    "--accent-soft": rgba(rgb, isDark ? 0.15 : 0.11),
    "--accent-border": rgba(rgb, isDark ? 0.36 : 0.30),
    "--accent-glow": rgba(rgb, isDark ? 0.26 : 0.18),
    "--border-focus": hex,
    "--text-on-accent": textOnAccent,
  };
}

export function normalizeHexColor(raw, fallback = DEFAULT_SETTINGS.userBubbleColor) {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed.toUpperCase() : fallback;
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const migratedPreset =
    typeof src.preset === "string" && Object.prototype.hasOwnProperty.call(LEGACY_PRESET_MAP, src.preset)
      ? LEGACY_PRESET_MAP[src.preset]
      : src.preset;
  const preset = VALID_PRESETS.includes(migratedPreset) ? migratedPreset : DEFAULT_SETTINGS.preset;
  const wallpaper = VALID_WALLPAPERS.includes(src.wallpaper)
    ? src.wallpaper
    : DEFAULT_SETTINGS.wallpaper;
  const wallpaperFit = VALID_WALLPAPER_FITS.includes(src.wallpaperFit)
    ? src.wallpaperFit
    : DEFAULT_SETTINGS.wallpaperFit;
  const accentTone = VALID_ACCENT_TONES.includes(src.accentTone)
    ? src.accentTone
    : DEFAULT_SETTINGS.accentTone;
  const cornerStyle = VALID_CORNER_STYLES.includes(src.cornerStyle)
    ? src.cornerStyle
    : DEFAULT_SETTINGS.cornerStyle;
  const userBubblePreset = VALID_BUBBLE_PRESETS.includes(src.userBubblePreset)
    ? src.userBubblePreset
    : DEFAULT_SETTINGS.userBubblePreset;
  const motionLevel =
    src.motionLevel === "reduced" || src.motionLevel === "full"
      ? src.motionLevel
      : DEFAULT_SETTINGS.motionLevel;

  return {
    preset,
    wallpaper,
    wallpaperOpacity: Math.round(
      clamp(src.wallpaperOpacity, 15, 100, DEFAULT_SETTINGS.wallpaperOpacity),
    ),
    wallpaperBlur: Math.round(
      clamp(src.wallpaperBlur, 0, 32, DEFAULT_SETTINGS.wallpaperBlur),
    ),
    wallpaperFit,
    wallpaperPosY: Math.round(
      clamp(src.wallpaperPosY, 0, 100, DEFAULT_SETTINGS.wallpaperPosY),
    ),
    wallpaperSwatch: Math.round(
      clamp(src.wallpaperSwatch, 0, 2, DEFAULT_SETTINGS.wallpaperSwatch),
    ),
    accentTone,
    cornerStyle,
    userBubbleTint:
      typeof src.userBubbleTint === "boolean"
        ? src.userBubbleTint
        : DEFAULT_SETTINGS.userBubbleTint,
    userBubblePreset,
    userBubbleColor: normalizeHexColor(src.userBubbleColor, DEFAULT_SETTINGS.userBubbleColor),
    backdropBlur: Math.round(clamp(src.backdropBlur, 0, 24, DEFAULT_SETTINGS.backdropBlur)),
    surfaceOpacity: Math.round(clamp(src.surfaceOpacity, 45, 100, DEFAULT_SETTINGS.surfaceOpacity)),
    codeLigatures:
      typeof src.codeLigatures === "boolean" ? src.codeLigatures : DEFAULT_SETTINGS.codeLigatures,
    motionLevel,
  };
}

export const THEME_PRESETS = Object.freeze([
  {
    id: "default",
    name: "原生跟随",
    subtitle: "恢复客户端系统默认外观",
    badge: "默认",
    baseAlpha: 1,
    defaultBlur: 0,
    recommended: { surfaceOpacity: 100, backdropBlur: 0 },
    preview: {
      lightBg: "#FCFCFD",
      darkBg: "#0E1117",
      darkSidebar: "#131720",
      darkCard: "#161B26",
      darkFg: "#E9EDF5",
      darkAccent: "#6B83FF",
      darkAura: "#3B82F6",
    },
    swatches: {
      dark: ["#0E1117", "#161B26", "#6B83FF"],
      light: ["#FCFCFD", "#FFFFFF", "#4560F5"],
    },
    palettes: {
      dark: {
        surfaces: {
          canvas: [14, 17, 23],
          rail: [18, 22, 30],
          surface: [23, 28, 40],
          elevated: [30, 37, 52],
          subtle: [19, 23, 32],
          input: [18, 22, 31],
          code: [11, 14, 20],
        },
      },
      light: {
        surfaces: {
          canvas: [252, 252, 253],
          rail: [244, 245, 248],
          surface: [255, 255, 255],
          elevated: [255, 255, 255],
          subtle: [246, 247, 251],
          input: [255, 255, 255],
          code: [244, 246, 250],
        },
      },
    },
  },
  {
    id: "aurora",
    name: "极光琉璃",
    subtitle: "北极冷翠光幕与冰川暗夜",
    badge: "毛玻璃",
    baseAlpha: 0.86,
    defaultBlur: 14,
    recommended: { surfaceOpacity: 88, backdropBlur: 14 },
    preview: {
      lightBg: "#F2FAF8",
      darkBg: "#080D14",
      darkSidebar: "#05080D",
      darkCard: "#0F1722",
      darkFg: "#E6F4F1",
      darkAccent: "#2DD4BF",
      darkAura: "#818CF8",
    },
    swatches: {
      dark: ["#080D14", "#0F1722", "#2DD4BF", "#818CF8"],
      light: ["#F2FAF8", "#FFFFFF", "#0D9488", "#6366F1"],
    },
    palettes: {
      dark: {
        surfaces: {
          canvas: [8, 13, 20],
          rail: [5, 8, 13],
          surface: [16, 25, 37],
          elevated: [22, 33, 49],
          subtle: [12, 19, 29],
          input: [12, 19, 29],
          code: [7, 11, 18],
        },
        tokens: {
          "--bg-hover": "rgba(45, 212, 191, 0.11)",
          "--bg-active": "rgba(45, 212, 191, 0.20)",
          "--border-subtle": "rgba(148, 215, 206, 0.12)",
          "--border-default": "#1C2B3B",
          "--border-strong": "rgba(148, 215, 206, 0.30)",
          "--border-focus": "#2DD4BF",
          "--text-primary": "#E6F4F1",
          "--text-secondary": "#B9D8D2",
          "--text-muted": "#7DA09B",
          "--text-faint": "#4F6F6B",
          "--text-on-accent": "#041311",
          "--accent": "#2DD4BF",
          "--accent-hover": "#5EEAD4",
          "--accent-soft": "rgba(45, 212, 191, 0.15)",
          "--accent-border": "rgba(45, 212, 191, 0.36)",
          "--accent-glow": "rgba(129, 140, 248, 0.28)",
          "--user-bubble-bg": "rgba(45, 212, 191, 0.11)",
          "--user-bubble-border": "rgba(129, 140, 248, 0.30)",
          "--ambient-gradient":
            "radial-gradient(62% 52% at 14% 12%, rgba(45, 212, 191, 0.16) 0%, transparent 65%), radial-gradient(56% 48% at 86% 18%, rgba(129, 140, 248, 0.17) 0%, transparent 68%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(45, 212, 191, 0) 0%, rgba(45, 212, 191, 0.72) 48%, rgba(129, 140, 248, 0.72) 68%, rgba(129, 140, 248, 0) 100%)",
        },
      },
      light: {
        surfaces: {
          canvas: [242, 250, 248],
          rail: [230, 243, 240],
          surface: [255, 255, 255],
          elevated: [255, 255, 255],
          subtle: [232, 245, 242],
          input: [255, 255, 255],
          code: [234, 246, 243],
        },
        tokens: {
          "--bg-hover": "rgba(13, 148, 136, 0.08)",
          "--bg-active": "rgba(13, 148, 136, 0.14)",
          "--border-subtle": "#D6E8E4",
          "--border-default": "#CBE0DC",
          "--border-strong": "#A9CAC4",
          "--border-focus": "#0D9488",
          "--text-primary": "#0B2220",
          "--text-secondary": "#1E403C",
          "--text-muted": "#4D6F6A",
          "--text-faint": "#7D9B96",
          "--text-on-accent": "#FFFFFF",
          "--accent": "#0D9488",
          "--accent-hover": "#0F766E",
          "--accent-soft": "rgba(13, 148, 136, 0.11)",
          "--accent-border": "rgba(13, 148, 136, 0.30)",
          "--accent-glow": "rgba(99, 102, 241, 0.18)",
          "--user-bubble-bg": "rgba(13, 148, 136, 0.08)",
          "--user-bubble-border": "rgba(99, 102, 241, 0.24)",
          "--ambient-gradient":
            "radial-gradient(58% 48% at 15% 10%, rgba(45, 212, 191, 0.16) 0%, transparent 65%), radial-gradient(52% 46% at 88% 16%, rgba(99, 102, 241, 0.12) 0%, transparent 68%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(13, 148, 136, 0) 0%, rgba(13, 148, 136, 0.65) 45%, rgba(99, 102, 241, 0.65) 70%, rgba(99, 102, 241, 0) 100%)",
        },
      },
    },
  },
  {
    id: "vesper",
    name: "黑金暮影",
    subtitle: "拉丝黑曜碳纤与香槟流金",
    badge: "黑金",
    baseAlpha: 1,
    defaultBlur: 4,
    recommended: { surfaceOpacity: 96, backdropBlur: 4 },
    preview: {
      lightBg: "#FAF8F5",
      darkBg: "#101010",
      darkSidebar: "#0A0A0A",
      darkCard: "#171717",
      darkFg: "#F5F5F4",
      darkAccent: "#EEB678",
      darkAura: "#D97706",
    },
    swatches: {
      dark: ["#101010", "#171717", "#EEB678", "#6EE7B7"],
      light: ["#FAF8F5", "#FFFFFF", "#A16207", "#D97706"],
    },
    palettes: {
      dark: {
        surfaces: {
          canvas: [16, 16, 16],
          rail: [10, 10, 10],
          surface: [24, 24, 24],
          elevated: [31, 30, 29],
          subtle: [20, 19, 18],
          input: [19, 18, 17],
          code: [13, 13, 13],
        },
        tokens: {
          "--bg-hover": "#22201E",
          "--bg-active": "rgba(238, 182, 120, 0.16)",
          "--border-subtle": "#22201E",
          "--border-default": "#282624",
          "--border-strong": "#3F3B37",
          "--border-focus": "#EEB678",
          "--text-primary": "#F5F5F4",
          "--text-secondary": "#D6D3CE",
          "--text-muted": "#8C877E",
          "--text-faint": "#635E56",
          "--text-on-accent": "#120E0A",
          "--accent": "#EEB678",
          "--accent-hover": "#F5C992",
          "--accent-soft": "rgba(238, 182, 120, 0.15)",
          "--accent-border": "rgba(238, 182, 120, 0.36)",
          "--accent-glow": "rgba(217, 119, 6, 0.24)",
          "--user-bubble-bg": "rgba(238, 182, 120, 0.10)",
          "--user-bubble-border": "rgba(238, 182, 120, 0.28)",
          "--ambient-gradient":
            "radial-gradient(60% 50% at 80% 10%, rgba(238, 182, 120, 0.13) 0%, transparent 66%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(238, 182, 120, 0) 0%, rgba(238, 182, 120, 0.68) 50%, rgba(110, 231, 183, 0.55) 75%, rgba(110, 231, 183, 0) 100%)",
        },
      },
      light: {
        surfaces: {
          canvas: [250, 248, 245],
          rail: [242, 239, 233],
          surface: [255, 255, 255],
          elevated: [255, 254, 252],
          subtle: [243, 239, 232],
          input: [255, 255, 255],
          code: [244, 240, 234],
        },
        tokens: {
          "--bg-hover": "#EDE8DF",
          "--bg-active": "rgba(161, 98, 7, 0.12)",
          "--border-subtle": "#ECE6DA",
          "--border-default": "#E5DEC9",
          "--border-strong": "#CFC4A9",
          "--border-focus": "#A16207",
          "--text-primary": "#181614",
          "--text-secondary": "#3A352E",
          "--text-muted": "#6E665B",
          "--text-faint": "#9B9285",
          "--text-on-accent": "#FFFFFF",
          "--accent": "#A16207",
          "--accent-hover": "#854D0E",
          "--accent-soft": "rgba(161, 98, 7, 0.11)",
          "--accent-border": "rgba(161, 98, 7, 0.30)",
          "--accent-glow": "rgba(217, 119, 6, 0.16)",
          "--user-bubble-bg": "rgba(161, 98, 7, 0.08)",
          "--user-bubble-border": "rgba(161, 98, 7, 0.24)",
          "--ambient-gradient":
            "radial-gradient(56% 48% at 85% 12%, rgba(217, 119, 6, 0.12) 0%, transparent 66%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(161, 98, 7, 0) 0%, rgba(161, 98, 7, 0.60) 50%, rgba(161, 98, 7, 0) 100%)",
        },
      },
    },
  },
  {
    id: "kanagawa",
    name: "神奈川浪",
    subtitle: "浮世绘群青暗海与樱珊瑚",
    badge: "浮世绘",
    baseAlpha: 1,
    defaultBlur: 6,
    recommended: { surfaceOpacity: 95, backdropBlur: 6 },
    preview: {
      lightBg: "#F4EFE1",
      darkBg: "#1F1F28",
      darkSidebar: "#16161D",
      darkCard: "#2A2A37",
      darkFg: "#DCD7BA",
      darkAccent: "#7E9CD8",
      darkAura: "#E46876",
    },
    swatches: {
      dark: ["#1F1F28", "#2A2A37", "#7E9CD8", "#E46876"],
      light: ["#F4EFE1", "#FAF7EE", "#2D4F67", "#C84053"],
    },
    palettes: {
      dark: {
        surfaces: {
          canvas: [31, 31, 40],
          rail: [22, 22, 29],
          surface: [42, 42, 55],
          elevated: [50, 50, 66],
          subtle: [37, 37, 48],
          input: [28, 28, 37],
          code: [20, 20, 27],
        },
        tokens: {
          "--bg-hover": "#313142",
          "--bg-active": "rgba(126, 156, 216, 0.18)",
          "--border-subtle": "#2E2E3C",
          "--border-default": "#363646",
          "--border-strong": "#4D4D64",
          "--border-focus": "#7E9CD8",
          "--text-primary": "#DCD7BA",
          "--text-secondary": "#C8C093",
          "--text-muted": "#938AA9",
          "--text-faint": "#6A657D",
          "--text-on-accent": "#16161D",
          "--accent": "#7E9CD8",
          "--accent-hover": "#95B1E6",
          "--accent-soft": "rgba(126, 156, 216, 0.16)",
          "--accent-border": "rgba(126, 156, 216, 0.36)",
          "--accent-glow": "rgba(228, 104, 118, 0.24)",
          "--user-bubble-bg": "rgba(126, 156, 216, 0.12)",
          "--user-bubble-border": "rgba(228, 104, 118, 0.30)",
          "--ambient-gradient":
            "radial-gradient(62% 54% at 22% 10%, rgba(126, 156, 216, 0.14) 0%, transparent 66%), radial-gradient(50% 44% at 84% 16%, rgba(228, 104, 118, 0.12) 0%, transparent 66%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(126, 156, 216, 0) 0%, rgba(126, 156, 216, 0.68) 45%, rgba(228, 104, 118, 0.65) 70%, rgba(228, 104, 118, 0) 100%)",
        },
      },
      light: {
        surfaces: {
          canvas: [244, 239, 225],
          rail: [234, 227, 210],
          surface: [250, 247, 238],
          elevated: [253, 251, 245],
          subtle: [236, 229, 213],
          input: [252, 249, 242],
          code: [237, 231, 216],
        },
        tokens: {
          "--bg-hover": "#E4DCC8",
          "--bg-active": "rgba(45, 79, 103, 0.14)",
          "--border-subtle": "#E2DAC6",
          "--border-default": "#D7CEB8",
          "--border-strong": "#BCB199",
          "--border-focus": "#2D4F67",
          "--text-primary": "#22262D",
          "--text-secondary": "#393E46",
          "--text-muted": "#6A665A",
          "--text-faint": "#928C7E",
          "--text-on-accent": "#FAF7EE",
          "--accent": "#2D4F67",
          "--accent-hover": "#223D50",
          "--accent-soft": "rgba(45, 79, 103, 0.11)",
          "--accent-border": "rgba(45, 79, 103, 0.30)",
          "--accent-glow": "rgba(200, 64, 83, 0.16)",
          "--user-bubble-bg": "rgba(45, 79, 103, 0.09)",
          "--user-bubble-border": "rgba(200, 64, 83, 0.24)",
          "--ambient-gradient":
            "radial-gradient(60% 50% at 20% 8%, rgba(45, 79, 103, 0.11) 0%, transparent 66%), radial-gradient(48% 42% at 84% 16%, rgba(200, 64, 83, 0.09) 0%, transparent 66%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(45, 79, 103, 0) 0%, rgba(45, 79, 103, 0.62) 45%, rgba(200, 64, 83, 0.56) 70%, rgba(200, 64, 83, 0) 100%)",
        },
      },
    },
  },
  {
    id: "everforest",
    name: "苍松雾林",
    subtitle: "山岚松针柔绿与护眼宣纸",
    badge: "护眼",
    baseAlpha: 1,
    defaultBlur: 4,
    recommended: { surfaceOpacity: 96, backdropBlur: 4 },
    preview: {
      lightBg: "#F5F1E6",
      darkBg: "#272E33",
      darkSidebar: "#1E2326",
      darkCard: "#2E383C",
      darkFg: "#D3C6AA",
      darkAccent: "#A7C080",
      darkAura: "#7FBBB3",
    },
    swatches: {
      dark: ["#272E33", "#2E383C", "#A7C080", "#7FBBB3"],
      light: ["#F5F1E6", "#FCF9F2", "#5A8233", "#DFA000"],
    },
    palettes: {
      dark: {
        surfaces: {
          canvas: [39, 46, 51],
          rail: [30, 35, 38],
          surface: [46, 56, 60],
          elevated: [55, 65, 69],
          subtle: [42, 51, 55],
          input: [35, 42, 46],
          code: [29, 34, 38],
        },
        tokens: {
          "--bg-hover": "#374145",
          "--bg-active": "rgba(167, 192, 128, 0.16)",
          "--border-subtle": "#364045",
          "--border-default": "#414B50",
          "--border-strong": "#556268",
          "--border-focus": "#A7C080",
          "--text-primary": "#D3C6AA",
          "--text-secondary": "#C5B99F",
          "--text-muted": "#859289",
          "--text-faint": "#647169",
          "--text-on-accent": "#1E2326",
          "--accent": "#A7C080",
          "--accent-hover": "#BBD098",
          "--accent-soft": "rgba(167, 192, 128, 0.15)",
          "--accent-border": "rgba(167, 192, 128, 0.36)",
          "--accent-glow": "rgba(127, 187, 179, 0.22)",
          "--user-bubble-bg": "rgba(167, 192, 128, 0.11)",
          "--user-bubble-border": "rgba(127, 187, 179, 0.30)",
          "--ambient-gradient":
            "radial-gradient(56% 48% at 86% 12%, rgba(167, 192, 128, 0.12) 0%, transparent 65%), radial-gradient(48% 42% at 14% 88%, rgba(127, 187, 179, 0.11) 0%, transparent 65%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(167, 192, 128, 0) 0%, rgba(167, 192, 128, 0.72) 46%, rgba(127, 187, 179, 0.68) 68%, rgba(127, 187, 179, 0) 100%)",
        },
      },
      light: {
        surfaces: {
          canvas: [245, 241, 230],
          rail: [234, 228, 211],
          surface: [252, 249, 242],
          elevated: [255, 253, 248],
          subtle: [237, 231, 215],
          input: [252, 249, 242],
          code: [238, 232, 217],
        },
        tokens: {
          "--bg-hover": "#E6DFCD",
          "--bg-active": "rgba(90, 130, 51, 0.13)",
          "--border-subtle": "#E2DBC9",
          "--border-default": "#D8D1C0",
          "--border-strong": "#BFB6A2",
          "--border-focus": "#5A8233",
          "--text-primary": "#434D52",
          "--text-secondary": "#4C565C",
          "--text-muted": "#707B75",
          "--text-faint": "#95A09A",
          "--text-on-accent": "#FFFFFF",
          "--accent": "#5A8233",
          "--accent-hover": "#496B28",
          "--accent-soft": "rgba(90, 130, 51, 0.11)",
          "--accent-border": "rgba(90, 130, 51, 0.30)",
          "--accent-glow": "rgba(223, 160, 0, 0.15)",
          "--user-bubble-bg": "rgba(90, 130, 51, 0.08)",
          "--user-bubble-border": "rgba(90, 130, 51, 0.24)",
          "--ambient-gradient":
            "radial-gradient(54% 46% at 86% 10%, rgba(90, 130, 51, 0.11) 0%, transparent 64%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(90, 130, 51, 0) 0%, rgba(90, 130, 51, 0.62) 48%, rgba(223, 160, 0, 0.52) 72%, rgba(223, 160, 0, 0) 100%)",
        },
      },
    },
  },
  {
    id: "custom",
    name: "我的壁纸",
    subtitle: "上传高清图片并自动吸取光影配色",
    badge: "吸色",
    baseAlpha: 0.78,
    defaultBlur: 12,
    recommended: { surfaceOpacity: 82, backdropBlur: 12 },
    preview: {
      lightBg: "#F3F7FB",
      darkBg: "#0C1219",
      darkSidebar: "#080C12",
      darkCard: "#131C26",
      darkFg: "#EFF5FA",
      darkAccent: "#96BCD8",
      darkAura: "#E6B580",
    },
    swatches: {
      dark: ["#0C1219", "#131C26", "#96BCD8", "#E6B580"],
      light: ["#F3F7FB", "#FFFFFF", "#1D4ED8", "#D97706"],
    },
    palettes: {
      dark: {
        surfaces: {
          canvas: [10, 15, 22],
          rail: [8, 12, 18],
          surface: [17, 25, 36],
          elevated: [23, 33, 47],
          subtle: [13, 19, 28],
          input: [14, 21, 31],
          code: [9, 14, 20],
        },
        tokens: {
          "--bg-hover": "rgba(205, 224, 240, 0.10)",
          "--bg-active": "rgba(150, 188, 216, 0.18)",
          "--border-subtle": "rgba(205, 224, 240, 0.12)",
          "--border-default": "rgba(205, 224, 240, 0.18)",
          "--border-strong": "rgba(205, 224, 240, 0.30)",
          "--text-primary": "#EFF5FA",
          "--text-secondary": "#D0DCE8",
          "--text-muted": "#9BB0C4",
          "--text-faint": "#6D8296",
        },
      },
      light: {
        surfaces: {
          canvas: [244, 248, 252],
          rail: [235, 242, 250],
          surface: [255, 255, 255],
          elevated: [255, 255, 255],
          subtle: [234, 241, 248],
          input: [255, 255, 255],
          code: [236, 242, 249],
        },
        tokens: {
          "--bg-hover": "rgba(15, 23, 42, 0.06)",
          "--bg-active": "rgba(29, 78, 216, 0.12)",
          "--border-subtle": "rgba(15, 23, 42, 0.10)",
          "--border-default": "rgba(15, 23, 42, 0.14)",
          "--border-strong": "rgba(15, 23, 42, 0.24)",
          "--text-primary": "#0F172A",
          "--text-secondary": "#1E293B",
          "--text-muted": "#475569",
          "--text-faint": "#7B8CA1",
        },
      },
    },
  },
]);

export function getPresetById(id) {
  const mapped =
    typeof id === "string" && Object.prototype.hasOwnProperty.call(LEGACY_PRESET_MAP, id)
      ? LEGACY_PRESET_MAP[id]
      : id;
  return THEME_PRESETS.find((p) => p.id === mapped) || THEME_PRESETS[0];
}

export function resolveWallpaperSwatch(settings, customWallpaper) {
  const list =
    Array.isArray(customWallpaper?.swatches) && customWallpaper.swatches.length > 0
      ? customWallpaper.swatches
      : DEFAULT_WALLPAPER_SWATCHES;
  const idx = Math.min(list.length - 1, Math.max(0, Math.round(Number(settings?.wallpaperSwatch) || 0)));
  return list[idx] || DEFAULT_WALLPAPER_SWATCHES[0];
}

/**
 * Compute CSS custom property overrides for the current Theme & Wallpaper settings and resolved theme.
 * Returns `null` when settings match pure stock defaults so the plugin clears all inline tokens.
 */
export function buildThemeTokens(rawSettings, resolvedTheme = "dark", customWallpaper = null) {
  const settings = normalizeSettings(rawSettings);
  const mode = resolvedTheme === "light" ? "light" : "dark";
  const isDark = mode !== "light";
  const presetDef = getPresetById(settings.preset);

  const isStockDefault =
    presetDef.id === "default" &&
    settings.wallpaper === "none" &&
    settings.accentTone === "follow" &&
    settings.cornerStyle === "balanced" &&
    settings.userBubbleTint === false &&
    settings.surfaceOpacity === 100 &&
    settings.backdropBlur === 0 &&
    settings.codeLigatures === true;

  if (isStockDefault) {
    return null;
  }

  const palette = presetDef.palettes[mode];
  const tokens = {};

  const hasCustomImage =
    settings.wallpaper === "custom" &&
    typeof customWallpaper?.dataUrl === "string" &&
    customWallpaper.dataUrl.length > 0;
  const hasAnyWallpaper = settings.wallpaper !== "none" && (settings.wallpaper !== "custom" || hasCustomImage);

  const effectiveAlpha =
    Math.round((settings.surfaceOpacity / 100) * presetDef.baseAlpha * 1000) / 1000;
  const effectiveBlur =
    settings.backdropBlur > 0 ? settings.backdropBlur : presetDef.defaultBlur;

  if (palette.tokens) {
    Object.assign(tokens, palette.tokens);
  }

  // Custom wallpaper preset dynamically derives accent & ambient glow from extracted swatches.
  if (presetDef.id === "custom") {
    const sw = resolveWallpaperSwatch(settings, customWallpaper);
    const primaryHex = isDark ? sw.primary || "#96BCD8" : sw.lightPrimary || "#1D4ED8";
    const aura2Hex = isDark ? sw.aura2 || "#E6B580" : sw.lightAura2 || "#D97706";
    const pRgb = hexToRgb(primaryHex) || [150, 188, 216];
    const a2Rgb = hexToRgb(aura2Hex) || [230, 181, 128];

    Object.assign(tokens, accentTokensFromHex(primaryHex, mode));
    tokens["--user-bubble-bg"] = rgba(pRgb, isDark ? 0.14 : 0.09);
    tokens["--user-bubble-border"] = rgba(a2Rgb, isDark ? 0.30 : 0.24);
    tokens["--ambient-gradient"] =
      `radial-gradient(60% 50% at 16% 12%, ${rgba(pRgb, isDark ? 0.17 : 0.14)} 0%, transparent 66%), radial-gradient(54% 46% at 86% 18%, ${rgba(a2Rgb, isDark ? 0.15 : 0.11)} 0%, transparent 66%)`;
    tokens["--composer-beam"] =
      `linear-gradient(90deg, ${rgba(pRgb, 0)} 0%, ${rgba(pRgb, 0.72)} 46%, ${rgba(a2Rgb, 0.68)} 68%, ${rgba(a2Rgb, 0)} 100%)`;
  }

  // Surface translucency & layering
  const needsSurfaceOverride =
    presetDef.id !== "default" || effectiveAlpha < 1 || hasAnyWallpaper;

  if (needsSurfaceOverride && palette.surfaces) {
    const isCustomWithPhoto = presetDef.id === "custom" && hasCustomImage;
    const canvasAlpha = isCustomWithPhoto
      ? clamp(effectiveAlpha - 0.36, 0.24, 0.72, 0.34)
      : hasAnyWallpaper
        ? clamp(effectiveAlpha - 0.22, 0.22, 0.88, 0.72)
        : clamp(effectiveAlpha - 0.08, 0.35, 1, effectiveAlpha);
    const railAlpha = isCustomWithPhoto
      ? clamp(effectiveAlpha - 0.12, 0.42, 0.86, 0.60)
      : clamp(effectiveAlpha - 0.04, 0.42, 1, effectiveAlpha);
    const surfaceAlpha = isCustomWithPhoto
      ? clamp(effectiveAlpha - 0.04, 0.48, 0.90, 0.70)
      : clamp(effectiveAlpha, 0.45, 1, effectiveAlpha);
    const elevatedAlpha = clamp(surfaceAlpha + 0.08, 0.56, 0.96, surfaceAlpha);
    const subtleAlpha = clamp(surfaceAlpha - 0.06, 0.40, 0.92, surfaceAlpha);
    const inputAlpha = clamp(surfaceAlpha + 0.04, 0.50, 0.96, surfaceAlpha);
    const codeAlpha = clamp(surfaceAlpha + 0.08, 0.58, 0.96, surfaceAlpha);

    tokens["--bg-canvas"] = rgba(palette.surfaces.canvas, canvasAlpha);
    tokens["--bg-rail"] = rgba(palette.surfaces.rail, railAlpha);
    tokens["--bg-surface"] = rgba(palette.surfaces.surface, surfaceAlpha);
    tokens["--bg-elevated"] = rgba(palette.surfaces.elevated, elevatedAlpha);
    tokens["--bg-subtle"] = rgba(palette.surfaces.subtle, subtleAlpha);
    tokens["--bg-input"] = rgba(palette.surfaces.input, inputAlpha);
    tokens["--bg-code"] = rgba(palette.surfaces.code, codeAlpha);
  }

  // Optional accent tone override (independent of theme preset)
  if (settings.accentTone !== "follow") {
    const toneDef = ACCENT_TONE_OPTIONS.find((item) => item.id === settings.accentTone);
    const overrideHex = toneDef ? (isDark ? toneDef.dark : toneDef.light) : null;
    if (overrideHex) {
      Object.assign(tokens, accentTokensFromHex(overrideHex, mode));
    }
  }

  // Optional corner style override
  if (settings.cornerStyle === "sharp" || settings.cornerStyle === "soft") {
    Object.assign(tokens, CORNER_TOKENS[settings.cornerStyle]);
  }

  // Optional user message bubble tint
  if (settings.userBubbleTint) {
    let bubbleHex = null;
    if (settings.userBubblePreset === "accent") {
      bubbleHex = tokens["--accent"] || (isDark ? "#6B83FF" : "#4560F5");
    } else if (settings.userBubblePreset === "custom") {
      bubbleHex = settings.userBubbleColor;
    } else {
      bubbleHex =
        USER_BUBBLE_PRESETS.find((item) => item.id === settings.userBubblePreset)?.color || null;
    }
    const bubbleRgb = hexToRgb(bubbleHex);
    if (bubbleRgb) {
      tokens["--user-bubble-bg"] = rgba(bubbleRgb, isDark ? 0.22 : 0.13);
      tokens["--user-bubble-border"] = rgba(bubbleRgb, isDark ? 0.44 : 0.34);
      tokens["--user-bubble-text"] = isDark ? "#F4F7FC" : "#111827";
    }
  }

  tokens["--surface-alpha"] = String(effectiveAlpha);
  tokens["--backdrop-blur"] = `${effectiveBlur}px`;
  tokens["--code-ligatures"] = settings.codeLigatures ? "normal" : "none";

  return tokens;
}
