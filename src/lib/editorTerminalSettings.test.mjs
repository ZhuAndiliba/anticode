import assert from "node:assert/strict";
import test from "node:test";
import {
  applyCustomThemeTokens,
  applyHostThemeTokens,
  clearAllCustomThemeTokensForTest,
  clearCustomThemeTokens,
} from "../theme.ts";
import {
  buildCodeCssTokens,
  buildCodeFontFamily,
  buildFontStack,
  buildMonacoEditorOptions,
  buildTerminalFontFamily,
  buildXTermOptions,
  DEFAULT_CODE_FONT_SETTINGS,
  DEFAULT_EDITOR_TERMINAL_SETTINGS,
  DEFAULT_TERMINAL_SETTINGS,
  formatCssFontToken,
  isDefaultCodeFontSettings,
  isDefaultTerminalSettings,
  normalizeCodeFontSettings,
  normalizeEditorTerminalSettings,
  normalizeTerminalSettings,
  parseFontFamilyList,
  sanitizeFontFamilyInput,
} from "./editorTerminalSettings.ts";

test("normalizeEditorTerminalSettings returns defaults for empty/null/invalid input", () => {
  assert.deepEqual(normalizeEditorTerminalSettings(undefined), DEFAULT_EDITOR_TERMINAL_SETTINGS);
  assert.deepEqual(normalizeEditorTerminalSettings(null), DEFAULT_EDITOR_TERMINAL_SETTINGS);
  assert.deepEqual(
    normalizeEditorTerminalSettings({
      codeFontFamily: "   ",
      codeFontSize: Number.NaN,
      codeLineHeight: Number.POSITIVE_INFINITY,
      codeFontLigatures: undefined,
      terminalFontFamily: "\n\t",
      terminalFontSize: Number.NaN,
      terminalLineHeight: Number.NaN,
      terminalCursorStyle: "invalid",
      terminalCursorBlink: undefined,
      terminalScrollback: Number.NaN,
    }),
    DEFAULT_EDITOR_TERMINAL_SETTINGS,
  );
});

test("normalizeCodeFontSettings and normalizeTerminalSettings clamp numeric bounds and round cleanly", () => {
  const low = normalizeEditorTerminalSettings({
    codeFontSize: 4,
    codeLineHeight: 0.5,
    terminalFontSize: 6.2,
    terminalLineHeight: 0.4,
    terminalScrollback: 10,
    terminalCursorStyle: "UNDERLINE",
  });
  assert.equal(low.codeFontSize, 10);
  assert.equal(low.codeLineHeight, 1.1);
  assert.equal(low.terminalFontSize, 10);
  assert.equal(low.terminalLineHeight, 1.0);
  assert.equal(low.terminalScrollback, 500);
  assert.equal(low.terminalCursorStyle, "underline");

  const high = normalizeEditorTerminalSettings({
    codeFontSize: 48,
    codeLineHeight: 5.5,
    terminalFontSize: 99,
    terminalLineHeight: 9.9,
    terminalScrollback: 999_999,
    terminalCursorStyle: " bar ",
  });
  assert.equal(high.codeFontSize, 24);
  assert.equal(high.codeLineHeight, 2.2);
  assert.equal(high.terminalFontSize, 24);
  assert.equal(high.terminalLineHeight, 2.2);
  assert.equal(high.terminalScrollback, 50_000);
  assert.equal(high.terminalCursorStyle, "bar");

  const precise = normalizeEditorTerminalSettings({
    codeFontSize: 13.54,
    codeLineHeight: 1.567,
    terminalFontSize: 12.56,
    terminalLineHeight: 1.384,
    terminalScrollback: 8192.6,
  });
  assert.equal(precise.codeFontSize, 13.5);
  assert.equal(precise.codeLineHeight, 1.57);
  assert.equal(precise.terminalFontSize, 12.6);
  assert.equal(precise.terminalLineHeight, 1.38);
  assert.equal(precise.terminalScrollback, 8193);
});

test("sanitizeFontFamilyInput strips unsafe CSS characters and enforces max length", () => {
  assert.equal(
    sanitizeFontFamilyInput('  "Fira Code"; } body { display: none;  '),
    '"Fira Code" body display: none',
  );
  assert.equal(sanitizeFontFamilyInput("MesloLGS NF\n<script>"), "MesloLGS NF script");
  const long = "A".repeat(400);
  assert.equal(sanitizeFontFamilyInput(long).length, 256);
});

test("formatCssFontToken quotes multi-word, digit-leading, and CSS-reserved names while leaving generics unquoted", () => {
  assert.equal(formatCssFontToken("monospace"), "monospace");
  assert.equal(formatCssFontToken("UI-Monospace"), "ui-monospace");
  assert.equal(formatCssFontToken("Menlo"), "Menlo");
  assert.equal(formatCssFontToken("SFMono-Regular"), "SFMono-Regular");
  assert.equal(formatCssFontToken("JetBrains Mono"), '"JetBrains Mono"');
  assert.equal(formatCssFontToken("MesloLGS NF"), '"MesloLGS NF"');
  assert.equal(formatCssFontToken("0xProto"), '"0xProto"');
  assert.equal(formatCssFontToken("Sarasa Mono SC"), '"Sarasa Mono SC"');
  assert.equal(formatCssFontToken("inherit"), '"inherit"');
  assert.equal(formatCssFontToken("Initial"), '"Initial"');
  assert.equal(formatCssFontToken("unset"), '"unset"');
  assert.equal(formatCssFontToken("revert"), '"revert"');
  assert.equal(formatCssFontToken("revert-layer"), '"revert-layer"');
  assert.equal(formatCssFontToken("default"), '"default"');
});

