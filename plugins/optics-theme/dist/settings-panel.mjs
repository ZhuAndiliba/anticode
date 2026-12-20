// AntiCode Theme & Wallpaper Plugin — Settings Panel UI ("settings.panel" slot)
// Pure browser DOM + scoped CSS using host tokens. Zero external framework dependencies.

import {
  ACCENT_TONE_OPTIONS,
  CORNER_STYLE_OPTIONS,
  DEFAULT_WALLPAPER_SWATCHES,
  THEME_PRESETS,
  USER_BUBBLE_PRESETS,
  resolveWallpaperSwatch,
} from "./presets.mjs";
import { BUILTIN_WALLPAPERS, resolveEffectiveFit } from "./wallpaper.mjs";

export const PANEL_STYLE_ID = "ag-optics-panel-styles";

function svgUri(svg) {
  return `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.trim())}")`;
}

const THEME_SCENE_ART = Object.freeze({
  default: svgUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 96" preserveAspectRatio="xMidYMid slice">
  <defs>
    <linearGradient id="gn" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#E0ECFF"/>
      <stop offset="48%" stop-color="#DBEAFE"/>
      <stop offset="52%" stop-color="#172033"/>
      <stop offset="100%" stop-color="#0B1120"/>
    </linearGradient>
  </defs>
  <rect width="220" height="96" fill="url(#gn)"/>
  <circle cx="48" cy="24" r="28" fill="#3B82F6" opacity="0.22"/>
</svg>`),
  aurora: svgUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 96" preserveAspectRatio="xMidYMid slice">
  <defs>
    <linearGradient id="ga" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#2DD4BF" stop-opacity="0.80"/>
      <stop offset="50%" stop-color="#38BDF8" stop-opacity="0.56"/>
      <stop offset="100%" stop-color="#818CF8" stop-opacity="0.80"/>
    </linearGradient>
  </defs>
  <rect width="220" height="96" fill="#060D18"/>
  <path d="M-10 42 C40 6, 95 56, 150 18 C182 -2, 205 24, 230 12 L230 58 C185 42, 135 68, 80 42 Z" fill="url(#ga)"/>
  <polygon points="0,96 28,58 58,82 94,48 136,84 174,56 220,96" fill="#050911"/>
</svg>`),
  vesper: svgUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 96" preserveAspectRatio="xMidYMid slice">
  <defs>
    <radialGradient id="gv" cx="32%" cy="22%" r="75%">
      <stop offset="0%" stop-color="#EEB678" stop-opacity="0.58"/>
      <stop offset="50%" stop-color="#784717" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#0A0A0A"/>
    </radialGradient>
  </defs>
  <rect width="220" height="96" fill="url(#gv)"/>
  <circle cx="66" cy="28" r="24" fill="none" stroke="#EEB678" stroke-width="1.2" opacity="0.68"/>
</svg>`),
  kanagawa: svgUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 96" preserveAspectRatio="xMidYMid slice">
  <rect width="220" height="96" fill="#16161D"/>
  <circle cx="56" cy="25" r="14" fill="#DCD7BA" opacity="0.88"/>
  <polygon points="88,72 132,30 176,72" fill="#2A2A37"/>
  <polygon points="120,41 132,30 144,41" fill="#DCD7BA" opacity="0.85"/>
  <path d="M0 62 Q42 44 84 62 T168 60 T220 56 L220 96 L0 96 Z" fill="#2D4F67"/>
</svg>`),
  everforest: svgUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 96" preserveAspectRatio="xMidYMid slice">
  <rect width="220" height="96" fill="#354247"/>
  <circle cx="156" cy="22" r="15" fill="#D3C6AA" opacity="0.38"/>
  <polygon points="0,72 38,38 78,66 122,34 168,64 220,40 220,96 0,96" fill="#2E383C"/>
  <polygon points="0,82 48,54 96,76 146,50 192,74 220,58 220,96 0,96" fill="#1E2326"/>
</svg>`),
  custom: svgUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 96" preserveAspectRatio="xMidYMid slice">
  <defs>
    <linearGradient id="gc" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0F172A"/>
      <stop offset="55%" stop-color="#1E293B"/>
      <stop offset="100%" stop-color="#172554"/>
    </linearGradient>
  </defs>
  <rect width="220" height="96" fill="url(#gc)"/>
  <circle cx="158" cy="24" r="16" fill="#96BCD8" opacity="0.34"/>
  <circle cx="52" cy="34" r="22" fill="#E6B580" opacity="0.24"/>
</svg>`),
});

