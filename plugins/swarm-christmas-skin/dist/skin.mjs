// Christmas Swarm Skin descriptor builder (Plugin API 4 — pure data, zero dependencies)

export const DEFAULT_SETTINGS = Object.freeze({
  preset: "auto",
  snowfall: "gentle",
  deliveryStyle: "gift",
  twinkleLights: true,
  themeOuterPanel: true,
});

export const PRESET_META = Object.freeze([
  {
    id: "auto",
    name: "跟随明暗",
    subtitle: "深色自动雪夜彩灯 · 浅色自动暖冬雪昼",
    swatches: ["#142442", "#dff0fb", "#d9383a", "#2e7d52"],
  },
  {
    id: "snowy-night",
    name: "雪夜彩灯",
    subtitle: "星夜蓝空 · 暖金彩灯 · 弯月微光",
    swatches: ["#142442", "#d9383a", "#2e7d52", "#f6c95b"],
  },
  {
    id: "winter-day",
    name: "暖冬雪昼",
    subtitle: "晴空霜雪 · 清爽松绿 · 圣诞红点缀",
    swatches: ["#dff0fb", "#c93338", "#2d7b54", "#e8b44c"],
  },
]);

export const SNOWFALL_OPTIONS = Object.freeze([
  { id: "off", label: "关闭" },
  { id: "gentle", label: "轻柔" },
  { id: "heavy", label: "大雪" },
]);

export const DELIVERY_OPTIONS = Object.freeze([
  { id: "gift", label: "圣诞礼盒" },
  { id: "snowball", label: "闪光雪球" },
  { id: "honey", label: "经典蜂蜜" },
]);

const VALID_PRESETS = new Set(["auto", "snowy-night", "winter-day"]);
const VALID_SNOWFALL = new Set(["off", "gentle", "heavy"]);
const VALID_DELIVERY = new Set(["gift", "snowball", "honey"]);

export function resolveEffectivePreset(preset, resolvedHostTheme = "dark") {
  if (preset === "snowy-night" || preset === "winter-day") {
    return preset;
  }
  return resolvedHostTheme === "light" ? "winter-day" : "snowy-night";
}

export function normalizeSettings(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  return {
    preset: VALID_PRESETS.has(input.preset) ? input.preset : DEFAULT_SETTINGS.preset,
    snowfall: VALID_SNOWFALL.has(input.snowfall) ? input.snowfall : DEFAULT_SETTINGS.snowfall,
    deliveryStyle: VALID_DELIVERY.has(input.deliveryStyle)
      ? input.deliveryStyle
      : DEFAULT_SETTINGS.deliveryStyle,
    twinkleLights:
      typeof input.twinkleLights === "boolean"
        ? input.twinkleLights
        : DEFAULT_SETTINGS.twinkleLights,
    themeOuterPanel:
      typeof input.themeOuterPanel === "boolean"
        ? input.themeOuterPanel
        : DEFAULT_SETTINGS.themeOuterPanel,
  };
}

function makeLightEntry(box, color, phase, twinkleLights, baseIntensity = 0.95) {
  const entry = {
    box,
    emissive: color,
    emissiveIntensity: baseIntensity,
  };
  if (twinkleLights) {
    entry.twinkle = {
      speed: 2.3 + (phase % 3) * 0.45,
      phase,
      min: 0.25,
      max: baseIntensity + 0.55,
    };
  }
  return entry;
}

