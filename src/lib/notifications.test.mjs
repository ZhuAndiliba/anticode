import assert from "node:assert/strict";
import test from "node:test";
import {
  BACKGROUND_ACTIVE_SYNC_MS,
  buildNotificationId,
  createNotificationBridge,
  createSoundDebouncer,
  DEFAULT_NOTIFICATION_SETTINGS,
  FOREGROUND_ACTIVE_SYNC_MS,
  FOREGROUND_IDLE_SYNC_MS,
  FOREGROUND_STANDBY_SYNC_MS,
  isDefaultNotificationSettings,
  isTauriNotificationRuntime,
  normalizeNotificationSettings,
  normalizeNotificationSound,
  normalizeNotificationWhen,
  resolveHistorySyncIntervalMs,
  sanitizeSystemSoundName,
  shouldDispatchDesktopNotification,
} from "./notifications.ts";

function createFakeAudioContext({ suspended = false, rejectResume = false } = {}) {
  const oscillators = [];
  let resumed = false;
  return {
    oscillators,
    get resumed() {
      return resumed;
    },
    ctx: {
      state: suspended ? "suspended" : "running",
      currentTime: 10,
      destination: { id: "dest" },
      async resume() {
        if (rejectResume) throw new Error("Autoplay blocked");
        resumed = true;
        this.state = "running";
      },
      createOscillator() {
        const osc = {
          type: "sine",
          freqCalls: [],
          startedAt: null,
          stoppedAt: null,
          connectedTo: null,
          frequency: {
            setValueAtTime(v, t) {
              osc.freqCalls.push([v, t]);
            },
            exponentialRampToValueAtTime() {},
          },
          connect(dest) {
            osc.connectedTo = dest;
          },
          start(when) {
            osc.startedAt = when;
          },
          stop(when) {
            osc.stoppedAt = when;
          },
          disconnect() {},
          onended: null,
        };
        oscillators.push(osc);
        return osc;
      },
      createGain() {
        return {
          gain: {
            setValueAtTime() {},
            linearRampToValueAtTime() {},
            exponentialRampToValueAtTime() {},
          },
          connect() {},
          disconnect() {},
        };
      },
    },
  };
}

test("normalizeNotificationSettings returns defaults and preserves backward compatibility", () => {
  assert.deepEqual(normalizeNotificationSettings(undefined), DEFAULT_NOTIFICATION_SETTINGS);
  assert.deepEqual(normalizeNotificationSettings(null), DEFAULT_NOTIFICATION_SETTINGS);
  assert.deepEqual(normalizeNotificationSettings({}), DEFAULT_NOTIFICATION_SETTINGS);

  // Legacy config with only notificationsEnabled: false
  assert.deepEqual(normalizeNotificationSettings({ notificationsEnabled: false }), {
    notificationsEnabled: false,
    notificationEvents: { approval: true, finished: true },
    notificationWhen: "unfocused",
    notificationSound: "chime",
    notificationDockBadge: true,
  });

  // Partial event override and case-insensitive normalization
  assert.deepEqual(
    normalizeNotificationSettings({
      notificationsEnabled: true,
      notificationEvents: { approval: false },
      notificationWhen: " ALWAYS ",
      notificationSound: " PING ",
      notificationDockBadge: false,
    }),
    {
      notificationsEnabled: true,
      notificationEvents: { approval: false, finished: true },
      notificationWhen: "always",
      notificationSound: "ping",
      notificationDockBadge: false,
    },
  );
});

test("normalizeNotificationSound and normalizeNotificationWhen reject invalid or unsafe inputs", () => {
  assert.equal(normalizeNotificationWhen("always"), "always");
  assert.equal(normalizeNotificationWhen("unfocused"), "unfocused");
  assert.equal(normalizeNotificationWhen("never"), "unfocused");
  assert.equal(normalizeNotificationWhen(null), "unfocused");

  assert.equal(normalizeNotificationSound("chime"), "chime");
  assert.equal(normalizeNotificationSound("PING"), "ping");
  assert.equal(normalizeNotificationSound("none"), "none");
  assert.equal(normalizeNotificationSound("system:Glass"), "system:Glass");
  assert.equal(normalizeNotificationSound("SYSTEM: Funk "), "system:Funk");
  assert.equal(normalizeNotificationSound("system:../etc/passwd"), "chime");
  assert.equal(normalizeNotificationSound("system:foo/bar"), "chime");
  assert.equal(normalizeNotificationSound("system:foo\\bar"), "chime");
  assert.equal(normalizeNotificationSound("system:   "), "chime");
  assert.equal(normalizeNotificationSound("unknown-sound"), "chime");
  assert.equal(sanitizeSystemSoundName("Submarine"), "Submarine");
  assert.equal(sanitizeSystemSoundName("../Submarine"), null);
});

