import { Monitor, Moon, Sun } from "lucide-solid";
import { For, Match, Show, Switch, createSignal, onCleanup, type JSX } from "solid-js";
import { setThemeMode, themeMode, type ThemeMode } from "../theme";
import "./ThemeToggle.css";
import { themeToggleText as zh } from "../locales/zh-CN";

const MODE_OPTIONS: readonly { mode: ThemeMode; label: string; title: string }[] = [
  { mode: "system", label: zh.modeOptionsLabel, title: zh.modeOptionsTitle },
  { mode: "light", label: zh.modeOptionsLabel2, title: zh.modeOptionsTitle2 },
  { mode: "dark", label: zh.modeOptionsLabel3, title: zh.modeOptionsTitle3 },
];

function getModeTitle(mode: ThemeMode): string {
  switch (mode) {
    case "light":
      return zh.modeOptionsTitle2;
    case "dark":
      return zh.modeOptionsTitle3;
    default:
      return zh.modeOptionsTitle;
  }
}

function ThemeModeIcon(props: { mode: ThemeMode; size: number }): JSX.Element {
  return (
    <Switch fallback={<Monitor size={props.size} />}>
      <Match when={props.mode === "light"}>
        <Sun size={props.size} />
      </Match>
      <Match when={props.mode === "dark"}>
        <Moon size={props.size} />
      </Match>
    </Switch>
  );
}

export function ThemeToggle(props: { variant?: "icon" | "segmented" }): JSX.Element {
  const variant = () => props.variant ?? "icon";
  const [menuOpen, setMenuOpen] = createSignal(false);
  let menuRoot: HTMLDivElement | undefined;
  const onDocPointerDown = (event: PointerEvent) => {
    if (menuRoot && !menuRoot.contains(event.target as Node)) setMenuOpen(false);
  };
  document.addEventListener("pointerdown", onDocPointerDown, true);
  onCleanup(() => document.removeEventListener("pointerdown", onDocPointerDown, true));

  return (
    <Show
      when={variant() === "segmented"}
      fallback={
        <div
          class="ag-theme-menu-root"
          ref={menuRoot}
          onKeyDown={(e) => {
            if (e.key === "Escape" && menuOpen()) {
              e.stopPropagation();
              setMenuOpen(false);
            }
          }}
        >
          <button
            type="button"
            class="ag-theme-icon-btn"
            title={zh.menuTitle(MODE_OPTIONS.find((o) => o.mode === themeMode())?.label ?? "")}
            aria-label={getModeTitle(themeMode())}
            aria-haspopup="menu"
            aria-expanded={menuOpen()}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <ThemeModeIcon mode={themeMode()} size={15} />
          </button>
          <Show when={menuOpen()}>
            <div class="ag-theme-menu" role="menu" aria-label={zh.ariaLabel} data-tauri-drag-region="false">
              <For each={MODE_OPTIONS}>
                {(item) => (
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={themeMode() === item.mode}
                    classList={{ active: themeMode() === item.mode }}
                    onClick={() => {
                      setThemeMode(item.mode);
                      setMenuOpen(false);
                    }}
                  >
                    <ThemeModeIcon mode={item.mode} size={13} />
                    <span>{item.label}</span>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      }
    >
      <div class="ag-theme-segmented" role="radiogroup" aria-label={zh.ariaLabel}>
        <For each={MODE_OPTIONS}>
          {(item) => {
            const active = () => themeMode() === item.mode;
            return (
              <button
                type="button"
                role="radio"
                aria-checked={active()}
                class="ag-theme-seg-btn"
                classList={{ active: active() }}
                title={item.title}
                onClick={() => setThemeMode(item.mode)}
              >
                <ThemeModeIcon mode={item.mode} size={13} />
                <span>{item.label}</span>
              </button>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