function buildChristmasTreeProp(twinkleLights) {
  const pineDark = 0x1e5c3a;
  const pineMid = 0x2a764a;
  const pineLight = 0x3b8f5c;
  const snow = 0xf4f9ff;
  const trunk = 0x6c4a32;

  const boxes = [
    // Trunk
    [trunk, 0, 1.2, 0, 1.8, 2.4, 1.8],
    // Tier 1 (bottom)
    [pineDark, 0, 3.0, 0, 6.2, 1.8, 6.2],
    [snow, 0, 4.0, 0, 5.8, 0.35, 5.8],
    // Tier 2
    [pineMid, 0, 4.9, 0, 4.8, 1.7, 4.8],
    [snow, 0, 5.85, 0, 4.4, 0.35, 4.4],
    // Tier 3
    [pineLight, 0, 6.7, 0, 3.3, 1.5, 3.3],
    [snow, 0, 7.55, 0, 3.0, 0.35, 3.0],
    // Tier 4 (crown)
    [pineMid, 0, 8.3, 0, 1.9, 1.4, 1.9],
    [snow, 0, 9.1, 0, 1.3, 0.35, 1.3],
  ];

  const red = 0xe53935;
  const gold = 0xffd54f;
  const ice = 0x7fd8ff;
  const warm = 0xfff0b3;

  const emissiveBoxes = [
    // Glowing star topper
    makeLightEntry([gold, 0, 9.9, 0, 1.2, 1.2, 0.45], 0xffcc33, 0.2, twinkleLights, 1.25),
    makeLightEntry([0xfff3b0, 0, 9.9, 0, 0.45, 1.6, 0.55], 0xffe066, 0.2, twinkleLights, 1.25),
    // Ornaments & fairy lights around tiers
    makeLightEntry([red, 2.9, 3.2, 1.8, 0.55, 0.55, 0.55], red, 0.5, twinkleLights, 0.85),
    makeLightEntry([gold, -2.8, 3.1, 2.0, 0.55, 0.55, 0.55], gold, 1.4, twinkleLights, 0.9),
    makeLightEntry([ice, 1.6, 3.2, -3.0, 0.55, 0.55, 0.55], ice, 2.3, twinkleLights, 0.85),
    makeLightEntry([warm, -1.9, 5.0, 2.3, 0.5, 0.5, 0.5], warm, 3.1, twinkleLights, 0.95),
    makeLightEntry([red, 2.3, 5.0, -1.3, 0.5, 0.5, 0.5], red, 4.0, twinkleLights, 0.85),
    makeLightEntry([gold, -2.2, 5.1, -1.8, 0.5, 0.5, 0.5], gold, 4.9, twinkleLights, 0.9),
    makeLightEntry([ice, 1.5, 6.8, 1.2, 0.45, 0.45, 0.45], ice, 5.7, twinkleLights, 0.9),
    makeLightEntry([red, -1.4, 6.8, -1.2, 0.45, 0.45, 0.45], red, 0.9, twinkleLights, 0.9),
  ];

  return {
    unit: 0.2,
    position: [-3.15, -2.14, -1.55],
    boxes,
    emissiveBoxes,
  };
}

function buildGiftStackProp() {
  const red = 0xd6333c;
  const gold = 0xf7c948;
  const green = 0x2b7a4b;
  const cream = 0xfaf6ee;
  const blue = 0x3b78b8;
  const silver = 0xe3eef8;

  const boxes = [
    // Large red gift with gold ribbon
    [red, 0, 1.1, 0, 2.4, 2.2, 2.4],
    [gold, 0, 1.1, 0, 2.55, 0.42, 0.45],
    [gold, 0, 1.1, 0, 0.45, 0.42, 2.55],
    [gold, 0, 1.1, 0, 0.45, 2.35, 2.52],
    [gold, 0, 1.1, 0, 2.52, 2.35, 0.45],
    [gold, -0.45, 2.45, 0, 0.65, 0.45, 0.45],
    [gold, 0.45, 2.45, 0, 0.65, 0.45, 0.45],

    // Medium green gift beside it
    [green, 2.6, 0.85, 0.5, 1.8, 1.7, 1.8],
    [cream, 2.6, 0.85, 0.5, 1.9, 1.82, 0.36],
    [cream, 2.6, 0.85, 0.5, 0.36, 1.82, 1.9],
    [red, 2.6, 1.9, 0.5, 0.75, 0.38, 0.38],

    // Small royal blue gift on top
    [blue, 0.35, 2.95, -0.2, 1.35, 1.25, 1.35],
    [silver, 0.35, 2.95, -0.2, 1.44, 1.34, 0.3],
    [silver, 0.35, 2.95, -0.2, 0.3, 1.34, 1.44],
  ];

  return {
    unit: 0.16,
    position: [-2.35, -2.14, -0.62],
    boxes,
  };
}

