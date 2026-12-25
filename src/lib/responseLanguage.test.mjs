import test from "node:test";
import assert from "node:assert/strict";
import {
  CUSTOM_RESPONSE_LANGUAGE_VALUE,
  MAX_RESPONSE_LANGUAGE_LENGTH,
  isPresetResponseLanguage,
  resolveResponseLanguageSelection,
  sanitizeResponseLanguage,
} from "./responseLanguage.ts";

test("sanitizeResponseLanguage normalizes empty, auto/default, control chars, angle brackets, and length", () => {
  assert.equal(sanitizeResponseLanguage(undefined), "");
  assert.equal(sanitizeResponseLanguage(null), "");
  assert.equal(sanitizeResponseLanguage(""), "");
  assert.equal(sanitizeResponseLanguage("   \t\n  "), "");
  assert.equal(sanitizeResponseLanguage("auto"), "");
  assert.equal(sanitizeResponseLanguage("  DEFAULT  "), "");
  assert.equal(
    sanitizeResponseLanguage("  Simplified\t\nChinese  (简体中文)  "),
    "Simplified Chinese (简体中文)",
  );
  assert.equal(sanitizeResponseLanguage("<script>日本語</script>\u0007"), "script日本語/script");
  assert.equal(sanitizeResponseLanguage("\u200c\u200d   "), "");

  const overlong = "中".repeat(MAX_RESPONSE_LANGUAGE_LENGTH + 25);
  const clamped = sanitizeResponseLanguage(overlong);
  assert.equal(Array.from(clamped).length, MAX_RESPONSE_LANGUAGE_LENGTH);
});

test("resolveResponseLanguageSelection distinguishes auto, presets, and custom languages", () => {
  assert.deepEqual(resolveResponseLanguageSelection(""), {
    selectValue: "",
    isCustom: false,
    normalized: "",
  });

  assert.deepEqual(resolveResponseLanguageSelection("Simplified Chinese (简体中文)"), {
    selectValue: "Simplified Chinese (简体中文)",
    isCustom: false,
    normalized: "Simplified Chinese (简体中文)",
  });

  assert.deepEqual(resolveResponseLanguageSelection("Traditional Chinese - Taiwan (繁體中文 - 台灣)"), {
    selectValue: "Traditional Chinese - Taiwan (繁體中文 - 台灣)",
    isCustom: false,
    normalized: "Traditional Chinese - Taiwan (繁體中文 - 台灣)",
  });

  assert.deepEqual(resolveResponseLanguageSelection("English (United States)"), {
    selectValue: "English (United States)",
    isCustom: false,
    normalized: "English (United States)",
  });

  assert.deepEqual(resolveResponseLanguageSelection("  日本語  "), {
    selectValue: CUSTOM_RESPONSE_LANGUAGE_VALUE,
    isCustom: true,
    normalized: "日本語",
  });

  assert.equal(isPresetResponseLanguage("Simplified Chinese (简体中文)"), true);
  assert.equal(isPresetResponseLanguage("日本語"), false);
});
