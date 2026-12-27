import type { HostPlatform } from "./hotkeys";

export type BrowserMirrorMode = "auto" | "npmmirror" | "official" | "custom";
export type BrowserEngineModeValue = "native" | "chrome";

export type BrowserInstallStage =
  | "probing"
  | "downloading"
  | "verifying"
  | "extracting"
  | "ready"
  | "cancelled"
  | "error";

export type BrowserRuntimeStatusLike = {
  installed: boolean;
  supported: boolean;
  platform: string;
  version?: string | null;
  pinnedVersion?: string | null;
  executablePath?: string | null;
  customPath?: string | null;
  customPathValid?: boolean | null;
  source?: "managed" | "custom" | null;
  unsupportedReason?: string | null;
  missingLibs?: string[];
  installHint?: string | null;
  sizeBytes?: number | null;
};

export type BrowserInstallProgressLike = {
  stage: BrowserInstallStage;
  version?: string | null;
  sourceLabel?: string | null;
  downloadedBytes: number;
  totalBytes?: number | null;
  resumedBytes?: number | null;
  speedBytesPerSec?: number | null;
  percent?: number | null;
  message?: string | null;
};

export type BrowserSetupPhase =
  | "probing"
  | "ready"
  | "installing"
  | "error"
  | "cancelled"
  | "unsupported"
  | "missing";

export function normalizeBrowserMirrorMode(raw?: string | null): BrowserMirrorMode {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "npmmirror" || norm === "official" || norm === "custom") {
    return norm;
  }
  return "auto";
}

export function normalizeBrowserEngineMode(raw?: string | null): BrowserEngineModeValue {
  return (raw ?? "").trim().toLowerCase() === "chrome" ? "chrome" : "native";
}

/**
 * Computes the effective browser engine without mutating the user's persisted local preference.
 * - When connected to a Remote Workspace, always routes to the remote host's headless Chrome
 *   engine so browser tabs, multi-port backend APIs, login state, and remote AI stay unified.
 * - When the local host has inbound remote clients connected (and has not temporarily overridden
 *   back to native, and Chrome is available), temporarily switches to Chrome collaborative view
 *   so host and remote stay synced; reverts automatically to `preferredMode` once clients disconnect.
 */
export function resolveEffectiveBrowserEngineMode(params: {
  preferredMode: BrowserEngineModeValue;
  nativeSupported: boolean;
  remoteWorkspaceConnected: boolean;
  hasInboundRemoteClients?: boolean;
  hostLocalOverrideNative?: boolean;
  localChromeInstalled?: boolean;
}): BrowserEngineModeValue {
  if (params.remoteWorkspaceConnected) return "chrome";
  if (!params.nativeSupported) return "chrome";
  if (
    params.hasInboundRemoteClients === true &&
    !params.hostLocalOverrideNative &&
    params.localChromeInstalled !== false
  ) {
    return "chrome";
  }
  return normalizeBrowserEngineMode(params.preferredMode);
}

export function resolveBrowserSetupPhase(params: {
  probing: boolean;
  status: BrowserRuntimeStatusLike | null;
  progress: BrowserInstallProgressLike | null;
  error?: string | null;
}): BrowserSetupPhase {
  if (params.progress) {
    if (
      params.progress.stage === "probing" ||
      params.progress.stage === "downloading" ||
      params.progress.stage === "verifying" ||
      params.progress.stage === "extracting"
    ) {
      return "installing";
    }
    if (params.progress.stage === "cancelled") {
      return "cancelled";
    }
    if (params.progress.stage === "error") {
      return "error";
    }
  }
  if (params.probing && !params.status) return "probing";
  if (params.status?.installed) return "ready";
  if (params.error) return "error";
  if (params.status && !params.status.supported) return "unsupported";
  return "missing";
}

export function formatInstallSpeed(bytesPerSec?: number | null): string {
  if (typeof bytesPerSec !== "number" || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return "";
  }
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  const kb = bytesPerSec / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB/s`;
  return `${(kb / 1024).toFixed(1)} MB/s`;
}

export function formatInstallEta(
  downloadedBytes: number,
  totalBytes?: number | null,
  speedBytesPerSec?: number | null,
): string | null {
  if (
    typeof totalBytes !== "number" ||
    !Number.isFinite(totalBytes) ||
    totalBytes <= downloadedBytes ||
    typeof speedBytesPerSec !== "number" ||
    !Number.isFinite(speedBytesPerSec) ||
    speedBytesPerSec <= 0
  ) {
    return null;
  }
  const remainSec = Math.ceil((totalBytes - downloadedBytes) / speedBytesPerSec);
  if (remainSec < 60) return `剩余约 ${remainSec} 秒`;
  const mins = Math.floor(remainSec / 60);
  const secs = remainSec % 60;
  return secs > 0 ? `剩余约 ${mins} 分 ${secs} 秒` : `剩余约 ${mins} 分钟`;
}

export function validateCustomBrowserPathDraft(raw: string): {
  valid: boolean;
  trimmed: string;
  reason?: "relative" | "invalidChars";
} {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: true, trimmed: "" };
  if (/[\r\n\0]/.test(trimmed)) {
    return { valid: false, trimmed, reason: "invalidChars" };
  }
  const isAbsUnix = trimmed.startsWith("/") || trimmed.startsWith("~/");
  const isAbsWin = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
  if (!isAbsUnix && !isAbsWin) {
    return { valid: false, trimmed, reason: "relative" };
  }
  return { valid: true, trimmed };
}

export function validateCustomMirrorBase(raw: string): {
  valid: boolean;
  trimmed: string;
  reason?: "invalidProtocol";
} {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return { valid: true, trimmed: "" };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { valid: false, trimmed, reason: "invalidProtocol" };
    }
    return { valid: true, trimmed };
  } catch {
    return { valid: false, trimmed, reason: "invalidProtocol" };
  }
}

export function validateDownloadProxy(raw: string): {
  valid: boolean;
  trimmed: string;
  reason?: "invalidProtocol";
} {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: true, trimmed: "" };
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:" &&
      parsed.protocol !== "socks5:" &&
      parsed.protocol !== "socks5h:"
    ) {
      return { valid: false, trimmed, reason: "invalidProtocol" };
    }
    return { valid: true, trimmed };
  } catch {
    return { valid: false, trimmed, reason: "invalidProtocol" };
  }
}

export function platformBrowserExecutablePlaceholder(platform: HostPlatform): string {
  if (platform === "macos") {
    return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  }
  if (platform === "windows") {
    return "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  }
  return "/usr/bin/chromium";
}

export function formatBrowserPlatformLabel(platform?: string | null): string {
  switch ((platform ?? "").trim().toLowerCase()) {
    case "mac-arm64":
    case "darwin/arm64":
      return "macOS Apple Silicon";
    case "mac-x64":
    case "darwin/x86_64":
      return "macOS Intel";
    case "win64":
    case "windows/x86_64":
      return "Windows x64";
    case "win-arm64":
    case "windows/arm64":
      return "Windows ARM64";
    case "linux64":
    case "linux/x86_64":
      return "Linux x64";
    case "linux-arm64":
    case "linux/arm64":
      return "Linux ARM64";
    default:
      return platform || "未知平台";
  }
}
