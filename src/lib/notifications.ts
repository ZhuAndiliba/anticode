import { invoke as tauriInvoke } from "@tauri-apps/api/core";

export type NotificationKind = "approval" | "finished";
export type NotificationWhen = "unfocused" | "always";
export type BuiltinNotificationSound = "chime" | "ping" | "none";

export type NotificationEvents = {
  approval: boolean;
  finished: boolean;
};

export type NotificationSettings = {
  notificationsEnabled: boolean;
  notificationEvents: NotificationEvents;
  notificationWhen: NotificationWhen;
  notificationSound: string;
  notificationDockBadge: boolean;
};

export type NotificationSettingsInput = {
  notificationsEnabled?: boolean;
  notificationEvents?: Partial<NotificationEvents> | null;
  notificationWhen?: NotificationWhen | string | null;
  notificationSound?: string | null;
  notificationDockBadge?: boolean;
};

export type DesktopNotificationClickedPayload = {
  id?: string;
  host?: string | null;
  projectPath?: string | null;
  cascadeId?: string | null;
};

export type ShouldDispatchNotificationParams = {
  settings?: NotificationSettingsInput | null;
  kind: NotificationKind;
  isFocusedOnChat: boolean;
};

export type HistorySyncIntervalParams = {
  documentHidden: boolean;
  notificationsEnabled: boolean;
  hasAnyActive: boolean;
  hasAnyStandby: boolean;
};

export type DispatchDesktopNotificationParams = {
  id?: string;
  title: string;
  body: string;
  host?: string | null;
  projectPath?: string | null;
  cascadeId?: string | null;
  onClick?: () => void;
  silent?: boolean;
};

export type PlaySoundOptions = {
  debouncer?: SoundDebouncer;
  bypassDebounce?: boolean;
};

export type TrayAttentionCounts = {
  awaitingCount: number;
  unreadCount: number;
  runningCount: number;
};

export type SoundDebouncer = {
  shouldPlay: () => boolean;
  reset: () => void;
};

export type AudioParamLike = {
  setValueAtTime: (value: number, startTime: number) => unknown;
  linearRampToValueAtTime?: (value: number, endTime: number) => unknown;
  exponentialRampToValueAtTime: (value: number, endTime: number) => unknown;
};

export type OscillatorLike = {
  type: OscillatorType;
  frequency: AudioParamLike;
  connect: (destination: unknown) => unknown;
  start: (when?: number) => void;
  stop: (when?: number) => void;
  disconnect?: () => void;
  onended?: (() => void) | null;
};

export type GainNodeLike = {
  gain: AudioParamLike;
  connect: (destination: unknown) => unknown;
  disconnect?: () => void;
};

export type AudioContextLike = {
  state?: string;
  currentTime: number;
  destination: unknown;
  resume?: () => Promise<void>;
  createOscillator: () => OscillatorLike;
  createGain: () => GainNodeLike;
};

export type WebNotificationInstanceLike = {
  onclick: ((ev: Event) => unknown) | null;
  close: () => void;
};

export type WebNotificationCtorLike = {
  new (title: string, options?: NotificationOptions): WebNotificationInstanceLike;
  permission: NotificationPermission;
  requestPermission?: () => Promise<NotificationPermission>;
};

export type NotificationBridgeDeps = {
  isTauri?: () => boolean;
  invoke?: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  getNotificationCtor?: () => WebNotificationCtorLike | undefined;
  focusWindow?: () => void;
  getDocumentHasFocus?: () => boolean;
  getAudioContext?: () => AudioContextLike | null;
  defaultSoundDebouncer?: SoundDebouncer;
};

export const FOREGROUND_ACTIVE_SYNC_MS = 3500;
export const FOREGROUND_STANDBY_SYNC_MS = 6000;
export const FOREGROUND_IDLE_SYNC_MS = 12_000;
export const BACKGROUND_ACTIVE_SYNC_MS = 5000;
export const DEFAULT_SOUND_DEBOUNCE_MS = 1000;

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  notificationsEnabled: true,
  notificationEvents: {
    approval: true,
    finished: true,
  },
  notificationWhen: "unfocused",
  notificationSound: "chime",
  notificationDockBadge: true,
};

const SYSTEM_SOUND_PREFIX = "system:";
const UNSAFE_SOUND_NAME_RE = /[/\\]|\.\.|[\u0000-\u001f\u007f]/;

export function sanitizeSystemSoundName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || UNSAFE_SOUND_NAME_RE.test(trimmed)) return null;
  return trimmed;
}