export function ensurePanelStyles(doc) {
  if (!doc || !doc.head) return null;
  let styleEl = doc.getElementById?.(PANEL_STYLE_ID);
  if (styleEl) return styleEl;

  styleEl = doc.createElement("style");
  styleEl.id = PANEL_STYLE_ID;
  styleEl.textContent = `
.optics-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--text-primary, #e9edf5);
  font-family: var(--font-sans, sans-serif);
  font-size: var(--text-base, 13px);
}

.optics-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.optics-header__title {
  margin: 0;
  font-size: var(--text-md, 14px);
  font-weight: 600;
  letter-spacing: -0.01em;
}

.optics-header__sub {
  margin: 2px 0 0;
  font-size: var(--text-xs, 12px);
  color: var(--text-muted, #7e89a2);
}

.optics-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border-radius: var(--radius-lg, 12px);
  background: var(--bg-subtle, #141923);
  border: 1px solid var(--border-subtle, #222938);
}

.optics-section__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.optics-section__label {
  font-size: var(--text-xs, 12px);
  font-weight: 600;
  color: var(--text-secondary, #b5bfd2);
  letter-spacing: 0.02em;
}

/* --- Visual Theme Gallery Cards --- */
.optics-theme-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(172px, 1fr));
  gap: 10px;
}

.optics-theme-card {
  position: relative;
  display: flex;
  flex-direction: column;
  padding: 0;
  overflow: hidden;
  border-radius: var(--radius-md, 10px);
  border: 1px solid var(--border-default, #2c3548);
  background: var(--bg-surface, #161b26);
  color: var(--text-primary, #e9edf5);
  text-align: left;
  cursor: pointer;
  transition: border-color 140ms ease, transform 140ms ease, box-shadow 140ms ease;
}

.optics-theme-card:hover {
  border-color: var(--border-strong, #3b465e);
  transform: translateY(-1px);
}

.optics-theme-card[data-active="true"] {
  border-color: var(--accent, #6b83ff);
  box-shadow: 0 0 0 1.5px var(--accent-border, rgba(107, 131, 255, 0.42));
}

.optics-theme-stage {
  position: relative;
  height: 78px;
  width: 100%;
  background-size: cover;
  background-position: center;
  background-repeat: no-repeat;
  overflow: hidden;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding: 8px 10px 0;
}

.optics-mode-pill {
  position: absolute;
  top: 6px;
  right: 6px;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 6px;
  border-radius: 999px;
  background: rgba(8, 12, 18, 0.56);
  backdrop-filter: blur(6px);
  border: 1px solid rgba(255, 255, 255, 0.14);
  font-size: 9.5px;
  color: #eef4fb;
  line-height: 1;
}

.optics-mode-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  border: 1px solid rgba(255, 255, 255, 0.35);
}

.optics-mini-win {
  width: 100%;
  height: 50px;
  border-radius: 6px 6px 0 0;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-bottom: none;
  overflow: hidden;
  display: grid;
  grid-template-columns: 34% 66%;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.28);
}

.optics-mini-sb {
  padding: 5px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  border-right: 1px solid rgba(255, 255, 255, 0.08);
}

.optics-mini-dots {
  display: flex;
  gap: 2px;
}

.optics-mini-dots i {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.4;
}

.optics-mini-sbar {
  height: 5px;
  border-radius: 2px;
  background: currentColor;
  opacity: 0.18;
}

.optics-mini-sbar[data-sel="true"] {
  background: var(--mc-accent, #6b83ff);
  opacity: 0.85;
}

.optics-mini-main {
  padding: 5px 6px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 3px;
}

.optics-mini-bubble {
  align-self: flex-end;
  width: 52%;
  height: 7px;
  border-radius: 3px;
  background: var(--mc-accent, #6b83ff);
  opacity: 0.34;
}

.optics-mini-lines {
  display: flex;
  flex-direction: column;
  gap: 2.5px;
}

.optics-mini-lines i {
  display: block;
  height: 3.5px;
  border-radius: 2px;
  background: var(--mc-fg, #e9edf5);
  opacity: 0.34;
}

.optics-mini-lines i:last-child {
  width: 68%;
  opacity: 0.20;
}

.optics-mini-comp {
  height: 9px;
  border-radius: 3px;
  background: var(--mc-card, #161b26);
  border: 1px solid rgba(255, 255, 255, 0.12);
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 0 2.5px;
}

.optics-mini-send {
  width: 5px;
  height: 5px;
  border-radius: 2px;
  background: var(--mc-accent, #6b83ff);
}

.optics-theme-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 9px 10px;
}

.optics-theme-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.optics-card__name {
  font-size: var(--text-base, 13px);
  font-weight: 600;
}

.optics-card__desc {
  font-size: 11px;
  color: var(--text-muted, #7e89a2);
  line-height: 1.35;
}

.optics-theme-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  border-radius: 50%;
  background: var(--accent, #6b83ff);
  color: var(--text-on-accent, #ffffff);
  font-size: 10.5px;
  font-weight: 700;
}

.optics-theme-dots {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.optics-theme-dots i {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  border: 1px solid rgba(128, 128, 128, 0.32);
}

/* --- Custom Wallpaper Studio --- */
.optics-studio {
  display: flex;
  flex-direction: column;
  gap: 11px;
  padding: 12px;
  border-radius: var(--radius-md, 10px);
  background: var(--bg-surface, #161b26);
  border: 1px solid var(--border-default, #2c3548);
}

.optics-studio-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.optics-studio-title {
  font-size: 12.5px;
  font-weight: 600;
}

.optics-wp-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.optics-pill-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.optics-pill-label {
  font-size: 12px;
  color: var(--text-secondary, #b5bfd2);
}

.optics-pills {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.optics-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  border: 1px solid var(--border-default, #2c3548);
  background: var(--bg-subtle, #141923);
  color: var(--text-secondary, #b5bfd2);
  font-size: 11.5px;
  cursor: pointer;
  transition: border-color 120ms ease, background 120ms ease, color 120ms ease;
}

.optics-pill:hover {
  border-color: var(--border-strong, #3b465e);
  color: var(--text-primary, #e9edf5);
}

.optics-pill[data-active="true"] {
  border-color: var(--accent, #6b83ff);
  background: var(--accent-soft, rgba(107, 131, 255, 0.14));
  color: var(--accent, #6b83ff);
  font-weight: 600;
}

.optics-pill-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  border: 1px solid rgba(128, 128, 128, 0.35);
  flex: none;
}

.optics-wp-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(126px, 1fr));
  gap: 8px;
}

.optics-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-radius: var(--radius-md, 8px);
  border: 1px solid var(--border-default, #2c3548);
  background: var(--bg-surface, #161b26);
  color: var(--text-primary, #e9edf5);
  text-align: left;
  cursor: pointer;
  transition: border-color 120ms ease, background 120ms ease, box-shadow 120ms ease;
}

.optics-card:hover {
  border-color: var(--border-strong, #3b465e);
  background: var(--bg-elevated, #1c2230);
}

.optics-card[data-active="true"] {
  border-color: var(--accent, #6b83ff);
  box-shadow: 0 0 0 1px var(--accent-border, rgba(107, 131, 255, 0.34));
  background: var(--bg-elevated, #1c2230);
}

.optics-wp-thumb {
  height: 44px;
  width: 100%;
  border-radius: var(--radius-sm, 6px);
  border: 1px solid var(--border-subtle, #222938);
  background-size: cover;
  background-position: center;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  color: var(--text-muted, #7e89a2);
}

.optics-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 11px;
  border-radius: var(--radius-md, 8px);
  border: 1px solid var(--border-default, #2c3548);
  background: var(--bg-elevated, #1c2230);
  color: var(--text-primary, #e9edf5);
  font-size: var(--text-xs, 12px);
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease;
}

.optics-btn:hover {
  background: var(--bg-hover, #212838);
  border-color: var(--border-strong, #3b465e);
}

.optics-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.optics-btn--accent {
  background: var(--accent, #6b83ff);
  border-color: transparent;
  color: var(--text-on-accent, #ffffff);
}

.optics-btn--accent:hover {
  background: var(--accent-hover, #7f94ff);
}

.optics-btn--danger {
  color: var(--danger, #f26d63);
  border-color: var(--danger-border, rgba(242, 109, 99, 0.34));
  background: var(--danger-soft, rgba(242, 109, 99, 0.10));
}

.optics-sliders {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.optics-slider-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.optics-slider-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: var(--text-xs, 12px);
}

.optics-slider-val {
  font-family: var(--font-mono, monospace);
  color: var(--accent, #6b83ff);
  font-variant-numeric: tabular-nums;
}

.optics-range {
  width: 100%;
  accent-color: var(--accent, #6b83ff);
  cursor: pointer;
}

.optics-toggles {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.optics-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 4px 2px;
  flex-wrap: wrap;
}

.optics-toggle-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.optics-toggle-title {
  font-size: var(--text-base, 13px);
  font-weight: 500;
}

.optics-toggle-desc {
  font-size: 11px;
  color: var(--text-muted, #7e89a2);
}

.optics-segmented {
  display: inline-flex;
  padding: 2px;
  border-radius: var(--radius-md, 8px);
  background: var(--bg-surface, #161b26);
  border: 1px solid var(--border-default, #2c3548);
  gap: 2px;
}

.optics-seg-btn {
  padding: 4px 10px;
  border-radius: var(--radius-sm, 6px);
  border: none;
  background: transparent;
  color: var(--text-secondary, #b5bfd2);
  font-size: var(--text-xs, 12px);
  cursor: pointer;
}

.optics-seg-btn[data-active="true"] {
  background: var(--accent-soft, rgba(107, 131, 255, 0.14));
  color: var(--accent, #6b83ff);
  font-weight: 600;
}

.optics-color-input {
  width: 28px;
  height: 24px;
  padding: 0;
  border: 1px solid var(--border-default, #2c3548);
  border-radius: 6px;
  background: transparent;
  cursor: pointer;
}

.optics-status-msg {
  font-size: 11px;
  color: var(--text-muted, #7e89a2);
}

.optics-status-msg[data-level="error"] {
  color: var(--danger, #f26d63);
}
`;
  doc.head.appendChild(styleEl);
  return styleEl;
}

