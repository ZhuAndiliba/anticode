import {
  AppWindow,
  Bell,
  Check,
  Play,
  RotateCcw,
  Send,
  Volume2,
  X,
} from "lucide-solid";
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  dispatchDesktopNotification,
  isDefaultNotificationSettings,
  listSystemNotificationSounds,
  normalizeNotificationSettings,
  playNotificationSound,
  type NotificationSettings,
  type NotificationWhen,
} from "../lib/notifications";
import { commonText, settingsNotificationsTabText as zh } from "../locales/zh-CN";
import type { AppSettings } from "../types";
import { CustomSelect, type SelectOption } from "./CustomSelect";
import { Badge, Button, ICON_SIZE } from "./ui";
import "./SettingsNotificationsTab.css";

export type SettingsNotificationsTabProps = {
  settings: AppSettings;
  savingSettings: boolean;
  savedHint?: string;
  error?: string;
  onUpdateSettings: (patch: Partial<AppSettings>) => Promise<void>;
};

const WHEN_OPTIONS: readonly {
  value: NotificationWhen;
  title: string;
  badge?: string;
  description: string;
}[] = [
  {
    value: "unfocused",
    title: zh.whenUnfocusedTitle,
    badge: zh.whenUnfocusedBadge,
    description: zh.whenUnfocusedDesc,
  },
  {
    value: "always",
    title: zh.whenAlwaysTitle,
    description: zh.whenAlwaysDesc,
  },
];

