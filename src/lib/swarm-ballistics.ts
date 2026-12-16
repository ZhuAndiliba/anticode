type Point3 = { x: number; y: number; z: number };

/** A fixed-endpoint ballistic arc. The midpoint rises `lift` above the chord. */
export function honeyArc(from: Point3, to: Point3, progress: number, lift: number): Point3 {
  const p = Math.max(0, Math.min(1, progress));
  return {
    x: from.x + (to.x - from.x) * p,
    y: from.y + (to.y - from.y) * p + 4 * Math.max(0, lift) * p * (1 - p),
    z: from.z + (to.z - from.z) * p,
  };
}