function buildSnowmanProp() {
  const snow = 0xf4f9ff;
  const shade = 0xdcebf7;
  const coal = 0x2b313d;
  const carrot = 0xf07c2e;
  const scarfRed = 0xd6333c;
  const scarfWhite = 0xfff8f0;
  const twig = 0x6d4c35;

  const boxes = [
    // Lower body
    [snow, 0, 1.6, 0, 3.2, 2.8, 3.2],
    [shade, 0, 0.4, 0, 3.4, 0.7, 3.4],
    // Coal buttons
    [coal, 0, 2.0, 1.66, 0.38, 0.38, 0.18],
    [coal, 0, 1.2, 1.66, 0.38, 0.38, 0.18],
    // Scarf around neck
    [scarfRed, 0, 3.1, 0, 2.45, 0.55, 2.45],
    [scarfRed, 1.15, 2.55, 1.05, 0.55, 1.35, 0.45],
    [scarfWhite, 1.15, 1.8, 1.05, 0.58, 0.3, 0.48],
    // Head
    [snow, 0, 4.25, 0, 2.2, 2.0, 2.2],
    // Eyes & carrot nose
    [coal, -0.5, 4.5, 1.14, 0.34, 0.34, 0.16],
    [coal, 0.5, 4.5, 1.14, 0.34, 0.34, 0.16],
    [carrot, 0, 4.15, 1.42, 0.34, 0.34, 0.85],
    // Top hat with crimson band
    [coal, 0, 5.4, 0, 2.8, 0.35, 2.8],
    [scarfRed, 0, 5.75, 0, 1.95, 0.4, 1.95],
    [coal, 0, 6.45, 0, 1.85, 1.15, 1.85],
    // Twig arms
    [twig, -2.2, 2.45, 0, 1.6, 0.28, 0.28],
    [twig, 2.2, 2.55, 0, 1.6, 0.28, 0.28],
  ];

  return {
    unit: 0.15,
    position: [2.78, -2.14, 1.32],
    boxes,
  };
}

function buildCandyCaneProp(position) {
  const red = 0xd9353c;
  const white = 0xfafcff;
  const boxes = [
    [white, 0, 0.6, 0, 0.65, 1.2, 0.65],
    [red, 0, 1.8, 0, 0.65, 1.2, 0.65],
    [white, 0, 3.0, 0, 0.65, 1.2, 0.65],
    [red, 0, 4.2, 0, 0.65, 1.2, 0.65],
    [white, 0.35, 5.1, 0, 1.25, 0.65, 0.65],
    [red, 1.15, 4.95, 0, 0.7, 0.85, 0.65],
    [white, 1.35, 4.25, 0, 0.65, 0.85, 0.65],
  ];
  return {
    unit: 0.14,
    position,
    boxes,
  };
}

