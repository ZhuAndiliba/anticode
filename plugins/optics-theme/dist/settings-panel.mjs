// Optics Custom Settings Panel UI ("settings.panel" slot)
// Pure browser DOM + scoped CSS using host tokens. Zero external framework dependencies.

import { THEME_PRESETS } from "./presets.mjs";
import { BUILTIN_WALLPAPERS } from "./wallpaper.mjs";

export const PANEL_STYLE_ID = "ag-optics-panel-styles";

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
  gap: 18px;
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
  gap: 10px;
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

.optics-preset-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(156px, 1fr));
  gap: 10px;
}

.optics-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: var(--radius-md, 8px);
  border: 1px solid var(--border-default, #2c3548);
  background: var(--bg-surface, #161b26);
  color: var(--text-primary, #e9edf5);
  text-align: left;
  cursor: pointer;
  transition: border-color var(--dur-fast, 120ms) var(--ease-out, ease),
              background var(--dur-fast, 120ms) var(--ease-out, ease),
              box-shadow var(--dur-fast, 120ms) var(--ease-out, ease);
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

.optics-swatches {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 22px;
}

.optics-swatch {
  width: 18px;
  height: 18px;
  border-radius: 5px;
  border: 1px solid rgba(128, 128, 128, 0.28);
  flex: none;
}

.optics-card__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.optics-card__name {
  font-size: var(--text-base, 13px);
  font-weight: 600;
}

.optics-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: var(--radius-pill, 999px);
  background: var(--accent-soft, rgba(107, 131, 255, 0.14));
  color: var(--accent, #6b83ff);
  border: 1px solid var(--accent-border, rgba(107, 131, 255, 0.34));
}

.optics-card__desc {
  font-size: 11px;
  color: var(--text-muted, #7e89a2);
  line-height: 1.35;
}

.optics-wp-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(136px, 1fr));
  gap: 10px;
}

.optics-wp-thumb {
  height: 54px;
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

.optics-wp-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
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
  transition: background var(--dur-fast, 120ms) ease, border-color var(--dur-fast, 120ms) ease;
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
  gap: 12px;
}

.optics-slider-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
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
  padding: 6px 2px;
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

/**
 * Mount the interactive Optics settings panel into `container`.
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
  titleEl.textContent = "Optics 主题与壁纸";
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

  // --- Section 1: Theme Presets ---
  const presetSection = doc.createElement("section");
  presetSection.className = "optics-section";
  const presetHead = doc.createElement("div");
  presetHead.className = "optics-section__head";
  const presetLabel = doc.createElement("span");
  presetLabel.className = "optics-section__label";
  presetLabel.textContent = "主题预设（自动适配浅色 / 深色）";
  presetHead.appendChild(presetLabel);

  const presetGrid = doc.createElement("div");
  presetGrid.className = "optics-preset-grid";

  const presetCards = new Map();
  for (const preset of THEME_PRESETS) {
    const card = doc.createElement("button");
    card.type = "button";
    card.className = "optics-card";
    card.setAttribute("data-preset-id", preset.id);

    const swatchesEl = doc.createElement("div");
    swatchesEl.className = "optics-swatches";

    const topRow = doc.createElement("div");
    topRow.className = "optics-card__top";
    const nameEl = doc.createElement("span");
    nameEl.className = "optics-card__name";
    nameEl.textContent = preset.name;
    const badgeEl = doc.createElement("span");
    badgeEl.className = "optics-badge";
    badgeEl.textContent = preset.badge;
    topRow.appendChild(nameEl);
    topRow.appendChild(badgeEl);

    const descEl = doc.createElement("span");
    descEl.className = "optics-card__desc";
    descEl.textContent = preset.subtitle;

    card.appendChild(swatchesEl);
    card.appendChild(topRow);
    card.appendChild(descEl);

    listen(card, "click", () => {
      void controller.selectPreset(preset.id);
    });

    presetCards.set(preset.id, { card, swatchesEl, preset });
    presetGrid.appendChild(card);
  }

  presetSection.appendChild(presetHead);
  presetSection.appendChild(presetGrid);
  root.appendChild(presetSection);

  // --- Section 2: Wallpaper Gallery + Custom Image Upload ---
  const wpSection = doc.createElement("section");
  wpSection.className = "optics-section";
  const wpHead = doc.createElement("div");
  wpHead.className = "optics-section__head";
  const wpLabel = doc.createElement("span");
  wpLabel.className = "optics-section__label";
  wpLabel.textContent = "背景壁纸";
  wpHead.appendChild(wpLabel);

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

  // Custom image card
  const customCard = doc.createElement("button");
  customCard.type = "button";
  customCard.className = "optics-card";
  customCard.setAttribute("data-wallpaper-id", "custom");

  const customThumb = doc.createElement("div");
  customThumb.className = "optics-wp-thumb";
  const customName = doc.createElement("span");
  customName.className = "optics-card__name";
  customName.textContent = "自定义图片";
  const customDesc = doc.createElement("span");
  customDesc.className = "optics-card__desc";
  customDesc.textContent = "本地上传并离线持久化";

  customCard.appendChild(customThumb);
  customCard.appendChild(customName);
  customCard.appendChild(customDesc);

  const fileInput = doc.createElement("input");
  fileInput.type = "file";
  fileInput.accept = "image/*";
  fileInput.style.display = "none";
  fileInput.setAttribute("data-action", "custom-wallpaper-input");

  listen(customCard, "click", () => {
    const state = controller.getState();
    if (state.customWallpaper?.dataUrl) {
      void controller.updateSettings({ wallpaper: "custom" });
    } else {
      fileInput.click?.();
    }
  });

  wpGrid.appendChild(customCard);

  const wpActions = doc.createElement("div");
  wpActions.className = "optics-wp-actions";

  const uploadBtn = doc.createElement("button");
  uploadBtn.type = "button";
  uploadBtn.className = "optics-btn optics-btn--accent";
  uploadBtn.setAttribute("data-action", "upload-wallpaper");
  uploadBtn.textContent = "选择本地图片";
  listen(uploadBtn, "click", () => {
    fileInput.click?.();
  });

  const clearWpBtn = doc.createElement("button");
  clearWpBtn.type = "button";
  clearWpBtn.className = "optics-btn optics-btn--danger";
  clearWpBtn.setAttribute("data-action", "clear-wallpaper");
  clearWpBtn.textContent = "清除自定义壁纸";
  listen(clearWpBtn, "click", () => {
    void controller.clearCustomWallpaper();
  });

  const statusMsg = doc.createElement("span");
  statusMsg.className = "optics-status-msg";

  listen(fileInput, "change", async (event) => {
    const file = event?.target?.files?.[0] ?? fileInput.files?.[0];
    if (!file) return;
    statusMsg.removeAttribute("data-level");
    statusMsg.textContent = "正在处理图片…";
    try {
      await controller.uploadCustomWallpaper(file);
      statusMsg.textContent = "自定义壁纸已保存";
    } catch (err) {
      statusMsg.setAttribute("data-level", "error");
      statusMsg.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      try {
        fileInput.value = "";
      } catch {
        // Ignore mock element value reset.
      }
    }
  });

  wpActions.appendChild(uploadBtn);
  wpActions.appendChild(clearWpBtn);
  wpActions.appendChild(statusMsg);
  wpActions.appendChild(fileInput);

  wpSection.appendChild(wpHead);
  wpSection.appendChild(wpGrid);
  wpSection.appendChild(wpActions);
  root.appendChild(wpSection);

  // --- Section 3: Sliders (Surface Opacity, Blur, Wallpaper Opacity) ---
  const tuningSection = doc.createElement("section");
  tuningSection.className = "optics-section";
  const tuningHead = doc.createElement("div");
  tuningHead.className = "optics-section__head";
  const tuningLabel = doc.createElement("span");
  tuningLabel.className = "optics-section__label";
  tuningLabel.textContent = "光学材质与透明度";
  tuningHead.appendChild(tuningLabel);

  const slidersWrap = doc.createElement("div");
  slidersWrap.className = "optics-sliders";

  function createSlider({ key, label, min, max, unit }) {
    const row = doc.createElement("div");
    row.className = "optics-slider-row";
    const head = doc.createElement("div");
    head.className = "optics-slider-head";
    const nameSpan = doc.createElement("span");
    nameSpan.textContent = label;
    const valSpan = doc.createElement("span");
    valSpan.className = "optics-slider-val";
    head.appendChild(nameSpan);
    head.appendChild(valSpan);

    const input = doc.createElement("input");
    input.type = "range";
    input.className = "optics-range";
    input.min = String(min);
    input.max = String(max);
    input.step = "1";
    input.setAttribute("data-setting-key", key);

    listen(input, "input", () => {
      const next = Number(input.value);
      valSpan.textContent = `${next}${unit}`;
      void controller.updateSettings({ [key]: next });
    });

    row.appendChild(head);
    row.appendChild(input);
    slidersWrap.appendChild(row);
    return { input, valSpan, unit };
  }

  const surfaceSlider = createSlider({
    key: "surfaceOpacity",
    label: "表面不透明度",
    min: 45,
    max: 100,
    unit: "%",
  });
  const blurSlider = createSlider({
    key: "backdropBlur",
    label: "毛玻璃模糊强度",
    min: 0,
    max: 24,
    unit: "px",
  });
  const wpOpacitySlider = createSlider({
    key: "wallpaperOpacity",
    label: "壁纸不透明度",
    min: 0,
    max: 100,
    unit: "%",
  });

  tuningSection.appendChild(tuningHead);
  tuningSection.appendChild(slidersWrap);
  root.appendChild(tuningSection);

  // --- Section 4: Motion Level & Code Ligatures ---
  const prefSection = doc.createElement("section");
  prefSection.className = "optics-section";
  const prefHead = doc.createElement("div");
  prefHead.className = "optics-section__head";
  const prefLabel = doc.createElement("span");
  prefLabel.className = "optics-section__label";
  prefLabel.textContent = "动效与代码排版";
  prefHead.appendChild(prefLabel);

  const togglesWrap = doc.createElement("div");
  togglesWrap.className = "optics-toggles";

  // Motion level segmented control
  const motionRow = doc.createElement("div");
  motionRow.className = "optics-toggle-row";
  const motionMeta = doc.createElement("div");
  motionMeta.className = "optics-toggle-meta";
  const motionTitle = doc.createElement("span");
  motionTitle.className = "optics-toggle-title";
  motionTitle.textContent = "界面动效级别";
  const motionDesc = doc.createElement("span");
  motionDesc.className = "optics-toggle-desc";
  motionDesc.textContent = "选择“减弱”将立即暂停环境壁纸流雾动效并降低过渡开销";
  motionMeta.appendChild(motionTitle);
  motionMeta.appendChild(motionDesc);

  const motionSeg = doc.createElement("div");
  motionSeg.className = "optics-segmented";
  const fullMotionBtn = doc.createElement("button");
  fullMotionBtn.type = "button";
  fullMotionBtn.className = "optics-seg-btn";
  fullMotionBtn.setAttribute("data-motion", "full");
  fullMotionBtn.textContent = "完整";
  const reducedMotionBtn = doc.createElement("button");
  reducedMotionBtn.type = "button";
  reducedMotionBtn.className = "optics-seg-btn";
  reducedMotionBtn.setAttribute("data-motion", "reduced");
  reducedMotionBtn.textContent = "减弱";

  listen(fullMotionBtn, "click", () => {
    void controller.updateSettings({ motionLevel: "full" });
  });
  listen(reducedMotionBtn, "click", () => {
    void controller.updateSettings({ motionLevel: "reduced" });
  });

  motionSeg.appendChild(fullMotionBtn);
  motionSeg.appendChild(reducedMotionBtn);
  motionRow.appendChild(motionMeta);
  motionRow.appendChild(motionSeg);

  // Code ligatures toggle
  const ligRow = doc.createElement("div");
  ligRow.className = "optics-toggle-row";
  const ligMeta = doc.createElement("div");
  ligMeta.className = "optics-toggle-meta";
  const ligTitle = doc.createElement("span");
  ligTitle.className = "optics-toggle-title";
  ligTitle.textContent = "代码字体连字 (Ligatures)";
  const ligDesc = doc.createElement("span");
  ligDesc.className = "optics-toggle-desc";
  ligDesc.textContent = "控制等宽代码块中的 =>、!==、=== 等连字渲染";
  ligMeta.appendChild(ligTitle);
  ligMeta.appendChild(ligDesc);

  const ligToggle = doc.createElement("input");
  ligToggle.type = "checkbox";
  ligToggle.setAttribute("data-setting-key", "codeLigatures");
  listen(ligToggle, "change", () => {
    void controller.updateSettings({ codeLigatures: Boolean(ligToggle.checked) });
  });

  ligRow.appendChild(ligMeta);
  ligRow.appendChild(ligToggle);

  togglesWrap.appendChild(motionRow);
  togglesWrap.appendChild(ligRow);
  prefSection.appendChild(prefHead);
  prefSection.appendChild(togglesWrap);
  root.appendChild(prefSection);

  // --- Sync UI from state ---
  const update = () => {
    const { settings, resolvedTheme, customWallpaper } = controller.getState();
    const mode = resolvedTheme === "light" ? "light" : "dark";

    subEl.textContent = `当前宿主模式：${mode === "light" ? "浅色" : "深色"} · 实时生效，停用后自动恢复原生样式`;

    for (const { card, swatchesEl, preset } of presetCards.values()) {
      card.setAttribute("data-active", String(settings.preset === preset.id));
      swatchesEl.textContent = "";
      for (const color of preset.swatches[mode]) {
        const dot = doc.createElement("span");
        dot.className = "optics-swatch";
        dot.style.background = color;
        swatchesEl.appendChild(dot);
      }
    }

    for (const { card, thumb, wp } of wpCards.values()) {
      card.setAttribute("data-active", String(settings.wallpaper === wp.id));
      thumb.style.background = wp.preview[mode];
    }

    customCard.setAttribute("data-active", String(settings.wallpaper === "custom"));
    if (customWallpaper?.dataUrl) {
      customThumb.style.backgroundImage = `url("${customWallpaper.dataUrl}")`;
      customThumb.textContent = "";
      customDesc.textContent = customWallpaper.name || "已保存自定义图片";
      clearWpBtn.disabled = false;
    } else {
      customThumb.style.backgroundImage = "none";
      customThumb.style.background = "var(--bg-subtle, #141923)";
      customThumb.textContent = "点击上传";
      customDesc.textContent = "本地上传并离线持久化";
      clearWpBtn.disabled = true;
    }

    surfaceSlider.input.value = String(settings.surfaceOpacity);
    surfaceSlider.valSpan.textContent = `${settings.surfaceOpacity}%`;
    blurSlider.input.value = String(settings.backdropBlur);
    blurSlider.valSpan.textContent = `${settings.backdropBlur}px`;
    wpOpacitySlider.input.value = String(settings.wallpaperOpacity);
    wpOpacitySlider.valSpan.textContent = `${settings.wallpaperOpacity}%`;

    fullMotionBtn.setAttribute("data-active", String(settings.motionLevel !== "reduced"));
    reducedMotionBtn.setAttribute("data-active", String(settings.motionLevel === "reduced"));
    ligToggle.checked = Boolean(settings.codeLigatures);
  };

  update();
  container.appendChild(root);

  const teardown = () => {
    for (const off of listeners.splice(0)) {
      off();
    }
    if (root.parentNode) {
      root.parentNode.removeChild(root);
    }
  };

  return { update, teardown };
}
