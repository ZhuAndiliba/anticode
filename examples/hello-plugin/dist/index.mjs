// Minimal Plugin API 4 reference & fault-injection example plugin.
// Zero external runtime dependencies — loads directly via agplugin:// as plain browser ESM.

const DEFAULT_SETTINGS = Object.freeze({
  greeting: "Hello, Antigravity!",
  simulateCrash: false,
});

const COUNTER_KEY = "hello_counter";
const STYLE_ID = "ag-hello-example-styles";

function disposeHandle(handle) {
  if (!handle) return;
  if (typeof handle === "function") {
    handle();
  } else if (typeof handle.dispose === "function") {
    handle.dispose();
  }
}

function normalizeSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    greeting:
      typeof src.greeting === "string" && src.greeting.trim().length > 0
        ? src.greeting
        : DEFAULT_SETTINGS.greeting,
    simulateCrash: Boolean(src.simulateCrash),
  };
}

function unwrapStorageValue(res) {
  if (res && typeof res === "object" && !Array.isArray(res) && "value" in res) {
    return res.value;
  }
  return res ?? null;
}

function normalizeHostsList(res) {
  if (Array.isArray(res)) return res;
  if (res && typeof res === "object" && Array.isArray(res.hosts)) {
    return res.hosts;
  }
  return [];
}

function ensureStyles(doc) {
  if (!doc || !doc.head) return null;
  let styleEl = doc.getElementById?.(STYLE_ID);
  if (styleEl) return styleEl;
  styleEl = doc.createElement("style");
  styleEl.id = STYLE_ID;
  styleEl.textContent = `
.ag-hello-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: var(--radius-pill, 999px);
  border: 1px solid var(--border-default, #2c3548);
  background: var(--bg-elevated, #1c2230);
  color: var(--text-primary, #e9edf5);
  font-size: var(--text-xs, 12px);
  font-family: var(--font-sans, sans-serif);
  line-height: 1.4;
  cursor: pointer;
  transition: background var(--dur-fast, 120ms) var(--ease-out, ease),
              border-color var(--dur-fast, 120ms) var(--ease-out, ease);
}
.ag-hello-pill:hover {
  background: var(--bg-hover, #212838);
  border-color: var(--accent-border, rgba(107, 131, 255, 0.34));
}
.ag-hello-pill__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent, #6b83ff);
  flex: none;
}
.ag-hello-pill__count {
  color: var(--text-muted, #7e89a2);
  font-variant-numeric: tabular-nums;
}
.ag-hello-view {
  padding: 24px;
  max-width: 760px;
  margin: 0 auto;
  color: var(--text-primary, #e9edf5);
  font-family: var(--font-sans, sans-serif);
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.ag-hello-card {
  background: var(--bg-surface, #161b26);
  border: 1px solid var(--border-default, #2c3548);
  border-radius: var(--radius-lg, 12px);
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ag-hello-card h2,
.ag-hello-card h3 {
  margin: 0;
  font-size: var(--text-lg, 16px);
  font-weight: 600;
}
.ag-hello-card h3 {
  font-size: var(--text-md, 14px);
}
.ag-hello-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  font-size: var(--text-sm, 12px);
  color: var(--text-secondary, #b5bfd2);
}
.ag-hello-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.ag-hello-btn {
  padding: 6px 12px;
  border-radius: var(--radius-md, 8px);
  border: 1px solid var(--border-default, #2c3548);
  background: var(--bg-elevated, #1c2230);
  color: var(--text-primary, #e9edf5);
  font-size: var(--text-base, 13px);
  cursor: pointer;
}
.ag-hello-btn:hover {
  background: var(--bg-hover, #212838);
  border-color: var(--border-strong, #3b465e);
}
.ag-hello-btn--primary {
  background: var(--accent, #6b83ff);
  border-color: transparent;
  color: var(--text-on-accent, #ffffff);
}
.ag-hello-btn--primary:hover {
  background: var(--accent-hover, #7f94ff);
}
.ag-hello-counter {
  font-size: 24px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  min-width: 48px;
  text-align: center;
}
.ag-hello-hosts {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ag-hello-host-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 10px;
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-subtle, #141923);
  border: 1px solid var(--border-subtle, #222938);
  font-size: var(--text-base, 13px);
}
.ag-hello-muted {
  color: var(--text-muted, #7e89a2);
  font-size: var(--text-sm, 12px);
}
`;
  doc.head.appendChild(styleEl);
  return styleEl;
}

let activeRuntime = null;

function cleanupRuntime() {
  if (!activeRuntime) return;
  const rt = activeRuntime;
  activeRuntime = null;
  rt.disposed = true;
  for (const fn of rt.cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {
      // Ignore cleanup errors during teardown.
    }
  }
}

