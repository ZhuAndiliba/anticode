import { RotateCcw, Terminal as TerminalIcon, Type } from "lucide-solid";
import { For, createEffect, createMemo, createSignal } from "solid-js";
import {
  buildCodeFontFamily,
  buildTerminalFontFamily,
  CODE_FONT_SIZE_MAX,
  CODE_FONT_SIZE_MIN,
  CODE_LINE_HEIGHT_MAX,
  CODE_LINE_HEIGHT_MIN,
  DEFAULT_CODE_FONT_SETTINGS,
  DEFAULT_TERMINAL_SETTINGS,
  isDefaultCodeFontSettings,
  isDefaultTerminalSettings,
  normalizeCodeFontSettings,
  normalizeTerminalSettings,
  sanitizeFontFamilyInput,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_LINE_HEIGHT_MAX,
  TERMINAL_LINE_HEIGHT_MIN,
  TERMINAL_SCROLLBACK_MAX,
  TERMINAL_SCROLLBACK_MIN,
  type CodeFontSettings,
  type TerminalCursorStyle,
  type TerminalSettings,
} from "../lib/editorTerminalSettings";
import { settingsEditorTerminalText as zh } from "../locales/zh-CN";
import type { AppSettings } from "../types";
import { ICON_SIZE } from "./ui";

export type SettingsEditorTerminalCardsProps = {
  settings: AppSettings;
  savingSettings: boolean;
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<void>;
};

const CODE_FONT_PRESETS = [
  { label: zh.codeFontPresetDefault, value: "" },
  { label: "JetBrains Mono", value: "JetBrains Mono" },
  { label: "Fira Code", value: "Fira Code" },
  { label: "Cascadia Code", value: "Cascadia Code" },
  { label: "Sarasa Mono SC", value: "Sarasa Mono SC" },
  { label: "IBM Plex Mono", value: "IBM Plex Mono" },
] as const;

const TERMINAL_FONT_PRESETS = [
  { label: zh.terminalFontPresetFollow, value: "" },
  { label: "MesloLGS NF", value: "MesloLGS NF" },
  { label: "JetBrainsMono Nerd Font", value: "JetBrainsMono Nerd Font" },
  { label: "CaskaydiaCove Nerd Font", value: "CaskaydiaCove Nerd Font" },
  { label: "FiraCode Nerd Font", value: "FiraCode Nerd Font" },
] as const;

const CURSOR_STYLE_OPTIONS: readonly { value: TerminalCursorStyle; label: string }[] = [
  { value: "block", label: zh.cursorBlock },
  { value: "underline", label: zh.cursorUnderline },
  { value: "bar", label: zh.cursorBar },
];

const SCROLLBACK_PRESETS = [1000, 5000, 10000, 20000, 50000] as const;

