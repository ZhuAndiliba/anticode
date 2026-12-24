import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import type {
  SwarmSkinBee,
  SwarmSkinDelivery,
  SwarmSkinEmissiveVoxelBox,
  SwarmSkinHive,
  SwarmSkinPerch,
} from "../plugins/types";

export interface VoxelTwinkler {
  readonly material: THREE.MeshStandardMaterial;
  readonly speed: number;
  readonly phase: number;
  readonly min: number;
  readonly max: number;
}

export function buildEmissiveVoxels(
  items: readonly SwarmSkinEmissiveVoxelBox[] | undefined,
  unit: number,
): { group: THREE.Group; twinklers: VoxelTwinkler[] } {
  const group = new THREE.Group();
  const twinklers: VoxelTwinkler[] = [];
  if (!items || items.length === 0) return { group, twinklers };

  for (const item of items) {
    const [color, x, y, z, w, h, d] = item.box;
    const geometry = new THREE.BoxGeometry(w * unit, h * unit, d * unit);
    geometry.translate(x * unit, y * unit, z * unit);
    const emissiveHex = item.emissive ?? color;
    const baseIntensity = item.emissiveIntensity ?? 0.85;
    const material = new THREE.MeshStandardMaterial({
      color,
      roughness: 0.45,
      metalness: 0.05,
      emissive: emissiveHex,
      emissiveIntensity: baseIntensity,
      flatShading: true,
    });
    group.add(new THREE.Mesh(geometry, material));
    if (item.twinkle) {
      twinklers.push({
        material,
        speed: item.twinkle.speed ?? 2.4,
        phase: item.twinkle.phase ?? 0,
        min: item.twinkle.min ?? 0.25,
        max: item.twinkle.max ?? Math.max(baseIntensity, 1.15),
      });
    }
  }
  return { group, twinklers };
}

export function appearanceSeed(id: string): number {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return hash >>> 0;
}

/** Batch each color into one mesh: a pixel character is not hundreds of draw calls. */
export class VoxelBuilder {
  private parts = new Map<number, THREE.BufferGeometry[]>();
  private unit: number;
  constructor(unit = 0.09) { this.unit = unit; }
  box(color: number, x: number, y: number, z: number, w = 1, h = 1, d = 1) {
    const geometry = new THREE.BoxGeometry(w * this.unit, h * this.unit, d * this.unit);
    geometry.translate(x * this.unit, y * this.unit, z * this.unit);
    const parts = this.parts.get(color) ?? [];
    parts.push(geometry);
    this.parts.set(color, parts);
    return this;
  }
  build(batchStaticColors = false, dynamicColor?: number) {
    const group = new THREE.Group();
    const materials = new Map<number, THREE.MeshStandardMaterial>();
    const staticParts: THREE.BufferGeometry[] = [];
    for (const [color, parts] of this.parts) {
      const material = new THREE.MeshStandardMaterial({ color, roughness: 1, metalness: 0, flatShading: true });
      const geometry = mergeGeometries(parts);
      parts.forEach((part) => part.dispose());
      if (batchStaticColors && color !== dynamicColor && geometry) {
        const count = geometry.getAttribute("position").count;
        const colors = new Float32Array(count * 3);
        for (let i = 0; i < colors.length; i += 3) material.color.toArray(colors, i);
        geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        staticParts.push(geometry);
        material.dispose();
      } else {
        if (geometry) group.add(new THREE.Mesh(geometry, material));
        materials.set(color, material);
      }
    }
    if (staticParts.length) {
      const geometry = mergeGeometries(staticParts);
      staticParts.forEach((part) => part.dispose());
      if (geometry) group.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, flatShading: true })));
    }
    return { group, materials };
  }
}

export type VoxelBox = readonly [color: number, x: number, y: number, z: number, width: number, height: number, depth: number];