export function normalizeNotificationWhen(raw?: unknown): NotificationWhen {
  if (typeof raw === "string" && raw.trim().toLowerCase() === "always") {
    return "always";
  }
  return "unfocused";
}

export function normalizeNotificationSound(raw?: unknown): string {
  if (typeof raw !== "string") return DEFAULT_NOTIFICATION_SETTINGS.notificationSound;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_NOTIFICATION_SETTINGS.notificationSound;
  const lower = trimmed.toLowerCase();
  if (lower === "chime" || lower === "ping" || lower === "none") {
    return lower;
  }
  if (lower.startsWith(SYSTEM_SOUND_PREFIX)) {
    const soundName = sanitizeSystemSoundName(trimmed.slice(SYSTEM_SOUND_PREFIX.length));
    if (soundName) {
      return `${SYSTEM_SOUND_PREFIX}${soundName}`;
    }
  }
  return DEFAULT_NOTIFICATION_SETTINGS.notificationSound;
}

export function normalizeNotificationSettings(
  raw?: NotificationSettingsInput | null,
): NotificationSettings {
  return {
    notificationsEnabled:
      typeof raw?.notificationsEnabled === "boolean"
        ? raw.notificationsEnabled
        : DEFAULT_NOTIFICATION_SETTINGS.notificationsEnabled,
    notificationEvents: {
      approval:
        typeof raw?.notificationEvents?.approval === "boolean"
          ? raw.notificationEvents.approval
          : DEFAULT_NOTIFICATION_SETTINGS.notificationEvents.approval,
      finished:
        typeof raw?.notificationEvents?.finished === "boolean"
          ? raw.notificationEvents.finished
          : DEFAULT_NOTIFICATION_SETTINGS.notificationEvents.finished,
    },
    notificationWhen: normalizeNotificationWhen(raw?.notificationWhen),
    notificationSound: normalizeNotificationSound(raw?.notificationSound),
    notificationDockBadge:
      typeof raw?.notificationDockBadge === "boolean"
        ? raw.notificationDockBadge
        : DEFAULT_NOTIFICATION_SETTINGS.notificationDockBadge,
  };
}

export function isDefaultNotificationSettings(
  raw?: NotificationSettingsInput | null,
): boolean {
  const cfg = normalizeNotificationSettings(raw);
  return (
    cfg.notificationsEnabled === DEFAULT_NOTIFICATION_SETTINGS.notificationsEnabled &&
    cfg.notificationEvents.approval === DEFAULT_NOTIFICATION_SETTINGS.notificationEvents.approval &&
    cfg.notificationEvents.finished === DEFAULT_NOTIFICATION_SETTINGS.notificationEvents.finished &&
    cfg.notificationWhen === DEFAULT_NOTIFICATION_SETTINGS.notificationWhen &&
    cfg.notificationSound === DEFAULT_NOTIFICATION_SETTINGS.notificationSound &&
    cfg.notificationDockBadge === DEFAULT_NOTIFICATION_SETTINGS.notificationDockBadge
  );
}

export function shouldDispatchDesktopNotification(
  params: ShouldDispatchNotificationParams,
): boolean {
  const cfg = normalizeNotificationSettings(params.settings);
  if (!cfg.notificationsEnabled) return false;
  if (!cfg.notificationEvents[params.kind]) return false;
  if (cfg.notificationWhen === "unfocused" && params.isFocusedOnChat) {
    return false;
  }
  return true;
}

export function resolveHistorySyncIntervalMs(
  params: HistorySyncIntervalParams,
): number | null {
  if (params.documentHidden) {
    if (params.hasAnyActive || params.notificationsEnabled) {
      return BACKGROUND_ACTIVE_SYNC_MS;
    }
    return null;
  }
  if (params.hasAnyActive) return FOREGROUND_ACTIVE_SYNC_MS;
  return params.hasAnyStandby ? FOREGROUND_STANDBY_SYNC_MS : FOREGROUND_IDLE_SYNC_MS;
}

export function createSoundDebouncer(
  windowMs = DEFAULT_SOUND_DEBOUNCE_MS,
  now: () => number = () => Date.now(),
): SoundDebouncer {
  let lastPlayedAt = Number.NEGATIVE_INFINITY;
  const safeWindow = Number.isFinite(windowMs) && windowMs >= 0 ? windowMs : DEFAULT_SOUND_DEBOUNCE_MS;
  return {
    shouldPlay() {
      const current = now();
      if (current - lastPlayedAt < safeWindow) {
        return false;
      }
      lastPlayedAt = current;
      return true;
    },
    reset() {
      lastPlayedAt = Number.NEGATIVE_INFINITY;
    },
  };
}

