import assert from "node:assert/strict";
import test from "node:test";
import { detectMacPlatform, initPlatform } from "./platform.ts";

test("detectMacPlatform detects macOS across platform, userAgentData, and userAgent", () => {
  assert.equal(detectMacPlatform({ userAgentData: { platform: "macOS" } }), true);
  assert.equal(detectMacPlatform({ platform: "MacIntel" }), true);
  assert.equal(detectMacPlatform({ platform: "MacARM64" }), true);
  assert.equal(
    detectMacPlatform({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
    }),
    true,
  );
});

test("detectMacPlatform returns false for Windows, Linux, and iOS", () => {
  assert.equal(detectMacPlatform({ userAgentData: { platform: "Windows" } }), false);
  assert.equal(detectMacPlatform({ userAgentData: { platform: "Linux" } }), false);
  assert.equal(detectMacPlatform({ platform: "Win32" }), false);
  assert.equal(detectMacPlatform({ platform: "Linux x86_64" }), false);
  assert.equal(detectMacPlatform({ platform: "iPhone", userAgent: "iPhone CPU iPhone OS 17_0 like Mac OS X" }), false);
  assert.equal(detectMacPlatform({ userAgent: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)" }), false);
  assert.equal(detectMacPlatform({}), false);
});

test("initPlatform sets data-platform and class on macOS and cleans them on non-macOS", () => {
  const classes = new Set();
  const dataset = {};
  const mockDoc = {
    documentElement: {
      dataset,
      classList: {
        add(name) { classes.add(name); },
        remove(name) { classes.delete(name); },
      },
    },
  };

  assert.equal(initPlatform(mockDoc, { platform: "MacIntel" }), true);
  assert.equal(dataset.platform, "macos");
  assert.equal(classes.has("platform-macos"), true);

  assert.equal(initPlatform(mockDoc, { platform: "Linux x86_64" }), false);
  assert.equal(dataset.platform, undefined);
  assert.equal(classes.has("platform-macos"), false);
});