function buildHiveSkin(twinkleLights) {
  const snow = 0xf4f9ff;
  const snowShade = 0xdcebf7;
  const holly = 0x266c41;
  const hollyLight = 0x358852;
  const bowRed = 0xd9353c;

  // Snow cap on top of the hive (clears center hanger at x=0,y=5.4,z=0)
  // plus holly wreath & red bow above doorway (doorway is at y=-1.6±1.4, z=5.8..6.2)
  const decorations = [
    [snow, 0, 4.75, 0, 4.4, 0.55, 4.4],
    [snow, 0, 4.1, 0, 6.2, 0.45, 6.2],
    [snowShade, -2.4, 3.55, 2.2, 1.1, 0.9, 1.0],
    [snowShade, 2.6, 3.6, 1.8, 1.0, 0.8, 1.0],
    [snow, 0, -2.95, 6.15, 4.5, 0.32, 1.2],

    // Wreath arch above doorway (y = 0.6..2.2, z = 5.95..6.3)
    [holly, -1.4, 1.25, 5.95, 1.0, 1.0, 0.45],
    [hollyLight, -0.7, 1.85, 5.95, 1.0, 0.9, 0.45],
    [holly, 0.0, 2.05, 5.95, 1.1, 0.9, 0.45],
    [hollyLight, 0.7, 1.85, 5.95, 1.0, 0.9, 0.45],
    [holly, 1.4, 1.25, 5.95, 1.0, 1.0, 0.45],
    // Red bow & holly berries
    [bowRed, 0, 1.85, 6.28, 0.7, 0.7, 0.38],
    [bowRed, -0.75, 1.95, 6.25, 0.75, 0.65, 0.32],
    [bowRed, 0.75, 1.95, 6.25, 0.75, 0.65, 0.32],
    [bowRed, -1.35, 1.1, 6.22, 0.45, 0.45, 0.3],
    [bowRed, 1.35, 1.1, 6.22, 0.45, 0.45, 0.3],
  ];

  const lightColors = [0xff5252, 0xffd54f, 0x4de28a, 0x82d8ff];
  const emissiveDecorations = [];
  for (let i = 0; i < 8; i += 1) {
    const angle = (i / 8) * Math.PI * 2 + 0.35;
    const radius = 5.55;
    const x = Math.cos(angle) * radius;
    const z = Math.sin(angle) * radius;
    const y = i % 2 === 0 ? 0.9 : 2.1;
    const color = lightColors[i % lightColors.length];
    emissiveDecorations.push(
      makeLightEntry([color, x, y, z, 0.55, 0.55, 0.55], color, i * 0.9, twinkleLights, 0.95),
    );
  }

  return {
    unit: 0.16,
    palette: {
      primary: 0xffd175,
      secondary: 0xe3a24c,
      accent: 0xf2ba5c,
      frame: 0xa65432,
      doorway: 0x4c2f24,
      sill: 0xd99b52,
      hanger: 0x7d5a3b,
    },
    decorations,
    emissiveDecorations,
  };
}

