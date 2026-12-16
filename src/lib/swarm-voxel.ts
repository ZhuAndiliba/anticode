import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

export function appearanceSeed(id: string): number {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return hash >>> 0;
}

/** Batch each color into one mesh: a pixel character is not hundreds of draw calls. */
export class VoxelBuilder {
  private parts = new Map<number, THREE.BufferGeometry[]>();
  constructor(private unit = 0.09) {}
  box(color: number, x: number, y: number, z: number, w = 1, h = 1, d = 1) {
    const geometry = new THREE.BoxGeometry(w * this.unit, h * this.unit, d * this.unit);
    geometry.translate(x * this.unit, y * this.unit, z * this.unit);
    const parts = this.parts.get(color) ?? [];
    parts.push(geometry);
    this.parts.set(color, parts);
    return this;
  }
  build() {
    const group = new THREE.Group();
    const materials = new Map<number, THREE.MeshStandardMaterial>();
    for (const [color, parts] of this.parts) {
      const material = new THREE.MeshStandardMaterial({ color, roughness: 1, metalness: 0, flatShading: true });
      const geometry = mergeGeometries(parts);
      parts.forEach((part) => part.dispose());
      if (geometry) group.add(new THREE.Mesh(geometry, material));
      materials.set(color, material);
    }
    return { group, materials };
  }
}