/** Union overlapping foliage before meshing: only one exterior face per grid cell. */
export function voxelSurface(boxes: readonly VoxelBox[], unit: number) {
  const cells = new Map<string, { x: number; y: number; z: number; color: number }>();
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  for (const [color, cx, cy, cz, width, height, depth] of boxes) {
    const left = Math.floor(cx - width / 2), bottom = Math.floor(cy - height / 2), back = Math.floor(cz - depth / 2);
    for (let x = left; x < left + Math.round(width); x++)
      for (let y = bottom; y < bottom + Math.round(height); y++)
        for (let z = back; z < back + Math.round(depth); z++) cells.set(key(x, y, z), { x, y, z, color });
  }
  const source = new THREE.BoxGeometry(1, 1, 1);
  const directions = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const batches = new Map<number, { positions: number[]; normals: number[]; indices: number[] }>();
  const vertices = source.getAttribute("position"), normals = source.getAttribute("normal");
  for (const cell of cells.values()) for (let face = 0; face < 6; face++) {
    const [dx, dy, dz] = directions[face];
    if (cells.has(key(cell.x + dx, cell.y + dy, cell.z + dz))) continue;
    let batch = batches.get(cell.color);
    if (!batch) { batch = { positions: [], normals: [], indices: [] }; batches.set(cell.color, batch); }
    const offset = batch.positions.length / 3;
    for (let v = 0; v < 4; v++) {
      const index = face * 4 + v;
      batch.positions.push((vertices.getX(index) + cell.x + 0.5) * unit, (vertices.getY(index) + cell.y + 0.5) * unit, (vertices.getZ(index) + cell.z + 0.5) * unit);
      batch.normals.push(normals.getX(index), normals.getY(index), normals.getZ(index));
    }
    for (let v = 0; v < 6; v++) batch.indices.push(offset + source.index!.getX(face * 6 + v) - face * 4);
  }
  source.dispose();
  const group = new THREE.Group();
  for (const [color, batch] of batches) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(batch.positions, 3));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute(batch.normals, 3));
    geometry.setIndex(batch.indices);
    group.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color, roughness: 1, flatShading: true })));
  }
  return group;
}

export function pixelHive(skin?: SwarmSkinHive) {
  const unit = skin?.unit ?? 0.16;
  const p = skin?.palette;
  const cPrimary = p?.primary ?? 0xffd684;
  const cSecondary = p?.secondary ?? 0xeab15a;
  const cAccent = p?.accent ?? 0xf2c267;
  const cFrame = p?.frame ?? 0xbf803e;
  const cDoor = p?.doorway ?? 0x624636;
  const cSill = p?.sill ?? 0xf4c572;
  const cHanger = p?.hanger ?? 0x9e754b;

  const hive = new VoxelBuilder(unit);
  const radii = [1, 2, 3, 4, 5, 5, 4, 3, 2];
  for (let layer = 0; layer < radii.length; layer++) {
    const radius = radii[layer];
    for (let x = -radius; x <= radius; x++) for (let z = -radius; z <= radius; z++) {
      if (x * x + z * z > radius * radius) continue;
      const color = (layer + x + z) % 4 === 0 ? cAccent : layer % 2 ? cSecondary : cPrimary;
      hive.box(color, x, layer - 4, z);
    }
  }
  // Separate the entire doorway slab from the shell, then the dark inset from
  // the slab. Previously its front was exactly coplanar with the shell at 5.5.
  hive.box(cFrame, 0, -1.6, 5.8, 4, 4, 0.3);
  hive.box(cDoor, 0, -1.6, 6.2, 2.8, 2.8, 0.3);
  hive.box(cSill, 0, -3.3, 5.7, 4.6, 0.6, 2);
  hive.box(cHanger, 0, 5.4, 0, 0.8, 3, 0.8);
  hive.box(cHanger, 1, 7, 0, 2.8, 0.8, 0.8);
  const built = hive.build();
  const twinklers: VoxelTwinkler[] = [];

  if (skin?.decorations?.length) {
    const deco = new VoxelBuilder(unit);
    for (const [color, x, y, z, w, h, d] of skin.decorations) {
      deco.box(color, x, y, z, w, h, d);
    }
    built.group.add(deco.build(true).group);
  }
  if (skin?.emissiveDecorations?.length) {
    const em = buildEmissiveVoxels(skin.emissiveDecorations, unit);
    built.group.add(em.group);
    twinklers.push(...em.twinklers);
  }
  return { ...built, twinklers };
}

/** A little resting flower: the center carries status, not the bee's clothes. */
export function pixelPerch(seed: number, skin?: SwarmSkinPerch) {
  const flower = new VoxelBuilder(0.1);
  const petalList = skin?.petals?.length ? skin.petals : [0xf7eee8, 0xf2e4ef, 0xe8edf7];
  const petals = petalList[seed % petalList.length];
  flower.box(skin?.stem ?? 0x71956c, 0, -2.2, 0, 0.8, 4.2, 0.8);
  flower.box(skin?.leaf ?? 0x92b087, -1.2, -2.1, 0, 2.4, 0.6, 1.2);
  flower.box(petals, 0, 0, 0, 10, 1.2, 3.6);
  flower.box(petals, 0, 0, 0, 3.6, 1.2, 10);
  flower.box(0x5963d6, 0, 0.65, 0, 3.8, 1, 3.8);
  const built = flower.build(true, 0x5963d6);
  return { group: built.group, indicator: built.materials.get(0x5963d6)! };
}

