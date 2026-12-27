import assert from "node:assert/strict";
import test from "node:test";
import {
  extractLocalServerUrls,
  isLocalLoopbackUrl,
  loadRecentBrowserUrls,
  mergeDetectedLocalServers,
  recordRecentBrowserUrl,
} from "./browserLocalPorts.ts";

function installMemoryLocalStorage() {
  const store = new Map();
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const mockStorage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    key(index) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key) {
      store.delete(key);
    },
    setItem(key, value) {
      store.set(String(key), String(value));
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: mockStorage,
  });
  return {
    mockStorage,
    restore() {
      if (prevDesc) {
        Object.defineProperty(globalThis, "localStorage", prevDesc);
      } else {
        delete globalThis.localStorage;
      }
    },
  };
}

test("extractLocalServerUrls strips ANSI codes, normalizes 0.0.0.0/[::1], filters bad ports, and tags frameworks", () => {
  const viteBanner =
    "\x1b[32m  VITE v6.1.0\x1b[0m  ready in 140 ms\n\n  \x1b[32m➜\x1b[0m  \x1b[1mLocal\x1b[0m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[0m\x1b[36m/\x1b[0m\n";
  assert.deepEqual(extractLocalServerUrls(viteBanner), [
    { url: "http://localhost:5173", port: 5173, label: "Vite" },
  ]);

  const fastapiLog =
    "INFO:     Uvicorn running on \x1b]8;;http://0.0.0.0:8000/docs\x07http://0.0.0.0:8000/docs\x1b]8;;\x07 (Press CTRL+C to quit)";
  assert.deepEqual(extractLocalServerUrls(fastapiLog), [
    { url: "http://localhost:8000/docs", port: 8000, label: "FastAPI" },
  ]);

  const ipv6Next = "▲ Next.js 15.1.0\n- Local: http://[::1]:3000/\n";
  assert.deepEqual(extractLocalServerUrls(ipv6Next), [
    { url: "http://localhost:3000", port: 3000, label: "Next.js" },
  ]);

  const djangoLog = "Starting development server at http://127.0.0.1:8080/admin.\n";
  assert.deepEqual(extractLocalServerUrls(djangoLog), [
    { url: "http://127.0.0.1:8080/admin", port: 8080, label: "Django" },
  ]);

  // Invalid ports (0, >65535, non-numeric suffix) and external hosts must be ignored
  const noisy =
    "bad0 http://localhost:0/ badHigh http://localhost:70000/ badSuffix http://localhost:3000abc ext https://example.com:8443/ ok https://localhost:8443/app?x=1";
  assert.deepEqual(extractLocalServerUrls(noisy), [
    { url: "https://localhost:8443/app?x=1", port: 8443 },
  ]);

  // Explicit Local keyword falls back to "Local" when no framework name is present
  assert.deepEqual(extractLocalServerUrls("Local: http://127.0.0.1:4000/"), [
    { url: "http://127.0.0.1:4000", port: 4000, label: "Local" },
  ]);
});

test("mergeDetectedLocalServers deduplicates by port, prefers stronger labels, sorts newest first, and caps at 8", () => {
  let list = mergeDetectedLocalServers(
    [],
    [
      { url: "http://localhost:3000", port: 3000, label: "Local" },
      { url: "http://localhost:5173", port: 5173, label: "Vite" },
    ],
    "terminal",
    1000,
  );
  assert.equal(list.length, 2);

  // Port 3000 upgraded from "Local" to "Next.js"; port 5173 keeps "Vite" over weaker "Local"
  list = mergeDetectedLocalServers(
    list,
    [
      { url: "http://localhost:3000/app", port: 3000, label: "Next.js" },
      { url: "http://localhost:5173", port: 5173, label: "Local" },
    ],
    "task",
    2000,
  );
  const p3000 = list.find((s) => s.port === 3000);
  const p5173 = list.find((s) => s.port === 5173);
  assert.equal(p3000?.label, "Next.js");
  assert.equal(p3000?.url, "http://localhost:3000/app");
  assert.equal(p3000?.source, "task");
  assert.equal(p3000?.detectedAtMs, 2000);
  assert.equal(p5173?.label, "Vite");
  assert.equal(p5173?.detectedAtMs, 2000);

  // Cap at 8 most recent entries
  for (let i = 0; i < 10; i += 1) {
    list = mergeDetectedLocalServers(
      list,
      [{ url: `http://localhost:${4000 + i}`, port: 4000 + i }],
      "terminal",
      3000 + i,
    );
  }
  assert.equal(list.length, 8);
  assert.equal(list[0].port, 4009);
  assert.equal(list[7].port, 4002);
});

