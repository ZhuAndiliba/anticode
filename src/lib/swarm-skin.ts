import type {
  SwarmSkin,
  SwarmSkinBee,
  SwarmSkinBeeHat,
  SwarmSkinDelivery,
  SwarmSkinEmissiveVoxelBox,
  SwarmSkinEnvironment,
  SwarmSkinHive,
  SwarmSkinLighting,
  SwarmSkinParticles,
  SwarmSkinPerch,
  SwarmSkinProp,
  SwarmSkinProvider,
  SwarmSkinVoxelBox,
} from "../plugins/types";

export const SWARM_SKIN_SERVICE_NAME = "swarm.skin";

const UNSAFE_CSS_VALUE_RE = /[;{}<>]|[\r\n\u0000-\u001f]|expression\s*\(|javascript\s*:/i;
const MAX_CSS_TOKEN_VALUE_LEN = 512;
const MAX_BADGE_LEN = 24;
const MAX_PARTICLES = 320;
const MAX_PROPS = 32;
const MAX_BOXES_PER_LIST = 256;

/**
 * Allowlisted CSS custom properties scoped strictly to `.swarm-panel` (never `:root`).
 */
export const ALLOWED_SWARM_PANEL_TOKENS: ReadonlySet<string> = new Set([
  "--bg-canvas",
  "--bg-subtle",
  "--bg-surface",
  "--bg-elevated",
  "--bg-hover",
  "--bg-active",
  "--bg-input",
  "--border-subtle",
  "--border-default",
  "--border-strong",
  "--text-primary",
  "--text-secondary",
  "--text-muted",
  "--text-faint",
  "--text-on-accent",
  "--accent",
  "--accent-hover",
  "--accent-soft",
  "--accent-border",
  "--accent-glow",
  "--swarm-panel-header-bg",
  "--swarm-panel-header-border",
  "--swarm-panel-badge-bg",
  "--swarm-panel-badge-border",
  "--swarm-panel-badge-color",
]);

/**
 * Allowlisted CSS custom properties scoped strictly to `.swarm-3d`.
 */
export const ALLOWED_SWARM_SCENE_TOKENS: ReadonlySet<string> = new Set([
  "--swarm-scene-border",
  "--swarm-scene-bg",
  "--swarm-scene-text",
  "--swarm-scene-muted",
  "--swarm-scene-toolbar-bg",
  "--swarm-scene-toolbar-border",
  "--swarm-scene-toolbar-title",
  "--swarm-scene-btn-bg",
  "--swarm-scene-btn-border",
  "--swarm-scene-btn-text",
  "--swarm-scene-btn-hover-bg",
  "--swarm-scene-btn-hover-border",
  "--swarm-scene-sky",
  "--swarm-scene-badge-bg",
  "--swarm-scene-badge-border",
  "--swarm-scene-badge-color",
  "--swarm-scene-dock-bg",
  "--swarm-scene-dock-border",
  "--swarm-scene-dock-text",
  "--swarm-scene-dock-btn-bg",
  "--swarm-scene-dock-btn-border",
  "--swarm-scene-dock-btn-text",
  "--swarm-scene-legend-bg",
  "--swarm-scene-legend-text",
  "--swarm-scene-label-bg",
  "--swarm-scene-label-border",
  "--swarm-scene-label-shadow",
  "--swarm-scene-label-waiting-bg",
  "--swarm-scene-label-waiting-border",
  "--swarm-scene-label-error-bg",
  "--swarm-scene-label-error-border",
]);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function clampNumber(val: unknown, min: number, max: number): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val)) return undefined;
  return Math.max(min, Math.min(max, val));
}

function safeHexColor(val: unknown): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val)) return undefined;
  return Math.max(0, Math.min(0xffffff, Math.floor(val)));
}

function safeVec3(val: unknown): readonly [number, number, number] | undefined {
  if (!Array.isArray(val) || val.length !== 3) return undefined;
  const nums = val.map((n) => (typeof n === "number" && Number.isFinite(n) ? n : null));
  if (nums.some((n) => n === null)) return undefined;
  return [nums[0]!, nums[1]!, nums[2]!] as const;
}

function safeVoxelBox(val: unknown): SwarmSkinVoxelBox | undefined {
  if (!Array.isArray(val) || val.length !== 7) return undefined;
  const color = safeHexColor(val[0]);
  if (color === undefined) return undefined;
  const coords = val.slice(1).map((n) => (typeof n === "number" && Number.isFinite(n) ? n : null));
  if (coords.some((n) => n === null)) return undefined;
  if (coords[3]! <= 0 || coords[4]! <= 0 || coords[5]! <= 0) return undefined;
  return [color, coords[0]!, coords[1]!, coords[2]!, coords[3]!, coords[4]!, coords[5]!] as const;
}

