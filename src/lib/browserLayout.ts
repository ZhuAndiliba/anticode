export type WorkspaceLayoutMode = "agent" | "ide";
export type BrowserViewportPreset = "fit" | "desktop" | "mobile";
export type BrowserScaleMode = "contain" | "actual";

export const DEFAULT_INSPECTOR_WIDTH = 470;
export const DEFAULT_BROWSER_INSPECTOR_WIDTH = 640;
export const DEFAULT_IDE_CHAT_WIDTH = 480;
export const MIN_INSPECTOR_WIDTH = 320;
export const MAX_STANDARD_INSPECTOR_WIDTH = 860;
export const MAX_BROWSER_INSPECTOR_WIDTH = 1280;
export const MIN_IDE_CHAT_WIDTH = 320;
export const MAX_IDE_CHAT_WIDTH = 680;
export const MIN_CHAT_PANE_WIDTH = 320;
export const EXPANDED_CHAT_PANE_WIDTH = 340;

export const DESKTOP_PRESET_SIZE = { width: 1280, height: 800 } as const;
export const MOBILE_PRESET_SIZE = { width: 390, height: 844 } as const;

export const DEVTOOLS_MIN_HEIGHT = 140;
export const DEVTOOLS_DEFAULT_HEIGHT = 240;
export const DEVTOOLS_MAX_HEIGHT_RATIO = 0.6;

export type InspectorWidthBounds = {
  min: number;
  max: number;
  defaultWidth: number;
  cssVarName: "--inspector-width" | "--ide-chat-width";
};

export function resolveInspectorWidthBounds(params: {
  mode: WorkspaceLayoutMode;
  activeTab: string;
  workspaceWidth?: number;
  expanded?: boolean;
}): InspectorWidthBounds {
  if (params.mode === "ide") {
    return {
      min: MIN_IDE_CHAT_WIDTH,
      max: MAX_IDE_CHAT_WIDTH,
      defaultWidth: DEFAULT_IDE_CHAT_WIDTH,
      cssVarName: "--ide-chat-width",
    };
  }

  if (params.activeTab === "Browser") {
    const wsWidth =
      typeof params.workspaceWidth === "number" && Number.isFinite(params.workspaceWidth) && params.workspaceWidth > 0
        ? params.workspaceWidth
        : 0;
    const minChat = params.expanded ? EXPANDED_CHAT_PANE_WIDTH : MIN_CHAT_PANE_WIDTH;
    const dynamicMax = wsWidth > 0
      ? Math.max(MAX_STANDARD_INSPECTOR_WIDTH, Math.floor(wsWidth - minChat))
      : MAX_BROWSER_INSPECTOR_WIDTH;
    const max = Math.min(MAX_BROWSER_INSPECTOR_WIDTH, Math.max(MIN_INSPECTOR_WIDTH, dynamicMax));
    return {
      min: MIN_INSPECTOR_WIDTH,
      max,
      defaultWidth: DEFAULT_BROWSER_INSPECTOR_WIDTH,
      cssVarName: "--inspector-width",
    };
  }

  return {
    min: MIN_INSPECTOR_WIDTH,
    max: MAX_STANDARD_INSPECTOR_WIDTH,
    defaultWidth: DEFAULT_INSPECTOR_WIDTH,
    cssVarName: "--inspector-width",
  };
}

export type ViewportLayoutInput = {
  preset: BrowserViewportPreset;
  containerWidth: number;
  containerHeight: number;
  devicePixelRatio?: number;
  mobileRotated?: boolean;
  scaleMode?: BrowserScaleMode;
  degraded?: boolean;
};

export type ViewportLayoutResult = {
  remoteWidth: number;
  remoteHeight: number;
  effectiveDpr: number;
  mobile: boolean;
  displayCssWidth: number;
  displayCssHeight: number;
  canvasPixelWidth: number;
  canvasPixelHeight: number;
  scale: number;
  zoomPercent: number;
};

export function resolveEffectiveDpr(rawDpr?: number, degraded = false): number {
  if (degraded) return 1;
  const dpr = typeof rawDpr === "number" && Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1;
  return Math.min(2, Math.max(1, Math.round(dpr * 100) / 100));
}

export function resolveViewportLayout(input: ViewportLayoutInput): ViewportLayoutResult {
  const safeContainerW = Math.max(240, Math.floor(Number.isFinite(input.containerWidth) ? input.containerWidth : 640));
  const safeContainerH = Math.max(180, Math.floor(Number.isFinite(input.containerHeight) ? input.containerHeight : 480));
  const effectiveDpr = resolveEffectiveDpr(input.devicePixelRatio, Boolean(input.degraded));

  if (input.preset === "fit") {
    const remoteWidth = Math.min(3840, safeContainerW);
    const remoteHeight = Math.min(2160, safeContainerH);
    return {
      remoteWidth,
      remoteHeight,
      effectiveDpr,
      mobile: false,
      displayCssWidth: remoteWidth,
      displayCssHeight: remoteHeight,
      canvasPixelWidth: Math.max(1, Math.round(remoteWidth * effectiveDpr)),
      canvasPixelHeight: Math.max(1, Math.round(remoteHeight * effectiveDpr)),
      scale: 1,
      zoomPercent: 100,
    };
  }

  const mobile = input.preset === "mobile";
  const remoteWidth = mobile
    ? input.mobileRotated
      ? MOBILE_PRESET_SIZE.height
      : MOBILE_PRESET_SIZE.width
    : DESKTOP_PRESET_SIZE.width;
  const remoteHeight = mobile
    ? input.mobileRotated
      ? MOBILE_PRESET_SIZE.width
      : MOBILE_PRESET_SIZE.height
    : DESKTOP_PRESET_SIZE.height;

  // Leave subtle stage breathing room for framed presets
  const usableW = Math.max(160, safeContainerW - 24);
  const usableH = Math.max(140, safeContainerH - 24);
  const scale =
    input.scaleMode === "actual"
      ? 1
      : Math.min(1, usableW / remoteWidth, usableH / remoteHeight);

  const displayCssWidth = Math.max(1, Math.round(remoteWidth * scale));
  const displayCssHeight = Math.max(1, Math.round(remoteHeight * scale));

  return {
    remoteWidth,
    remoteHeight,
    effectiveDpr,
    mobile,
    displayCssWidth,
    displayCssHeight,
    canvasPixelWidth: Math.max(1, Math.round(displayCssWidth * effectiveDpr)),
    canvasPixelHeight: Math.max(1, Math.round(displayCssHeight * effectiveDpr)),
    scale,
    zoomPercent: Math.max(1, Math.round(scale * 100)),
  };
}

