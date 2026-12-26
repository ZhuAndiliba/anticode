import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_BROWSER_INSPECTOR_WIDTH,
  DEFAULT_INSPECTOR_WIDTH,
  MAX_BROWSER_INSPECTOR_WIDTH,
  MAX_STANDARD_INSPECTOR_WIDTH,
  classifyBrowserUrl,
  normalizeBrowserUrlInput,
  resolveDevtoolsDrawerHeight,
  resolveInspectorWidthBounds,
  resolveViewportLayout,
  rewriteLoopbackUrlPort,
} from "./browserLayout.ts";

test("resolveInspectorWidthBounds relaxes max width for Browser tab while preserving chat min-width", () => {
  const std = resolveInspectorWidthBounds({ mode: "agent", activeTab: "Git", workspaceWidth: 1400 });
  assert.equal(std.defaultWidth, DEFAULT_INSPECTOR_WIDTH);
  assert.equal(std.max, MAX_STANDARD_INSPECTOR_WIDTH);

  const browserWide = resolveInspectorWidthBounds({ mode: "agent", activeTab: "Browser", workspaceWidth: 1600 });
  assert.equal(browserWide.defaultWidth, DEFAULT_BROWSER_INSPECTOR_WIDTH);
  assert.equal(browserWide.max, MAX_BROWSER_INSPECTOR_WIDTH);

  const browserMid = resolveInspectorWidthBounds({ mode: "agent", activeTab: "Browser", workspaceWidth: 1300 });
  assert.equal(browserMid.max, 1300 - 320);

  const ide = resolveInspectorWidthBounds({ mode: "ide", activeTab: "Browser", workspaceWidth: 1500 });
  assert.equal(ide.cssVarName, "--ide-chat-width");
  assert.equal(ide.max, 680);
});

test("resolveViewportLayout handles fit, desktop 1280x800 contain/actual, and mobile 390x844 rotated", () => {
  const fit = resolveViewportLayout({
    preset: "fit",
    containerWidth: 700,
    containerHeight: 500,
    devicePixelRatio: 3,
  });
  assert.equal(fit.remoteWidth, 700);
  assert.equal(fit.remoteHeight, 500);
  assert.equal(fit.effectiveDpr, 2);
  assert.equal(fit.canvasPixelWidth, 1400);
  assert.equal(fit.scale, 1);

  const desktop = resolveViewportLayout({
    preset: "desktop",
    containerWidth: 664,
    containerHeight: 600,
    devicePixelRatio: 2,
  });
  assert.equal(desktop.remoteWidth, 1280);
  assert.equal(desktop.remoteHeight, 800);
  assert.equal(desktop.displayCssWidth, 640);
  assert.equal(desktop.displayCssHeight, 400);
  assert.equal(desktop.zoomPercent, 50);

  const mobileRot = resolveViewportLayout({
    preset: "mobile",
    containerWidth: 1000,
    containerHeight: 600,
    mobileRotated: true,
    degraded: true,
  });
  assert.equal(mobileRot.mobile, true);
  assert.equal(mobileRot.remoteWidth, 844);
  assert.equal(mobileRot.remoteHeight, 390);
  assert.equal(mobileRot.effectiveDpr, 1);
});

test("normalizeBrowserUrlInput and classifyBrowserUrl handle localhost, domains, and blocked schemes", () => {
  assert.equal(normalizeBrowserUrlInput(":3000/app"), "http://localhost:3000/app");
  assert.equal(normalizeBrowserUrlInput("localhost:5173"), "http://localhost:5173");
  assert.equal(normalizeBrowserUrlInput("127.0.0.1:8080/api"), "http://127.0.0.1:8080/api");
  assert.equal(normalizeBrowserUrlInput("example.com/docs"), "https://example.com/docs");
  assert.equal(normalizeBrowserUrlInput("file:///etc/passwd"), "file:///etc/passwd");

  const local = classifyBrowserUrl("http://localhost:5173/dashboard");
  assert.equal(local.kind, "localhost");
  assert.equal(local.isLoopback, true);
  assert.equal(local.port, 5173);
  assert.equal(local.canForward, true);

  const pub = classifyBrowserUrl("https://github.com/openai");
  assert.equal(pub.kind, "https");
  assert.equal(pub.isLoopback, false);
  assert.equal(pub.canOpenExternal, true);

  const blocked = classifyBrowserUrl("file:///etc/passwd");
  assert.equal(blocked.kind, "blocked");
  assert.equal(blocked.canOpenExternal, false);

  assert.equal(
    rewriteLoopbackUrlPort("http://localhost:5173/login?next=1", 49123),
    "http://127.0.0.1:49123/login?next=1",
  );
});

test("resolveDevtoolsDrawerHeight clamps between 140px and 60% of panel height", () => {
  assert.equal(resolveDevtoolsDrawerHeight(80, 600), 140);
  assert.equal(resolveDevtoolsDrawerHeight(500, 600), 360);
  assert.equal(resolveDevtoolsDrawerHeight(250, 600), 250);
});
