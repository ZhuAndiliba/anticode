export type TreeItem = { path: string; directory: boolean };

export function selectTreeItems(
  selected: readonly TreeItem[], visible: readonly TreeItem[], target: TreeItem,
  anchor: string | undefined, range: boolean, additive: boolean,
): TreeItem[] {
  if (!range && additive && selected.some((item) => item.path === target.path)) {
    return selected.filter((item) => item.path !== target.path);
  }
  const from = range ? visible.findIndex((item) => item.path === anchor) : -1;
  const to = range ? visible.findIndex((item) => item.path === target.path) : -1;
  const next = from < 0 || to < 0 ? [target] : visible.slice(Math.min(from, to), Math.max(from, to) + 1);
  return Array.from(new Map((additive ? [...selected, ...next] : next).map((item) => [item.path, item])).values());
}

export function uncoveredTreeItems(items: readonly TreeItem[]): TreeItem[] {
  const unique = new Map(items.map((item) => [item.path, item]));
  return [...unique.values()].filter((item) => {
    for (let i = item.path.lastIndexOf("/"); i >= 0; i = item.path.lastIndexOf("/", i - 1)) {
      if (i === 0) break;
      if (unique.get(item.path.slice(0, i))?.directory) return false;
    }
    return true;
  });
}
