import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { pixelHive, voxelSurface, VoxelBuilder } from "./swarm-voxel.ts";

test("static voxel colors share a draw mesh without batching a mutable material", () => {
  const builder = new VoxelBuilder();
  builder.box(0x808080, -1, 0, 0);
  builder.box(0x00ff00, 0, 0, 0);
  builder.box(0x0000ff, 1, 0, 0);
  const { group, materials } = builder.build(true, 0x0000ff);
  assert.equal(group.children.length, 2);
  assert.deepEqual([...materials.keys()], [0x0000ff]);
  const staticMesh = group.children.find((mesh) => mesh.material.vertexColors);
  const colors = staticMesh.geometry.getAttribute("color");
  const grey = new THREE.Color(0x808080);
  assert.ok(Math.abs(colors.getX(0) - grey.r) < 1e-6);
  assert.deepEqual([colors.getX(24), colors.getY(24), colors.getZ(24)], [0, 1, 0]);
  assert.equal(group.children.find((mesh) => !mesh.material.vertexColors).material, materials.get(0x0000ff));
  group.traverse((mesh) => { if (mesh.isMesh) { mesh.geometry.dispose(); mesh.material.dispose(); } });
});

function inspect(group) {
  let area = 0, triangles = 0;
  const faces = new Set();
  group.traverse((mesh) => {
    if (!mesh.isMesh) return;
    const vertices = mesh.geometry.getAttribute("position");
    const indices = mesh.geometry.index;
    for (let i = 0; i < indices.count; i += 3) {
      const points = [0, 1, 2].map((n) => new THREE.Vector3().fromBufferAttribute(vertices, indices.getX(i + n)));
      const key = points.map((p) => p.toArray().join(",")).sort().join(";");
      assert.ok(!faces.has(key), "overlapping colors must not emit duplicate coplanar triangles");
      faces.add(key);
      area += points[1].clone().sub(points[0]).cross(points[2].clone().sub(points[0])).length() / 2;
      triangles++;
    }
    mesh.geometry.dispose();
    mesh.material.dispose();
  });
  return { area, triangles };
}

test("overlapping colored foliage is one solid, without shared interior faces", () => {
  const group = voxelSurface([
    [0xff0000, 0, 0, 0, 2, 1, 1],
    [0x00ff00, 1, 0, 0, 2, 1, 1],
  ], 1);
  const bounds = new THREE.Box3().setFromObject(group);
  assert.deepEqual(bounds.getSize(new THREE.Vector3()).toArray(), [3, 1, 1]);
  assert.deepEqual(inspect(group), { area: 14, triangles: 28 });
});

test("fully overlapping foliage replaces color instead of retaining a fighting surface", () => {
  const group = voxelSurface([
    [0xff0000, 0, 0, 0, 2, 2, 2],
    [0x00ff00, 0, 0, 0, 2, 2, 2],
  ], 0.5);
  assert.equal(group.children.length, 1);
  assert.equal(group.children[0].material.color.getHex(), 0x00ff00);
  assert.deepEqual(inspect(group), { area: 6, triangles: 48 });
});

test("hive doorway and its border never share the shell's front depth plane", () => {
  const { group } = pixelHive();
  const bounds = new Map();
  for (const mesh of group.children) {
    mesh.geometry.computeBoundingBox();
    bounds.set(mesh.material.color.getHex(), mesh.geometry.boundingBox);
  }
  const shellFront = Math.max(...[0xf2c267, 0xeab15a, 0xffd684].map((color) => bounds.get(color).max.z));
  const border = bounds.get(0xbf803e), door = bounds.get(0x624636);
  assert.ok(border.min.z - shellFront > 0.02, "border must clear all hive voxels");
  assert.ok(door.min.z - border.max.z > 0.01, "dark doorway must clear the border too");
  group.traverse((mesh) => { if (mesh.isMesh) { mesh.geometry.dispose(); mesh.material.dispose(); } });
});