function buildBeeSkin(twinkleLights) {
  const red = 0xd9353c;
  const redDark = 0xb5242b;
  const white = 0xfafcff;
  const green = 0x2d7b4e;
  const gold = 0xf5c84c;
  const antler = 0x7d5438;
  const coal = 0x282d38;

  const hats = [
    // 0: Classic Santa hat with white fur brim and fluffy pom-pom
    {
      boxes: [
        [white, 2.0, 2.55, 0, 5.2, 1.0, 5.2],
        [red, 1.9, 3.55, 0, 4.1, 1.35, 4.1],
        [red, 1.3, 4.65, 0, 3.0, 1.2, 3.0],
        [redDark, 0.3, 5.4, 0, 2.1, 1.0, 2.1],
        [red, -0.6, 5.5, 0, 1.5, 1.0, 1.5],
        [white, -1.45, 5.25, 0, 1.65, 1.65, 1.65],
      ],
    },
    // 1: Reindeer antlers + glowing Rudolph red nose
    {
      boxes: [
        [antler, 2.0, 2.5, 0, 1.2, 0.7, 4.4],
        [antler, 2.0, 3.7, -2.0, 0.7, 2.2, 0.7],
        [antler, 2.0, 3.7, 2.0, 0.7, 2.2, 0.7],
        [antler, 2.0, 4.9, -2.8, 0.65, 1.5, 0.9],
        [antler, 2.0, 4.9, 2.8, 0.65, 1.5, 0.9],
        [antler, 2.4, 4.4, -1.4, 0.6, 1.1, 0.65],
        [antler, 2.4, 4.4, 1.4, 0.6, 1.1, 0.65],
      ],
      emissiveBoxes: [
        makeLightEntry([0xff3b3b, 4.3, -0.15, 0, 0.75, 0.75, 0.75], 0xff2b2b, 0.6, twinkleLights, 1.1),
      ],
    },
    // 2: Elf cap with gold bell
    {
      boxes: [
        [red, 2.0, 2.55, 0, 5.0, 0.9, 5.0],
        [green, 1.9, 3.5, 0, 4.0, 1.3, 4.0],
        [green, 1.2, 4.65, 0, 2.7, 1.3, 2.7],
        [green, 0.2, 5.55, 0, 1.7, 1.1, 1.7],
      ],
      emissiveBoxes: [
        makeLightEntry([gold, -0.65, 5.75, 0, 1.2, 1.2, 1.2], 0xffcc33, 1.8, twinkleLights, 0.9),
      ],
    },
    // 3: Frosty top hat with holly trim
    {
      boxes: [
        [coal, 2.0, 2.55, 0, 6.2, 0.75, 6.2],
        [red, 2.0, 3.25, 0, 4.1, 0.85, 4.1],
        [coal, 2.0, 4.55, 0, 3.9, 2.0, 3.9],
        [green, 3.95, 3.4, -1.1, 0.45, 0.8, 1.1],
        [red, 4.15, 3.4, -0.6, 0.45, 0.55, 0.55],
      ],
    },
  ];

  return {
    hats,
    scarfColors: [
      [0xd9353c, 0xfafcff],
      [0x2d7b4e, 0xf5c84c],
      [0x4b87c8, 0xfafcff],
    ],
    outfitPalette: {
      overalls: 0x2d7b4e,
      scarf: 0xd9353c,
      backpack: 0xc9353b,
      backpackTrim: 0xf5c84c,
      bowTie: 0xd9353c,
    },
    wingColor: 0xe6f7ff,
    wingOpacity: 0.9,
  };
}

function buildDeliverySkin(deliveryStyle) {
  if (deliveryStyle === "honey") return undefined;

  if (deliveryStyle === "snowball") {
    return {
      unit: 0.1,
      boxes: [
        [0xeef7ff, 0, 0, 0, 3.6, 3.6, 3.6],
        [0xd5ebfc, 0, -0.3, 0, 4.0, 2.4, 2.8],
        [0xffffff, 0.6, 0.9, 0.6, 2.2, 2.2, 2.2],
        [0xb8e0fb, -0.7, -0.6, -0.5, 2.0, 2.0, 2.0],
      ],
      emissive: 0x6ec3f5,
      emissiveIntensity: 0.28,
      splashColors: [0xffffff, 0xcceaff, 0x8ed1fc],
      splashEmissive: 0x5ab8f0,
    };
  }

  // Default: wrapped Christmas gift box
  return {
    unit: 0.1,
    boxes: [
      [0xd9353c, 0, 0, 0, 3.6, 3.2, 3.6],
      [0xf7c948, 0, 0, 0, 3.85, 3.4, 0.7],
      [0xf7c948, 0, 0, 0, 0.7, 3.4, 3.85],
      [0xf7c948, 0, 0, 0, 3.85, 0.7, 3.85],
      [0x2e8555, -0.75, 2.0, 0, 1.1, 0.75, 0.85],
      [0x2e8555, 0.75, 2.0, 0, 1.1, 0.75, 0.85],
      [0xf7c948, 0, 1.9, 0, 0.75, 0.75, 0.75],
    ],
    emissive: 0x6b2218,
    emissiveIntensity: 0.22,
    splashColors: [0xffd54f, 0xff5252, 0xfafcff, 0x4de28a],
    splashEmissive: 0x7c4a10,
  };
}

