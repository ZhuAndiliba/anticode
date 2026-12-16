/** Keep a worker's flower even when members reorder or their status changes. */
export function assignBerths(ids: readonly string[], previous: ReadonlyMap<string, number>) {
  const current = new Set(ids);
  const slots = new Map([...previous].filter(([id]) => current.has(id)));
  const occupied = new Set(slots.values());
  let next = 0;
  for (const id of ids) {
    if (slots.has(id)) continue;
    while (occupied.has(next)) next++;
    slots.set(id, next);
    occupied.add(next);
  }
  return slots;
}

const flowers = [2, 5, 7, 0, 4, 1, 3, 6].map((i) => {
  const angle = i * Math.PI / 4;
  return { x: Math.cos(angle) * 2.7, z: Math.sin(angle) * 1.65 };
});
for (let i = 0; i < 12; i++) {
  const angle = i * Math.PI / 6;
  const point = { x: Math.cos(angle) * 4.25, z: Math.sin(angle) * 2.9 };
  // Leave the tree trunk and hive entrance clear, not just other bees.
  if (Math.hypot(point.x - 3.36, point.z + 1.4) > 1.1) flowers.push(point);
}

/** Separate flower terraces, with a new vertical tier for very large teams. */
export function berthPosition(slot: number) {
  const point = flowers[slot % flowers.length];
  return { x: point.x, y: -1.32 + Math.floor(slot / flowers.length) * 1.6, z: point.z };
}