function safeVoxelBoxList(val: unknown, limit = MAX_BOXES_PER_LIST): readonly SwarmSkinVoxelBox[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const out: SwarmSkinVoxelBox[] = [];
  for (const item of val) {
    if (out.length >= limit) break;
    const box = safeVoxelBox(item);
    if (box) out.push(box);
  }
  return out;
}

function safeEmissiveBoxList(
  val: unknown,
  limit = MAX_BOXES_PER_LIST,
): readonly SwarmSkinEmissiveVoxelBox[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const out: SwarmSkinEmissiveVoxelBox[] = [];
  for (const item of val) {
    if (out.length >= limit) break;
    if (!isPlainObject(item)) continue;
    const box = safeVoxelBox(item.box);
    if (!box) continue;
    const emissive = safeHexColor(item.emissive);
    const emissiveIntensity = clampNumber(item.emissiveIntensity, 0, 4);
    let twinkle: SwarmSkinEmissiveVoxelBox["twinkle"];
    if (isPlainObject(item.twinkle)) {
      twinkle = {
        speed: clampNumber(item.twinkle.speed, 0.1, 20),
        phase: clampNumber(item.twinkle.phase, -100, 100),
        min: clampNumber(item.twinkle.min, 0, 4),
        max: clampNumber(item.twinkle.max, 0, 4),
      };
    }
    out.push({ box, emissive, emissiveIntensity, twinkle });
  }
  return out;
}

export function sanitizeScopedTokens(
  raw: unknown,
  allowlist: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPlainObject(raw)) return out;
  for (const [key, val] of Object.entries(raw)) {
    if (!allowlist.has(key)) continue;
    if (typeof val !== "string") continue;
    const trimmed = val.trim();
    if (!trimmed || trimmed.length > MAX_CSS_TOKEN_VALUE_LEN) continue;
    if (UNSAFE_CSS_VALUE_RE.test(trimmed)) continue;
    out[key] = trimmed;
  }
  return out;
}

export function applyScopedTokens(
  el: HTMLElement | null | undefined,
  tokens: Record<string, string>,
  appliedKeys: Set<string>,
): void {
  const style = el?.style;
  for (const prev of Array.from(appliedKeys)) {
    if (!(prev in tokens)) {
      style?.removeProperty(prev);
      appliedKeys.delete(prev);
    }
  }
  for (const [key, value] of Object.entries(tokens)) {
    style?.setProperty(key, value);
    appliedKeys.add(key);
  }
}

function sanitizeLighting(raw: unknown): SwarmSkinLighting | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: {
    hemisphere?: SwarmSkinLighting["hemisphere"];
    key?: SwarmSkinLighting["key"];
    rim?: SwarmSkinLighting["rim"];
    exposure?: number;
  } = {};
  if (isPlainObject(raw.hemisphere)) {
    const sky = safeHexColor(raw.hemisphere.sky);
    const ground = safeHexColor(raw.hemisphere.ground);
    const intensity = clampNumber(raw.hemisphere.intensity, 0, 6);
    if (sky !== undefined && ground !== undefined && intensity !== undefined) {
      out.hemisphere = { sky, ground, intensity };
    }
  }
  if (isPlainObject(raw.key)) {
    const color = safeHexColor(raw.key.color);
    const intensity = clampNumber(raw.key.intensity, 0, 6);
    if (color !== undefined && intensity !== undefined) {
      out.key = { color, intensity, position: safeVec3(raw.key.position) };
    }
  }
  if (isPlainObject(raw.rim)) {
    const color = safeHexColor(raw.rim.color);
    const intensity = clampNumber(raw.rim.intensity, 0, 6);
    if (color !== undefined && intensity !== undefined) {
      out.rim = { color, intensity, position: safeVec3(raw.rim.position) };
    }
  }
  const exposure = clampNumber(raw.exposure, 0.3, 2.5);
  if (exposure !== undefined) out.exposure = exposure;
  return Object.keys(out).length ? out : undefined;
}