function buildParticles(snowfall, isNight) {
  if (snowfall === "off") {
    return { count: 0, motion: "static" };
  }
  if (snowfall === "heavy") {
    return {
      count: 240,
      color: isNight ? 0xf5fbff : 0xffffff,
      size: 0.085,
      opacity: isNight ? 0.92 : 0.95,
      motion: "fall",
      speed: 1.45,
      drift: 0.55,
    };
  }
  return {
    count: 140,
    color: isNight ? 0xf2f9ff : 0xffffff,
    size: 0.072,
    opacity: isNight ? 0.85 : 0.9,
    motion: "fall",
    speed: 0.95,
    drift: 0.42,
  };
}

function buildSceneTokens(isNight) {
  if (isNight) {
    return {
      "--swarm-scene-border": "#2a4166",
      "--swarm-scene-bg": "#111e35",
      "--swarm-scene-text": "#e4edf9",
      "--swarm-scene-muted": "#9cb1cf",
      "--swarm-scene-toolbar-bg": "linear-gradient(90deg, #162642 0%, #1c3147 55%, #271f33 100%)",
      "--swarm-scene-toolbar-border": "#2a4166",
      "--swarm-scene-toolbar-title": "#f6e7c6",
      "--swarm-scene-btn-bg": "#1b2e4d",
      "--swarm-scene-btn-border": "#36507a",
      "--swarm-scene-btn-text": "#e4edf9",
      "--swarm-scene-btn-hover-bg": "#243b61",
      "--swarm-scene-btn-hover-border": "#d95757",
      "--swarm-scene-sky": "linear-gradient(180deg, #0b162c 0%, #162b4d 58%, #254066 100%)",
      "--swarm-scene-badge-bg": "rgba(217, 56, 58, 0.22)",
      "--swarm-scene-badge-border": "rgba(246, 201, 91, 0.48)",
      "--swarm-scene-badge-color": "#ffe18c",
      "--swarm-scene-dock-bg": "#12213b",
      "--swarm-scene-dock-border": "#2a4166",
      "--swarm-scene-dock-text": "#dce7f7",
      "--swarm-scene-dock-btn-bg": "#1d3152",
      "--swarm-scene-dock-btn-border": "#3a547d",
      "--swarm-scene-dock-btn-text": "#f1f6fd",
      "--swarm-scene-legend-bg": "#111e35",
      "--swarm-scene-legend-text": "#afc2de",
      "--swarm-scene-label-bg": "rgba(18, 33, 59, 0.94)",
      "--swarm-scene-label-border": "#38547d",
      "--swarm-scene-label-shadow": "rgba(0, 0, 0, 0.35)",
      "--swarm-scene-label-waiting-bg": "rgba(27, 42, 77, 0.96)",
      "--swarm-scene-label-waiting-border": "#5b6ee0",
      "--swarm-scene-label-error-bg": "rgba(69, 25, 33, 0.96)",
      "--swarm-scene-label-error-border": "#c9595f",
    };
  }

  return {
    "--swarm-scene-border": "#c5d9e8",
    "--swarm-scene-bg": "#f7fbff",
    "--swarm-scene-text": "#2c4057",
    "--swarm-scene-muted": "#5c748c",
    "--swarm-scene-toolbar-bg": "linear-gradient(90deg, #f5faff 0%, #f2faf5 60%, #fff6f6 100%)",
    "--swarm-scene-toolbar-border": "#cfe0ec",
    "--swarm-scene-toolbar-title": "#1f4d3a",
    "--swarm-scene-btn-bg": "#ffffff",
    "--swarm-scene-btn-border": "#c8d9e6",
    "--swarm-scene-btn-text": "#2f475e",
    "--swarm-scene-btn-hover-bg": "#fff3f3",
    "--swarm-scene-btn-hover-border": "#d95757",
    "--swarm-scene-sky": "linear-gradient(180deg, #cde6f8 0%, #e7f4fc 60%, #f5fbff 100%)",
    "--swarm-scene-badge-bg": "rgba(217, 53, 60, 0.10)",
    "--swarm-scene-badge-border": "rgba(217, 53, 60, 0.32)",
    "--swarm-scene-badge-color": "#b82a31",
    "--swarm-scene-dock-bg": "#eef6fc",
    "--swarm-scene-dock-border": "#cfe0ec",
    "--swarm-scene-dock-text": "#2f475e",
    "--swarm-scene-dock-btn-bg": "#ffffff",
    "--swarm-scene-dock-btn-border": "#c4d6e6",
    "--swarm-scene-dock-btn-text": "#243b52",
    "--swarm-scene-legend-bg": "#f7fbff",
    "--swarm-scene-legend-text": "#58718a",
    "--swarm-scene-label-bg": "rgba(255, 255, 255, 0.95)",
    "--swarm-scene-label-border": "#c2d8e8",
    "--swarm-scene-label-shadow": "rgba(31, 61, 88, 0.10)",
    "--swarm-scene-label-waiting-bg": "rgba(241, 245, 255, 0.96)",
    "--swarm-scene-label-waiting-border": "#bbc5f2",
    "--swarm-scene-label-error-bg": "rgba(255, 242, 242, 0.96)",
    "--swarm-scene-label-error-border": "#ecc4c6",
  };
}

