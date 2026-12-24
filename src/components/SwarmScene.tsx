import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { swarmScene as t } from "../locales/zh-CN";
import type { SwarmMember, SwarmMessage } from "../lib/swarm-model";
import type { SwarmScene as Scene } from "../lib/swarm-scene";
import { applyScopedTokens } from "../lib/swarm-skin";
import type { SwarmSkin } from "../plugins/types";
import { motionLevel, resolvedTheme } from "../theme";
import "./SwarmScene.css";

export function SwarmScene(props: {
  members: SwarmMember[];
  messages: SwarmMessage[];
  onSelect: (id: string) => void;
  skin?: SwarmSkin | null;
}) {
  let sectionEl!: HTMLElement;
  let host!: HTMLDivElement;
  let scene: Scene | undefined;
  let closed = false;
  const appliedSceneTokens = new Set<string>();
  const [reduced, setReduced] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [paused, setPaused] = createSignal(false);
  const [showEnded, setShowEnded] = createSignal(false);
  const [ready, setReady] = createSignal(false);
  let generation = 0;

  const endedCount = createMemo(
    () => props.members.filter((member) => member.status === "killed").length,
  );
  const activeWorkerCount = createMemo(
    () => props.members.filter((member) => member.name !== null && member.status !== "killed").length,
  );
  const showAllEndedBanner = createMemo(
    () => !reduced() && !failed() && !showEnded() && endedCount() > 0 && activeWorkerCount() === 0,
  );

  createEffect(() => {
    const tokens = props.skin?.sceneTokens ?? {};
    applyScopedTokens(sectionEl, tokens as Record<string, string>, appliedSceneTokens);
  });

  onMount(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const [systemReduced, setSystemReduced] = createSignal(media.matches);
    const onSystemMotion = () => setSystemReduced(media.matches);
    media.addEventListener("change", onSystemMotion);
    onCleanup(() => media.removeEventListener("change", onSystemMotion));
    createEffect(async () => {
      const current = ++generation;
      const reduceMotion = systemReduced() || motionLevel() === "reduced";
      setReduced(reduceMotion);
      scene?.dispose();
      scene = undefined;
      setReady(false);
      if (reduceMotion) return;
      try {
        const { SwarmScene: Scene } = await import("../lib/swarm-scene");
        if (closed || current !== generation) return;
        scene = new Scene(
          host,
          props.onSelect,
          () => setFailed(true),
          props.skin ?? null,
          resolvedTheme() === "dark",
          showEnded(),
        );
        scene.setData(props.members, props.messages);
        scene.setPaused(paused());
        setReady(true);
      } catch {
        if (!closed && current === generation) setFailed(true);
      }
    });
  });

  createEffect(() => {
    if (ready()) scene?.setData(props.members, props.messages);
  });
  createEffect(() => {
    const nextSkin = props.skin ?? null;
    if (ready()) scene?.setSkin(nextSkin);
  });
  createEffect(() => {
    const isDark = resolvedTheme() === "dark";
    if (ready()) scene?.setDarkMode(isDark);
  });
  createEffect(() => {
    const visible = showEnded();
    if (ready()) scene?.setShowEnded(visible);
  });
  createEffect(() => {
    if (failed()) {
      scene?.dispose();
      scene = undefined;
    } else {
      scene?.setPaused(paused());
    }
  });
  onCleanup(() => {
    closed = true;
    generation++;
    scene?.dispose();
    applyScopedTokens(sectionEl, {}, appliedSceneTokens);
  });

  return (
    <section
      ref={sectionEl}
      class="swarm-3d"
      data-swarm-skin={props.skin?.id || undefined}
      aria-label={t.title}
    >
      <div class="swarm-3d-toolbar">
        <strong>
          <span>{t.title}</span>
          <Show when={props.skin?.badge}>
            {(badge) => <span class="swarm-3d-skin-badge">{badge()}</span>}
          </Show>
        </strong>
        <Show when={!reduced() && !failed()}>
          <Show when={endedCount() > 0}>
            <button
              type="button"
              onClick={() => setShowEnded((v) => !v)}
              aria-pressed={showEnded()}
            >
              {showEnded() ? t.hideEnded(endedCount()) : t.showEnded(endedCount())}
            </button>
          </Show>
          <button type="button" onClick={() => setPaused(!paused())} aria-pressed={paused()}>
            {paused() ? t.resume : t.pause}
          </button>
          <button type="button" onClick={() => scene?.reset()}>
            {t.reset}
          </button>
        </Show>
      </div>
      <div class="swarm-scene-wrap" style={{ display: reduced() || failed() ? "none" : "block" }}>
        <div ref={host} class="swarm-scene-host" />
        <Show when={showAllEndedBanner()}>
          <div class="swarm-scene-ended-banner" role="status">
            <span>{t.allEndedHint(endedCount())}</span>
            <button type="button" onClick={() => setShowEnded(true)}>
              {t.expandEnded}
            </button>
          </div>
        </Show>
      </div>
      <Show
        when={reduced() || failed()}
        fallback={
          <>
            <div class="swarm-3d-legend">
              <For each={[t.orbiting, t.hovering, t.landed, t.sinking]}>
                {(label) => <span>{label}</span>}
              </For>
            </div>
            <p class="swarm-3d-hint">{t.hint}</p>
          </>
        }
      >
        <div class="swarm-3d-fallback" role="status">
          {reduced() ? t.reduced : t.unavailable}
        </div>
      </Show>
    </section>
  );
}