function makeMiniWindow(doc, { bg, sidebar, card, fg, accent }) {
  const win = doc.createElement("div");
  win.className = "optics-mini-win";
  win.style.setProperty?.("--mc-accent", accent);
  win.style.setProperty?.("--mc-card", card);
  win.style.setProperty?.("--mc-fg", fg);

  const sb = doc.createElement("div");
  sb.className = "optics-mini-sb";
  sb.style.background = sidebar;
  sb.style.color = fg;

  const dots = doc.createElement("div");
  dots.className = "optics-mini-dots";
  for (let i = 0; i < 3; i += 1) dots.appendChild(doc.createElement("i"));
  const bar1 = doc.createElement("div");
  bar1.className = "optics-mini-sbar";
  bar1.setAttribute("data-sel", "true");
  const bar2 = doc.createElement("div");
  bar2.className = "optics-mini-sbar";
  sb.appendChild(dots);
  sb.appendChild(bar1);
  sb.appendChild(bar2);

  const main = doc.createElement("div");
  main.className = "optics-mini-main";
  main.style.background = bg;

  const bubble = doc.createElement("div");
  bubble.className = "optics-mini-bubble";
  const lines = doc.createElement("div");
  lines.className = "optics-mini-lines";
  lines.appendChild(doc.createElement("i"));
  lines.appendChild(doc.createElement("i"));
  const comp = doc.createElement("div");
  comp.className = "optics-mini-comp";
  const send = doc.createElement("i");
  send.className = "optics-mini-send";
  comp.appendChild(send);

  main.appendChild(bubble);
  main.appendChild(lines);
  main.appendChild(comp);

  win.appendChild(sb);
  win.appendChild(main);
  return { win, bar1, bubble, send };
}

/**
 * Mount the interactive Theme & Wallpaper settings panel into `container`.
 * Returns `{ update(), teardown() }`.
 */