export async function activate(ctx) {
  cleanupRuntime();

  const rt = {
    ctx,
    disposed: false,
    settings: { ...DEFAULT_SETTINGS },
    hosts: [],
    hostsLoaded: false,
    counter: 0,
    slotHandle: null,
    cleanups: [],
    subscribers: new Set(),
  };
  activeRuntime = rt;

  const notifyRenderers = () => {
    if (rt.disposed) return;
    for (const fn of rt.subscribers) {
      try {
        fn();
      } catch {
        // Individual renderer handles its own errors.
      }
    }
  };

  const applySettings = (raw) => {
    rt.settings = normalizeSettings(raw);
    notifyRenderers();
  };

  const refreshHosts = async () => {
    try {
      const res = await ctx.bridge.call("hosts.list", {});
      if (rt.disposed) return;
      rt.hosts = normalizeHostsList(res);
      rt.hostsLoaded = true;
      notifyRenderers();
    } catch {
      if (rt.disposed) return;
      rt.hosts = [];
      rt.hostsLoaded = true;
      notifyRenderers();
    }
  };

  const loadCounter = async () => {
    try {
      const res = await ctx.bridge.call("storage.plugin", {
        op: "get",
        key: COUNTER_KEY,
      });
      if (rt.disposed) return;
      const val = unwrapStorageValue(res);
      rt.counter = typeof val === "number" && Number.isFinite(val) ? val : 0;
      notifyRenderers();
    } catch {
      // Keep default counter value.
    }
  };

  const saveCounter = async (nextValue) => {
    rt.counter = nextValue;
    notifyRenderers();
    try {
      await ctx.bridge.call("storage.plugin", {
        op: "set",
        key: COUNTER_KEY,
        value: nextValue,
      });
    } catch (err) {
      ctx.ui?.showNotice?.(
        `保存计数失败: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  const registerComposerSlot = () => {
    disposeHandle(rt.slotHandle);
    rt.slotHandle = null;
    if (rt.disposed) return;

    rt.slotHandle = ctx.ui.registerSlot("composer.status", {
      order: 90,
      mount(container, slotCtx) {
        if (rt.settings.simulateCrash) {
          throw new Error("Simulated plugin crash for ErrorBoundary verification");
        }

        const doc = container.ownerDocument || globalThis.document;
        const styleEl = ensureStyles(doc);
        if (styleEl) {
          rt.cleanups.push(() => {
            if (styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
          });
        }

        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "ag-hello-pill";
        btn.setAttribute("data-plugin-id", ctx.pluginId);

        const dot = doc.createElement("span");
        dot.className = "ag-hello-pill__dot";
        const label = doc.createElement("span");
        label.className = "ag-hello-pill__label";
        const count = doc.createElement("span");
        count.className = "ag-hello-pill__count";

        btn.appendChild(dot);
        btn.appendChild(label);
        btn.appendChild(count);

        const updatePill = () => {
          label.textContent = rt.settings.greeting;
          const hostLabel = rt.hostsLoaded ? `${rt.hosts.length} hosts` : "…";
          count.textContent = `· ${hostLabel}`;
        };

        const onClick = () => {
          ctx.ui?.openView?.("hello-view");
        };
        btn.addEventListener("click", onClick);

        updatePill();
        container.appendChild(btn);
        rt.subscribers.add(updatePill);

        const teardown = () => {
          rt.subscribers.delete(updatePill);
          btn.removeEventListener("click", onClick);
          if (btn.parentNode) btn.parentNode.removeChild(btn);
        };
        slotCtx?.onCleanup?.(teardown);
        return teardown;
      },
    });
  };

  // Load initial settings before registering composer.status so simulateCrash triggers cleanly on mount.
  try {
    const initialSettings = await Promise.resolve(ctx.settings?.getAll?.());
    if (!rt.disposed && initialSettings) {
      applySettings(initialSettings);
    }
  } catch {
    // Keep defaults if settings read fails.
  }

  if (rt.disposed) return;

  const settingsSub = ctx.settings?.onChange?.((next) => {
    if (rt.disposed) return;
    const prevCrash = rt.settings.simulateCrash;
    applySettings(next);
    if (rt.settings.simulateCrash !== prevCrash) {
      registerComposerSlot();
    }
  });
  rt.cleanups.push(() => disposeHandle(settingsSub));

  // Register composer.status pill slot
  registerComposerSlot();
  rt.cleanups.push(() => {
    disposeHandle(rt.slotHandle);
    rt.slotHandle = null;
  });

  // Register workspace view ("hello-view")
  const viewHandle = ctx.ui.registerView("hello-view", {
    title: "Hello Example",
    icon: "sparkles",
    mount(container, slotCtx) {
      const doc = container.ownerDocument || globalThis.document;
      const styleEl = ensureStyles(doc);
      if (styleEl) {
        rt.cleanups.push(() => {
          if (styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
        });
      }

      const root = doc.createElement("div");
      root.className = "ag-hello-view";
      root.setAttribute("data-plugin-id", ctx.pluginId);

      // Card 1: Plugin info
      const infoCard = doc.createElement("section");
      infoCard.className = "ag-hello-card";
      const titleEl = doc.createElement("h2");
      const metaEl = doc.createElement("div");
      metaEl.className = "ag-hello-meta";
      infoCard.appendChild(titleEl);
      infoCard.appendChild(metaEl);

      // Card 2: Persisted counter via storage.plugin
      const counterCard = doc.createElement("section");
      counterCard.className = "ag-hello-card";
      const counterHeading = doc.createElement("h3");
      counterHeading.textContent = "持久化计数器 (storage.plugin)";
      const counterRow = doc.createElement("div");
      counterRow.className = "ag-hello-row";

      const decBtn = doc.createElement("button");
      decBtn.type = "button";
      decBtn.className = "ag-hello-btn";
      decBtn.textContent = "-1";

      const counterVal = doc.createElement("span");
      counterVal.className = "ag-hello-counter";

      const incBtn = doc.createElement("button");
      incBtn.type = "button";
      incBtn.className = "ag-hello-btn ag-hello-btn--primary";
      incBtn.textContent = "+1";

      const resetBtn = doc.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "ag-hello-btn";
      resetBtn.textContent = "重置";

      counterRow.appendChild(decBtn);
      counterRow.appendChild(counterVal);
      counterRow.appendChild(incBtn);
      counterRow.appendChild(resetBtn);
      counterCard.appendChild(counterHeading);
      counterCard.appendChild(counterRow);

      // Card 3: Sanitized hosts list via hosts.list
      const hostsCard = doc.createElement("section");
      hostsCard.className = "ag-hello-card";
      const hostsHeader = doc.createElement("div");
      hostsHeader.className = "ag-hello-row";
      hostsHeader.style.justifyContent = "space-between";
      const hostsHeading = doc.createElement("h3");
      hostsHeading.textContent = "已配置宿主列表 (hosts.list)";
      const refreshBtn = doc.createElement("button");
      refreshBtn.type = "button";
      refreshBtn.className = "ag-hello-btn";
      refreshBtn.textContent = "刷新";
      hostsHeader.appendChild(hostsHeading);
      hostsHeader.appendChild(refreshBtn);

      const hostsListEl = doc.createElement("ul");
      hostsListEl.className = "ag-hello-hosts";
      hostsCard.appendChild(hostsHeader);
      hostsCard.appendChild(hostsListEl);

      root.appendChild(infoCard);
      root.appendChild(counterCard);
      root.appendChild(hostsCard);

      const render = () => {
        titleEl.textContent = rt.settings.greeting;
        metaEl.textContent = `Plugin ID: ${ctx.pluginId} · API v${ctx.apiVersion} · Host v${ctx.hostVersion ?? "unknown"} · simulateCrash=${rt.settings.simulateCrash}`;
        counterVal.textContent = String(rt.counter);

        hostsListEl.textContent = "";
        if (!rt.hostsLoaded) {
          const li = doc.createElement("li");
          li.className = "ag-hello-muted";
          li.textContent = "正在读取宿主列表…";
          hostsListEl.appendChild(li);
        } else if (rt.hosts.length === 0) {
          const li = doc.createElement("li");
          li.className = "ag-hello-muted";
          li.textContent = "暂无已配置宿主";
          hostsListEl.appendChild(li);
        } else {
          for (const host of rt.hosts) {
            const li = doc.createElement("li");
            li.className = "ag-hello-host-item";
            const left = doc.createElement("strong");
            left.textContent = host.label || host.alias || "Unnamed";
            const right = doc.createElement("span");
            right.className = "ag-hello-muted";
            const endpoint = host.hostname
              ? `${host.hostname}${host.port ? `:${host.port}` : ""}`
              : host.kind || "local";
            right.textContent = `${host.kind || "host"} · ${endpoint}`;
            li.appendChild(left);
            li.appendChild(right);
            hostsListEl.appendChild(li);
          }
        }
      };

      const onInc = () => {
        saveCounter(rt.counter + 1);
      };
      const onDec = () => {
        saveCounter(rt.counter - 1);
      };
      const onReset = async () => {
        rt.counter = 0;
        render();
        try {
          await ctx.bridge.call("storage.plugin", {
            op: "delete",
            key: COUNTER_KEY,
          });
          ctx.ui?.showNotice?.("已重置测试计数器", "info");
        } catch {
          // Ignore delete errors if key wasn't set.
        }
      };
      const onRefresh = () => {
        refreshHosts();
      };

      incBtn.addEventListener("click", onInc);
      decBtn.addEventListener("click", onDec);
      resetBtn.addEventListener("click", onReset);
      refreshBtn.addEventListener("click", onRefresh);

      render();
      container.appendChild(root);
      rt.subscribers.add(render);

      const teardown = () => {
        rt.subscribers.delete(render);
        incBtn.removeEventListener("click", onInc);
        decBtn.removeEventListener("click", onDec);
        resetBtn.removeEventListener("click", onReset);
        refreshBtn.removeEventListener("click", onRefresh);
        if (root.parentNode) root.parentNode.removeChild(root);
      };
      slotCtx?.onCleanup?.(teardown);
      return teardown;
    },
  });
  rt.cleanups.push(() => disposeHandle(viewHandle));

  ctx.onCleanup?.(() => cleanupRuntime());

  // Kick off background initial reads (non-blocking).
  void refreshHosts();
  void loadCounter();
}

export function deactivate() {
  cleanupRuntime();
}

export default {
  activate,
  deactivate,
};
