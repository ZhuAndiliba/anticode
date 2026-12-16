export type PluginEventHandler = (payload: unknown) => void;

export interface PluginEventBus {
  emit(event: string, payload: unknown): void;
  subscribe(event: string, cb: PluginEventHandler): () => void;
  listenerCount(event?: string): number;
  clear(): void;
}

export function createPluginEventBus(): PluginEventBus {
  const listeners = new Map<string, Set<PluginEventHandler>>();

  return {
    emit(event: string, payload: unknown): void {
      const set = listeners.get(event);
      if (!set || set.size === 0) return;
      for (const cb of Array.from(set)) {
        try {
          cb(payload);
        } catch (error) {
          console.error(`[plugin-events] listener error for "${event}":`, error);
        }
      }
    },

    subscribe(event: string, cb: PluginEventHandler): () => void {
      if (typeof event !== "string" || !event.trim()) {
        throw new Error("Event name must be a non-empty string");
      }
      if (typeof cb !== "function") {
        throw new Error("Event subscriber must be a function");
      }
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(cb);

      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const current = listeners.get(event);
        if (!current) return;
        current.delete(cb);
        if (current.size === 0) {
          listeners.delete(event);
        }
      };
    },

    listenerCount(event?: string): number {
      if (typeof event === "string") {
        return listeners.get(event)?.size ?? 0;
      }
      let total = 0;
      for (const set of listeners.values()) {
        total += set.size;
      }
      return total;
    },

    clear(): void {
      listeners.clear();
    },
  };
}

export const pluginEventBus: PluginEventBus = createPluginEventBus();