export function resolveDevtoolsDrawerHeight(rawHeight: number, panelHeight: number): number {
  const safePanelH = Number.isFinite(panelHeight) && panelHeight > 0 ? panelHeight : 600;
  const maxHeight = Math.max(DEVTOOLS_MIN_HEIGHT, Math.floor(safePanelH * DEVTOOLS_MAX_HEIGHT_RATIO));
  const candidate = Number.isFinite(rawHeight) && rawHeight > 0 ? Math.round(rawHeight) : DEVTOOLS_DEFAULT_HEIGHT;
  return Math.min(maxHeight, Math.max(DEVTOOLS_MIN_HEIGHT, candidate));
}

const BLOCKED_SCHEME_RE = /^(?:file|chrome|chrome-extension|devtools|view-source|javascript|data|blob|edge|opera):/i;
const EXPLICIT_HTTP_RE = /^https?:\/\//i;
const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|::1)$/i;
const IPV4_OR_HOST_PORT_RE = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?(?:\/.*|\?.*|#.*)?$/i;
const BARE_PORT_RE = /^:(\d{1,5})(\/.*|\?.*|#.*)?$/;
const DOMAIN_LIKE_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?(?:[/?#].*)?$/i;

export function normalizeBrowserUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "about:blank") return trimmed;
  if (BLOCKED_SCHEME_RE.test(trimmed)) return trimmed;
  if (EXPLICIT_HTTP_RE.test(trimmed)) return trimmed;

  const barePort = BARE_PORT_RE.exec(trimmed);
  if (barePort) {
    return `http://localhost:${barePort[1]}${barePort[2] ?? ""}`;
  }

  if (IPV4_OR_HOST_PORT_RE.test(trimmed)) {
    return `http://${trimmed}`;
  }

  if (DOMAIN_LIKE_RE.test(trimmed)) {
    return `https://${trimmed}`;
  }

  return trimmed;
}

export type BrowserUrlClassification = {
  kind: "blank" | "localhost" | "https" | "http" | "blocked" | "invalid";
  normalized: string;
  hostname: string;
  port: number | null;
  isLoopback: boolean;
  canForward: boolean;
  canOpenExternal: boolean;
};

export function classifyBrowserUrl(rawUrl: string): BrowserUrlClassification {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed || trimmed === "about:blank") {
    return {
      kind: "blank",
      normalized: "about:blank",
      hostname: "",
      port: null,
      isLoopback: false,
      canForward: false,
      canOpenExternal: false,
    };
  }

  if (BLOCKED_SCHEME_RE.test(trimmed)) {
    return {
      kind: "blocked",
      normalized: trimmed,
      hostname: "",
      port: null,
      isLoopback: false,
      canForward: false,
      canOpenExternal: false,
    };
  }

  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== "http:" && protocol !== "https:") {
      return {
        kind: "blocked",
        normalized: trimmed,
        hostname: parsed.hostname,
        port: null,
        isLoopback: false,
        canForward: false,
        canOpenExternal: false,
      };
    }

    const hostname = parsed.hostname.toLowerCase();
    const isLoopback = LOOPBACK_HOST_RE.test(hostname) || hostname.endsWith(".localhost");
    const explicitPort = parsed.port ? Number.parseInt(parsed.port, 10) : null;
    const effectivePort =
      explicitPort && Number.isFinite(explicitPort) && explicitPort >= 1 && explicitPort <= 65535
        ? explicitPort
        : protocol === "https:"
          ? 443
          : 80;

    return {
      kind: isLoopback ? "localhost" : protocol === "https:" ? "https" : "http",
      normalized: parsed.toString(),
      hostname,
      port: effectivePort,
      isLoopback,
      canForward: isLoopback && effectivePort >= 1 && effectivePort <= 65535,
      canOpenExternal: true,
    };
  } catch {
    return {
      kind: "invalid",
      normalized: trimmed,
      hostname: "",
      port: null,
      isLoopback: false,
      canForward: false,
      canOpenExternal: false,
    };
  }
}

export function rewriteLoopbackUrlPort(rawUrl: string, localPort: number): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.hostname = "127.0.0.1";
    parsed.port = String(localPort);
    return parsed.toString();
  } catch {
    return `http://127.0.0.1:${localPort}/`;
  }
}