export function mountSettingsPanel(container, controller) {
  const doc = container.ownerDocument || globalThis.document;
  ensurePanelStyles(doc);

  const listeners = [];
  const listen = (el, type, fn) => {
    el.addEventListener(type, fn);
    listeners.push(() => el.removeEventListener(type, fn));
  };

  const root = doc.createElement("div");
  root.className = "optics-panel";
  root.setAttribute("data-optics-panel", "true");

  // --- Header ---
  const header = doc.createElement("div");
  header.className = "optics-header";
  const headerLeft = doc.createElement("div");
  const titleEl = doc.createElement("h3");
  titleEl.className = "optics-header__title";
  titleEl.textContent = "主题与壁纸";
  const subEl = doc.createElement("p");
  subEl.className = "optics-header__sub";
  headerLeft.appendChild(titleEl);
  headerLeft.appendChild(subEl);

  const resetBtn = doc.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "optics-btn";
  resetBtn.setAttribute("data-action", "reset-defaults");
  resetBtn.textContent = "恢复默认";
  listen(resetBtn, "click", () => {
    void controller.resetDefaults();
  });

  header.appendChild(headerLeft);
  header.appendChild(resetBtn);
  root.appendChild(header);

  // Hidden file input shared by Custom Theme card and Upload button
  const fileInput = doc.createElement("input");
  fileInput.type = "file";
  fileInput.accept = "image/png,image/jpeg,image/webp,image/gif,image/svg+xml";
  fileInput.style.display = "none";
  fileInput.setAttribute("data-action", "custom-wallpaper-input");

  // --- Section 1: Curated Theme Gallery (6 visual mini-window cards) ---
  const presetSection = doc.createElement("section");
  presetSection.className = "optics-section";
  const presetHead = doc.createElement("div");
  presetHead.className = "optics-section__head";
  const presetLabel = doc.createElement("span");
  presetLabel.className = "optics-section__label";
  presetLabel.textContent = "高定主题画廊（明暗双模自适应）";
  presetHead.appendChild(presetLabel);

  const themeGrid = doc.createElement("div");
  themeGrid.className = "optics-theme-grid";

  const presetCards = new Map();
  for (const preset of THEME_PRESETS) {
    const card = doc.createElement("button");
    card.type = "button";
    card.className = "optics-theme-card";
    card.setAttribute("data-preset-id", preset.id);

    const stage = doc.createElement("div");
    stage.className = "optics-theme-stage";
    stage.style.backgroundImage = THEME_SCENE_ART[preset.id] || THEME_SCENE_ART.default;

    const modePill = doc.createElement("span");
    modePill.className = "optics-mode-pill";
    if (preset.id === "custom") {
      modePill.textContent = "上传图片";
    } else {
      const dotLight = doc.createElement("span");
      dotLight.className = "optics-mode-dot";
      dotLight.style.background = preset.preview.lightBg;
      const dotDark = doc.createElement("span");
      dotDark.className = "optics-mode-dot";
      dotDark.style.background = preset.preview.darkBg;
      modePill.appendChild(dotLight);
      modePill.appendChild(dotDark);
    }

    const mini = makeMiniWindow(doc, {
      bg: preset.id === "custom" ? "rgba(12, 17, 24, 0.56)" : preset.preview.darkBg,
      sidebar: preset.id === "custom" ? "rgba(8, 12, 18, 0.74)" : preset.preview.darkSidebar,
      card: preset.preview.darkCard,
      fg: preset.preview.darkFg,
      accent: preset.preview.darkAccent,
    });
    stage.appendChild(modePill);
    stage.appendChild(mini.win);

    const meta = doc.createElement("div");
    meta.className = "optics-theme-meta";
    const metaRow = doc.createElement("div");
    metaRow.className = "optics-theme-meta-row";
    const nameEl = doc.createElement("span");
    nameEl.className = "optics-card__name";
    nameEl.textContent = preset.name;
    const rightIndicator = doc.createElement("span");
    metaRow.appendChild(nameEl);
    metaRow.appendChild(rightIndicator);

    const descEl = doc.createElement("span");
    descEl.className = "optics-card__desc";
    descEl.textContent = preset.subtitle;

    meta.appendChild(metaRow);
    meta.appendChild(descEl);

    card.appendChild(stage);
    card.appendChild(meta);

    listen(card, "click", () => {
      if (preset.id === "custom" && !controller.getState().customWallpaper?.dataUrl) {
        fileInput.click?.();
        return;
      }
      void controller.selectPreset(preset.id);
    });

    presetCards.set(preset.id, {
      card,
      stage,
      modePill,
      mini,
      nameEl,
      descEl,
      rightIndicator,
      preset,
    });
    themeGrid.appendChild(card);
  }

  presetSection.appendChild(presetHead);
  presetSection.appendChild(themeGrid);
  root.appendChild(presetSection);

  // --- Section 2: Custom HD Wallpaper Studio & Built-in Vector Wallpapers ---
  const wpSection = doc.createElement("section");
  wpSection.className = "optics-section";
  const wpHead = doc.createElement("div");
  wpHead.className = "optics-section__head";
  const wpLabel = doc.createElement("span");
  wpLabel.className = "optics-section__label";
  wpLabel.textContent = "高清壁纸工作台与智能吸色";
  wpHead.appendChild(wpLabel);

  const studioBox = doc.createElement("div");
  studioBox.className = "optics-studio";

  const studioTop = doc.createElement("div");
  studioTop.className = "optics-studio-top";
  const studioInfo = doc.createElement("div");
  const studioTitle = doc.createElement("div");
  studioTitle.className = "optics-studio-title";
  studioTitle.textContent = "自定义高清图片主题";
  const studioDesc = doc.createElement("div");
  studioDesc.className = "optics-card__desc";
  studioDesc.textContent = "支持 PNG / JPG / WebP，离线保存并自动吸取 3 组画面光影主色";
  studioInfo.appendChild(studioTitle);
  studioInfo.appendChild(studioDesc);

  const wpActions = doc.createElement("div");
  wpActions.className = "optics-wp-actions";
  const uploadBtn = doc.createElement("button");
  uploadBtn.type = "button";
  uploadBtn.className = "optics-btn optics-btn--accent";
  uploadBtn.setAttribute("data-action", "upload-wallpaper");
  uploadBtn.textContent = "上传本地图片";
  const clearWpBtn = doc.createElement("button");
  clearWpBtn.type = "button";
  clearWpBtn.className = "optics-btn optics-btn--danger";
  clearWpBtn.setAttribute("data-action", "clear-wallpaper");
  clearWpBtn.textContent = "清除壁纸";
  wpActions.appendChild(uploadBtn);
  wpActions.appendChild(clearWpBtn);
  wpActions.appendChild(fileInput);

  studioTop.appendChild(studioInfo);
  studioTop.appendChild(wpActions);
  studioBox.appendChild(studioTop);

  const statusMsg = doc.createElement("div");
  statusMsg.className = "optics-status-msg";
  statusMsg.textContent = "";
  studioBox.appendChild(statusMsg);

  // Extracted Swatches Row (3 smart color schemes)
  const swatchRow = doc.createElement("div");
  swatchRow.className = "optics-pill-row";
  swatchRow.setAttribute("data-section", "wallpaper-swatches");
  const swatchLabel = doc.createElement("span");
  swatchLabel.className = "optics-pill-label";
  swatchLabel.textContent = "智能吸色";
  const swatchGroup = doc.createElement("div");
  swatchGroup.className = "optics-pills";
  swatchRow.appendChild(swatchLabel);
  swatchRow.appendChild(swatchGroup);
  studioBox.appendChild(swatchRow);

  // Fit Mode Row
  const fitRow = doc.createElement("div");
  fitRow.className = "optics-pill-row";
  const fitLabel = doc.createElement("span");
  fitLabel.className = "optics-pill-label";
  fitLabel.textContent = "画幅铺放";
  const fitGroup = doc.createElement("div");
  fitGroup.className = "optics-pills";
  const fitButtons = new Map();
  for (const [fitId, fitName] of [
    ["auto", "智能居中"],
    ["contain", "完整显示"],
    ["cover", "铺满屏幕"],
  ]) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "optics-pill";
    btn.setAttribute("data-wallpaper-fit", fitId);
    btn.textContent = fitName;
    listen(btn, "click", () => {
      void controller.updateSettings({ wallpaperFit: fitId });
    });
    fitButtons.set(fitId, btn);
    fitGroup.appendChild(btn);
  }
  fitRow.appendChild(fitLabel);
  fitRow.appendChild(fitGroup);
  studioBox.appendChild(fitRow);

  // Helper for sliders
  const makeSlider = ({ id, label, min, max, unit, onValue }) => {
    const row = doc.createElement("div");
    row.className = "optics-slider-row";
    const head = doc.createElement("div");
    head.className = "optics-slider-head";
    const lbl = doc.createElement("span");
    lbl.textContent = label;
    const val = doc.createElement("span");
    val.className = "optics-slider-val";
    head.appendChild(lbl);
    head.appendChild(val);

    const input = doc.createElement("input");
    input.type = "range";
    input.className = "optics-range";
    input.min = String(min);
    input.max = String(max);
    input.step = "1";
    input.setAttribute("data-slider", id);

    listen(input, "input", () => {
      const next = Number(input.value);
      val.textContent = `${next}${unit}`;
      onValue(next);
    });

    row.appendChild(head);
    row.appendChild(input);
    return { row, input, val, unit };
  };

  const wpSliders = doc.createElement("div");
  wpSliders.className = "optics-sliders";
  const wpOpacitySlider = makeSlider({
    id: "wallpaperOpacity",
    label: "壁纸显影度",
    min: 15,
    max: 100,
    unit: "%",
    onValue: (v) => void controller.updateSettings({ wallpaperOpacity: v }),
  });
  const wpPosYSlider = makeSlider({
    id: "wallpaperPosY",
    label: "上下位置",
    min: 0,
    max: 100,
    unit: "%",
    onValue: (v) => void controller.updateSettings({ wallpaperPosY: v }),
  });
  const wpBlurSlider = makeSlider({
    id: "wallpaperBlur",
    label: "背景柔焦度",
    min: 0,
    max: 32,
    unit: " px",
    onValue: (v) => void controller.updateSettings({ wallpaperBlur: v }),
  });
  wpSliders.appendChild(wpOpacitySlider.row);
  wpSliders.appendChild(wpPosYSlider.row);
  wpSliders.appendChild(wpBlurSlider.row);
  studioBox.appendChild(wpSliders);

  // Built-in ambient vector wallpapers
  const builtinHead = doc.createElement("span");
  builtinHead.className = "optics-pill-label";
  builtinHead.textContent = "内置矢量氛围壁纸";
  const wpGrid = doc.createElement("div");
  wpGrid.className = "optics-wp-grid";
  const wpCards = new Map();
  for (const wp of BUILTIN_WALLPAPERS) {
    const card = doc.createElement("button");
    card.type = "button";
    card.className = "optics-card";
    card.setAttribute("data-wallpaper-id", wp.id);

    const thumb = doc.createElement("div");
    thumb.className = "optics-wp-thumb";
    const nameEl = doc.createElement("span");
    nameEl.className = "optics-card__name";
    nameEl.textContent = wp.name;
    const descEl = doc.createElement("span");
    descEl.className = "optics-card__desc";
    descEl.textContent = wp.subtitle;

    card.appendChild(thumb);
    card.appendChild(nameEl);
    card.appendChild(descEl);

    listen(card, "click", () => {
      void controller.updateSettings({ wallpaper: wp.id });
    });

    wpCards.set(wp.id, { card, thumb, wp });
    wpGrid.appendChild(card);
  }

  listen(uploadBtn, "click", () => {
    fileInput.click?.();
  });

  listen(fileInput, "change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    statusMsg.removeAttribute("data-level");
    statusMsg.textContent = "正在分析图片并提取配色…";
    try {
      await controller.uploadCustomWallpaper(file);
      statusMsg.textContent = "自定义壁纸已保存并提取 3 组光影配色";
    } catch (err) {
      statusMsg.setAttribute("data-level", "error");
      statusMsg.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      try {
        fileInput.value = "";
      } catch {
        // Ignore read-only file input value in test mocks.
      }
    }
  });

  listen(clearWpBtn, "click", async () => {
    statusMsg.removeAttribute("data-level");
    try {
      await controller.clearCustomWallpaper();
      statusMsg.textContent = "已清除自定义壁纸";
    } catch (err) {
      statusMsg.setAttribute("data-level", "error");
      statusMsg.textContent = err instanceof Error ? err.message : String(err);
    }
  });

  wpSection.appendChild(wpHead);
  wpSection.appendChild(studioBox);
  wpSection.appendChild(builtinHead);
  wpSection.appendChild(wpGrid);
  root.appendChild(wpSection);

  // --- Section 3: Fine-Grained Visual & Glass Controls ---
  const refineSection = doc.createElement("section");
  refineSection.className = "optics-section";
  const refineHead = doc.createElement("div");
  refineHead.className = "optics-section__head";
  const refineLabel = doc.createElement("span");
  refineLabel.className = "optics-section__label";
  refineLabel.textContent = "精细外观与毛玻璃控制";
  refineHead.appendChild(refineLabel);

  // Accent Tone Pills
  const accentRow = doc.createElement("div");
  accentRow.className = "optics-pill-row";
  const accentLabel = doc.createElement("span");
  accentLabel.className = "optics-pill-label";
  accentLabel.textContent = "强调色覆写";
  const accentGroup = doc.createElement("div");
  accentGroup.className = "optics-pills";
  const accentButtons = new Map();
  for (const item of ACCENT_TONE_OPTIONS) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "optics-pill";
    btn.setAttribute("data-accent-tone", item.id);
    if (item.dark) {
      const dot = doc.createElement("span");
      dot.className = "optics-pill-dot";
      dot.style.background = item.dark;
      btn.appendChild(dot);
    }
    const textSpan = doc.createElement("span");
    textSpan.textContent = item.name;
    btn.appendChild(textSpan);
    listen(btn, "click", () => {
      void controller.updateSettings({ accentTone: item.id });
    });
    accentButtons.set(item.id, btn);
    accentGroup.appendChild(btn);
  }
  accentRow.appendChild(accentLabel);
  accentRow.appendChild(accentGroup);

  // Corner Style Segmented Control
  const cornerRow = doc.createElement("div");
  cornerRow.className = "optics-toggle-row";
  const cornerMeta = doc.createElement("div");
  cornerMeta.className = "optics-toggle-meta";
  const cornerTitle = doc.createElement("span");
  cornerTitle.className = "optics-toggle-title";
  cornerTitle.textContent = "界面圆角风格";
  const cornerDesc = doc.createElement("span");
  cornerDesc.className = "optics-toggle-desc";
  cornerDesc.textContent = "统一调整卡片、按钮与输入框圆角半径";
  cornerMeta.appendChild(cornerTitle);
  cornerMeta.appendChild(cornerDesc);

  const cornerSeg = doc.createElement("div");
  cornerSeg.className = "optics-segmented";
  const cornerButtons = new Map();
  for (const item of CORNER_STYLE_OPTIONS) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "optics-seg-btn";
    btn.setAttribute("data-corner-style", item.id);
    btn.textContent = item.name;
    listen(btn, "click", () => {
      void controller.updateSettings({ cornerStyle: item.id });
    });
    cornerButtons.set(item.id, btn);
    cornerSeg.appendChild(btn);
  }
  cornerRow.appendChild(cornerMeta);
  cornerRow.appendChild(cornerSeg);

  // User Message Bubble Tint
  const bubbleToggleRow = doc.createElement("div");
  bubbleToggleRow.className = "optics-toggle-row";
  const bubbleMeta = doc.createElement("div");
  bubbleMeta.className = "optics-toggle-meta";
  const bubbleTitle = doc.createElement("span");
  bubbleTitle.className = "optics-toggle-title";
  bubbleTitle.textContent = "用户消息气泡着色";
  const bubbleDesc = doc.createElement("span");
  bubbleDesc.className = "optics-toggle-desc";
  bubbleDesc.textContent = "为对话中自己发送的消息气泡添加柔和主题染色";
  bubbleMeta.appendChild(bubbleTitle);
  bubbleMeta.appendChild(bubbleDesc);

  const bubbleToggle = doc.createElement("input");
  bubbleToggle.type = "checkbox";
  bubbleToggle.setAttribute("data-toggle", "userBubbleTint");
  listen(bubbleToggle, "change", () => {
    void controller.updateSettings({ userBubbleTint: Boolean(bubbleToggle.checked) });
  });
  bubbleToggleRow.appendChild(bubbleMeta);
  bubbleToggleRow.appendChild(bubbleToggle);

  const bubblePaletteRow = doc.createElement("div");
  bubblePaletteRow.className = "optics-pill-row";
  const bubblePaletteLabel = doc.createElement("span");
  bubblePaletteLabel.className = "optics-pill-label";
  bubblePaletteLabel.textContent = "气泡配色";
  const bubbleGroup = doc.createElement("div");
  bubbleGroup.className = "optics-pills";
  const bubbleButtons = new Map();
  for (const item of USER_BUBBLE_PRESETS) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "optics-pill";
    btn.setAttribute("data-bubble-preset", item.id);
    if (item.color) {
      const dot = doc.createElement("span");
      dot.className = "optics-pill-dot";
      dot.style.background = item.color;
      btn.appendChild(dot);
    }
    const textSpan = doc.createElement("span");
    textSpan.textContent = item.name;
    btn.appendChild(textSpan);
    listen(btn, "click", () => {
      void controller.updateSettings({ userBubbleTint: true, userBubblePreset: item.id });
    });
    bubbleButtons.set(item.id, btn);
    bubbleGroup.appendChild(btn);
  }
  const bubbleColorInput = doc.createElement("input");
  bubbleColorInput.type = "color";
  bubbleColorInput.className = "optics-color-input";
  bubbleColorInput.setAttribute("data-action", "bubble-custom-color");
  listen(bubbleColorInput, "input", () => {
    void controller.updateSettings({
      userBubbleTint: true,
      userBubblePreset: "custom",
      userBubbleColor: bubbleColorInput.value,
    });
  });
  bubbleGroup.appendChild(bubbleColorInput);
  bubblePaletteRow.appendChild(bubblePaletteLabel);
  bubblePaletteRow.appendChild(bubbleGroup);

  // Surface Opacity & Frosted Glass Blur Sliders
  const glassSliders = doc.createElement("div");
  glassSliders.className = "optics-sliders";
  const surfaceSlider = makeSlider({
    id: "surfaceOpacity",
    label: "表面不透明度（低值透出壁纸）",
    min: 45,
    max: 100,
    unit: "%",
    onValue: (v) => void controller.updateSettings({ surfaceOpacity: v }),
  });
  const blurSlider = makeSlider({
    id: "backdropBlur",
    label: "毛玻璃模糊强度",
    min: 0,
    max: 24,
    unit: " px",
    onValue: (v) => void controller.updateSettings({ backdropBlur: v }),
  });
  glassSliders.appendChild(surfaceSlider.row);
  glassSliders.appendChild(blurSlider.row);

  // Code Ligatures & Motion Level
  const togglesBox = doc.createElement("div");
  togglesBox.className = "optics-toggles";

  const ligRow = doc.createElement("div");
  ligRow.className = "optics-toggle-row";
  const ligMeta = doc.createElement("div");
  ligMeta.className = "optics-toggle-meta";
  const ligTitle = doc.createElement("span");
  ligTitle.className = "optics-toggle-title";
  ligTitle.textContent = "代码字体连字 (Ligatures)";
  const ligDesc = doc.createElement("span");
  ligDesc.className = "optics-toggle-desc";
  ligDesc.textContent = "为 =>、!==、=== 等符号启用等宽连字排版";
  ligMeta.appendChild(ligTitle);
  ligMeta.appendChild(ligDesc);

  const ligCheckbox = doc.createElement("input");
  ligCheckbox.type = "checkbox";
  ligCheckbox.setAttribute("data-toggle", "codeLigatures");
  listen(ligCheckbox, "change", () => {
    void controller.updateSettings({ codeLigatures: Boolean(ligCheckbox.checked) });
  });
  ligRow.appendChild(ligMeta);
  ligRow.appendChild(ligCheckbox);

  const motionRow = doc.createElement("div");
  motionRow.className = "optics-toggle-row";
  const motionMeta = doc.createElement("div");
  motionMeta.className = "optics-toggle-meta";
  const motionTitle = doc.createElement("span");
  motionTitle.className = "optics-toggle-title";
  motionTitle.textContent = "动效级别";
  const motionDesc = doc.createElement("span");
  motionDesc.className = "optics-toggle-desc";
  motionDesc.textContent = "减弱动效将同步暂停流雾动画并缩短界面过渡";
  motionMeta.appendChild(motionTitle);
  motionMeta.appendChild(motionDesc);

  const motionSeg = doc.createElement("div");
  motionSeg.className = "optics-segmented";
  const motionFullBtn = doc.createElement("button");
  motionFullBtn.type = "button";
  motionFullBtn.className = "optics-seg-btn";
  motionFullBtn.setAttribute("data-motion", "full");
  motionFullBtn.textContent = "完整动效";
  const motionReducedBtn = doc.createElement("button");
  motionReducedBtn.type = "button";
  motionReducedBtn.className = "optics-seg-btn";
  motionReducedBtn.setAttribute("data-motion", "reduced");
  motionReducedBtn.textContent = "减弱动效";
  listen(motionFullBtn, "click", () => {
    void controller.updateSettings({ motionLevel: "full" });
  });
  listen(motionReducedBtn, "click", () => {
    void controller.updateSettings({ motionLevel: "reduced" });
  });
  motionSeg.appendChild(motionFullBtn);
  motionSeg.appendChild(motionReducedBtn);
  motionRow.appendChild(motionMeta);
  motionRow.appendChild(motionSeg);

  togglesBox.appendChild(ligRow);
  togglesBox.appendChild(motionRow);

  refineSection.appendChild(refineHead);
  refineSection.appendChild(accentRow);
  refineSection.appendChild(cornerRow);
  refineSection.appendChild(bubbleToggleRow);
  refineSection.appendChild(bubblePaletteRow);
  refineSection.appendChild(glassSliders);
  refineSection.appendChild(togglesBox);
  root.appendChild(refineSection);

  let swatchCleanups = [];

  const update = () => {
    const state = controller.getState();
    const { settings, resolvedTheme, customWallpaper } = state;
    const mode = resolvedTheme === "light" ? "light" : "dark";
    const activePreset = THEME_PRESETS.find((p) => p.id === settings.preset) || THEME_PRESETS[0];
    const hasImg = Boolean(customWallpaper?.dataUrl);
    const activeSwatch = resolveWallpaperSwatch(settings, customWallpaper);

    subEl.textContent = `当前：${activePreset.name} · ${mode === "light" ? "浅色" : "深色"}模式`;

    // 1. Update Theme Gallery cards
    for (const [id, entry] of presetCards.entries()) {
      const isAct = settings.preset === id;
      entry.card.setAttribute("data-active", String(isAct));
      entry.card.setAttribute("aria-pressed", String(isAct));

      if (id === "custom") {
        entry.nameEl.textContent = hasImg ? "我的壁纸" : "自定义壁纸";
        entry.descEl.textContent = hasImg
          ? "已自动吸取画面光影配色"
          : "点击上传高清图片生成专属主题";
        entry.modePill.textContent = hasImg ? "HD" : "上传图片";
        const effectiveFit = resolveEffectiveFit(settings.wallpaperFit, customWallpaper);
        entry.stage.style.backgroundImage = hasImg
          ? `url("${customWallpaper.dataUrl}")`
          : THEME_SCENE_ART.custom;
        entry.stage.style.backgroundSize = hasImg ? effectiveFit : "cover";
        entry.stage.style.backgroundPosition =
          hasImg && effectiveFit === "cover" ? `center ${settings.wallpaperPosY}%` : "center";
        entry.mini.win.style.setProperty?.("--mc-accent", activeSwatch.primary);
      }

      entry.rightIndicator.textContent = "";
      if (isAct) {
        entry.rightIndicator.className = "optics-theme-check";
        entry.rightIndicator.textContent = "✓";
      } else {
        entry.rightIndicator.className = "optics-theme-dots";
        const dotColors =
          id === "custom"
            ? ["#0C1219", activeSwatch.primary, activeSwatch.aura2]
            : [entry.preset.preview.darkBg, entry.preset.preview.darkAccent, entry.preset.preview.darkAura];
        for (const color of dotColors) {
          const dot = doc.createElement("i");
          dot.style.background = color;
          entry.rightIndicator.appendChild(dot);
        }
      }
    }

    // 2. Update Wallpaper Studio
    uploadBtn.textContent = hasImg ? "更换本地图片" : "上传本地图片";
    clearWpBtn.disabled = !hasImg;
    clearWpBtn.style.display = hasImg ? "" : "none";

    // Rebuild 3 extracted swatch buttons
    for (const fn of swatchCleanups.splice(0)) fn();
    swatchGroup.textContent = "";
    const swatchList =
      Array.isArray(customWallpaper?.swatches) && customWallpaper.swatches.length > 0
        ? customWallpaper.swatches
        : DEFAULT_WALLPAPER_SWATCHES;
    swatchList.slice(0, 3).forEach((sw, idx) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "optics-pill";
      btn.setAttribute("data-wallpaper-swatch", String(idx));
      const isSwAct = settings.preset === "custom" && settings.wallpaperSwatch === idx;
      btn.setAttribute("data-active", String(isSwAct));
      const dot = doc.createElement("span");
      dot.className = "optics-pill-dot";
      dot.style.background = mode === "light" ? sw.lightPrimary || sw.primary : sw.primary;
      const lbl = doc.createElement("span");
      lbl.textContent = sw.label || `方案 ${idx + 1}`;
      btn.appendChild(dot);
      btn.appendChild(lbl);
      const onClick = () => {
        const patch = { wallpaperSwatch: idx };
        if (settings.preset !== "custom") {
          patch.preset = "custom";
          if (hasImg) patch.wallpaper = "custom";
        }
        void controller.updateSettings(patch);
      };
      btn.addEventListener("click", onClick);
      swatchCleanups.push(() => btn.removeEventListener("click", onClick));
      swatchGroup.appendChild(btn);
    });

    const showCustomControls = hasImg || settings.preset === "custom";
    swatchRow.style.display = showCustomControls ? "" : "none";
    fitRow.style.display = hasImg ? "" : "none";
    const effectiveFit = resolveEffectiveFit(settings.wallpaperFit, customWallpaper);
    wpPosYSlider.row.style.display = hasImg && effectiveFit === "cover" ? "" : "none";

    for (const [fitId, btn] of fitButtons.entries()) {
      btn.setAttribute("data-active", String(settings.wallpaperFit === fitId));
    }

    wpOpacitySlider.input.value = String(settings.wallpaperOpacity);
    wpOpacitySlider.val.textContent = `${settings.wallpaperOpacity}${wpOpacitySlider.unit}`;
    wpPosYSlider.input.value = String(settings.wallpaperPosY);
    wpPosYSlider.val.textContent = `${settings.wallpaperPosY}${wpPosYSlider.unit}`;
    wpBlurSlider.input.value = String(settings.wallpaperBlur);
    wpBlurSlider.val.textContent = `${settings.wallpaperBlur}${wpBlurSlider.unit}`;

    for (const [id, entry] of wpCards.entries()) {
      entry.card.setAttribute("data-active", String(settings.wallpaper === id));
      entry.thumb.style.background = entry.wp.preview[mode];
    }

    // 3. Update Refinement Controls
    for (const [id, btn] of accentButtons.entries()) {
      btn.setAttribute("data-active", String(settings.accentTone === id));
    }
    for (const [id, btn] of cornerButtons.entries()) {
      btn.setAttribute("data-active", String(settings.cornerStyle === id));
    }
    bubbleToggle.checked = Boolean(settings.userBubbleTint);
    bubblePaletteRow.style.display = settings.userBubbleTint ? "" : "none";
    for (const [id, btn] of bubbleButtons.entries()) {
      btn.setAttribute("data-active", String(settings.userBubblePreset === id));
    }
    bubbleColorInput.value = settings.userBubbleColor;

    surfaceSlider.input.value = String(settings.surfaceOpacity);
    surfaceSlider.val.textContent = `${settings.surfaceOpacity}${surfaceSlider.unit}`;
    blurSlider.input.value = String(settings.backdropBlur);
    blurSlider.val.textContent = `${settings.backdropBlur}${blurSlider.unit}`;

    ligCheckbox.checked = Boolean(settings.codeLigatures);
    motionFullBtn.setAttribute("data-active", String(settings.motionLevel === "full"));
    motionReducedBtn.setAttribute("data-active", String(settings.motionLevel === "reduced"));
  };

  container.textContent = "";
  container.appendChild(root);
  update();

  const teardown = () => {
    for (const fn of swatchCleanups.splice(0)) fn();
    for (const unbind of listeners.splice(0)) unbind();
    if (root.parentNode) {
      root.parentNode.removeChild(root);
    }
  };

  return { update, teardown };
}