function buildPanelTokens(themeOuterPanel, resolvedHostTheme) {
  if (!themeOuterPanel) return undefined;

  // 绝不覆写 --bg-canvas / --bg-surface / --bg-subtle / --bg-elevated，
  // 保留宿主画布透明度与 optics-theme 壁纸透出，仅通过节日红绿金边框、强调色与融合顶栏点缀氛围。
  if (resolvedHostTheme === "dark") {
    return {
      "--border-subtle": "rgba(246, 201, 91, 0.16)",
      "--border-default": "rgba(246, 201, 91, 0.28)",
      "--border-strong": "rgba(246, 201, 91, 0.44)",
      "--accent": "#e05256",
      "--accent-hover": "#ef666a",
      "--accent-soft": "rgba(224, 82, 86, 0.16)",
      "--accent-border": "rgba(246, 201, 91, 0.42)",
      "--accent-glow": "rgba(246, 201, 91, 0.24)",
      "--swarm-panel-header-bg":
        "linear-gradient(135deg, color-mix(in srgb, var(--bg-subtle) 78%, rgba(28, 62, 102, 0.42)) 0%, color-mix(in srgb, var(--bg-subtle) 78%, rgba(30, 92, 58, 0.42)) 58%, color-mix(in srgb, var(--bg-subtle) 80%, rgba(185, 52, 58, 0.34)) 100%)",
      "--swarm-panel-header-border": "rgba(246, 201, 91, 0.32)",
      "--swarm-panel-badge-bg": "rgba(224, 82, 86, 0.20)",
      "--swarm-panel-badge-border": "rgba(246, 201, 91, 0.46)",
      "--swarm-panel-badge-color": "#ffe296",
    };
  }

  return {
    "--border-subtle": "rgba(45, 123, 84, 0.16)",
    "--border-default": "rgba(45, 123, 84, 0.26)",
    "--border-strong": "rgba(201, 51, 56, 0.36)",
    "--accent": "#c93338",
    "--accent-hover": "#b0262b",
    "--accent-soft": "rgba(201, 51, 56, 0.10)",
    "--accent-border": "rgba(201, 51, 56, 0.32)",
    "--accent-glow": "rgba(232, 180, 76, 0.22)",
    "--swarm-panel-header-bg":
      "linear-gradient(135deg, color-mix(in srgb, var(--bg-subtle) 84%, rgba(184, 224, 248, 0.48)) 0%, color-mix(in srgb, var(--bg-subtle) 84%, rgba(182, 232, 205, 0.46)) 58%, color-mix(in srgb, var(--bg-subtle) 86%, rgba(248, 192, 196, 0.42)) 100%)",
    "--swarm-panel-header-border": "rgba(201, 51, 56, 0.24)",
    "--swarm-panel-badge-bg": "rgba(201, 51, 56, 0.10)",
    "--swarm-panel-badge-border": "rgba(201, 51, 56, 0.32)",
    "--swarm-panel-badge-color": "#b0262b",
  };
}

