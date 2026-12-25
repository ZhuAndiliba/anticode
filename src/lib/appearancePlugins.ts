import type { InstalledPluginInfo, RegisteredSlotEntry } from "../plugins/types";

export const APPEARANCE_PLUGIN_CATEGORY = "appearance";

/**
 * Checks whether a plugin manifest category denotes an appearance extension.
 */
export function isAppearancePluginCategory(category: string | null | undefined): boolean {
  return (
    typeof category === "string" &&
    category.trim().toLowerCase() === APPEARANCE_PLUGIN_CATEGORY
  );
}

/**
 * Selects enabled, error-free appearance plugins that have actively registered
 * at least one `settings.panel` slot entry, preserving slot ordering and
 * deduplicating plugins that register multiple panel entries.
 */
export function selectAppearanceSettingsPlugins<
  TPlugin extends Pick<InstalledPluginInfo, "id" | "status" | "category" | "manifestError">,
>(
  plugins: readonly TPlugin[],
  settingsPanelEntries: readonly Pick<RegisteredSlotEntry, "pluginId" | "slotId">[],
): TPlugin[] {
  const enabledById = new Map<string, TPlugin>();
  for (const plugin of plugins) {
    if (
      plugin.status === "enabled" &&
      !plugin.manifestError &&
      isAppearancePluginCategory(plugin.category)
    ) {
      enabledById.set(plugin.id, plugin);
    }
  }

  if (enabledById.size === 0 || settingsPanelEntries.length === 0) {
    return [];
  }

  const selected: TPlugin[] = [];
  const seen = new Set<string>();
  for (const entry of settingsPanelEntries) {
    if (entry.slotId !== "settings.panel") continue;
    if (seen.has(entry.pluginId)) continue;
    const match = enabledById.get(entry.pluginId);
    if (!match) continue;
    seen.add(entry.pluginId);
    selected.push(match);
  }
  return selected;
}

/**
 * Selects installed/dev appearance plugins that are not currently active in the
 * appearance settings section (e.g. disabled or lacking a settings panel).
 */
export function selectInactiveAppearancePlugins<
  TPlugin extends Pick<InstalledPluginInfo, "id" | "status" | "category">,
>(
  plugins: readonly TPlugin[],
  activeAppearancePlugins: readonly Pick<InstalledPluginInfo, "id">[],
): TPlugin[] {
  const activeIds = new Set(activeAppearancePlugins.map((plugin) => plugin.id));
  return plugins.filter(
    (plugin) =>
      plugin.status !== "uninstalled" &&
      isAppearancePluginCategory(plugin.category) &&
      !activeIds.has(plugin.id),
  );
}