export function pixelHoney(skin?: SwarmSkinDelivery) {
  if (skin?.boxes?.length) {
    const builder = new VoxelBuilder(skin.unit ?? 0.1);
    for (const [color, x, y, z, w, h, d] of skin.boxes) {
      builder.box(color, x, y, z, w, h, d);
    }
    const built = builder.build();
    const emissiveHex = skin.emissive ?? 0x3b2a10;
    const emissiveIntensity = skin.emissiveIntensity ?? 0.22;
    for (const material of built.materials.values()) {
      material.roughness = 0.38;
      material.emissive.setHex(emissiveHex);
      material.emissiveIntensity = emissiveIntensity;
    }
    return built.group;
  }
  const honey = new VoxelBuilder(0.1);
  honey.box(0xc97e16, 0, 0, 0, 4, 3, 3);
  honey.box(0xffc334, 0.2, 0.8, 0, 3.3, 2.6, 3.4);
  honey.box(0xffdc6c, 0.5, 1.6, 0, 2.4, 1.4, 2.4);
  honey.box(0xf5a91c, -2.1, 0.4, 0, 1.4, 1.7, 1.7);
  honey.box(0xfff0ac, 1, 1.65, 1.75, 1.2, 0.7, 0.2);
  const built = honey.build();
  for (const material of built.materials.values()) {
    material.roughness = 0.35;
    material.emissive.setHex(0x6b3500);
    material.emissiveIntensity = 0.2;
  }
  return built.group;
}

