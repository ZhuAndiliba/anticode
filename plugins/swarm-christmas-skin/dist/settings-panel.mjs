// Christmas Swarm Skin Settings Panel (zero external dependencies)

import {
  DELIVERY_OPTIONS,
  PRESET_META,
  SNOWFALL_OPTIONS,
  resolveEffectivePreset,
} from "./skin.mjs";

export const PANEL_STYLE_ID = "ag-swarm-christmas-panel-style";

const PANEL_CSS = `
.xmas-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  font-size: var(--text-base, 13px);
  color: var(--text-primary);
}
.xmas-hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: var(--radius-lg, 12px);
  border: 1px solid color-mix(in srgb, var(--border-default) 65%, rgba(246, 201, 91, 0.45));
  background: linear-gradient(
    135deg,
    color-mix(in srgb, var(--bg-subtle) 82%, rgba(28, 62, 102, 0.36)) 0%,
    color-mix(in srgb, var(--bg-subtle) 82%, rgba(30, 92, 58, 0.34)) 58%,
    color-mix(in srgb, var(--bg-subtle) 84%, rgba(185, 52, 58, 0.28)) 100%
  );
}
.xmas-hero-title {
  margin: 0;
  font-size: var(--text-md, 14px);
  font-weight: 600;
  color: var(--text-primary);
}
.xmas-hero-sub {
  margin: 3px 0 0;
  font-size: var(--text-sm, 12px);
  color: var(--text-secondary);
}
.xmas-reset-btn {
  flex: none;
  padding: 5px 10px;
  border-radius: var(--radius-sm, 6px);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: var(--text-sm, 12px);
  cursor: pointer;
}
.xmas-reset-btn:hover {
  border-color: var(--accent);
}
.xmas-reset-btn:focus-visible,
.xmas-preset-card:focus-visible,
.xmas-pill:focus-visible {
  outline: var(--focus-outline, 2px solid var(--accent));
  outline-offset: var(--focus-offset, 2px);
}
.xmas-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.xmas-section-label {
  font-size: var(--text-sm, 12px);
  font-weight: 600;
  color: var(--text-secondary);
}
.xmas-preset-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.xmas-preset-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  text-align: left;
  border-radius: var(--radius-md, 8px);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  color: inherit;
  cursor: pointer;
}
.xmas-preset-card[data-preset-id="auto"] {
  grid-column: 1 / -1;
}
.xmas-preset-card.active {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent);
}
.xmas-preset-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-weight: 600;
  font-size: var(--text-base, 13px);
}
.xmas-swatches {
  display: inline-flex;
  gap: 4px;
}
.xmas-swatch {
  width: 10px;
  height: 10px;
  border-radius: var(--radius-pill, 999px);
  border: 1px solid var(--border-strong, rgba(128, 128, 128, 0.3));
}
.xmas-preset-sub {
  font-size: var(--text-xs, 11px);
  color: var(--text-muted);
}
.xmas-pill-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.xmas-pill {
  padding: 5px 11px;
  border-radius: var(--radius-pill, 999px);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: var(--text-sm, 12px);
  cursor: pointer;
}
.xmas-pill.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--text-primary);
  font-weight: 600;
}
.xmas-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 11px;
  border-radius: var(--radius-md, 8px);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}
.xmas-toggle-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.xmas-toggle-title {
  font-size: var(--text-base, 13px);
  font-weight: 500;
}
.xmas-toggle-desc {
  font-size: var(--text-xs, 11px);
  color: var(--text-muted);
}
`;