test("parseFontFamilyList handles mixed quotes, commas, and whitespace", () => {
  assert.deepEqual(
    parseFontFamilyList(`'MesloLGS NF', "JetBrainsMono Nerd Font", Cascadia Code, , Consolas`),
    ["MesloLGS NF", "JetBrainsMono Nerd Font", "Cascadia Code", "Consolas"],
  );
});

test("buildCodeFontFamily prepends custom fonts, deduplicates case-insensitively, and keeps monospace last", () => {
  const defaultStack = buildCodeFontFamily("");
  assert.equal(
    defaultStack,
    '"JetBrains Mono", "Fira Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
  );

  const customStack = buildCodeFontFamily("Cascadia Code, fira code, Menlo");
  assert.equal(
    customStack,
    '"Cascadia Code", "fira code", Menlo, "JetBrains Mono", ui-monospace, SFMono-Regular, Monaco, Consolas, "Liberation Mono", monospace',
  );

  const onlyMonospace = buildFontStack("monospace");
  assert.equal(onlyMonospace, "monospace");
});

test("buildTerminalFontFamily prioritizes Nerd Fonts ahead of ui-monospace and falls back to codeFontFamily", () => {
  // Nerd Font placed ahead of ui-monospace
  const nerdStack = buildTerminalFontFamily("MesloLGS NF", "Cascadia Code");
  assert.ok(nerdStack.startsWith('"MesloLGS NF", "Cascadia Code", '));
  assert.ok(nerdStack.indexOf('"MesloLGS NF"') < nerdStack.indexOf("ui-monospace"));

  // Empty terminalFontFamily falls back to codeFontFamily ahead of ui-monospace
  const fallbackToCode = buildTerminalFontFamily("", "JetBrainsMono Nerd Font");
  assert.ok(fallbackToCode.startsWith('"JetBrainsMono Nerd Font", '));
  assert.ok(fallbackToCode.indexOf('"JetBrainsMono Nerd Font"') < fallbackToCode.indexOf("ui-monospace"));

  // Both empty -> default stack
  assert.equal(buildTerminalFontFamily("", ""), buildCodeFontFamily(""));
});

test("buildCodeCssTokens omits default token overrides so theme plugins stay composable", () => {
  const defTokens = buildCodeCssTokens(DEFAULT_CODE_FONT_SETTINGS);
  assert.deepEqual(defTokens, {
    "--font-mono": null,
    "--code-font-size": null,
    "--code-line-height": null,
    "--code-ligatures": null,
  });

  const partialTokens = buildCodeCssTokens({ codeFontSize: 15 });
  assert.deepEqual(partialTokens, {
    "--font-mono": null,
    "--code-font-size": "15px",
    "--code-line-height": null,
    "--code-ligatures": null,
  });

  const customTokens = buildCodeCssTokens({
    codeFontFamily: "Fira Code",
    codeFontSize: 15,
    codeLineHeight: 1.65,
    codeFontLigatures: true,
  });
  assert.ok(customTokens["--font-mono"]?.startsWith('"Fira Code", '));
  assert.equal(customTokens["--code-font-size"], "15px");
  assert.equal(customTokens["--code-line-height"], "1.65");
  assert.equal(customTokens["--code-ligatures"], "normal");
});

test("buildMonacoEditorOptions computes pixel lineHeight and passes fontFamily/ligatures", () => {
  const def = buildMonacoEditorOptions(DEFAULT_CODE_FONT_SETTINGS);
  assert.equal(def.fontSize, 13);
  assert.equal(def.lineHeight, 20);
  assert.equal(def.fontLigatures, false);
  assert.ok(def.fontFamily.includes('"JetBrains Mono"'));

  const custom = buildMonacoEditorOptions({
    codeFontFamily: "Cascadia Code",
    codeFontSize: 16,
    codeLineHeight: 1.6,
    codeFontLigatures: true,
  });
  assert.equal(custom.fontSize, 16);
  assert.equal(custom.lineHeight, 26);
  assert.equal(custom.fontLigatures, true);
  assert.ok(custom.fontFamily.startsWith('"Cascadia Code", '));
});

