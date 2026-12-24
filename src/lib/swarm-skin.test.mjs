import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";

import {
  ALLOWED_SWARM_PANEL_TOKENS,
  ALLOWED_SWARM_SCENE_TOKENS,
  applyScopedTokens,
  isSwarmSkinProvider,
  sanitizeSwarmSkin,
} from "./swarm-skin.ts";
import { pixelBee, pixelHive, pixelHoney, pixelPerch } from "./swarm-voxel.ts";

function disposeGroup(group) {
  group.traverse((obj) => {
    if (obj.isMesh) {
      obj.geometry.dispose();
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      mats.forEach((m) => m.dispose());
    }
  });
}

test("sanitizeSwarmSkin filters allowlisted scoped tokens, blocks unsafe CSS, and clamps bounds", () => {
  assert.equal(sanitizeSwarmSkin(null), null);
  assert.equal(sanitizeSwarmSkin({ id: "   " }), null);

  const skin = sanitizeSwarmSkin({
    id: "custom-skin",
    badge: "Test Skin",
    panelTokens: {
      "--accent": "#c93338",
      "--not-allowed": "#000",
      "--bg-canvas": "red; } body { display: none",
    },
    sceneTokens: {
      "--swarm-scene-sky": "linear-gradient(180deg, #102030, #203040)",
      "--swarm-scene-bg": "url(javascript:alert(1))",
      "--unknown-var": "#fff",
    },
    particles: {
      count: 9999,
      motion: "fall",
      speed: 99,
      opacity: 3,
    },
    bee: {
      hats: [
        { boxes: [[0xff0000, 1, 2, 3, 2, 2, 2], [0xff0000, 1, 2, 3, -1, 2, 2]] },
      ],
    },
  });

  assert.ok(skin);
  assert.deepEqual(skin.panelTokens, { "--accent": "#c93338" });
  assert.deepEqual(skin.sceneTokens, {
    "--swarm-scene-sky": "linear-gradient(180deg, #102030, #203040)",
  });
  assert.equal(ALLOWED_SWARM_PANEL_TOKENS.has("--accent"), true);
  assert.equal(ALLOWED_SWARM_SCENE_TOKENS.has("--swarm-scene-sky"), true);
  assert.equal(skin.particles.count, 320);
  assert.equal(skin.particles.speed, 6);
  assert.equal(skin.particles.opacity, 1);
  assert.equal(skin.bee.hats[0].boxes.length, 1);
});

test("applyScopedTokens mounts scoped variables and removes them cleanly on unload", () => {
  const map = new Map();
  const fakeEl = {
    style: {
      setProperty(k, v) {
        map.set(k, v);
      },
      removeProperty(k) {
        map.delete(k);
      },
    },
  };
  const tracked = new Set();

  applyScopedTokens(fakeEl, { "--swarm-scene-bg": "#111", "--swarm-scene-text": "#eee" }, tracked);
  assert.equal(map.get("--swarm-scene-bg"), "#111");
  assert.equal(map.get("--swarm-scene-text"), "#eee");

  applyScopedTokens(fakeEl, { "--swarm-scene-bg": "#222" }, tracked);
  assert.equal(map.get("--swarm-scene-bg"), "#222");
  assert.equal(map.has("--swarm-scene-text"), false);

  applyScopedTokens(fakeEl, {}, tracked);
  assert.equal(map.size, 0);
  assert.equal(tracked.size, 0);
});

test("isSwarmSkinProvider validates provider shape safely", () => {
  assert.equal(isSwarmSkinProvider(null), false);
  assert.equal(isSwarmSkinProvider({}), false);
  assert.equal(isSwarmSkinProvider({ getSkin: () => null }), true);
});

test("voxel builders render a sanitized generic skin cleanly and keep hive doorway clear of shell", () => {
  const skin = sanitizeSwarmSkin({
    id: "fixture-seasonal",
    hive: {
      palette: {
        primary: 0xffd175,
        secondary: 0xe3a24c,
        accent: 0xf2ba5c,
        frame: 0xa65432,
        doorway: 0x4c2f24,
        sill: 0xd99b52,
        hanger: 0x7d5a3b,
      },
      decorations: [[0xf4f9ff, 0, 4.75, 0, 4.4, 0.55, 4.4]],
      emissiveDecorations: [
        {
          box: [0xff5252, 5.5, 1.0, 0, 0.55, 0.55, 0.55],
          emissive: 0xff5252,
          emissiveIntensity: 0.9,
          twinkle: { speed: 2.5, phase: 0.4, min: 0.2, max: 1.4 },
        },
      ],
    },
    bee: {
      hats: [
        {
          boxes: [[0xd9353c, 2, 3.5, 0, 4, 1.4, 4]],
          emissiveBoxes: [{ box: [0xffd54f, 2, 4.8, 0, 1, 1, 1], emissive: 0xffcc33 }],
        },
      ],
      scarfColors: [[0xd9353c, 0xfafcff]],
      wingColor: 0xe6f7ff,
    },
    perch: { stem: 0x2a6d45, leaf: 0x3b8a57, petals: [0xf4f9ff] },
    delivery: {
      boxes: [[0xd9353c, 0, 0, 0, 3.5, 3.2, 3.5]],
      splashColors: [0xffd54f, 0xffffff],
    },
  });
  assert.ok(skin);

  const hive = pixelHive(skin.hive);
  assert.equal(hive.twinklers.length, 1);
  const frameMesh = hive.group.children.find(
    (c) => c.isMesh && c.material.color.getHex() === skin.hive.palette.frame,
  );
  const doorMesh = hive.group.children.find(
    (c) => c.isMesh && c.material.color.getHex() === skin.hive.palette.doorway,
  );
  assert.ok(frameMesh && doorMesh);
  frameMesh.geometry.computeBoundingBox();
  doorMesh.geometry.computeBoundingBox();
  assert.ok(doorMesh.geometry.boundingBox.min.z > frameMesh.geometry.boundingBox.max.z);
  disposeGroup(hive.group);

  const bee = pixelBee(1, skin.bee);
  assert.ok(bee.body instanceof THREE.MeshStandardMaterial);
  assert.equal(bee.wings.length, 2);
  disposeGroup(bee.group);

  const perch = pixelPerch(1, skin.perch);
  assert.ok(perch.indicator instanceof THREE.MeshStandardMaterial);
  disposeGroup(perch.group);

  const delivery = pixelHoney(skin.delivery);
  assert.ok(delivery.children.length > 0);
  disposeGroup(delivery);
});
