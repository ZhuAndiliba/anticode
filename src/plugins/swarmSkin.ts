import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js";
import {
  SWARM_SKIN_SERVICE_NAME,
  isSwarmSkinProvider,
  sanitizeSwarmSkin,
} from "../lib/swarm-skin";
import { pluginHost } from "./host";
import type { SwarmSkin, SwarmSkinProvider } from "./types";

function readProviderSkin(provider: SwarmSkinProvider | undefined): SwarmSkin | null {
  if (!provider) return null;
  try {
    return sanitizeSwarmSkin(provider.getSkin());
  } catch (error) {
    console.error("[swarm-skin] provider.getSkin() failed:", error);
    return null;
  }
}

/**
 * Reactive accessor for the currently active `swarm.skin` plugin service.
 * Fault-isolated: broken providers safely degrade to `null` (stock appearance).
 */
export function useSwarmSkin(): Accessor<SwarmSkin | null> {
  const [skin, setSkin] = createSignal<SwarmSkin | null>(null);

  createEffect(() => {
    pluginHost.servicesVersion();
    const raw = pluginHost.getService<unknown>(SWARM_SKIN_SERVICE_NAME);
    const provider = isSwarmSkinProvider(raw) ? raw : undefined;

    setSkin(readProviderSkin(provider));

    if (!provider || typeof provider.subscribe !== "function") return;

    let unsub: unknown;
    try {
      unsub = provider.subscribe(() => {
        setSkin(readProviderSkin(provider));
      });
    } catch (error) {
      console.error("[swarm-skin] provider.subscribe() failed:", error);
      return;
    }

    onCleanup(() => {
      try {
        if (typeof unsub === "function") {
          unsub();
        } else if (
          unsub &&
          typeof unsub === "object" &&
          typeof (unsub as { dispose?: () => void }).dispose === "function"
        ) {
          (unsub as { dispose: () => void }).dispose();
        }
      } catch (error) {
        console.error("[swarm-skin] provider unsubscribe failed:", error);
      }
    });
  });

  return skin;
}