test("isDefaultNotificationSettings detects default vs customized configs", () => {
  assert.equal(isDefaultNotificationSettings(undefined), true);
  assert.equal(isDefaultNotificationSettings(DEFAULT_NOTIFICATION_SETTINGS), true);
  assert.equal(isDefaultNotificationSettings({ notificationsEnabled: false }), false);
  assert.equal(isDefaultNotificationSettings({ notificationEvents: { finished: false } }), false);
  assert.equal(isDefaultNotificationSettings({ notificationWhen: "always" }), false);
  assert.equal(isDefaultNotificationSettings({ notificationSound: "ping" }), false);
  assert.equal(isDefaultNotificationSettings({ notificationDockBadge: false }), false);
});

test("shouldDispatchDesktopNotification checks master switch, event switch, timing, and focus strictly", () => {
  // Master switch disabled blocks everything even with always
  assert.equal(
    shouldDispatchDesktopNotification({
      settings: { notificationsEnabled: false, notificationWhen: "always" },
      kind: "approval",
      isFocusedOnChat: false,
    }),
    false,
  );
  assert.equal(
    shouldDispatchDesktopNotification({
      settings: { notificationsEnabled: false, notificationWhen: "always" },
      kind: "finished",
      isFocusedOnChat: false,
    }),
    false,
  );

  // Per-event switches isolate approval vs finished
  const onlyApproval = {
    notificationsEnabled: true,
    notificationEvents: { approval: true, finished: false },
    notificationWhen: "unfocused",
  };
  assert.equal(
    shouldDispatchDesktopNotification({ settings: onlyApproval, kind: "approval", isFocusedOnChat: false }),
    true,
  );
  assert.equal(
    shouldDispatchDesktopNotification({ settings: onlyApproval, kind: "finished", isFocusedOnChat: false }),
    false,
  );

  const onlyFinished = {
    notificationsEnabled: true,
    notificationEvents: { approval: false, finished: true },
    notificationWhen: "always",
  };
  assert.equal(
    shouldDispatchDesktopNotification({ settings: onlyFinished, kind: "approval", isFocusedOnChat: false }),
    false,
  );
  assert.equal(
    shouldDispatchDesktopNotification({ settings: onlyFinished, kind: "finished", isFocusedOnChat: true }),
    true,
  );

  // unfocused suppresses when focused on same chat, allows when unfocused
  assert.equal(
    shouldDispatchDesktopNotification({
      settings: { notificationsEnabled: true, notificationWhen: "unfocused" },
      kind: "finished",
      isFocusedOnChat: true,
    }),
    false,
  );
  assert.equal(
    shouldDispatchDesktopNotification({
      settings: { notificationsEnabled: true, notificationWhen: "unfocused" },
      kind: "finished",
      isFocusedOnChat: false,
    }),
    true,
  );

  // always dispatches even while focused on chat
  assert.equal(
    shouldDispatchDesktopNotification({
      settings: { notificationsEnabled: true, notificationWhen: "always" },
      kind: "approval",
      isFocusedOnChat: true,
    }),
    true,
  );
});

test("createSoundDebouncer enforces 1-second cooldown and supports reset", () => {
  let clock = 0;
  const debouncer = createSoundDebouncer(1000, () => clock);

  assert.equal(debouncer.shouldPlay(), true);
  clock = 250;
  assert.equal(debouncer.shouldPlay(), false);
  clock = 999;
  assert.equal(debouncer.shouldPlay(), false);
  clock = 1000;
  assert.equal(debouncer.shouldPlay(), true);
  clock = 1500;
  assert.equal(debouncer.shouldPlay(), false);

  debouncer.reset();
  assert.equal(debouncer.shouldPlay(), true);
});

