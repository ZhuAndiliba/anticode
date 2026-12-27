import assert from "node:assert/strict";
import test from "node:test";
import {
  formatBrowserPlatformLabel,
  formatInstallEta,
  formatInstallSpeed,
  normalizeBrowserEngineMode,
  normalizeBrowserMirrorMode,
  platformBrowserExecutablePlaceholder,
  resolveBrowserSetupPhase,
  resolveEffectiveBrowserEngineMode,
  validateCustomBrowserPathDraft,
  validateCustomMirrorBase,
  validateDownloadProxy,
} from "./browserRuntimeView.ts";

test("normalizeBrowserMirrorMode and setup phase state machine", () => {
  assert.equal(normalizeBrowserMirrorMode("npmmirror"), "npmmirror");
  assert.equal(normalizeBrowserMirrorMode("OFFICIAL"), "official");
  assert.equal(normalizeBrowserMirrorMode("custom"), "custom");
  assert.equal(normalizeBrowserMirrorMode("unknown"), "auto");

  assert.equal(normalizeBrowserEngineMode("native"), "native");
  assert.equal(normalizeBrowserEngineMode("chrome"), "chrome");
  assert.equal(normalizeBrowserEngineMode("  CHROME "), "chrome");
  assert.equal(normalizeBrowserEngineMode("invalid"), "native");
  assert.equal(normalizeBrowserEngineMode(""), "native");
  assert.equal(normalizeBrowserEngineMode(null), "native");
  assert.equal(normalizeBrowserEngineMode(undefined), "native");

  assert.equal(
    resolveBrowserSetupPhase({ probing: true, status: null, progress: null }),
    "probing",
  );
  assert.equal(
    resolveBrowserSetupPhase({
      probing: false,
      status: { installed: false, supported: true, platform: "mac-arm64" },
      progress: { stage: "downloading", downloadedBytes: 100 },
    }),
    "installing",
  );
  assert.equal(
    resolveBrowserSetupPhase({
      probing: false,
      status: { installed: true, supported: true, platform: "mac-arm64" },
      progress: null,
    }),
    "ready",
  );
  assert.equal(
    resolveBrowserSetupPhase({
      probing: false,
      status: { installed: false, supported: false, platform: "win-arm64" },
      progress: null,
    }),
    "unsupported",
  );
});

test("speed/ETA formatting and validators reject malformed inputs cleanly", () => {
  assert.equal(formatInstallSpeed(512), "512 B/s");
  assert.equal(formatInstallSpeed(150 * 1024), "150 KB/s");
  assert.equal(formatInstallSpeed(12.5 * 1024 * 1024), "12.5 MB/s");
  assert.equal(formatInstallEta(50_000_000, 100_000_000, 10_000_000), "剩余约 5 秒");

  assert.equal(validateCustomBrowserPathDraft("").valid, true);
  assert.equal(validateCustomBrowserPathDraft("/usr/bin/chromium").valid, true);
  assert.equal(validateCustomBrowserPathDraft("C:\\Chrome\\chrome.exe").valid, true);
  assert.equal(validateCustomBrowserPathDraft("relative/chrome").valid, false);

  assert.equal(validateCustomMirrorBase("https://mirror.corp.local/cft/").trimmed, "https://mirror.corp.local/cft");
  assert.equal(validateCustomMirrorBase("ftp://bad").valid, false);

  assert.equal(validateDownloadProxy("socks5h://127.0.0.1:7890").valid, true);
  assert.equal(validateDownloadProxy("not-a-url").valid, false);

  assert.equal(formatBrowserPlatformLabel("linux-arm64"), "Linux ARM64");
  assert.match(platformBrowserExecutablePlaceholder("macos"), /Google Chrome/);
});

test("resolveEffectiveBrowserEngineMode auto-switches to remote Chrome and reverts to local preference", () => {
  assert.equal(
    resolveEffectiveBrowserEngineMode({
      preferredMode: "native",
      nativeSupported: true,
      remoteWorkspaceConnected: false,
    }),
    "native",
  );
  // Connecting Remote Workspace forces remote Chrome without changing local preference
  assert.equal(
    resolveEffectiveBrowserEngineMode({
      preferredMode: "native",
      nativeSupported: true,
      remoteWorkspaceConnected: true,
    }),
    "chrome",
  );
  // Disconnecting reverts cleanly to persisted native preference
  assert.equal(
    resolveEffectiveBrowserEngineMode({
      preferredMode: "native",
      nativeSupported: true,
      remoteWorkspaceConnected: false,
    }),
    "native",
  );
  // Platforms without native WebView always fall back to Chrome
  assert.equal(
    resolveEffectiveBrowserEngineMode({
      preferredMode: "native",
      nativeSupported: false,
      remoteWorkspaceConnected: false,
    }),
    "chrome",
  );
  // Explicit Chrome preference stays Chrome locally and remotely
  assert.equal(
    resolveEffectiveBrowserEngineMode({
      preferredMode: "chrome",
      nativeSupported: true,
      remoteWorkspaceConnected: false,
    }),
    "chrome",
  );
  // Host with inbound remote clients temporarily switches to collaborative Chrome view
  assert.equal(
    resolveEffectiveBrowserEngineMode({
      preferredMode: "native",
      nativeSupported: true,
      remoteWorkspaceConnected: false,
      hasInboundRemoteClients: true,
      hostLocalOverrideNative: false,
      localChromeInstalled: true,
    }),
    "chrome",
  );
  // Default localChromeInstalled (undefined) also allows collaborative Chrome view
  assert.equal(
    resolveEffectiveBrowserEngineMode({
      preferredMode: "native",
      nativeSupported: true,
      remoteWorkspaceConnected: false,
      hasInboundRemoteClients: true,
    }),
    "chrome",
  );
  // Host temporary override back to local native honors preferredMode
  assert.equal(
    resolveEffectiveBrowserEngineMode({
      preferredMode: "native",
      nativeSupported: true,
      remoteWorkspaceConnected: false,
      hasInboundRemoteClients: true,
      hostLocalOverrideNative: true,
      localChromeInstalled: true,
    }),
    "native",
  );
  // Host without local Chrome installed stays on preferredMode instead of stranding on setup screen
  assert.equal(
    resolveEffectiveBrowserEngineMode({
      preferredMode: "native",
      nativeSupported: true,
      remoteWorkspaceConnected: false,
      hasInboundRemoteClients: true,
      hostLocalOverrideNative: false,
      localChromeInstalled: false,
    }),
    "native",
  );
  // All remote clients disconnected automatically reverts to preferredMode
  assert.equal(
    resolveEffectiveBrowserEngineMode({
      preferredMode: "native",
      nativeSupported: true,
      remoteWorkspaceConnected: false,
      hasInboundRemoteClients: false,
      hostLocalOverrideNative: false,
      localChromeInstalled: true,
    }),
    "native",
  );
  // Remote workspace client always takes precedence over hostLocalOverrideNative / localChromeInstalled
  assert.equal(
    resolveEffectiveBrowserEngineMode({
      preferredMode: "native",
      nativeSupported: true,
      remoteWorkspaceConnected: true,
      hasInboundRemoteClients: false,
      hostLocalOverrideNative: true,
      localChromeInstalled: false,
    }),
    "chrome",
  );
});
