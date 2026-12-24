// Christmas Swarm Skin Settings Panel (zero external dependencies)

import {
  DELIVERY_OPTIONS,
  PRESET_META,
  SNOWFALL_OPTIONS,
} from "./skin.mjs";

export const PANEL_STYLE_ID = "ag-swarm-christmas-panel-style";

const PANEL_CSS = `
.xmas-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  font-size: 13px;
  color: var(--text-primary, #e6edf3);
}
.xmas-hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid rgba(246, 201, 91, 0.28);
  background: linear-gradient(135deg, rgba(22, 42, 72, 0.72), rgba(29, 76, 52, 0.45), rgba(180, 44, 52, 0.35));
}
.xmas-hero-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: inherit;
}
.xmas-hero-sub {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--text-secondary, #9aa4b2);
}
.xmas-reset-btn {
  flex: none;
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid var(--border-default, rgba(255, 255, 255, 0.16));
  background: var(--bg-surface, rgba(255, 255, 255, 0.06));
  color: var(--text-primary, #e6edf3);
  font-size: 12px;
  cursor: pointer;
}
.xmas-reset-btn:hover {
  border-color: var(--accent, #e05256);
}
.xmas-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.xmas-section-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary, #9aa4b2);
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
  border-radius: 9px;
  border: 1px solid var(--border-default, rgba(255, 255, 255, 0.12));
  background: var(--bg-surface, rgba(255, 255, 255, 0.04));
  color: inherit;
  cursor: pointer;
}
.xmas-preset-card.active {
  border-color: var(--accent, #e05256);
  box-shadow: 0 0 0 1px var(--accent, #e05256);
}
.xmas-preset-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-weight: 600;
  font-size: 13px;
}
.xmas-swatches {
  display: inline-flex;
  gap: 4px;
}
.xmas-swatch {
  width: 10px;
  height: 10px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.25);
}
.xmas-preset-sub {
  font-size: 11px;
  color: var(--text-muted, #8b95a5);
}
.xmas-pill-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.xmas-pill {
  padding: 5px 11px;
  border-radius: 999px;
  border: 1px solid var(--border-default, rgba(255, 255, 255, 0.14));
  background: var(--bg-surface, rgba(255, 255, 255, 0.04));
  color: var(--text-secondary, #9aa4b2);
  font-size: 12px;
  cursor: pointer;
}
.xmas-pill.active {
  border-color: var(--accent, #e05256);
  background: var(--accent-soft, rgba(224, 82, 86, 0.16));
  color: var(--text-primary, #ffffff);
  font-weight: 600;
}
.xmas-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 11px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
  background: var(--bg-surface, rgba(255, 255, 255, 0.03));
}
.xmas-toggle-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.xmas-toggle-title {
  font-size: 13px;
  font-weight: 500;
}
.xmas-toggle-desc {
  font-size: 11px;
  color: var(--text-muted, #8b95a5);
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
    btn.appendChild(el(doc, "span", "xmas-preset-sub", preset.subtitle));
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
    "仅影响蜂巢侧栏卡片，不改变全局应用主题",
  );

  container.textContent = "";
  container.appendChild(root);

  const update = () => {
    const { settings } = controller.getState();
    for (const [id, btn] of presetButtons) {
      const active = settings.preset === id;
      btn.className = active ? "xmas-preset-card active" : "xmas-preset-card";
      btn.setAttribute("aria-pressed", String(active));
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