export function pixelBee(seed: number, skin?: SwarmSkinBee) {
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
  const customHats = skin?.hats?.length ? skin.hats : undefined;
  const hat = customHats ? seed % customHats.length : seed % 6;
  const outfit = Math.floor(seed / 7) % 4;
  const op = skin?.outfitPalette;
  const blue = op?.overalls ?? 0x6a9fc4;
  const scarfPair = skin?.scarfColors?.length
    ? skin.scarfColors[seed % skin.scarfColors.length]
    : undefined;
  const coral = scarfPair?.[0] ?? op?.scarf ?? 0xe98879;
  const scarfTip = scarfPair?.[1] ?? 0xffc3a4;
  const green = op?.backpack ?? 0x7eaa80;
  const backpackTrim = op?.backpackTrim ?? 0xb7c497;
  const lavender = op?.bowTie ?? 0xa795c6;
  // Independently chosen outfits: overalls, scarf, little satchel, bow tie.
  if (outfit === 0) {
    builder.box(blue, -0.5, -1.4, 0, 5, 2, 5.1);
    for (const side of [-1, 1]) {
      builder.box(blue, 1, 0, side * 2.55, 0.8, 3, 0.3);
      builder.box(white, 1, 0.7, side * 2.75, 0.4, 0.4, 0.2);
    }
  } else if (outfit === 1) {
    builder.box(coral, 1.6, 0.1, 0, 0.8, 4.6, 4.8);
  } else if (outfit === 2) {
    builder.box(green, -2.6, 0.2, 0, 2.4, 5.5, 6.3);
    builder.box(backpackTrim, -2.6, 2.7, 0, 2.8, 0.8, 6.7);
    builder.box(0xd9c397, -0.5, 0.5, 2.5, 0.6, 3.5, 0.3);
    builder.box(white, -1.4, -0.4, 3.6, 0.5, 0.5, 0.2);
  } else {
    builder.box(lavender, 2.2, -1.6, 0, 0.6, 1.5, 1);
    builder.box(lavender, 2.2, -1.6, -2.2, 1, 2.8, 2.4);
    builder.box(lavender, 2.2, -1.6, 2.2, 1, 2.8, 2.4);
  }
  let hatEmissive: { group: THREE.Group; twinklers: VoxelTwinkler[] } | undefined;
  if (customHats) {
    const selectedHat = customHats[hat];
    for (const [color, x, y, z, w, h, d] of selectedHat.boxes) {
      builder.box(color, x, y, z, w, h, d);
    }
    if (selectedHat.emissiveBoxes?.length) {
      hatEmissive = buildEmissiveVoxels(selectedHat.emissiveBoxes, 0.09);
    }
  } else if (hat === 0) {
    builder.box(0xe6b963, 2, 2.5, 0, 8.5, 0.8, 8);
    builder.box(0xf4d58b, 2, 3.5, 0, 3.5, 1.5, 3.5);
    builder.box(green, 2, 3, 0, 3.7, 0.5, 3.7);
  } else if (hat === 1) {
    builder.box(coral, 2, 2.5, 0, 4.5, 1, 4.7);
    builder.box(coral, 1.8, 3.4, 0, 3.5, 1, 3.5);
    builder.box(white, 1.5, 4.6, 0, 2.4, 1.8, 2.4);
    for (const side of [-1, 1]) builder.box(coral, 0.5, 1.3, side * 3, 2, 3.2, 1.4);
  } else if (hat === 2) {
    builder.box(0x6f9c92, 2, 2.8, 0, 4.6, 1.5, 4.6);
    for (const side of [-1, 1]) builder.box(0x6f9c92, 1.2, 1.2, side * 2.7, 2.4, 3.8, 1.3);
    for (const side of [-1, 1]) {
      builder.box(0xe5c28a, 4.25, 1, side * 1.1, 0.4, 1.5, 1.4);
      builder.box(blue, 4.5, 1, side * 1.1, 0.2, 0.8, 0.8);
    }
  } else if (hat === 3) {
    builder.box(green, 2, 2.6, 0, 4.5, 0.5, 4.5);
    for (const z of [-2, 0, 2]) {
      builder.box(0xf4b4bc, 3, 3.7, z * 1.4, 1.3, 3, 1.3);
      builder.box(0xf4b4bc, 3, 3.7, z * 1.4, 3, 1.3, 1.3);
      builder.box(0xffe9a0, 3.5, 3.3, z, 0.4, 0.8, 0.8);
    }
  } else if (hat === 4) {
    builder.box(lavender, 2, 2.5, 0, 8, 0.6, 7.5);
    builder.box(lavender, 2, 3.5, 0, 3.5, 1.4, 3.5);
    builder.box(lavender, 1.6, 4.6, 0, 2, 1, 2);
    builder.box(lavender, 0.3, 5.7, 0, 1.5, 1.4, 1.5);
    builder.box(lavender, -0.5, 6.5, 0, 1.4, 0.8, 1.4);
    builder.box(0xffdf85, 3.9, 3.5, 0, 0.3, 0.7, 0.7);
  } else {
    builder.box(blue, 2, 3, 0, 4.4, 1.7, 4.4);
    builder.box(blue, 4.7, 2.5, 0, 3, 0.6, 6.7);
    builder.box(white, 4.3, 3.1, 0, 0.3, 0.8, 0.8);
  }
  const { group, materials } = builder.build(true, yellow);
  if (hatEmissive) {
    group.add(hatEmissive.group);
  }
  let scarf: THREE.Group | undefined;
  if (outfit === 1) {
    const cloth = new VoxelBuilder();
    cloth.box(coral, -2, 0, 0, 4, 1.5, 1.8);
    cloth.box(coral, -5, 0.7, 0, 3, 1.5, 1.8);
    cloth.box(coral, -7, 1.5, 0, 2, 1.5, 1.8);
    cloth.box(scarfTip, -8, 1.8, 0, 1, 1.8, 2.2);
    scarf = cloth.build(true).group;
    scarf.position.set(0.08, 0.08, 0.29);
    group.add(scarf);
  }
  const wings: THREE.Mesh[] = [];
  const wingColor = skin?.wingColor ?? 0xe2f5fb;
  const wingOpacity = skin?.wingOpacity ?? 0.88;
  for (const side of [-1, 1]) {
    const shape = new THREE.Shape();
    shape.moveTo(-0.16, 0); shape.lineTo(-0.25, 0.12); shape.lineTo(-0.25, 0.3);
    shape.lineTo(-0.12, 0.3); shape.lineTo(-0.12, 0.39); shape.lineTo(0.05, 0.39);
    shape.lineTo(0.05, 0.28); shape.lineTo(0.15, 0.28); shape.lineTo(0.15, 0.08); shape.lineTo(0, 0); shape.closePath();
    const geometry = new THREE.ExtrudeGeometry(shape, { steps: 1, depth: 0.025, bevelEnabled: false });
    geometry.rotateX(Math.PI / 2);
    geometry.scale(1, 1, side);
    const wing = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: wingColor, roughness: 1, transparent: true, opacity: wingOpacity, side: THREE.DoubleSide }));
    wing.position.set(-0.12, 0.23, side * 0.12);
    group.add(wing); wings.push(wing);
  }
  return { group, wings, scarf, body: materials.get(yellow)!, hat, outfit };
}