test("resolveHistorySyncIntervalMs keeps gentle polling when hidden if notifications or active chats exist", () => {
  assert.equal(
    resolveHistorySyncIntervalMs({
      documentHidden: false,
      notificationsEnabled: true,
      hasAnyActive: true,
      hasAnyStandby: false,
    }),
    FOREGROUND_ACTIVE_SYNC_MS,
  );
  assert.equal(
    resolveHistorySyncIntervalMs({
      documentHidden: false,
      notificationsEnabled: true,
      hasAnyActive: false,
      hasAnyStandby: true,
    }),
    FOREGROUND_STANDBY_SYNC_MS,
  );
  assert.equal(
    resolveHistorySyncIntervalMs({
      documentHidden: false,
      notificationsEnabled: true,
      hasAnyActive: false,
      hasAnyStandby: false,
    }),
    FOREGROUND_IDLE_SYNC_MS,
  );

  // Hidden + notifications enabled -> gentle 5000ms polling
  assert.equal(
    resolveHistorySyncIntervalMs({
      documentHidden: true,
      notificationsEnabled: true,
      hasAnyActive: false,
      hasAnyStandby: false,
    }),
    BACKGROUND_ACTIVE_SYNC_MS,
  );
  // Hidden + active session even with notifications disabled -> keep 5000ms polling
  assert.equal(
    resolveHistorySyncIntervalMs({
      documentHidden: true,
      notificationsEnabled: false,
      hasAnyActive: true,
      hasAnyStandby: false,
    }),
    BACKGROUND_ACTIVE_SYNC_MS,
  );
  // Hidden + no notifications + no active sessions -> pause polling
  assert.equal(
    resolveHistorySyncIntervalMs({
      documentHidden: true,
      notificationsEnabled: false,
      hasAnyActive: false,
      hasAnyStandby: false,
    }),
    null,
  );
});

test("isTauriNotificationRuntime and buildNotificationId handle edge cases", () => {
  assert.equal(isTauriNotificationRuntime(undefined), false);
  assert.equal(isTauriNotificationRuntime({}), false);
  assert.equal(isTauriNotificationRuntime({ isTauri: true }), true);
  assert.equal(isTauriNotificationRuntime({ __TAURI_INTERNALS__: {} }), true);
  assert.equal(isTauriNotificationRuntime({ __TAURI__: {} }), true);

  assert.equal(buildNotificationId("local", "cid-123"), "local:cid-123");
  assert.equal(buildNotificationId("", "cid-123"), "local:cid-123");
  assert.equal(buildNotificationId("ssh-box", "", "approval"), "anticode:ssh-box:approval");
});

test("dispatchDesktopNotification invokes Tauri command with exact camelCase payload and never falls back to Web Notification in Tauri", async () => {
  const invokeCalls = [];
  let webCtorCalled = false;

  const bridge = createNotificationBridge({
    isTauri: () => true,
    invoke: async (cmd, args) => {
      invokeCalls.push({ cmd, args });
      return true;
    },
    getNotificationCtor: () => {
      webCtorCalled = true;
      return undefined;
    },
  });

  const sent = await bridge.dispatchDesktopNotification({
    id: "local:chat-1",
    title: "AntiCode 等待审批",
    body: "会话 A 有操作等待你的确认",
    host: "local",
    projectPath: "/repo/demo",
    cascadeId: "chat-1",
  });

  assert.equal(sent, true);
  assert.equal(webCtorCalled, false);
  assert.deepEqual(invokeCalls, [
    {
      cmd: "send_desktop_notification",
      args: {
        id: "local:chat-1",
        title: "AntiCode 等待审批",
        body: "会话 A 有操作等待你的确认",
        host: "local",
        projectPath: "/repo/demo",
        cascadeId: "chat-1",
      },
    },
  ]);
});

test("dispatchDesktopNotification falls back to Web Notification API outside Tauri", async () => {
  const created = [];
  let focused = false;
  let clicked = false;

  class FakeNotification {
    static permission = "default";
    static async requestPermission() {
      FakeNotification.permission = "granted";
      return "granted";
    }
    constructor(title, options) {
      this.title = title;
      this.options = options;
      this.onclick = null;
      this.closed = false;
      created.push(this);
    }
    close() {
      this.closed = true;
    }
  }

  const bridge = createNotificationBridge({
    isTauri: () => false,
    getNotificationCtor: () => FakeNotification,
    focusWindow: () => {
      focused = true;
    },
  });

  const sent = await bridge.dispatchDesktopNotification({
    title: "AntiCode 回复完成",
    body: "任务已完成",
    onClick: () => {
      clicked = true;
    },
  });

  assert.equal(sent, true);
  assert.equal(created.length, 1);
  assert.equal(created[0].title, "AntiCode 回复完成");
  assert.equal(created[0].options.body, "任务已完成");
  created[0].onclick?.({});
  assert.equal(focused, true);
  assert.equal(clicked, true);
  assert.equal(created[0].closed, true);
});

