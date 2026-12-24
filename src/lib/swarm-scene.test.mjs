import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z0-9]+$/i.test(specifier)) {
      const parentUrl = context.parentURL ?? import.meta.url;
      const candidate = new URL(`${specifier}.ts`, parentUrl);
      if (fs.existsSync(fileURLToPath(candidate))) {
        return nextResolve(pathToFileURL(fileURLToPath(candidate)).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".json")) {
      const data = JSON.parse(fs.readFileSync(fileURLToPath(url), "utf8"));
      const reserved = new Set(["default", "private", "public", "protected", "class", "import", "export"]);
      const named = Object.entries(data)
        .filter(([k]) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) && !reserved.has(k))
        .map(([k, v]) => `export const ${k} = ${JSON.stringify(v)};`)
        .join("\n");
      return {
        format: "module",
        shortCircuit: true,
        source: `const _default = ${JSON.stringify(data)};\n${named}\nexport default _default;\n`,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  selectVisibleSceneMembers,
  shouldContinueSceneLoop,
  shouldUseBuiltinDarkPalette,
} = await import("./swarm-scene.ts");

test("selectVisibleSceneMembers hides killed bees by default while keeping coordinator and active workers", () => {
  const members = [
    { id: "coord", name: null, status: "idle" },
    { id: "w1", name: "worker-1", status: "running" },
    { id: "w2", name: "worker-2", status: "killed" },
    { id: "w3", name: "worker-3", status: "idle" },
    { id: "w4", name: "worker-4", status: "killed" },
  ];

  const hidden = selectVisibleSceneMembers(members, false);
  assert.deepEqual(
    hidden.map((m) => m.id),
    ["coord", "w1", "w3"],
  );

  const shown = selectVisibleSceneMembers(members, true);
  assert.deepEqual(
    shown.map((m) => m.id),
    ["coord", "w1", "w2", "w3", "w4"],
  );
});

test("shouldContinueSceneLoop stops idle polling when scene has no active motion", () => {
  assert.equal(
    shouldContinueSceneLoop({
      paused: false,
      hasRunningBee: false,
      wasDelivering: false,
      activeFlights: 0,
      hasAnimatedParticles: false,
      hasTwinklers: false,
      hasMotionTransition: false,
    }),
    false,
  );

  // Any active animation driver keeps the RAF loop alive.
  for (const patch of [
    { hasRunningBee: true },
    { wasDelivering: true },
    { activeFlights: 1 },
    { hasAnimatedParticles: true },
    { hasTwinklers: true },
    { hasMotionTransition: true },
  ]) {
    assert.equal(
      shouldContinueSceneLoop({
        paused: false,
        hasRunningBee: false,
        wasDelivering: false,
        activeFlights: 0,
        hasAnimatedParticles: false,
        hasTwinklers: false,
        hasMotionTransition: false,
        ...patch,
      }),
      true,
    );
  }

  // Pausing always stops the loop even when bees or particles are active.
  assert.equal(
    shouldContinueSceneLoop({
      paused: true,
      hasRunningBee: true,
      wasDelivering: true,
      activeFlights: 2,
      hasAnimatedParticles: true,
      hasTwinklers: true,
      hasMotionTransition: true,
    }),
    false,
  );
});

test("shouldUseBuiltinDarkPalette applies only when no external skin is active", () => {
  assert.equal(shouldUseBuiltinDarkPalette(null, true), true);
  assert.equal(shouldUseBuiltinDarkPalette(null, false), false);
  assert.equal(shouldUseBuiltinDarkPalette({ id: "fixture-day-skin" }, true), false);
  assert.equal(shouldUseBuiltinDarkPalette({ id: "fixture-night-skin" }, false), false);
});