function sanitizeEnvironment(raw: unknown): SwarmSkinEnvironment | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: {
    ground?: SwarmSkinEnvironment["ground"];
    trunk?: SwarmSkinEnvironment["trunk"];
    foliage?: readonly SwarmSkinVoxelBox[];
    flowers?: SwarmSkinEnvironment["flowers"];
    clouds?: SwarmSkinEnvironment["clouds"];
    props?: readonly SwarmSkinProp[];
  } = {};

  if (isPlainObject(raw.ground)) {
    out.ground = {
      base: safeHexColor(raw.ground.base),
      alt: safeHexColor(raw.ground.alt),
      path: safeHexColor(raw.ground.path),
      subLayer: safeHexColor(raw.ground.subLayer),
      baseLayer: safeHexColor(raw.ground.baseLayer),
    };
  }
  if (isPlainObject(raw.trunk)) {
    out.trunk = {
      main: safeHexColor(raw.trunk.main),
      knot: safeHexColor(raw.trunk.knot),
      branch: safeHexColor(raw.trunk.branch),
    };
  }
  if (Array.isArray(raw.foliage)) {
    const foliage = safeVoxelBoxList(raw.foliage);
    if (foliage && foliage.length > 0) out.foliage = foliage;
  }
  if (raw.flowers === null) {
    out.flowers = null;
  } else if (isPlainObject(raw.flowers)) {
    const petals = Array.isArray(raw.flowers.petals)
      ? raw.flowers.petals.map(safeHexColor).filter((c): c is number => c !== undefined)
      : undefined;
    out.flowers = {
      stem: safeHexColor(raw.flowers.stem),
      petals: petals && petals.length > 0 ? petals : undefined,
      center: safeHexColor(raw.flowers.center),
    };
  }
  if (isPlainObject(raw.clouds)) {
    out.clouds = {
      main: safeHexColor(raw.clouds.main),
      shade: safeHexColor(raw.clouds.shade),
      celestial: safeHexColor(raw.clouds.celestial),
      celestialBox:
        raw.clouds.celestialBox === null ? null : safeVoxelBox(raw.clouds.celestialBox),
    };
  }
  if (Array.isArray(raw.props)) {
    const props: SwarmSkinProp[] = [];
    for (const item of raw.props) {
      if (props.length >= MAX_PROPS) break;
      if (!isPlainObject(item)) continue;
      const boxes = safeVoxelBoxList(item.boxes);
      const emissiveBoxes = safeEmissiveBoxList(item.emissiveBoxes);
      if ((!boxes || boxes.length === 0) && (!emissiveBoxes || emissiveBoxes.length === 0)) continue;
      props.push({
        unit: clampNumber(item.unit, 0.04, 1.0),
        position: safeVec3(item.position),
        boxes,
        emissiveBoxes,
      });
    }
    if (props.length > 0) out.props = props;
  }

  return Object.keys(out).length ? out : undefined;
}

function sanitizeParticles(raw: unknown): SwarmSkinParticles | undefined {
  if (!isPlainObject(raw)) return undefined;
  const motion =
    raw.motion === "static" || raw.motion === "fall" || raw.motion === "float"
      ? raw.motion
      : undefined;
  const out: SwarmSkinParticles = {
    count: clampNumber(raw.count, 0, MAX_PARTICLES),
    color: safeHexColor(raw.color),
    size: clampNumber(raw.size, 0.01, 0.4),
    opacity: clampNumber(raw.opacity, 0, 1),
    motion,
    speed: clampNumber(raw.speed, 0.05, 6),
    drift: clampNumber(raw.drift, 0, 3),
  };
  return Object.values(out).some((v) => v !== undefined) ? out : undefined;
}

function sanitizeHive(raw: unknown): SwarmSkinHive | undefined {
  if (!isPlainObject(raw)) return undefined;
  let palette: SwarmSkinHive["palette"];
  if (isPlainObject(raw.palette)) {
    palette = {
      primary: safeHexColor(raw.palette.primary),
      secondary: safeHexColor(raw.palette.secondary),
      accent: safeHexColor(raw.palette.accent),
      frame: safeHexColor(raw.palette.frame),
      doorway: safeHexColor(raw.palette.doorway),
      sill: safeHexColor(raw.palette.sill),
      hanger: safeHexColor(raw.palette.hanger),
    };
  }
  const decorations = safeVoxelBoxList(raw.decorations);
  const emissiveDecorations = safeEmissiveBoxList(raw.emissiveDecorations);
  const unit = clampNumber(raw.unit, 0.05, 0.5);
  if (!palette && !decorations?.length && !emissiveDecorations?.length) return undefined;
  return { palette, unit, decorations, emissiveDecorations };
}