function ensureStyle(doc) {
  if (!doc || !doc.head) return;
  if (doc.getElementById(PANEL_STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = PANEL_STYLE_ID;
  style.textContent = PANEL_CSS;
  doc.head.appendChild(style);
}

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function mountSettingsPanel(container, controller) {
  const doc = container.ownerDocument;
  ensureStyle(doc);

  const root = el(doc, "div", "xmas-panel");
  const listeners = [];
  const bind = (node, type, fn) => {
    node.addEventListener(type, fn);
    listeners.push(() => node.removeEventListener(type, fn));
  };

  // Hero header
  const hero = el(doc, "div", "xmas-hero");
  const heroCopy = el(doc, "div");
  heroCopy.appendChild(el(doc, "h4", "xmas-hero-title", "❄ 蜂巢圣诞皮肤"));
  heroCopy.appendChild(
    el(doc, "p", "xmas-hero-sub", "实时应用于蜂巢协作面板与 3D 蜂群花园，停用插件即恢复原貌。"),
  );
  const resetBtn = el(doc, "button", "xmas-reset-btn", "恢复默认");
  resetBtn.type = "button";
  bind(resetBtn, "click", () => void controller.resetDefaults());
  hero.appendChild(heroCopy);
  hero.appendChild(resetBtn);
  root.appendChild(hero);

  // Preset selector
  const presetSection = el(doc, "div", "xmas-section");
  presetSection.appendChild(el(doc, "span", "xmas-section-label", "圣诞氛围预设"));
  const presetGrid = el(doc, "div", "xmas-preset-grid");
  const presetButtons = new Map();
  let autoPresetSubEl = null;

  for (const preset of PRESET_META) {
    const btn = el(doc, "button", "xmas-preset-card");
    btn.type = "button";
    btn.setAttribute("data-preset-id", preset.id);
    const head = el(doc, "div", "xmas-preset-head");
    head.appendChild(el(doc, "span", "", preset.name));
    const swatches = el(doc, "span", "xmas-swatches");
    for (const hex of preset.swatches) {
      const dot = el(doc, "span", "xmas-swatch");
      dot.style.backgroundColor = hex;
      swatches.appendChild(dot);
    }
    head.appendChild(swatches);
    btn.appendChild(head);
    const subEl = el(doc, "span", "xmas-preset-sub", preset.subtitle);
    if (preset.id === "auto") {
      autoPresetSubEl = subEl;
    }
    btn.appendChild(subEl);
    bind(btn, "click", () => void controller.updateSettings({ preset: preset.id }));
    presetButtons.set(preset.id, btn);
    presetGrid.appendChild(btn);
  }
  presetSection.appendChild(presetGrid);
  root.appendChild(presetSection);

  // Snowfall selector
  const snowSection = el(doc, "div", "xmas-section");
  snowSection.appendChild(el(doc, "span", "xmas-section-label", "3D 飘雪强度"));
  const snowRow = el(doc, "div", "xmas-pill-row");
  const snowButtons = new Map();
  for (const opt of SNOWFALL_OPTIONS) {
    const btn = el(doc, "button", "xmas-pill", opt.label);
    btn.type = "button";
    btn.setAttribute("data-snowfall", opt.id);
    bind(btn, "click", () => void controller.updateSettings({ snowfall: opt.id }));
    snowButtons.set(opt.id, btn);
    snowRow.appendChild(btn);
  }
  snowSection.appendChild(snowRow);
  root.appendChild(snowSection);

  // Delivery selector
  const deliverySection = el(doc, "div", "xmas-section");
  deliverySection.appendChild(el(doc, "span", "xmas-section-label", "传话投递外观"));
  const deliveryRow = el(doc, "div", "xmas-pill-row");
  const deliveryButtons = new Map();
  for (const opt of DELIVERY_OPTIONS) {
    const btn = el(doc, "button", "xmas-pill", opt.label);
    btn.type = "button";
    btn.setAttribute("data-delivery", opt.id);
    bind(btn, "click", () => void controller.updateSettings({ deliveryStyle: opt.id }));
    deliveryButtons.set(opt.id, btn);
    deliveryRow.appendChild(btn);
  }
  deliverySection.appendChild(deliveryRow);
  root.appendChild(deliverySection);

  // Toggles
  function makeToggle(key, title, desc) {
    const row = el(doc, "label", "xmas-toggle-row");
    const copy = el(doc, "span", "xmas-toggle-copy");
    copy.appendChild(el(doc, "span", "xmas-toggle-title", title));
    copy.appendChild(el(doc, "span", "xmas-toggle-desc", desc));
    const input = doc.createElement("input");
    input.type = "checkbox";
    input.setAttribute("data-setting-key", key);
    bind(input, "change", () => {
      void controller.updateSettings({ [key]: Boolean(input.checked) });
    });
    row.appendChild(copy);
    row.appendChild(input);
    root.appendChild(row);
    return input;
  }

  const twinkleInput = makeToggle(
    "twinkleLights",
    "彩灯呼吸闪烁",
    "让蜂巢与圣诞树彩灯呈现柔和节日呼吸光效",
  );
  const outerPanelInput = makeToggle(
    "themeOuterPanel",
    "同时装饰外层蜂巢面板",
    "仅点缀顶栏与红绿金边框，保留壁纸透出且不改变全局主题",
  );

  container.textContent = "";
  container.appendChild(root);

  const update = () => {
    const { settings, resolvedTheme } = controller.getState();
    const effectiveAuto = resolveEffectivePreset("auto", resolvedTheme);
    if (autoPresetSubEl) {
      autoPresetSubEl.textContent =
        effectiveAuto === "winter-day"
          ? "深色自动雪夜彩灯 · 当前浅色已切换为暖冬雪昼"
          : "浅色自动暖冬雪昼 · 当前深色已切换为雪夜彩灯";
    }
    for (const [id, btn] of presetButtons) {
      const active = settings.preset === id;
      btn.className = active ? "xmas-preset-card active" : "xmas-preset-card";
      btn.setAttribute("aria-pressed", String(active));
      if (id === "auto") {
        btn.setAttribute("data-resolved-preset", effectiveAuto);
      }
    }
    for (const [id, btn] of snowButtons) {
      const active = settings.snowfall === id;
      btn.className = active ? "xmas-pill active" : "xmas-pill";
      btn.setAttribute("aria-pressed", String(active));
    }
    for (const [id, btn] of deliveryButtons) {
      const active = settings.deliveryStyle === id;
      btn.className = active ? "xmas-pill active" : "xmas-pill";
      btn.setAttribute("aria-pressed", String(active));
    }
    twinkleInput.checked = Boolean(settings.twinkleLights);
    outerPanelInput.checked = Boolean(settings.themeOuterPanel);
  };

  update();

  const teardown = () => {
    for (const unbind of listeners.splice(0)) {
      try {
        unbind();
      } catch {
        // Ignore teardown errors
      }
    }
    container.textContent = "";
  };

  return { update, teardown };
}
