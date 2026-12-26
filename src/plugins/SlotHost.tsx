import { AlertTriangle, ArrowLeft, PowerOff, RotateCcw } from "lucide-solid";
import {
  ErrorBoundary,
  For,
  Show,
  catchError,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  onCleanup,
  type JSX,
} from "solid-js";
import { macDragRegion } from "../lib/platform";
import { commonText, pluginSlotText as zh } from "../locales/zh-CN";
import { pluginHost } from "./host";
import "./SlotHost.css";
import type {
  CleanupFn,
  PluginSlotId,
  PluginSlotRenderer,
  PluginViewRenderer,
  RegisteredViewEntry,
} from "./types";

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

type IsolatedMountBodyProps = {
  pluginId: string;
  mountKey: string;
  renderer: PluginSlotRenderer | PluginViewRenderer;
  containerClass?: string;
};

/**
 * Runs a plugin's `mount(container, slotCtx)` inside a dedicated detached
 * Solid `createRoot`, forwarding any sync, reactive, or async error into a
 * reactive throw so the enclosing `<ErrorBoundary>` catches it cleanly.
 */
function IsolatedMountBody(props: IsolatedMountBodyProps): JSX.Element {
  const [mountError, setMountError] = createSignal<Error | null>(null);
  let containerEl: HTMLDivElement | undefined;

  createEffect(() => {
    // Track mountKey + renderer so retries/updates remount cleanly.
    const _key = props.mountKey;
    const renderer = props.renderer;
    const pluginId = props.pluginId;
    const el = containerEl;
    if (!el || !_key) return;

    setMountError(null);
    el.replaceChildren();

    let disposed = false;
    let rootDispose: (() => void) | null = null;
    const cleanups: CleanupFn[] = [];

    const teardown = () => {
      if (disposed) return;
      disposed = true;
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        try {
          cleanups[i]();
        } catch (cleanupErr) {
          console.error(`[plugin-slot] cleanup failed for "${pluginId}":`, cleanupErr);
        }
      }
      cleanups.length = 0;
      if (rootDispose) {
        try {
          rootDispose();
        } catch (disposeErr) {
          console.error(`[plugin-slot] root dispose failed for "${pluginId}":`, disposeErr);
        }
        rootDispose = null;
      }
      el.replaceChildren();
    };

    const fail = (err: unknown) => {
      const normalized = toError(err);
      teardown();
      setMountError(normalized);
    };

    const slotCtx = Object.freeze({
      pluginId,
      onCleanup(fn: CleanupFn) {
        if (typeof fn !== "function") return;
        if (disposed) {
          try {
            fn();
          } catch (cleanupErr) {
            console.error(`[plugin-slot] late cleanup failed for "${pluginId}":`, cleanupErr);
          }
          return;
        }
        cleanups.push(fn);
      },
    });

    createRoot((dispose) => {
      rootDispose = dispose;
      catchError(
        () => {
          const result = renderer.mount(el, slotCtx);
          if (typeof result === "function") {
            slotCtx.onCleanup(result);
          } else if (result && typeof (result as Promise<unknown>).then === "function") {
            void (result as Promise<void | CleanupFn>).then(
              (resolvedCleanup) => {
                if (typeof resolvedCleanup === "function") {
                  slotCtx.onCleanup(resolvedCleanup);
                }
              },
              (asyncErr) => {
                fail(asyncErr);
              },
            );
          }
        },
        (err) => {
          fail(err);
        },
      );
    });

    onCleanup(() => {
      teardown();
    });
  });

  return (
    <>
      {(() => {
        const err = mountError();
        if (err) throw err;
        return null;
      })()}
      <div
        ref={containerEl}
        class={props.containerClass ? `ag-plugin-mount ${props.containerClass}` : "ag-plugin-mount"}
        data-plugin-id={props.pluginId}
      />
    </>
  );
}

type IsolatedPluginMountProps = {
  pluginId: string;
  mountKey: string;
  renderer: PluginSlotRenderer | PluginViewRenderer;
  compact?: boolean;
  containerClass?: string;
};