test("isLocalLoopbackUrl strictly validates http/https loopback hosts only", () => {
  assert.equal(isLocalLoopbackUrl("http://localhost:3000"), true);
  assert.equal(isLocalLoopbackUrl("https://localhost:8443/path"), true);
  assert.equal(isLocalLoopbackUrl("http://127.0.0.1:5173"), true);
  assert.equal(isLocalLoopbackUrl("http://[::1]:3000/"), true);
  assert.equal(isLocalLoopbackUrl("http://0.0.0.0:8000"), true);

  assert.equal(isLocalLoopbackUrl("http://localhost.evil.com:3000"), false);
  assert.equal(isLocalLoopbackUrl("http://127.0.0.2:3000"), false);
  assert.equal(isLocalLoopbackUrl("https://example.com"), false);
  assert.equal(isLocalLoopbackUrl("ws://localhost:3000"), false);
  assert.equal(isLocalLoopbackUrl("file:///etc/passwd"), false);
  assert.equal(isLocalLoopbackUrl("javascript:alert(1)"), false);
  assert.equal(isLocalLoopbackUrl("about:blank"), false);
  assert.equal(isLocalLoopbackUrl(""), false);
});

test("loadRecentBrowserUrls and recordRecentBrowserUrl persist up to 8 valid URLs per workspace and handle storage errors", () => {
  const { mockStorage, restore } = installMemoryLocalStorage();
  try {
    assert.deepEqual(loadRecentBrowserUrls("ws-a"), []);

    // Invalid and about:blank URLs are ignored
    assert.deepEqual(recordRecentBrowserUrl("ws-a", "about:blank"), []);
    assert.deepEqual(recordRecentBrowserUrl("ws-a", "javascript:void(0)"), []);
    assert.deepEqual(recordRecentBrowserUrl("ws-a", "not-a-url"), []);

    recordRecentBrowserUrl("ws-a", "http://localhost:5173");
    recordRecentBrowserUrl("ws-a", "https://example.com/docs");
    // Canonical duplicate bumps to front without creating duplicate entry
    const deduped = recordRecentBrowserUrl("ws-a", "http://localhost:5173/");
    assert.deepEqual(deduped, ["http://localhost:5173/", "https://example.com/docs"]);

    // Separate workspace scope is isolated
    assert.deepEqual(loadRecentBrowserUrls("ws-b"), []);

    // Cap at 8 entries
    for (let i = 1; i <= 10; i += 1) {
      recordRecentBrowserUrl("ws-b", `http://localhost:${3000 + i}`);
    }
    const capped = loadRecentBrowserUrls("ws-b");
    assert.equal(capped.length, 8);
    assert.equal(capped[0], "http://localhost:3010");
    assert.equal(capped[7], "http://localhost:3003");

    // Storage exceptions fail safely without throwing
    mockStorage.getItem = () => {
      throw new Error("storage disabled");
    };
    mockStorage.setItem = () => {
      throw new Error("quota exceeded");
    };
    assert.deepEqual(loadRecentBrowserUrls("ws-a"), []);
    assert.deepEqual(recordRecentBrowserUrl("ws-a", "https://safe.example"), [
      "https://safe.example",
    ]);
  } finally {
    restore();
  }
});