export function isTauriNotificationRuntime(runtime: unknown = globalThis): boolean {
  if (!runtime || typeof runtime !== "object") return false;
  const target = runtime as {
    isTauri?: unknown;
    __TAURI_INTERNALS__?: unknown;
    __TAURI__?: unknown;
  };
  return Boolean(target.isTauri || target.__TAURI_INTERNALS__ || target.__TAURI__);
}

export function buildNotificationId(
  host?: string | null,
  cascadeId?: string | null,
  fallbackKind?: NotificationKind,
): string {
  const cleanHost = host?.trim() || "local";
  const cleanCascade = cascadeId?.trim() || "";
  if (cleanCascade) {
    return `${cleanHost}:${cleanCascade}`;
  }
  return `anticode:${cleanHost}:${fallbackKind ?? "notice"}`;
}

function toSafeCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

let sharedAudioContext: AudioContextLike | null = null;

function getBrowserAudioContext(): AudioContextLike | null {
  if (typeof window === "undefined") return null;
  if (sharedAudioContext && sharedAudioContext.state !== "closed") {
    return sharedAudioContext;
  }
  const win = window as unknown as {
    AudioContext?: new () => AudioContextLike;
    webkitAudioContext?: new () => AudioContextLike;
  };
  const Ctor = win.AudioContext ?? win.webkitAudioContext;
  if (typeof Ctor !== "function") return null;
  try {
    sharedAudioContext = new Ctor();
    return sharedAudioContext;
  } catch {
    return null;
  }
}

function scheduleTone(
  ctx: AudioContextLike,
  frequency: number,
  startAt: number,
  durationSec: number,
  peakGain: number,
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(frequency, startAt);

  gain.gain.setValueAtTime(0.0001, startAt);
  if (typeof gain.gain.linearRampToValueAtTime === "function") {
    gain.gain.linearRampToValueAtTime(peakGain, startAt + 0.012);
  } else {
    gain.gain.setValueAtTime(peakGain, startAt + 0.012);
  }
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.onended = () => {
    try {
      osc.disconnect?.();
      gain.disconnect?.();
    } catch {
      // Ignore cleanup errors on already-disconnected audio nodes.
    }
  };
  osc.start(startAt);
  osc.stop(startAt + durationSec + 0.02);
}

export async function playSynthesizedSound(
  kind: "chime" | "ping",
  getAudioContext: () => AudioContextLike | null = getBrowserAudioContext,
): Promise<boolean> {
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      try {
        await ctx.resume();
      } catch {
        return false;
      }
    }
    const base = ctx.currentTime + 0.01;
    if (kind === "chime") {
      // Crisp pleasant two-tone doorbell chime (A5 -> E6)
      scheduleTone(ctx, 880, base, 0.22, 0.14);
      scheduleTone(ctx, 1318.51, base + 0.11, 0.3, 0.13);
    } else {
      // Soft single-tone ping (G5)
      scheduleTone(ctx, 783.99, base, 0.24, 0.13);
    }
    return true;
  } catch {
    return false;
  }
}

