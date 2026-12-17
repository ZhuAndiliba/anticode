type NavigatorLike = {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string };
};

export function detectMacPlatform(nav?: NavigatorLike): boolean {
  const target = nav ?? (typeof navigator !== "undefined" ? (navigator as NavigatorLike) : undefined);
  if (!target) return false;
  const uadPlatform = target.userAgentData?.platform ?? "";
  if (uadPlatform) {
    return /^macos$/i.test(uadPlatform.trim()) || /\bmac\b/i.test(uadPlatform);
  }
  const platform = target.platform ?? "";
  if (platform) {
    if (/iphone|ipad|ipod/i.test(platform)) return false;
    if (/mac/i.test(platform)) return true;
  }
  const ua = target.userAgent ?? "";
  if (/iphone|ipad|ipod/i.test(ua)) return false;
  return /macintosh|mac os x/i.test(ua);
}

let cachedMacPlatform: boolean | null = null;

export function isMacOS(): boolean {
  if (cachedMacPlatform === null) {
    cachedMacPlatform = detectMacPlatform();
  }
  return cachedMacPlatform;
}

export function macDragRegion(): "deep" | undefined {
  return isMacOS() ? "deep" : undefined;
}

export function initPlatform(doc?: Document, nav?: NavigatorLike): boolean {
  const isMac = nav ? detectMacPlatform(nav) : isMacOS();
  const root = (doc ?? (typeof document !== "undefined" ? document : undefined))?.documentElement;
  if (root) {
    if (isMac) {
      root.dataset.platform = "macos";
      root.classList?.add("platform-macos");
    } else {
      delete root.dataset.platform;
      root.classList?.remove("platform-macos");
    }
  }
  return isMac;
}

export function resetPlatformCacheForTest(): void {
  cachedMacPlatform = null;
}
