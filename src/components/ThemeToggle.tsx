import { Monitor, Moon, Sun } from "lucide-solid";
import { For, Match, Show, Switch, type JSX } from "solid-js";
import { setThemeMode, themeMode, type ThemeMode } from "../theme";
import "./ThemeToggle.css";
import { themeToggleText as zh } from "../locales/zh-CN";

const MODE_ORDER: readonly ThemeMode[] = ["system", "light", "dark"];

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

function nextThemeMode(current: ThemeMode): ThemeMode {
  const idx = MODE_ORDER.indexOf(current);
  return MODE_ORDER[(idx + 1) % MODE_ORDER.length];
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

  return (
    <Show
      when={variant() === "segmented"}
      fallback={
        <button
          type="button"
          class="ag-theme-icon-btn"
          title={getModeTitle(themeMode())}
          aria-label={getModeTitle(themeMode())}
          onClick={() => setThemeMode(nextThemeMode(themeMode()))}
        >
          <ThemeModeIcon mode={themeMode()} size={15} />
        </button>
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