function sanitizeBee(raw: unknown): SwarmSkinBee | undefined {
  if (!isPlainObject(raw)) return undefined;
  let hats: SwarmSkinBeeHat[] | undefined;
  if (Array.isArray(raw.hats)) {
    hats = [];
    for (const item of raw.hats) {
      if (hats.length >= 12) break;
      if (!isPlainObject(item)) continue;
      const boxes = safeVoxelBoxList(item.boxes, 64);
      const emissiveBoxes = safeEmissiveBoxList(item.emissiveBoxes, 24);
      if ((!boxes || boxes.length === 0) && (!emissiveBoxes || emissiveBoxes.length === 0)) continue;
      hats.push({ boxes: boxes ?? [], emissiveBoxes });
    }
    if (hats.length === 0) hats = undefined;
  }
  let scarfColors: [number, number][] | undefined;
  if (Array.isArray(raw.scarfColors)) {
    scarfColors = [];
    for (const pair of raw.scarfColors) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const a = safeHexColor(pair[0]);
      const b = safeHexColor(pair[1]);
      if (a !== undefined && b !== undefined) scarfColors.push([a, b]);
    }
    if (scarfColors.length === 0) scarfColors = undefined;
  }
  let outfitPalette: SwarmSkinBee["outfitPalette"];
  if (isPlainObject(raw.outfitPalette)) {
    outfitPalette = {
      overalls: safeHexColor(raw.outfitPalette.overalls),
      scarf: safeHexColor(raw.outfitPalette.scarf),
      backpack: safeHexColor(raw.outfitPalette.backpack),
      backpackTrim: safeHexColor(raw.outfitPalette.backpackTrim),
      bowTie: safeHexColor(raw.outfitPalette.bowTie),
    };
  }
  const wingColor = safeHexColor(raw.wingColor);
  const wingOpacity = clampNumber(raw.wingOpacity, 0.1, 1);
  if (!hats && !scarfColors && !outfitPalette && wingColor === undefined && wingOpacity === undefined) {
    return undefined;
  }
  return { hats, scarfColors, outfitPalette, wingColor, wingOpacity };
}

function sanitizePerch(raw: unknown): SwarmSkinPerch | undefined {
  if (!isPlainObject(raw)) return undefined;
  const petals = Array.isArray(raw.petals)
    ? raw.petals.map(safeHexColor).filter((c): c is number => c !== undefined)
    : undefined;
  const stem = safeHexColor(raw.stem);
  const leaf = safeHexColor(raw.leaf);
  if (stem === undefined && leaf === undefined && (!petals || petals.length === 0)) return undefined;
  return { stem, leaf, petals: petals && petals.length > 0 ? petals : undefined };
}

function sanitizeDelivery(raw: unknown): SwarmSkinDelivery | undefined {
  if (!isPlainObject(raw)) return undefined;
  const boxes = safeVoxelBoxList(raw.boxes, 64);
  const splashColors = Array.isArray(raw.splashColors)
    ? raw.splashColors.map(safeHexColor).filter((c): c is number => c !== undefined)
    : undefined;
  const out: SwarmSkinDelivery = {
    unit: clampNumber(raw.unit, 0.04, 0.4),
    boxes: boxes && boxes.length > 0 ? boxes : undefined,
    emissive: safeHexColor(raw.emissive),
    emissiveIntensity: clampNumber(raw.emissiveIntensity, 0, 2),
    splashColors: splashColors && splashColors.length > 0 ? splashColors : undefined,
    splashEmissive: safeHexColor(raw.splashEmissive),
  };
  return Object.values(out).some((v) => v !== undefined) ? out : undefined;
}

export function sanitizeSwarmSkin(raw: unknown): SwarmSkin | null {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id || id.length > 64) return null;

  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 64) : undefined;
  const badge =
    typeof raw.badge === "string" && raw.badge.trim()
      ? raw.badge.trim().slice(0, MAX_BADGE_LEN)
      : undefined;

  const panelTokens = sanitizeScopedTokens(raw.panelTokens, ALLOWED_SWARM_PANEL_TOKENS);
  const sceneTokens = sanitizeScopedTokens(raw.sceneTokens, ALLOWED_SWARM_SCENE_TOKENS);

  return {
    id,
    name,
    badge,
    panelTokens: Object.keys(panelTokens).length ? panelTokens : undefined,
    sceneTokens: Object.keys(sceneTokens).length ? sceneTokens : undefined,
    lighting: sanitizeLighting(raw.lighting),
    environment: sanitizeEnvironment(raw.environment),
    particles: sanitizeParticles(raw.particles),
    hive: sanitizeHive(raw.hive),
    bee: sanitizeBee(raw.bee),
    perch: sanitizePerch(raw.perch),
    delivery: sanitizeDelivery(raw.delivery),
  };
}

export function isSwarmSkinProvider(val: unknown): val is SwarmSkinProvider {
  return isPlainObject(val) && typeof val.getSkin === "function";
}
