export const MAX_RESPONSE_LANGUAGE_LENGTH = 100;

export const CUSTOM_RESPONSE_LANGUAGE_VALUE = "__custom__";

export type ResponseLanguagePresetValue =
  | ""
  | "Simplified Chinese (简体中文)"
  | "Traditional Chinese - Taiwan (繁體中文 - 台灣)"
  | "English (United States)";

export const RESPONSE_LANGUAGE_PRESET_VALUES: readonly ResponseLanguagePresetValue[] = [
  "",
  "Simplified Chinese (简体中文)",
  "Traditional Chinese - Taiwan (繁體中文 - 台灣)",
  "English (United States)",
] as const;

const DISALLOWED_CHARS_RE = /[<>]|(?!\u200c|\u200d)\p{Cf}|(?!\p{White_Space})\p{Cc}/gu;
const WHITESPACE_RUN_RE = /\p{White_Space}+/gu;
const HAS_VISIBLE_CHAR_RE = /[^\u200c\u200d ]/;

/**
 * Sanitizes a user-configured response language string so it matches the
 * official Antigravity client contract (strip angle brackets and control chars,
 * collapse whitespace, clamp to 100 code points, normalize "auto"/"default" to "").
 */
export function sanitizeResponseLanguage(raw: unknown): string {
  if (typeof raw !== "string" || !raw) return "";
  const collapsed = raw
    .replace(DISALLOWED_CHARS_RE, "")
    .replace(WHITESPACE_RUN_RE, " ")
    .trim();
  const clamped = Array.from(collapsed).slice(0, MAX_RESPONSE_LANGUAGE_LENGTH).join("").trimEnd();
  if (!HAS_VISIBLE_CHAR_RE.test(clamped)) return "";
  const lowered = clamped.toLowerCase();
  if (lowered === "auto" || lowered === "default") return "";
  return clamped;
}

export function isPresetResponseLanguage(value: string): boolean {
  return (RESPONSE_LANGUAGE_PRESET_VALUES as readonly string[]).includes(value);
}

export type ResponseLanguageSelection = {
  selectValue: string;
  isCustom: boolean;
  normalized: string;
};

/**
 * Resolves a stored `responseLanguage` into dropdown selection state.
 */
export function resolveResponseLanguageSelection(raw: unknown): ResponseLanguageSelection {
  const normalized = sanitizeResponseLanguage(raw);
  if (isPresetResponseLanguage(normalized)) {
    return {
      selectValue: normalized,
      isCustom: false,
      normalized,
    };
  }
  return {
    selectValue: CUSTOM_RESPONSE_LANGUAGE_VALUE,
    isCustom: true,
    normalized,
  };
}