test("playNotificationSound synthesizes chime/ping, routes system:* to Tauri, obeys none & debouncer, and catches autoplay errors", async () => {
  const invokeCalls = [];
  const fakeAudio = createFakeAudioContext({ suspended: true });
  let clock = 1000;
  const debouncer = createSoundDebouncer(1000, () => clock);

  const bridge = createNotificationBridge({
    isTauri: () => true,
    invoke: async (cmd, args) => {
      invokeCalls.push({ cmd, args });
      return true;
    },
    getAudioContext: () => fakeAudio.ctx,
    defaultSoundDebouncer: debouncer,
  });

  // "none" never plays and never consumes debouncer
  assert.equal(await bridge.playNotificationSound("none"), false);
  assert.equal(fakeAudio.oscillators.length, 0);

  // "chime" plays two tones and resumes suspended AudioContext
  assert.equal(await bridge.playNotificationSound("chime"), true);
  assert.equal(fakeAudio.resumed, true);
  assert.equal(fakeAudio.oscillators.length, 2);

  // Debounced within 1 second
  clock = 1400;
  assert.equal(await bridge.playNotificationSound("ping"), false);
  assert.equal(fakeAudio.oscillators.length, 2);

  // bypassDebounce allows previewing immediately
  assert.equal(await bridge.playNotificationSound("ping", { bypassDebounce: true }), true);
  assert.equal(fakeAudio.oscillators.length, 3);

  // After cooldown, system:* invokes Tauri command
  clock = 2500;
  assert.equal(await bridge.playNotificationSound("system:Glass"), true);
  assert.deepEqual(invokeCalls, [
    { cmd: "play_notification_sound", args: { sound: "system:Glass" } },
  ]);

  // Autoplay block is caught safely
  const blockedAudio = createFakeAudioContext({ suspended: true, rejectResume: true });
  const blockedBridge = createNotificationBridge({
    isTauri: () => false,
    getAudioContext: () => blockedAudio.ctx,
  });
  assert.equal(await blockedBridge.playNotificationSound("chime", { bypassDebounce: true }), false);
});

test("Tauri helper commands map exact command names, parameter names, and graceful fallbacks", async () => {
  const calls = [];
  const bridge = createNotificationBridge({
    isTauri: () => true,
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "list_system_notification_sounds") {
        return ["Glass", "Ping", "Glass", "../evil", "  "];
      }
      if (cmd === "is_main_window_focused") {
        return false;
      }
      return undefined;
    },
  });

  const sounds = await bridge.listSystemNotificationSounds();
  assert.deepEqual(sounds, ["Glass", "Ping"]);

  await bridge.setAppBadgeCount(3.9);
  await bridge.setAppBadgeCount(-2);
  await bridge.requestWindowAttention(false);
  await bridge.requestWindowAttention(true);
  assert.equal(await bridge.isMainWindowFocused(), false);
  await bridge.updateTrayAttention({ awaitingCount: 2, unreadCount: 1, runningCount: 4 });

  assert.deepEqual(calls, [
    { cmd: "list_system_notification_sounds", args: undefined },
    { cmd: "set_app_badge_count", args: { count: 3 } },
    { cmd: "set_app_badge_count", args: { count: 0 } },
    { cmd: "request_window_attention", args: { critical: false } },
    { cmd: "request_window_attention", args: { critical: true } },
    { cmd: "is_main_window_focused", args: undefined },
    {
      cmd: "update_tray_attention",
      args: { awaitingCount: 2, unreadCount: 1, runningCount: 4 },
    },
  ]);

  // Non-Tauri fallback for focus check
  const browserBridge = createNotificationBridge({
    isTauri: () => false,
    getDocumentHasFocus: () => true,
  });
  assert.deepEqual(await browserBridge.listSystemNotificationSounds(), []);
  assert.equal(await browserBridge.isMainWindowFocused(), true);
});