export function IsolatedPluginMount(props: IsolatedPluginMountProps): JSX.Element {
  const [retrySeq, setRetrySeq] = createSignal(0);
  const [disabling, setDisabling] = createSignal(false);

  const handleDisable = async () => {
    setDisabling(true);
    try {
      await pluginHost.disablePlugin(props.pluginId);
    } catch (err) {
      console.error(`[plugin-slot] failed to disable "${props.pluginId}":`, err);
    } finally {
      setDisabling(false);
    }
  };

  return (
    <ErrorBoundary
      fallback={(err, reset) => {
        const message = err instanceof Error ? err.message : String(err);
        return (
          <div
            class="ag-plugin-error-card"
            classList={{ compact: Boolean(props.compact) }}
            role="alert"
            data-plugin-error={props.pluginId}
          >
            <div class="ag-plugin-error-head">
              <AlertTriangle size={14} />
              <span class="ag-plugin-error-title">{zh.crashTitle}</span>
              <code class="ag-plugin-error-id">{props.pluginId}</code>
            </div>
            <p class="ag-plugin-error-msg">{message || zh.unknownError}</p>
            <div class="ag-plugin-error-actions">
              <button
                type="button"
                class="secondary compact"
                onClick={() => {
                  setRetrySeq((n) => n + 1);
                  reset();
                }}
              >
                <RotateCcw size={12} />
                <span>{commonText.retry}</span>
              </button>
              <button
                type="button"
                class="secondary compact danger"
                disabled={disabling()}
                onClick={() => void handleDisable()}
              >
                <PowerOff size={12} />
                <span>{zh.disablePlugin}</span>
              </button>
            </div>
          </div>
        );
      }}
    >
      <IsolatedMountBody
        pluginId={props.pluginId}
        mountKey={`${props.mountKey}:${retrySeq()}`}
        renderer={props.renderer}
        containerClass={props.containerClass}
      />
    </ErrorBoundary>
  );
}

export type SlotHostProps = {
  slotId: PluginSlotId;
  pluginId?: string;
  class?: string;
};

export function SlotHost(props: SlotHostProps): JSX.Element {
  const entries = createMemo(() => {
    pluginHost.slotsVersion();
    return pluginHost.getSlotEntries(props.slotId, props.pluginId);
  });

  const isCompact = () =>
    props.slotId === "composer.status" ||
    props.slotId === "sidebar.section" ||
    props.slotId === "browser.panel";

  return (
    <Show when={entries().length > 0}>
      <div
        class={props.class ? `ag-slot-host ${props.class}` : "ag-slot-host"}
        data-slot-id={props.slotId}
      >
        <For each={entries()}>
          {(entry) => (
            <IsolatedPluginMount
              pluginId={entry.pluginId}
              mountKey={entry.key}
              renderer={entry.renderer}
              compact={isCompact()}
              containerClass={props.slotId === "wallpaper" ? "ag-plugin-wallpaper-mount" : undefined}
            />
          )}
        </For>
      </div>
    </Show>
  );
}

export type PluginViewHostProps = {
  viewKey: string | null;
  onBack: () => void;
};

export function PluginViewHost(props: PluginViewHostProps): JSX.Element {
  const entry = createMemo<RegisteredViewEntry | null>(() =>
    pluginHost.getViewEntry(props.viewKey),
  );

  return (
    <section class="ag-plugin-view-shell">
      <header class="ag-plugin-view-topbar" data-tauri-drag-region={macDragRegion()}>
        <button type="button" class="secondary compact" onClick={props.onBack}>
          <ArrowLeft size={14} />
          <span>{zh.backToWorkspace}</span>
        </button>
        <Show when={entry()}>
          {(active) => (
            <div class="ag-plugin-view-heading">
              <h1>{active().title}</h1>
              <code class="ag-plugin-view-badge">{active().pluginId}</code>
            </div>
          )}
        </Show>
      </header>
      <div class="ag-plugin-view-body">
        <Show
          when={entry()}
          fallback={
            <div class="ag-plugin-view-empty">
              <p>{zh.viewUnavailable}</p>
              <button type="button" class="secondary" onClick={props.onBack}>
                {zh.backToWorkspace}
              </button>
            </div>
          }
        >
          {(active) => (
            <IsolatedPluginMount
              pluginId={active().pluginId}
              mountKey={active().key}
              renderer={active().renderer}
              containerClass="ag-plugin-view-mount"
            />
          )}
        </Show>
      </div>
    </section>
  );
}