export function SettingsNotificationsTab(props: SettingsNotificationsTabProps) {
  const [systemSounds, setSystemSounds] = createSignal<string[]>([]);
  const [previewingSound, setPreviewingSound] = createSignal(false);
  const [sendingTest, setSendingTest] = createSignal(false);
  const [feedback, setFeedback] = createSignal<{
    kind: "success" | "info" | "error";
    text: string;
  } | null>(null);

  let feedbackTimer: number | undefined;
  let previewTimer: number | undefined;

  const cfg = createMemo<NotificationSettings>(
    () => normalizeNotificationSettings(props.settings),
    DEFAULT_NOTIFICATION_SETTINGS,
    {
      equals: (a, b) =>
        a.notificationsEnabled === b.notificationsEnabled &&
        a.notificationEvents.approval === b.notificationEvents.approval &&
        a.notificationEvents.finished === b.notificationEvents.finished &&
        a.notificationWhen === b.notificationWhen &&
        a.notificationSound === b.notificationSound &&
        a.notificationDockBadge === b.notificationDockBadge,
    },
  );

  const isDefault = createMemo(() => isDefaultNotificationSettings(cfg()));
  const eventsDisabled = createMemo(() => props.savingSettings || !cfg().notificationsEnabled);

  const soundOptions = createMemo<SelectOption[]>(() => {
    const base: SelectOption[] = [
      {
        value: "chime",
        label: zh.soundChimeLabel,
        description: zh.soundChimeDesc,
        badge: zh.soundBuiltinBadge,
      },
      {
        value: "ping",
        label: zh.soundPingLabel,
        description: zh.soundPingDesc,
        badge: zh.soundBuiltinBadge,
      },
      {
        value: "none",
        label: zh.soundNoneLabel,
        description: zh.soundNoneDesc,
      },
    ];
    const discovered = systemSounds();
    const seen = new Set(base.map((item) => item.value));
    for (const name of discovered) {
      const value = `system:${name}`;
      if (seen.has(value)) continue;
      seen.add(value);
      base.push({
        value,
        label: name,
        description: zh.soundSystemDesc,
        badge: zh.soundSystemBadge,
      });
    }
    const saved = cfg().notificationSound;
    if (saved.startsWith("system:") && !seen.has(saved)) {
      base.push({
        value: saved,
        label: saved.slice("system:".length),
        description: zh.soundSavedUnavailableDesc,
        badge: zh.soundSystemBadge,
      });
    }
    return base;
  });

  function showFeedback(kind: "success" | "info" | "error", text: string): void {
    setFeedback({ kind, text });
    if (feedbackTimer !== undefined) {
      window.clearTimeout(feedbackTimer);
    }
    feedbackTimer = window.setTimeout(() => {
      feedbackTimer = undefined;
      setFeedback(null);
    }, 5000);
  }

  onMount(() => {
    let active = true;
    void listSystemNotificationSounds().then((list) => {
      if (active) setSystemSounds(list);
    });
    onCleanup(() => {
      active = false;
      if (feedbackTimer !== undefined) {
        window.clearTimeout(feedbackTimer);
      }
      if (previewTimer !== undefined) {
        window.clearTimeout(previewTimer);
      }
    });
  });

  async function handlePreviewSound(soundValue = cfg().notificationSound): Promise<void> {
    if (soundValue === "none") return;
    setPreviewingSound(true);
    try {
      const played = await playNotificationSound(soundValue, { bypassDebounce: true });
      if (!played) {
        showFeedback("info", zh.previewUnavailable);
      }
    } finally {
      if (previewTimer !== undefined) {
        window.clearTimeout(previewTimer);
      }
      previewTimer = window.setTimeout(() => {
        previewTimer = undefined;
        setPreviewingSound(false);
      }, 280);
    }
  }

  async function handleSoundChange(nextSound: string): Promise<void> {
    await props.onUpdateSettings({ notificationSound: nextSound });
    if (nextSound !== "none") {
      void handlePreviewSound(nextSound);
    }
  }

  async function handleSendTestNotification(): Promise<void> {
    if (sendingTest()) return;
    setSendingTest(true);
    try {
      const sound = cfg().notificationSound;
      const [sent] = await Promise.all([
        dispatchDesktopNotification({
          id: "anticode-test-notification",
          title: zh.testNotificationTitle,
          body: zh.testNotificationBody,
          host: null,
          projectPath: null,
          cascadeId: null,
        }),
        sound !== "none"
          ? playNotificationSound(sound, { bypassDebounce: true })
          : Promise.resolve(false),
      ]);
      if (sent) {
        showFeedback("success", zh.testSuccess);
      } else {
        showFeedback("error", zh.testFailed);
      }
    } finally {
      setSendingTest(false);
    }
  }

  function handleResetDefaults(): void {
    void props.onUpdateSettings({
      ...DEFAULT_NOTIFICATION_SETTINGS,
      notificationEvents: { ...DEFAULT_NOTIFICATION_SETTINGS.notificationEvents },
    });
  }

  return (
    <section class="settings-section notif-settings-section">
      <div class="settings-section-head">
        <div>
          <h2>{zh.title}</h2>
          <p>{zh.subtitle}</p>
        </div>
        <div class="settings-head-actions">
          <Show when={props.savedHint}>
            {(hint) => (
              <span class="saved-indicator">
                <Check size={ICON_SIZE.sm} />
                {hint()}
              </span>
            )}
          </Show>
          <Button
            variant="secondary"
            size="md"
            disabled={props.savingSettings || isDefault()}
            onClick={handleResetDefaults}
          >
            <RotateCcw size={ICON_SIZE.xs} />
            {zh.resetDefaults}
          </Button>
        </div>
      </div>

      <Show when={props.error}>
        {(err) => (
          <div class="settings-banner error" role="alert">
            <span>{err()}</span>
          </div>
        )}
      </Show>

      <Show when={feedback()}>
        {(item) => (
          <div class={`settings-banner ${item().kind}`} role="status">
            <span class="settings-banner-content">
              <Show when={item().kind === "success"}>
                <Check size={ICON_SIZE.sm} />
              </Show>
              <span>{item().text}</span>
            </span>
            <button
              type="button"
              class="icon"
              aria-label={commonText.dismissNotice}
              onClick={() => setFeedback(null)}
            >
              <X size={ICON_SIZE.sm} />
            </button>
          </div>
        )}
      </Show>

      {/* Card 1: Desktop Notification Delivery & Trigger Rules */}
      <div class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <Bell size={ICON_SIZE.md} />
            <div>
              <h3>{zh.deliveryCardTitle}</h3>
              <p>{zh.deliveryCardDesc}</p>
            </div>
          </div>
          <Badge tone={cfg().notificationsEnabled ? "success" : "muted"}>
            {cfg().notificationsEnabled ? zh.statusEnabled : zh.statusDisabled}
          </Badge>
        </div>

        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>{zh.masterLabel}</strong>
            <p>{zh.masterDesc}</p>
          </div>
          <label class="switch" aria-label={zh.masterLabel}>
            <input
              type="checkbox"
              checked={cfg().notificationsEnabled}
              disabled={props.savingSettings}
              onChange={(e) =>
                void props.onUpdateSettings({
                  notificationsEnabled: e.currentTarget.checked,
                })
              }
            />
            <span class="switch-slider" />
          </label>
        </div>

        <div class="general-divider" />

        <div
          class="notif-subgroup"
          classList={{ "is-disabled": !cfg().notificationsEnabled }}
          aria-disabled={!cfg().notificationsEnabled}
        >
          <div class="general-setting-info">
            <strong>{zh.eventsGroupTitle}</strong>
            <p>{zh.eventsGroupDesc}</p>
          </div>

          <div class="notif-event-list">
            <div class="notif-event-row">
              <div class="notif-event-info">
                <strong>{zh.eventApprovalLabel}</strong>
                <span>{zh.eventApprovalDesc}</span>
              </div>
              <label class="switch" aria-label={zh.eventApprovalLabel}>
                <input
                  type="checkbox"
                  checked={cfg().notificationEvents.approval}
                  disabled={eventsDisabled()}
                  onChange={(e) =>
                    void props.onUpdateSettings({
                      notificationEvents: {
                        ...cfg().notificationEvents,
                        approval: e.currentTarget.checked,
                      },
                    })
                  }
                />
                <span class="switch-slider" />
              </label>
            </div>

            <div class="notif-event-row">
              <div class="notif-event-info">
                <strong>{zh.eventFinishedLabel}</strong>
                <span>{zh.eventFinishedDesc}</span>
              </div>
              <label class="switch" aria-label={zh.eventFinishedLabel}>
                <input
                  type="checkbox"
                  checked={cfg().notificationEvents.finished}
                  disabled={eventsDisabled()}
                  onChange={(e) =>
                    void props.onUpdateSettings({
                      notificationEvents: {
                        ...cfg().notificationEvents,
                        finished: e.currentTarget.checked,
                      },
                    })
                  }
                />
                <span class="switch-slider" />
              </label>
            </div>
          </div>
        </div>

        <div class="general-divider" />

        <div
          class="general-setting-block notif-when-block"
          classList={{ "is-disabled": !cfg().notificationsEnabled }}
          aria-disabled={!cfg().notificationsEnabled}
        >
          <div class="general-setting-info">
            <strong>{zh.whenTitle}</strong>
            <p>{zh.whenDesc}</p>
          </div>
          <div
            class="notif-when-grid"
            role="radiogroup"
            aria-label={zh.whenTitle}
          >
            <For each={WHEN_OPTIONS}>
              {(option) => {
                const selected = () => cfg().notificationWhen === option.value;
                return (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selected()}
                    class="notif-when-card"
                    classList={{ active: selected() }}
                    disabled={eventsDisabled()}
                    onClick={() => {
                      if (cfg().notificationWhen !== option.value) {
                        void props.onUpdateSettings({ notificationWhen: option.value });
                      }
                    }}
                  >
                    <span class="notif-when-card-head">
                      <strong>{option.title}</strong>
                      <Show when={option.badge}>
                        {(badge) => (
                          <Badge tone={selected() ? "accent" : "muted"}>
                            {badge()}
                          </Badge>
                        )}
                      </Show>
                    </span>
                    <span class="notif-when-card-desc">{option.description}</span>
                  </button>
                );
              }}
            </For>
          </div>
        </div>
      </div>

      {/* Card 2: Notification Sound & Test */}
      <div class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <Volume2 size={ICON_SIZE.md} />
            <div>
              <h3>{zh.soundCardTitle}</h3>
              <p>{zh.soundCardDesc}</p>
            </div>
          </div>
          <Show when={systemSounds().length > 0}>
            <Badge tone="muted">{zh.systemSoundsCount(systemSounds().length)}</Badge>
          </Show>
        </div>

        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>{zh.soundLabel}</strong>
            <p>{zh.soundDesc}</p>
          </div>
          <div class="notif-sound-controls">
            <CustomSelect
              class="settings-select notif-sound-select"
              ariaLabel={zh.soundSelectAria}
              value={cfg().notificationSound}
              options={soundOptions()}
              disabled={props.savingSettings}
              onChange={(value) => void handleSoundChange(value)}
            />
            <Button
              variant="secondary"
              size="md"
              disabled={cfg().notificationSound === "none" || previewingSound()}
              onClick={() => void handlePreviewSound()}
            >
              <Play size={ICON_SIZE.xs} />
              {previewingSound() ? zh.previewPlayingBtn : zh.previewBtn}
            </Button>
          </div>
        </div>

        <div class="general-divider" />

        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>{zh.testRowLabel}</strong>
            <p>{zh.testRowDesc}</p>
            <Show when={!cfg().notificationsEnabled}>
              <p class="notif-inline-hint">{zh.testRowMasterOffHint}</p>
            </Show>
          </div>
          <Button
            variant="primary"
            size="md"
            loading={sendingTest()}
            disabled={sendingTest()}
            onClick={() => void handleSendTestNotification()}
          >
            <Send size={ICON_SIZE.sm} />
            {sendingTest() ? zh.testBusyBtn : zh.testBtn}
          </Button>
        </div>
      </div>

      {/* Card 3: Dock Badge & Window Attention */}
      <div class="settings-card">
        <div class="settings-card-head">
          <div class="settings-card-title">
            <AppWindow size={ICON_SIZE.md} />
            <div>
              <h3>{zh.badgeCardTitle}</h3>
              <p>{zh.badgeCardDesc}</p>
            </div>
          </div>
        </div>

        <div class="general-setting-row">
          <div class="general-setting-info">
            <strong>{zh.badgeLabel}</strong>
            <p>{zh.badgeDesc}</p>
          </div>
          <label class="switch" aria-label={zh.badgeLabel}>
            <input
              type="checkbox"
              checked={cfg().notificationDockBadge}
              disabled={props.savingSettings}
              onChange={(e) =>
                void props.onUpdateSettings({
                  notificationDockBadge: e.currentTarget.checked,
                })
              }
            />
            <span class="switch-slider" />
          </label>
        </div>
      </div>
    </section>
  );
}