export function buildChristmasSwarmSkin(rawSettings, resolvedHostTheme = "dark") {
  const settings = normalizeSettings(rawSettings);
  const effectivePreset = resolveEffectivePreset(settings.preset, resolvedHostTheme);
  const isNight = effectivePreset === "snowy-night";

  return {
    id: `christmas-${effectivePreset}`,
    name: isNight ? "圣诞雪夜" : "暖冬雪昼",
    badge: isNight ? "❄ 圣诞雪夜" : "❄ 暖冬雪昼",
    panelTokens: buildPanelTokens(settings.themeOuterPanel, resolvedHostTheme),
    sceneTokens: buildSceneTokens(isNight),
    lighting: isNight
      ? {
          hemisphere: { sky: 0x99bce8, ground: 0x3b4d63, intensity: 1.55 },
          key: { color: 0xffe4b8, intensity: 2.15, position: [-4, 8, 6] },
          rim: { color: 0x7eb3e8, intensity: 1.15, position: [-4, 6, -5] },
          exposure: 1.02,
        }
      : {
          hemisphere: { sky: 0xf4fbff, ground: 0xb8d0e0, intensity: 2.35 },
          key: { color: 0xfff5de, intensity: 2.35, position: [-4, 8, 6] },
          rim: { color: 0xcce6f7, intensity: 0.9, position: [-4, 6, -5] },
          exposure: 1.06,
        },
    environment: {
      ground: isNight
        ? {
            base: 0xd9e8f6,
            alt: 0xc8dcee,
            path: 0x9fb8d1,
            subLayer: 0x9db4cb,
            baseLayer: 0x738aa3,
          }
        : {
            base: 0xf2f8fd,
            alt: 0xe3eff9,
            path: 0xcbe0f0,
            subLayer: 0xc4d8e8,
            baseLayer: 0xa2b9cc,
          },
      trunk: {
        main: 0x6b503c,
        knot: 0x7d5e47,
        branch: 0x755842,
      },
      foliage: [
        [0x1f5f3c, 13, 10, -5, 8, 5, 8],
        [0x2a764a, 9, 9, -5, 7, 5, 7],
        [0x246a43, 16, 8, -4, 6, 4, 6],
        [0xf2f8ff, 12, 12, -5, 6, 2, 6],
        [0xe6f2fc, 9, 11, -5, 5, 1, 5],
        [0xedf6ff, 16, 10, -4, 5, 1, 5],
        [0x2f8152, 9, 7, -4, 5, 3, 5],
      ],
      flowers: {
        stem: 0x266c41,
        petals: [0xd9353c, 0xf2f8ff, 0x2d7b4e, 0xf5c84c],
        center: 0xfff5cc,
      },
      clouds: isNight
        ? {
            main: 0x5c7699,
            shade: 0x486082,
            celestialBox: [0xfff0b3, -18, 16, -20, 3.2, 3.2, 1],
          }
        : {
            main: 0xffffff,
            shade: 0xe6f1fa,
            celestial: 0xffe49c,
          },
      props: [
        buildChristmasTreeProp(settings.twinkleLights),
        buildGiftStackProp(),
        buildSnowmanProp(),
        buildCandyCaneProp([-1.85, -2.14, 1.75]),
        buildCandyCaneProp([1.35, -2.14, -2.05]),
      ],
    },
    particles: buildParticles(settings.snowfall, isNight),
    hive: buildHiveSkin(settings.twinkleLights),
    bee: buildBeeSkin(settings.twinkleLights),
    perch: {
      stem: 0x2a6d45,
      leaf: 0x3b8a57,
      petals: [0xf4f9ff, 0xffe6e8, 0xe2f3eb],
    },
    delivery: buildDeliverySkin(settings.deliveryStyle),
  };
}
