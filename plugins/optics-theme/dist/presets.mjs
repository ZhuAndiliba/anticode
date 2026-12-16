// Optics Theme Presets & Token Builder
// Strictly maps to host CSS variables defined in src/styles/tokens.css.

export const DEFAULT_SETTINGS = Object.freeze({
  preset: "default",
  wallpaper: "none",
  wallpaperOpacity: 55,
  backdropBlur: 0,
  surfaceOpacity: 100,
  codeLigatures: true,
  motionLevel: "full",
});

export const VALID_PRESETS = Object.freeze([
  "default",
  "aurora-glass",
  "warm-atelier",
  "midnight-ocean",
  "cyber-minimal",
]);

export const VALID_WALLPAPERS = Object.freeze([
  "none",
  "aurora-mesh",
  "orbital-rings",
  "topographic-grid",
  "warm-grain",
  "custom",
]);

function clamp(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function rgba(rgb, alpha) {
  const a = Math.round(clamp(alpha, 0, 1, 1) * 1000) / 1000;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a})`;
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const preset = VALID_PRESETS.includes(src.preset) ? src.preset : DEFAULT_SETTINGS.preset;
  const wallpaper = VALID_WALLPAPERS.includes(src.wallpaper)
    ? src.wallpaper
    : DEFAULT_SETTINGS.wallpaper;
  const motionLevel =
    src.motionLevel === "reduced" || src.motionLevel === "full"
      ? src.motionLevel
      : DEFAULT_SETTINGS.motionLevel;

  return {
    preset,
    wallpaper,
    wallpaperOpacity: Math.round(
      clamp(src.wallpaperOpacity, 0, 100, DEFAULT_SETTINGS.wallpaperOpacity),
    ),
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
    name: "系统默认",
    subtitle: "宿主原生设计令牌",
    badge: "默认",
    baseAlpha: 1,
    defaultBlur: 0,
    recommended: { surfaceOpacity: 100, backdropBlur: 0 },
    swatches: {
      dark: ["#0e1117", "#161b26", "#6b83ff"],
      light: ["#fcfcfd", "#ffffff", "#4560f5"],
    },
    palettes: {
      dark: {
        surfaces: {
          canvas: [14, 17, 23],
          rail: [19, 23, 32],
          surface: [22, 27, 38],
          elevated: [28, 34, 48],
          subtle: [20, 25, 35],
          input: [18, 22, 32],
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
    id: "aurora-glass",
    name: "极光毛玻璃",
    subtitle: "半透明磨砂层与青紫极光氛围",
    badge: "毛玻璃",
    baseAlpha: 0.84,
    defaultBlur: 14,
    recommended: { surfaceOpacity: 88, backdropBlur: 14 },
    swatches: {
      dark: ["#0a1120", "#14223b", "#56d6ff", "#8b7bff"],
      light: ["#eef5ff", "#ffffff", "#2563eb", "#7c3aed"],
    },
    palettes: {
      dark: {
        surfaces: {
          canvas: [9, 14, 26],
          rail: [13, 20, 36],
          surface: [17, 26, 46],
          elevated: [22, 34, 58],
          subtle: [15, 23, 40],
          input: [12, 19, 34],
          code: [8, 13, 24],
        },
        tokens: {
          "--bg-hover": "rgba(96, 175, 255, 0.13)",
          "--bg-active": "rgba(96, 175, 255, 0.22)",
          "--border-subtle": "rgba(148, 198, 255, 0.12)",
          "--border-default": "rgba(148, 198, 255, 0.20)",
          "--border-strong": "rgba(148, 198, 255, 0.34)",
          "--border-focus": "#56d6ff",
          "--text-primary": "#eef6ff",
          "--text-secondary": "#b7cbe6",
          "--text-muted": "#7d97bc",
          "--text-faint": "#546b8e",
          "--accent": "#56d6ff",
          "--accent-hover": "#7be1ff",
          "--accent-soft": "rgba(86, 214, 255, 0.15)",
          "--accent-border": "rgba(86, 214, 255, 0.36)",
          "--accent-glow": "rgba(139, 123, 255, 0.28)",
          "--user-bubble-bg": "rgba(86, 214, 255, 0.11)",
          "--user-bubble-border": "rgba(139, 123, 255, 0.32)",
          "--ambient-gradient":
            "radial-gradient(62% 52% at 14% 12%, rgba(86, 214, 255, 0.16) 0%, transparent 65%), radial-gradient(56% 48% at 86% 18%, rgba(139, 123, 255, 0.17) 0%, transparent 68%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(86, 214, 255, 0) 0%, rgba(86, 214, 255, 0.72) 48%, rgba(139, 123, 255, 0.72) 68%, rgba(139, 123, 255, 0) 100%)",
        },
      },
      light: {
        surfaces: {
          canvas: [242, 247, 255],
          rail: [235, 243, 255],
          surface: [255, 255, 255],
          elevated: [255, 255, 255],
          subtle: [240, 246, 255],
          input: [255, 255, 255],
          code: [238, 244, 253],
        },
        tokens: {
          "--bg-hover": "rgba(37, 99, 235, 0.08)",
          "--bg-active": "rgba(37, 99, 235, 0.14)",
          "--border-subtle": "rgba(59, 130, 246, 0.13)",
          "--border-default": "rgba(59, 130, 246, 0.22)",
          "--border-strong": "rgba(59, 130, 246, 0.35)",
          "--border-focus": "#2563eb",
          "--text-primary": "#0f1c33",
          "--text-secondary": "#384b6b",
          "--text-muted": "#617596",
          "--text-faint": "#8a9cb8",
          "--accent": "#2563eb",
          "--accent-hover": "#1d4ed8",
          "--accent-soft": "rgba(37, 99, 235, 0.11)",
          "--accent-border": "rgba(37, 99, 235, 0.30)",
          "--accent-glow": "rgba(124, 58, 237, 0.18)",
          "--user-bubble-bg": "rgba(37, 99, 235, 0.08)",
          "--user-bubble-border": "rgba(124, 58, 237, 0.24)",
          "--ambient-gradient":
            "radial-gradient(58% 48% at 15% 10%, rgba(56, 189, 248, 0.16) 0%, transparent 65%), radial-gradient(52% 46% at 88% 16%, rgba(139, 92, 246, 0.13) 0%, transparent 68%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(37, 99, 235, 0) 0%, rgba(14, 165, 233, 0.65) 45%, rgba(124, 58, 237, 0.65) 70%, rgba(124, 58, 237, 0) 100%)",
        },
      },
    },
  },
  {
    id: "warm-atelier",
    name: "暖纸工坊",
    subtitle: "温润象牙纸感与浓缩琥珀点缀",
    badge: "纸感",
    baseAlpha: 1,
    defaultBlur: 0,
    recommended: { surfaceOpacity: 96, backdropBlur: 4 },
    swatches: {
      dark: ["#17120e", "#241d17", "#e29a4b"],
      light: ["#faf5ed", "#fffdf8", "#b8641a"],
    },
    palettes: {
      dark: {
        surfaces: {
          canvas: [22, 18, 15],
          rail: [28, 23, 19],
          surface: [35, 29, 24],
          elevated: [43, 36, 30],
          subtle: [31, 25, 20],
          input: [25, 20, 16],
          code: [18, 14, 11],
        },
        tokens: {
          "--bg-hover": "#322921",
          "--bg-active": "#423324",
          "--border-subtle": "#2e261f",
          "--border-default": "#3d332a",
          "--border-strong": "#544639",
          "--border-focus": "#e29a4b",
          "--text-primary": "#f5efe6",
          "--text-secondary": "#cfc3b3",
          "--text-muted": "#9c8d7a",
          "--text-faint": "#706353",
          "--accent": "#e29a4b",
          "--accent-hover": "#edaa61",
          "--accent-soft": "rgba(226, 154, 75, 0.15)",
          "--accent-border": "rgba(226, 154, 75, 0.35)",
          "--accent-glow": "rgba(226, 154, 75, 0.22)",
          "--user-bubble-bg": "rgba(226, 154, 75, 0.10)",
          "--user-bubble-border": "rgba(226, 154, 75, 0.28)",
          "--ambient-gradient":
            "radial-gradient(60% 50% at 80% 10%, rgba(226, 154, 75, 0.12) 0%, transparent 66%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(226, 154, 75, 0) 0%, rgba(226, 154, 75, 0.65) 50%, rgba(226, 154, 75, 0) 100%)",
        },
      },
      light: {
        surfaces: {
          canvas: [250, 246, 239],
          rail: [243, 236, 226],
          surface: [255, 253, 248],
          elevated: [255, 254, 251],
          subtle: [246, 240, 231],
          input: [255, 253, 249],
          code: [244, 238, 229],
        },
        tokens: {
          "--bg-hover": "#ede4d7",
          "--bg-active": "#f3e3cc",
          "--border-subtle": "#ebe2d4",
          "--border-default": "#dfd3c1",
          "--border-strong": "#c8b79e",
          "--border-focus": "#b8641a",
          "--text-primary": "#241c15",
          "--text-secondary": "#54473b",
          "--text-muted": "#7d6d5d",
          "--text-faint": "#a69684",
          "--accent": "#b8641a",
          "--accent-hover": "#9d5312",
          "--accent-soft": "rgba(184, 100, 26, 0.11)",
          "--accent-border": "rgba(184, 100, 26, 0.30)",
          "--accent-glow": "rgba(184, 100, 26, 0.16)",
          "--user-bubble-bg": "rgba(184, 100, 26, 0.08)",
          "--user-bubble-border": "rgba(184, 100, 26, 0.24)",
          "--ambient-gradient":
            "radial-gradient(56% 48% at 85% 12%, rgba(217, 138, 59, 0.13) 0%, transparent 66%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(184, 100, 26, 0) 0%, rgba(184, 100, 26, 0.58) 50%, rgba(184, 100, 26, 0) 100%)",
        },
      },
    },
  },
  {
    id: "midnight-ocean",
    name: "深海微光",
    subtitle: "沉静蓝靛编码视野与海雾微光",
    badge: "专注",
    baseAlpha: 1,
    defaultBlur: 0,
    recommended: { surfaceOpacity: 94, backdropBlur: 6 },
    swatches: {
      dark: ["#09111d", "#111f33", "#38bdf8"],
      light: ["#f2f7fc", "#fbfdff", "#0284c7"],
    },
    palettes: {
      dark: {
        surfaces: {
          canvas: [9, 17, 29],
          rail: [13, 23, 38],
          surface: [17, 31, 51],
          elevated: [22, 39, 64],
          subtle: [14, 26, 44],
          input: [11, 21, 36],
          code: [7, 13, 24],
        },
        tokens: {
          "--bg-hover": "#1b2e4a",
          "--bg-active": "#1e3a5f",
          "--border-subtle": "#1a2b44",
          "--border-default": "#243b5c",
          "--border-strong": "#33517a",
          "--border-focus": "#38bdf8",
          "--text-primary": "#e5eff9",
          "--text-secondary": "#adc2db",
          "--text-muted": "#728fae",
          "--text-faint": "#4d6784",
          "--accent": "#38bdf8",
          "--accent-hover": "#5ccbfa",
          "--accent-soft": "rgba(56, 189, 248, 0.14)",
          "--accent-border": "rgba(56, 189, 248, 0.34)",
          "--accent-glow": "rgba(56, 189, 248, 0.22)",
          "--user-bubble-bg": "rgba(56, 189, 248, 0.10)",
          "--user-bubble-border": "rgba(56, 189, 248, 0.28)",
          "--ambient-gradient":
            "radial-gradient(64% 56% at 22% 8%, rgba(56, 189, 248, 0.13) 0%, transparent 66%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(56, 189, 248, 0) 0%, rgba(56, 189, 248, 0.65) 50%, rgba(56, 189, 248, 0) 100%)",
        },
      },
      light: {
        surfaces: {
          canvas: [242, 247, 252],
          rail: [233, 241, 248],
          surface: [251, 253, 255],
          elevated: [255, 255, 255],
          subtle: [238, 245, 251],
          input: [255, 255, 255],
          code: [236, 243, 250],
        },
        tokens: {
          "--bg-hover": "#e2edf7",
          "--bg-active": "#d4e8f8",
          "--border-subtle": "#dfe9f3",
          "--border-default": "#cddce9",
          "--border-strong": "#aec5d9",
          "--border-focus": "#0284c7",
          "--text-primary": "#102136",
          "--text-secondary": "#38506b",
          "--text-muted": "#607892",
          "--text-faint": "#8aa0b8",
          "--accent": "#0284c7",
          "--accent-hover": "#0369a1",
          "--accent-soft": "rgba(2, 132, 199, 0.10)",
          "--accent-border": "rgba(2, 132, 199, 0.28)",
          "--accent-glow": "rgba(2, 132, 199, 0.16)",
          "--user-bubble-bg": "rgba(2, 132, 199, 0.08)",
          "--user-bubble-border": "rgba(2, 132, 199, 0.24)",
          "--ambient-gradient":
            "radial-gradient(60% 50% at 20% 8%, rgba(2, 132, 199, 0.12) 0%, transparent 66%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(2, 132, 199, 0) 0%, rgba(2, 132, 199, 0.56) 50%, rgba(2, 132, 199, 0) 100%)",
        },
      },
    },
  },
  {
    id: "cyber-minimal",
    name: "极简霓虹",
    subtitle: "高对比碳黑基底与锐利翡翠光束",
    badge: "锐利",
    baseAlpha: 1,
    defaultBlur: 0,
    recommended: { surfaceOpacity: 96, backdropBlur: 8 },
    swatches: {
      dark: ["#080b0f", "#11161f", "#10e8a6", "#22d3ee"],
      light: ["#f6faf8", "#ffffff", "#059669", "#0891b2"],
    },
    palettes: {
      dark: {
        surfaces: {
          canvas: [8, 11, 15],
          rail: [12, 17, 23],
          surface: [16, 22, 30],
          elevated: [21, 29, 39],
          subtle: [13, 19, 26],
          input: [10, 15, 21],
          code: [6, 9, 13],
        },
        tokens: {
          "--bg-hover": "#1a2430",
          "--bg-active": "rgba(16, 232, 166, 0.16)",
          "--border-subtle": "#1a242e",
          "--border-default": "#243240",
          "--border-strong": "#334759",
          "--border-focus": "#10e8a6",
          "--text-primary": "#eff6fa",
          "--text-secondary": "#b2c4d0",
          "--text-muted": "#728796",
          "--text-faint": "#4c5f6e",
          "--accent": "#10e8a6",
          "--accent-hover": "#36f2ba",
          "--accent-soft": "rgba(16, 232, 166, 0.14)",
          "--accent-border": "rgba(16, 232, 166, 0.36)",
          "--accent-glow": "rgba(16, 232, 166, 0.24)",
          "--user-bubble-bg": "rgba(16, 232, 166, 0.09)",
          "--user-bubble-border": "rgba(34, 211, 238, 0.30)",
          "--ambient-gradient":
            "radial-gradient(50% 42% at 88% 8%, rgba(16, 232, 166, 0.13) 0%, transparent 64%), radial-gradient(46% 40% at 12% 92%, rgba(34, 211, 238, 0.10) 0%, transparent 64%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(16, 232, 166, 0) 0%, rgba(16, 232, 166, 0.82) 45%, rgba(34, 211, 238, 0.82) 65%, rgba(34, 211, 238, 0) 100%)",
        },
      },
      light: {
        surfaces: {
          canvas: [246, 250, 248],
          rail: [238, 245, 242],
          surface: [255, 255, 255],
          elevated: [255, 255, 255],
          subtle: [241, 248, 245],
          input: [255, 255, 255],
          code: [239, 246, 243],
        },
        tokens: {
          "--bg-hover": "#e4f0eb",
          "--bg-active": "rgba(5, 150, 105, 0.13)",
          "--border-subtle": "#e2ece8",
          "--border-default": "#cfdcd6",
          "--border-strong": "#aec2b9",
          "--border-focus": "#059669",
          "--text-primary": "#0e1a16",
          "--text-secondary": "#374d45",
          "--text-muted": "#5f766e",
          "--text-faint": "#889e96",
          "--accent": "#059669",
          "--accent-hover": "#047857",
          "--accent-soft": "rgba(5, 150, 105, 0.10)",
          "--accent-border": "rgba(5, 150, 105, 0.30)",
          "--accent-glow": "rgba(8, 145, 178, 0.16)",
          "--user-bubble-bg": "rgba(5, 150, 105, 0.08)",
          "--user-bubble-border": "rgba(8, 145, 178, 0.24)",
          "--ambient-gradient":
            "radial-gradient(52% 44% at 88% 8%, rgba(16, 185, 129, 0.12) 0%, transparent 64%)",
          "--composer-beam":
            "linear-gradient(90deg, rgba(5, 150, 105, 0) 0%, rgba(5, 150, 105, 0.68) 45%, rgba(8, 145, 178, 0.68) 65%, rgba(8, 145, 178, 0) 100%)",
        },
      },
    },
  },
]);

export function getPresetById(id) {
  return THEME_PRESETS.find((p) => p.id === id) || THEME_PRESETS[0];
}

/**
 * Compute CSS custom property overrides for the current Optics settings and resolved theme.
 * Returns `null` when settings match pure stock defaults so the plugin clears all inline tokens.
 */
export function buildThemeTokens(rawSettings, resolvedTheme = "dark") {
  const settings = normalizeSettings(rawSettings);
  const mode = resolvedTheme === "light" ? "light" : "dark";
  const presetDef = getPresetById(settings.preset);

  const isStockDefault =
    presetDef.id === "default" &&
    settings.wallpaper === "none" &&
    settings.surfaceOpacity === 100 &&
    settings.backdropBlur === 0 &&
    settings.codeLigatures === true;

  if (isStockDefault) {
    return null;
  }

  const palette = presetDef.palettes[mode];
  const tokens = {};

  const effectiveAlpha = Math.round((settings.surfaceOpacity / 100) * presetDef.baseAlpha * 1000) / 1000;
  const effectiveBlur =
    settings.backdropBlur > 0 ? settings.backdropBlur : presetDef.defaultBlur;

  // Apply preset color tokens if non-default preset
  if (palette.tokens) {
    Object.assign(tokens, palette.tokens);
  }

  // Apply surface tokens (either custom preset colors OR translucent stock surfaces when alpha < 1 or wallpaper active)
  const needsSurfaceOverride =
    presetDef.id !== "default" || effectiveAlpha < 1 || settings.wallpaper !== "none";

  if (needsSurfaceOverride && palette.surfaces) {
    // When wallpaper is enabled on an opaque setting, softly reduce canvas opacity so wallpaper shines through.
    const canvasAlpha =
      settings.wallpaper !== "none"
        ? clamp(effectiveAlpha - 0.22, 0.22, 0.88, 0.72)
        : clamp(effectiveAlpha - 0.08, 0.35, 1, effectiveAlpha);
    const railAlpha = clamp(effectiveAlpha - 0.04, 0.42, 1, effectiveAlpha);
    const surfaceAlpha = clamp(effectiveAlpha, 0.45, 1, effectiveAlpha);
    const elevatedAlpha = clamp(effectiveAlpha + 0.06, 0.52, 1, effectiveAlpha);
    const subtleAlpha = clamp(effectiveAlpha - 0.03, 0.42, 1, effectiveAlpha);
    const inputAlpha = clamp(effectiveAlpha + 0.04, 0.5, 1, effectiveAlpha);
    const codeAlpha = clamp(effectiveAlpha + 0.08, 0.58, 1, effectiveAlpha);

    tokens["--bg-canvas"] = rgba(palette.surfaces.canvas, canvasAlpha);
    tokens["--bg-rail"] = rgba(palette.surfaces.rail, railAlpha);
    tokens["--bg-surface"] = rgba(palette.surfaces.surface, surfaceAlpha);
    tokens["--bg-elevated"] = rgba(palette.surfaces.elevated, elevatedAlpha);
    tokens["--bg-subtle"] = rgba(palette.surfaces.subtle, subtleAlpha);
    tokens["--bg-input"] = rgba(palette.surfaces.input, inputAlpha);
    tokens["--bg-code"] = rgba(palette.surfaces.code, codeAlpha);
  }

  tokens["--surface-alpha"] = String(effectiveAlpha);
  tokens["--backdrop-blur"] = `${effectiveBlur}px`;
  tokens["--code-ligatures"] = settings.codeLigatures ? "normal" : "none";

  return tokens;
}