export function pixelBee(seed: number) {
  const yellow = 0xffc844, brown = 0x514538, white = 0xfffff2, blush = 0xf49c8a;
  const builder = new VoxelBuilder();
  // Chubby, stepped body. Black stripes wrap all the way around the voxels.
  for (let x = -3; x <= 2; x++) for (let y = -2; y <= 2; y++) for (let z = -2; z <= 2; z++) {
    if (Math.abs(y) === 2 && Math.abs(z) === 2 || x === -3 && (Math.abs(y) === 2 || Math.abs(z) === 2)) continue;
    builder.box(x === -2 || x === 0 ? brown : yellow, x, y, z);
  }
  // A big face, glinting eyes and tiny cheeks on both sides.
  builder.box(yellow, 3, 0, 0, 2, 4, 4);
  for (const side of [-1, 1]) {
    builder.box(brown, 4.05, 0.55, side * 1.05, 0.2, 1.3, 0.85);
    builder.box(white, 4.18, 0.8, side * 1.1, 0.2, 0.5, 0.4);
    builder.box(blush, 4.14, -0.65, side * 1.35, 0.2, 0.55, 0.8);
    builder.box(brown, 2.5, 2.8, side * 1.2, 0.4, 1.8, 0.4);
    builder.box(brown, 3, 3.7, side * 1.2, 1, 0.5, 0.6);
    builder.box(brown, -1.4, -2.65, side * 1.1, 0.7, 1, 0.7);
    builder.box(brown, 1.2, -2.65, side * 1.1, 0.7, 1, 0.7);
  }
  builder.box(brown, 4.15, -0.65, 0, 0.2, 0.35, 0.65);
  const hat = seed % 6, outfit = Math.floor(seed / 7) % 4;
  const blue = 0x6a9fc4, coral = 0xe98879, green = 0x7eaa80, lavender = 0xa795c6;
  // Independently chosen outfits: overalls, scarf, little satchel, bow tie.
  if (outfit === 0) {
    builder.box(blue, -0.5, -1.4, 0, 5, 2, 5.1);
    for (const side of [-1, 1]) {
      builder.box(blue, 1, 0, side * 2.55, 0.8, 3, 0.3);
      builder.box(white, 1, 0.7, side * 2.75, 0.4, 0.4, 0.2);
    }
  } else if (outfit === 1) {
    builder.box(coral, 1.6, 0.1, 0, 0.8, 4.6, 4.8);
    builder.box(coral, 0.4, -1.8, 2.6, 3, 1, 0.7);
    builder.box(coral, -1, -2.4, 2.6, 1, 1, 0.7);
  } else if (outfit === 2) {
    builder.box(green, -1.4, -0.7, 2.9, 2.7, 2.6, 1);
    builder.box(0xb7c497, -1.4, 0.4, 3.1, 3.1, 0.7, 1.3);
    builder.box(0xd9c397, -0.5, 0.5, 2.5, 0.6, 3.5, 0.3);
    builder.box(white, -1.4, -0.4, 3.6, 0.5, 0.5, 0.2);
  } else {
    builder.box(lavender, 2.2, -1.6, 0, 0.6, 1.5, 1);
    builder.box(lavender, 2.2, -1.6, -1, 0.6, 1.9, 1.2);
    builder.box(lavender, 2.2, -1.6, 1, 0.6, 1.9, 1.2);
  }
  // Six readable silhouettes, not just a different color on the same hat.
  if (hat === 0) {
    builder.box(0xe6b963, 2, 2.5, 0, 6, 0.8, 6);
    builder.box(0xf4d58b, 2, 3.5, 0, 3.5, 1.5, 3.5);
    builder.box(green, 2, 3, 0, 3.7, 0.5, 3.7);
  } else if (hat === 1) {
    builder.box(coral, 2, 2.5, 0, 4.5, 1, 4.7);
    builder.box(coral, 1.8, 3.4, 0, 3.5, 1, 3.5);
    builder.box(white, 1.5, 4.35, 0, 1.3, 1, 1.3);
  } else if (hat === 2) {
    builder.box(0x6f9c92, 2, 2.8, 0, 4.6, 1.5, 4.6);
    for (const side of [-1, 1]) {
      builder.box(0xe5c28a, 4.25, 1, side * 1.1, 0.4, 1.5, 1.4);
      builder.box(blue, 4.5, 1, side * 1.1, 0.2, 0.8, 0.8);
    }
  } else if (hat === 3) {
    builder.box(green, 2, 2.6, 0, 4.5, 0.5, 4.5);
    for (const z of [-2, 0, 2]) {
      builder.box(0xf4b4bc, 3, 3.3, z, 0.8, 2.3, 0.8);
      builder.box(0xf4b4bc, 3, 3.3, z, 2.3, 0.8, 0.8);
      builder.box(0xffe9a0, 3.5, 3.3, z, 0.4, 0.8, 0.8);
    }
  } else if (hat === 4) {
    builder.box(lavender, 2, 2.5, 0, 6, 0.6, 5.5);
    builder.box(lavender, 2, 3.5, 0, 3.5, 1.4, 3.5);
    builder.box(lavender, 1.6, 4.6, 0, 2, 1, 2);
    builder.box(lavender, 1, 5.4, 0, 1.2, 0.8, 1.2);
    builder.box(0xffdf85, 3.9, 3.5, 0, 0.3, 0.7, 0.7);
  } else {
    builder.box(blue, 2, 3, 0, 4.4, 1.7, 4.4);
    builder.box(blue, 4.5, 2.5, 0, 2, 0.6, 4.5);
    builder.box(white, 4.3, 3.1, 0, 0.3, 0.8, 0.8);
  }
  const { group, materials } = builder.build();
  const wings: THREE.Mesh[] = [];
  for (const side of [-1, 1]) {
    const shape = new THREE.Shape();
    shape.moveTo(-0.16, 0); shape.lineTo(-0.25, 0.12); shape.lineTo(-0.25, 0.3);
    shape.lineTo(-0.12, 0.3); shape.lineTo(-0.12, 0.39); shape.lineTo(0.05, 0.39);
    shape.lineTo(0.05, 0.28); shape.lineTo(0.15, 0.28); shape.lineTo(0.15, 0.08); shape.lineTo(0, 0); shape.closePath();
    const geometry = new THREE.ExtrudeGeometry(shape, { steps: 1, depth: 0.025, bevelEnabled: false });
    geometry.rotateX(Math.PI / 2);
    geometry.scale(1, 1, side);
    const wing = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: 0xe2f5fb, roughness: 1, transparent: true, opacity: 0.88, side: THREE.DoubleSide }));
    wing.position.set(-0.12, 0.23, side * 0.12);
    group.add(wing); wings.push(wing);
  }
  return { group, wings, body: materials.get(yellow)!, hat, outfit };
}