export function SettingsEditorTerminalCards(props: SettingsEditorTerminalCardsProps) {
  const codeCfg = createMemo<CodeFontSettings>(
    () => normalizeCodeFontSettings(props.settings),
    DEFAULT_CODE_FONT_SETTINGS,
    {
      equals: (a, b) =>
        a.codeFontFamily === b.codeFontFamily &&
        a.codeFontSize === b.codeFontSize &&
        a.codeLineHeight === b.codeLineHeight &&
        a.codeFontLigatures === b.codeFontLigatures,
    },
  );
  const termCfg = createMemo<TerminalSettings>(
    () => normalizeTerminalSettings(props.settings),
    DEFAULT_TERMINAL_SETTINGS,
    {
      equals: (a, b) =>
        a.terminalFontFamily === b.terminalFontFamily &&
        a.terminalFontSize === b.terminalFontSize &&
        a.terminalLineHeight === b.terminalLineHeight &&
        a.terminalCursorStyle === b.terminalCursorStyle &&
        a.terminalCursorBlink === b.terminalCursorBlink &&
        a.terminalScrollback === b.terminalScrollback,
    },
  );

  // Local draft signals allow smooth live preview while typing/dragging before committing to backend.
  const [codeFontDraft, setCodeFontDraft] = createSignal(codeCfg().codeFontFamily);
  const [codeSizeDraft, setCodeSizeDraft] = createSignal(codeCfg().codeFontSize);
  const [codeLineHeightDraft, setCodeLineHeightDraft] = createSignal(codeCfg().codeLineHeight);

  const [termFontDraft, setTermFontDraft] = createSignal(termCfg().terminalFontFamily);
  const [termSizeDraft, setTermSizeDraft] = createSignal(termCfg().terminalFontSize);
  const [termLineHeightDraft, setTermLineHeightDraft] = createSignal(termCfg().terminalLineHeight);
  const [termScrollbackDraft, setTermScrollbackDraft] = createSignal(String(termCfg().terminalScrollback));

  createEffect(() => {
    const cfg = codeCfg();
    setCodeFontDraft(cfg.codeFontFamily);
    setCodeSizeDraft(cfg.codeFontSize);
    setCodeLineHeightDraft(cfg.codeLineHeight);
  });

  createEffect(() => {
    const cfg = termCfg();
    setTermFontDraft(cfg.terminalFontFamily);
    setTermSizeDraft(cfg.terminalFontSize);
    setTermLineHeightDraft(cfg.terminalLineHeight);
    setTermScrollbackDraft(String(cfg.terminalScrollback));
  });

  const previewCodeFontStack = createMemo(() => buildCodeFontFamily(codeFontDraft()));
  const previewTerminalFontStack = createMemo(() =>
    buildTerminalFontFamily(termFontDraft(), codeFontDraft()),
  );

  function commitCodeFontFamily(raw = codeFontDraft()) {
    const sanitized = sanitizeFontFamilyInput(raw);
    setCodeFontDraft(sanitized);
    if (sanitized !== codeCfg().codeFontFamily) {
      void props.onUpdateSettings({ codeFontFamily: sanitized });
    }
  }

  function commitCodeFontSize(raw: number) {
    const normalized = normalizeCodeFontSettings({ codeFontSize: raw }).codeFontSize;
    setCodeSizeDraft(normalized);
    if (normalized !== codeCfg().codeFontSize) {
      void props.onUpdateSettings({ codeFontSize: normalized });
    }
  }

  function commitCodeLineHeight(raw: number) {
    const normalized = normalizeCodeFontSettings({ codeLineHeight: raw }).codeLineHeight;
    setCodeLineHeightDraft(normalized);
    if (normalized !== codeCfg().codeLineHeight) {
      void props.onUpdateSettings({ codeLineHeight: normalized });
    }
  }

  function resetCodeFontDefaults() {
    void props.onUpdateSettings({ ...DEFAULT_CODE_FONT_SETTINGS });
  }

  function commitTerminalFontFamily(raw = termFontDraft()) {
    const sanitized = sanitizeFontFamilyInput(raw);
    setTermFontDraft(sanitized);
    if (sanitized !== termCfg().terminalFontFamily) {
      void props.onUpdateSettings({ terminalFontFamily: sanitized });
    }
  }

  function commitTerminalFontSize(raw: number) {
    const normalized = normalizeTerminalSettings({ terminalFontSize: raw }).terminalFontSize;
    setTermSizeDraft(normalized);
    if (normalized !== termCfg().terminalFontSize) {
      void props.onUpdateSettings({ terminalFontSize: normalized });
    }
  }

  function commitTerminalLineHeight(raw: number) {
    const normalized = normalizeTerminalSettings({ terminalLineHeight: raw }).terminalLineHeight;
    setTermLineHeightDraft(normalized);
    if (normalized !== termCfg().terminalLineHeight) {
      void props.onUpdateSettings({ terminalLineHeight: normalized });
    }
  }

  function commitTerminalScrollback(rawStr = termScrollbackDraft()) {
    const parsed = Number.parseInt(rawStr.trim(), 10);
    const normalized = Number.isFinite(parsed)
      ? normalizeTerminalSettings({ terminalScrollback: parsed }).terminalScrollback
      : termCfg().terminalScrollback;
    setTermScrollbackDraft(String(normalized));
    if (normalized !== termCfg().terminalScrollback) {
      void props.onUpdateSettings({ terminalScrollback: normalized });
    }
  }

  function resetTerminalDefaults() {
    void props.onUpdateSettings({ ...DEFAULT_TERMINAL_SETTINGS });
  }

  return (
    <>
      {/* 代码字体（Code / Editor） */}
      <div class="settings-card" id="settings-card-code-font">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <Type size={ICON_SIZE.md} />
            <div>
              <h3>{zh.codeCardTitle}</h3>
              <p>{zh.codeCardSubtitle}</p>
            </div>
          </div>
          <button
            type="button"
            class="secondary compact"
            disabled={props.savingSettings || isDefaultCodeFontSettings(codeCfg())}
            onClick={resetCodeFontDefaults}
          >
            <RotateCcw size={ICON_SIZE.xs} />
            {zh.resetDefaults}
          </button>
        </div>

        <div class="general-setting-block">
          <div class="general-setting-info">
            <strong>{zh.codeFontFamilyLabel}</strong>
            <p>{zh.codeFontFamilyDesc}</p>
          </div>
          <div class="settings-font-input-row">
            <input
              type="text"
              class="settings-font-input"
              aria-label={zh.codeFontFamilyLabel}
              placeholder={zh.codeFontFamilyPlaceholder}
              value={codeFontDraft()}
              disabled={props.savingSettings}
              onInput={(e) => setCodeFontDraft(e.currentTarget.value)}
              onBlur={() => commitCodeFontFamily()}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitCodeFontFamily();
                }
              }}
            />
          </div>
          <div class="general-preset-row" role="group" aria-label={zh.codeFontPresetsAria}>
            <For each={CODE_FONT_PRESETS}>
              {(preset) => (
                <button
                  type="button"
                  class="general-preset-btn"
                  classList={{ active: codeFontDraft().trim().toLowerCase() === preset.value.toLowerCase() }}
                  aria-pressed={codeFontDraft().trim().toLowerCase() === preset.value.toLowerCase()}
                  disabled={props.savingSettings}
                  onClick={() => commitCodeFontFamily(preset.value)}
                >
                  {preset.label}
                </button>
              )}
            </For>
          </div>
        </div>

        <div class="general-divider" />

        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>{zh.codeFontSizeLabel}</strong>
            <p>{zh.codeFontSizeDesc}</p>
          </div>
          <div class="general-range-control">
            <input
              type="range"
              min={CODE_FONT_SIZE_MIN}
              max={CODE_FONT_SIZE_MAX}
              step="0.5"
              aria-label={zh.codeFontSizeLabel}
              value={codeSizeDraft()}
              disabled={props.savingSettings}
              onInput={(e) => setCodeSizeDraft(Number(e.currentTarget.value))}
              onChange={(e) => commitCodeFontSize(Number(e.currentTarget.value))}
            />
            <span class="general-range-badge">{codeSizeDraft()}px</span>
          </div>
        </div>

        <div class="general-divider" />

        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>{zh.codeLineHeightLabel}</strong>
            <p>{zh.codeLineHeightDesc}</p>
          </div>
          <div class="general-range-control">
            <input
              type="range"
              min={CODE_LINE_HEIGHT_MIN}
              max={CODE_LINE_HEIGHT_MAX}
              step="0.05"
              aria-label={zh.codeLineHeightLabel}
              value={codeLineHeightDraft()}
              disabled={props.savingSettings}
              onInput={(e) => setCodeLineHeightDraft(Number(e.currentTarget.value))}
              onChange={(e) => commitCodeLineHeight(Number(e.currentTarget.value))}
            />
            <span class="general-range-badge">{codeLineHeightDraft().toFixed(2)}</span>
          </div>
        </div>

        <div class="general-divider" />

        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>{zh.codeLigaturesLabel}</strong>
            <p>{zh.codeLigaturesDesc}</p>
          </div>
          <label class="switch" aria-label={zh.codeLigaturesLabel}>
            <input
              type="checkbox"
              checked={codeCfg().codeFontLigatures}
              disabled={props.savingSettings}
              onChange={(e) =>
                void props.onUpdateSettings({ codeFontLigatures: e.currentTarget.checked })
              }
            />
            <span class="switch-slider" />
          </label>
        </div>

        <div class="general-divider" />

        <div class="settings-code-preview" aria-label={zh.codePreviewLabel}>
          <div class="settings-code-preview-head">
            <span>{zh.codePreviewLabel}</span>
            <span class="settings-code-preview-meta">
              {codeSizeDraft()}px · {codeLineHeightDraft().toFixed(2)} ·{" "}
              {codeCfg().codeFontLigatures ? zh.ligaturesOn : zh.ligaturesOff}
            </span>
          </div>
          <pre
            class="settings-code-preview-body"
            style={{
              "font-family": previewCodeFontStack(),
              "font-size": `${codeSizeDraft()}px`,
              "line-height": String(codeLineHeightDraft()),
              "font-variant-ligatures": codeCfg().codeFontLigatures ? "normal" : "none",
            }}
          >
            <code>
              <span class="preview-tok-comment">{"// Ligatures: => !== === <= >= ->"}</span>
              {"\n"}
              <span class="preview-tok-keyword">const</span>{" "}
              <span class="preview-tok-fn">clampFont</span> = (size:{" "}
              <span class="preview-tok-type">number</span>):{" "}
              <span class="preview-tok-type">number</span> =&gt;{"\n"}
              {"  "}size !== <span class="preview-tok-number">0</span> &amp;&amp; size &lt;={" "}
              <span class="preview-tok-number">24</span> ? size :{" "}
              <span class="preview-tok-number">13</span>;{"\n"}
              <span class="preview-tok-keyword">export</span>{" "}
              <span class="preview-tok-keyword">const</span> status ={" "}
              <span class="preview-tok-string">"ready -&gt; ok"</span>;
            </code>
          </pre>
        </div>
      </div>

      {/* 终端配置（Terminal） */}
      <div class="settings-card" id="settings-card-terminal">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <TerminalIcon size={ICON_SIZE.md} />
            <div>
              <h3>{zh.terminalCardTitle}</h3>
              <p>{zh.terminalCardSubtitle}</p>
            </div>
          </div>
          <button
            type="button"
            class="secondary compact"
            disabled={props.savingSettings || isDefaultTerminalSettings(termCfg())}
            onClick={resetTerminalDefaults}
          >
            <RotateCcw size={ICON_SIZE.xs} />
            {zh.resetDefaults}
          </button>
        </div>

        <div class="general-setting-block">
          <div class="general-setting-info">
            <strong>{zh.terminalFontFamilyLabel}</strong>
            <p>{zh.terminalFontFamilyDesc}</p>
          </div>
          <div class="settings-font-input-row">
            <input
              type="text"
              class="settings-font-input"
              aria-label={zh.terminalFontFamilyLabel}
              placeholder={zh.terminalFontFamilyPlaceholder}
              value={termFontDraft()}
              disabled={props.savingSettings}
              onInput={(e) => setTermFontDraft(e.currentTarget.value)}
              onBlur={() => commitTerminalFontFamily()}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitTerminalFontFamily();
                }
              }}
            />
          </div>
          <div class="general-preset-row" role="group" aria-label={zh.terminalFontPresetsAria}>
            <For each={TERMINAL_FONT_PRESETS}>
              {(preset) => (
                <button
                  type="button"
                  class="general-preset-btn"
                  classList={{ active: termFontDraft().trim().toLowerCase() === preset.value.toLowerCase() }}
                  aria-pressed={termFontDraft().trim().toLowerCase() === preset.value.toLowerCase()}
                  disabled={props.savingSettings}
                  onClick={() => commitTerminalFontFamily(preset.value)}
                >
                  {preset.label}
                </button>
              )}
            </For>
          </div>
        </div>

        <div class="general-divider" />

        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>{zh.terminalFontSizeLabel}</strong>
            <p>{zh.terminalFontSizeDesc}</p>
          </div>
          <div class="general-range-control">
            <input
              type="range"
              min={TERMINAL_FONT_SIZE_MIN}
              max={TERMINAL_FONT_SIZE_MAX}
              step="0.5"
              aria-label={zh.terminalFontSizeLabel}
              value={termSizeDraft()}
              disabled={props.savingSettings}
              onInput={(e) => setTermSizeDraft(Number(e.currentTarget.value))}
              onChange={(e) => commitTerminalFontSize(Number(e.currentTarget.value))}
            />
            <span class="general-range-badge">{termSizeDraft()}px</span>
          </div>
        </div>

        <div class="general-divider" />

        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>{zh.terminalLineHeightLabel}</strong>
            <p>{zh.terminalLineHeightDesc}</p>
          </div>
          <div class="general-range-control">
            <input
              type="range"
              min={TERMINAL_LINE_HEIGHT_MIN}
              max={TERMINAL_LINE_HEIGHT_MAX}
              step="0.02"
              aria-label={zh.terminalLineHeightLabel}
              value={termLineHeightDraft()}
              disabled={props.savingSettings}
              onInput={(e) => setTermLineHeightDraft(Number(e.currentTarget.value))}
              onChange={(e) => commitTerminalLineHeight(Number(e.currentTarget.value))}
            />
            <span class="general-range-badge">{termLineHeightDraft().toFixed(2)}</span>
          </div>
        </div>

        <div class="general-divider" />

        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>{zh.terminalCursorStyleLabel}</strong>
            <p>{zh.terminalCursorStyleDesc}</p>
          </div>
          <div
            class="settings-cursor-segment"
            role="radiogroup"
            aria-label={zh.terminalCursorStyleLabel}
          >
            <For each={CURSOR_STYLE_OPTIONS}>
              {(opt) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={termCfg().terminalCursorStyle === opt.value}
                  class="settings-cursor-option"
                  classList={{ active: termCfg().terminalCursorStyle === opt.value }}
                  disabled={props.savingSettings}
                  onClick={() => void props.onUpdateSettings({ terminalCursorStyle: opt.value })}
                >
                  <span class={`cursor-glyph cursor-glyph-${opt.value}`} aria-hidden="true" />
                  <span>{opt.label}</span>
                </button>
              )}
            </For>
          </div>
        </div>

        <div class="general-divider" />

        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>{zh.terminalCursorBlinkLabel}</strong>
            <p>{zh.terminalCursorBlinkDesc}</p>
          </div>
          <label class="switch" aria-label={zh.terminalCursorBlinkLabel}>
            <input
              type="checkbox"
              checked={termCfg().terminalCursorBlink}
              disabled={props.savingSettings}
              onChange={(e) =>
                void props.onUpdateSettings({ terminalCursorBlink: e.currentTarget.checked })
              }
            />
            <span class="switch-slider" />
          </label>
        </div>

        <div class="general-divider" />

        <div class="general-setting-block">
          <div class="general-setting-row">
            <div class="general-setting-info">
              <strong>{zh.terminalScrollbackLabel}</strong>
              <p>{zh.terminalScrollbackDesc}</p>
            </div>
            <div class="general-number-field">
              <input
                type="number"
                min={TERMINAL_SCROLLBACK_MIN}
                max={TERMINAL_SCROLLBACK_MAX}
                step="500"
                aria-label={zh.terminalScrollbackLabel}
                value={termScrollbackDraft()}
                disabled={props.savingSettings}
                onInput={(e) => setTermScrollbackDraft(e.currentTarget.value)}
                onBlur={() => commitTerminalScrollback()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitTerminalScrollback();
                  }
                }}
              />
              <span class="general-number-unit">{zh.scrollbackUnit}</span>
            </div>
          </div>
          <div class="general-preset-row" role="group" aria-label={zh.scrollbackPresetsAria}>
            <For each={SCROLLBACK_PRESETS}>
              {(lines) => (
                <button
                  type="button"
                  class="general-preset-btn"
                  classList={{ active: termCfg().terminalScrollback === lines }}
                  aria-pressed={termCfg().terminalScrollback === lines}
                  disabled={props.savingSettings}
                  onClick={() => void props.onUpdateSettings({ terminalScrollback: lines })}
                >
                  {lines.toLocaleString()} {zh.scrollbackUnit}
                </button>
              )}
            </For>
          </div>
        </div>

        <div class="general-divider" />

        <div class="settings-term-preview" aria-label={zh.terminalPreviewLabel}>
          <div class="settings-code-preview-head">
            <span>{zh.terminalPreviewLabel}</span>
            <span class="settings-code-preview-meta">
              {termSizeDraft()}px · {termLineHeightDraft().toFixed(2)} · {termCfg().terminalScrollback} {zh.scrollbackUnit}
            </span>
          </div>
          <div
            class="settings-term-preview-body"
            style={{
              "font-family": previewTerminalFontStack(),
              "font-size": `${termSizeDraft()}px`,
              "line-height": String(termLineHeightDraft()),
            }}
          >
            <div>
              <span class="term-preview-dir">~/workspace</span>{" "}
              <span class="term-preview-branch">main</span>{" "}
              <span class="term-preview-prompt">❯</span>{" "}
              <span>cargo test --lib</span>
              <span
                class={`settings-term-preview-cursor style-${termCfg().terminalCursorStyle}`}
                classList={{ blink: termCfg().terminalCursorBlink }}
                aria-hidden="true"
              >
                &nbsp;
              </span>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