test("buildXTermOptions maps all terminal fields and inherits codeFontFamily when terminalFontFamily is empty", () => {
  const def = buildXTermOptions(DEFAULT_EDITOR_TERMINAL_SETTINGS);
  assert.deepEqual(def, {
    fontFamily: buildCodeFontFamily(""),
    fontSize: 12.5,
    lineHeight: 1.38,
    cursorStyle: "block",
    cursorBlink: true,
    scrollback: 5000,
  });

  const inherited = buildXTermOptions({
    codeFontFamily: "IBM Plex Mono",
    terminalFontFamily: "",
    terminalFontSize: 14,
    terminalLineHeight: 1.25,
    terminalCursorStyle: "bar",
    terminalCursorBlink: false,
    terminalScrollback: 15000,
  });
  assert.ok(inherited.fontFamily.startsWith('"IBM Plex Mono", '));
  assert.equal(inherited.fontSize, 14);
  assert.equal(inherited.lineHeight, 1.25);
  assert.equal(inherited.cursorStyle, "bar");
  assert.equal(inherited.cursorBlink, false);
  assert.equal(inherited.scrollback, 15000);
});

test("default detectors identify default vs customized configurations", () => {
  assert.equal(isDefaultCodeFontSettings(DEFAULT_CODE_FONT_SETTINGS), true);
  assert.equal(isDefaultCodeFontSettings({ codeFontLigatures: true }), false);
  assert.equal(isDefaultCodeFontSettings(normalizeCodeFontSettings({ codeFontFamily: "Fira Code" })), false);

  assert.equal(isDefaultTerminalSettings(DEFAULT_TERMINAL_SETTINGS), true);
  assert.equal(isDefaultTerminalSettings({ terminalCursorStyle: "bar" }), false);
  assert.equal(isDefaultTerminalSettings(normalizeTerminalSettings({ terminalScrollback: 10000 })), false);
});

test("host code typography tokens compose cleanly with external theme plugins", () => {
  const props = new Map();
  const prevDocument = globalThis.document;
  globalThis.document = {
    documentElement: {
      dataset: {},
      style: {
        setProperty(name, value) {
          props.set(name, String(value));
        },
        removeProperty(name) {
          props.delete(name);
        },
        getPropertyValue(name) {
          return props.get(name) ?? "";
        },
      },
    },
  };
  clearAllCustomThemeTokensForTest();
  try {
    // Theme plugin sets surface/accent plus code typography & ligature tokens
    applyCustomThemeTokens("theme-plugin-x", {
      "--bg-canvas": "#111827",
      "--accent": "#38bdf8",
      "--font-mono": '"Theme Mono", monospace',
      "--code-font-size": "14px",
      "--code-line-height": "1.7",
      "--code-ligatures": "normal",
    });
    // Default host code settings preserve all theme plugin tokens without clobbering
    applyHostThemeTokens(buildCodeCssTokens(DEFAULT_CODE_FONT_SETTINGS));
    assert.equal(props.get("--bg-canvas"), "#111827");
    assert.equal(props.get("--accent"), "#38bdf8");
    assert.equal(props.get("--font-mono"), '"Theme Mono", monospace');
    assert.equal(props.get("--code-font-size"), "14px");
    assert.equal(props.get("--code-line-height"), "1.7");
    assert.equal(props.get("--code-ligatures"), "normal");

    // Explicit user customization overrides the customized tokens while keeping theme plugin colors intact
    applyHostThemeTokens(
      buildCodeCssTokens({
        codeFontFamily: "Fira Code",
        codeFontSize: 15,
        codeLineHeight: 1.6,
        codeFontLigatures: true,
      }),
    );
    assert.equal(props.get("--bg-canvas"), "#111827");
    assert.equal(props.get("--accent"), "#38bdf8");
    assert.ok(props.get("--font-mono")?.startsWith('"Fira Code", '));
    assert.equal(props.get("--code-font-size"), "15px");
    assert.equal(props.get("--code-line-height"), "1.6");
    assert.equal(props.get("--code-ligatures"), "normal");

    // Resetting host settings back to default restores the active theme plugin's tokens
    applyHostThemeTokens(buildCodeCssTokens(DEFAULT_CODE_FONT_SETTINGS));
    assert.equal(props.get("--font-mono"), '"Theme Mono", monospace');
    assert.equal(props.get("--code-font-size"), "14px");
    assert.equal(props.get("--code-line-height"), "1.7");
    assert.equal(props.get("--code-ligatures"), "normal");

    // Re-applying explicit user customization survives theme plugin deactivation
    applyHostThemeTokens(
      buildCodeCssTokens({
        codeFontFamily: "Fira Code",
        codeFontSize: 16,
        codeLineHeight: 1.55,
        codeFontLigatures: true,
      }),
    );
    clearCustomThemeTokens("theme-plugin-x");
    assert.equal(props.has("--bg-canvas"), false);
    assert.ok(props.get("--font-mono")?.startsWith('"Fira Code", '));
    assert.equal(props.get("--code-font-size"), "16px");
    assert.equal(props.get("--code-line-height"), "1.55");
    assert.equal(props.get("--code-ligatures"), "normal");

    // Resetting host settings with no active plugin removes all inline overrides (falls back to tokens.css)
    applyHostThemeTokens(buildCodeCssTokens(DEFAULT_CODE_FONT_SETTINGS));
    assert.equal(props.size, 0);
  } finally {
    clearAllCustomThemeTokensForTest();
    if (prevDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = prevDocument;
    }
  }
});