export function createNotificationBridge(deps: NotificationBridgeDeps = {}) {
  const checkTauri = deps.isTauri ?? (() => isTauriNotificationRuntime());
  const invokeFn = deps.invoke ?? tauriInvoke;
  const getNotificationCtor =
    deps.getNotificationCtor ??
    (() =>
      typeof window !== "undefined" && typeof Notification !== "undefined"
        ? (Notification as unknown as WebNotificationCtorLike)
        : undefined);
  const focusWindow =
    deps.focusWindow ??
    (() => {
      if (typeof window !== "undefined") {
        window.focus();
      }
    });
  const getDocumentHasFocus =
    deps.getDocumentHasFocus ??
    (() => (typeof document !== "undefined" ? document.hasFocus() : true));
  const getAudioContext = deps.getAudioContext ?? getBrowserAudioContext;
  const defaultDebouncer = deps.defaultSoundDebouncer ?? createSoundDebouncer();

  async function dispatchDesktopNotification(
    params: DispatchDesktopNotificationParams,
  ): Promise<boolean> {
    const title = params.title;
    const body = params.body;

    if (checkTauri()) {
      const id =
        params.id?.trim() ||
        buildNotificationId(params.host, params.cascadeId);
      try {
        const sent = await invokeFn<boolean>("send_desktop_notification", {
          id,
          title,
          body,
          host: params.host ?? null,
          projectPath: params.projectPath ?? null,
          cascadeId: params.cascadeId ?? null,
        });
        return Boolean(sent);
      } catch {
        return false;
      }
    }

    const NotificationCtor = getNotificationCtor();
    if (!NotificationCtor) return false;

    try {
      let permission: NotificationPermission = NotificationCtor.permission;
      if (
        permission === "default" &&
        typeof NotificationCtor.requestPermission === "function"
      ) {
        permission = await NotificationCtor.requestPermission();
      }
      if (permission !== "granted") {
        return false;
      }

      const notification = new NotificationCtor(title, {
        body,
        silent: params.silent ?? false,
      });
      if (params.onClick) {
        notification.onclick = () => {
          try {
            focusWindow();
          } catch {
            // Ignore browser focus restrictions.
          }
          params.onClick?.();
          notification.close();
        };
      }
      return true;
    } catch {
      return false;
    }
  }

  async function playNotificationSound(
    rawSound: string | null | undefined,
    options: PlaySoundOptions = {},
  ): Promise<boolean> {
    const sound = normalizeNotificationSound(rawSound);
    if (sound === "none") return false;

    const debouncer = options.debouncer ?? defaultDebouncer;
    if (!options.bypassDebounce && !debouncer.shouldPlay()) {
      return false;
    }

    if (sound === "chime" || sound === "ping") {
      return playSynthesizedSound(sound, getAudioContext);
    }

    if (sound.startsWith(SYSTEM_SOUND_PREFIX)) {
      if (!checkTauri()) return false;
      try {
        const played = await invokeFn<boolean>("play_notification_sound", { sound });
        return Boolean(played);
      } catch {
        return false;
      }
    }

    return false;
  }

  async function listSystemNotificationSounds(): Promise<string[]> {
    if (!checkTauri()) return [];
    try {
      const list = await invokeFn<string[]>("list_system_notification_sounds");
      if (!Array.isArray(list)) return [];
      const seen = new Set<string>();
      const out: string[] = [];
      for (const item of list) {
        const clean = sanitizeSystemSoundName(item);
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean);
      }
      return out;
    } catch {
      return [];
    }
  }

  async function setAppBadgeCount(count: number): Promise<void> {
    if (!checkTauri()) return;
    try {
      await invokeFn<void>("set_app_badge_count", {
        count: toSafeCount(count),
      });
    } catch {
      // Ignore platform unsupported or transient IPC failures.
    }
  }

  async function requestWindowAttention(critical = false): Promise<void> {
    if (!checkTauri()) return;
    try {
      await invokeFn<void>("request_window_attention", {
        critical: Boolean(critical),
      });
    } catch {
      // Ignore platform unsupported or transient IPC failures.
    }
  }

  async function isMainWindowFocused(): Promise<boolean> {
    if (!checkTauri()) {
      return getDocumentHasFocus();
    }
    try {
      const focused = await invokeFn<boolean>("is_main_window_focused");
      return Boolean(focused);
    } catch {
      return getDocumentHasFocus();
    }
  }

  async function updateTrayAttention(counts: TrayAttentionCounts): Promise<void> {
    if (!checkTauri()) return;
    try {
      await invokeFn<void>("update_tray_attention", {
        awaitingCount: toSafeCount(counts.awaitingCount),
        unreadCount: toSafeCount(counts.unreadCount),
        runningCount: toSafeCount(counts.runningCount),
      });
    } catch {
      // Ignore platform unsupported or transient IPC failures.
    }
  }

  return {
    dispatchDesktopNotification,
    playNotificationSound,
    listSystemNotificationSounds,
    setAppBadgeCount,
    requestWindowAttention,
    isMainWindowFocused,
    updateTrayAttention,
  };
}

const defaultBridge = createNotificationBridge();

export function dispatchDesktopNotification(
  params: DispatchDesktopNotificationParams,
): Promise<boolean> {
  return defaultBridge.dispatchDesktopNotification(params);
}

export function playNotificationSound(
  rawSound: string | null | undefined,
  options?: PlaySoundOptions,
): Promise<boolean> {
  return defaultBridge.playNotificationSound(rawSound, options);
}

export function listSystemNotificationSounds(): Promise<string[]> {
  return defaultBridge.listSystemNotificationSounds();
}

export function setAppBadgeCount(count: number): Promise<void> {
  return defaultBridge.setAppBadgeCount(count);
}

export function requestWindowAttention(critical = false): Promise<void> {
  return defaultBridge.requestWindowAttention(critical);
}

export function isMainWindowFocused(): Promise<boolean> {
  return defaultBridge.isMainWindowFocused();
}

export function updateTrayAttention(counts: TrayAttentionCounts): Promise<void> {
  return defaultBridge.updateTrayAttention(counts);
}
