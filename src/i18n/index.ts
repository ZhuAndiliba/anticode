import { zhCN } from "./zh-CN";

export { zhCN };
export const t = zhCN;

import { app } from "../locales/zh-CN";
export type LocaleMessages = { [Key in keyof typeof app]: string };
export const locale = "zh-CN";
const messages: LocaleMessages = app;

export function ui(key: keyof LocaleMessages, params: Record<string, string | number> = {}): string {
  return messages[key].replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : placeholder);
}
