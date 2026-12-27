import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_CITATION_CHARS,
  appendConsoleEntry,
  doesDevtoolsEventBelongToActiveTab,
  doesTabBelongToSession,
  filterConsoleEntries,
  filterNetworkEntries,
  formatConsoleCitation,
  formatElementCitation,
  formatNetworkCitation,
  formatRecentErrorsCitation,
  networkStatusTone,
  normalizeBrowserSessionKey,
  redactSensitiveHeaders,
  shouldShowBrowserErrorBanner,
  stripConsoleStyleSpecifiers,
  upsertNetworkEntry,
} from "./browserDevtools.ts";

test("appendConsoleEntry folds consecutive duplicates and enforces ring buffer limit", () => {
  let list = [];
  list = appendConsoleEntry(
    list,
    { id: "1", seq: 1, level: "error", text: "TypeError: x", sourceUrl: "app.ts", lineNumber: 12, timestampMs: 1000 },
    3,
  );
  list = appendConsoleEntry(
    list,
    { id: "2", seq: 2, level: "error", text: "TypeError: x", sourceUrl: "app.ts", lineNumber: 12, timestampMs: 1100 },
    3,
  );
  assert.equal(list.length, 1);
  assert.equal(list[0].repeatCount, 2);

  for (let i = 3; i <= 6; i += 1) {
    list = appendConsoleEntry(
      list,
      { id: String(i), seq: i, level: "log", text: `msg-${i}`, timestampMs: 1000 + i },
      3,
    );
  }
  assert.equal(list.length, 3);
  assert.deepEqual(
    list.map((x) => x.text),
    ["msg-4", "msg-5", "msg-6"],
  );
});

test("upsertNetworkEntry merges responses and filters by kind/query/status", () => {
  let list = [];
  list = upsertNetworkEntry(list, {
    requestId: "r1",
    method: "POST",
    url: "http://localhost:3000/api/orders",
    resourceType: "Fetch",
    startedAtMs: 1000,
  });
  list = upsertNetworkEntry(list, {
    requestId: "r1",
    status: 500,
    statusText: "Internal Server Error",
    durationMs: 42,
    responseHeaders: { "Set-Cookie": "sid=secret", "Content-Type": "application/json" },
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 500);
  assert.equal(networkStatusTone(500, false), "danger");
  assert.equal(networkStatusTone(404, false), "warn");
  assert.equal(networkStatusTone(200, false), "success");
  assert.equal(filterNetworkEntries(list, { kind: "failed" }).length, 1);
  assert.equal(filterNetworkEntries(list, { kind: "fetch", query: "orders" }).length, 1);
  assert.equal(filterNetworkEntries(list, { kind: "doc" }).length, 0);
});

test("redactSensitiveHeaders and citation formatters redact secrets and clamp output length", () => {
  const redacted = redactSensitiveHeaders({
    Authorization: "Bearer super-secret-token-12345",
    Cookie: "session=abc",
    "X-Api-Key": "k_live_999",
    Accept: "application/json",
  });
  assert.equal(redacted.Authorization, "[REDACTED]");
  assert.equal(redacted.Cookie, "[REDACTED]");
  assert.equal(redacted["X-Api-Key"], "[REDACTED]");
  assert.equal(redacted.Accept, "application/json");

  const netCite = formatNetworkCitation(
    {
      requestId: "r1",
      method: "POST",
      url: "http://localhost:3000/api/login",
      resourceType: "Fetch",
      status: 401,
      statusText: "Unauthorized",
      requestHeaders: { Authorization: "Bearer secret_abc123456" },
      responseBody: "x".repeat(6000),
      startedAtMs: 1000,
    },
    "http://localhost:3000/login",
  );
  assert.match(netCite.label, /^Network \[401\] POST \/api\/login/);
  assert.ok(!netCite.markdownBody.includes("secret_abc123456"));
  assert.ok(netCite.markdownBody.includes("Authorization: [REDACTED]"));
  assert.ok(netCite.markdownBody.length <= MAX_CITATION_CHARS);

  const consoleCite = formatConsoleCitation(
    {
      id: "c1",
      seq: 1,
      level: "error",
      text: "Failed with Bearer my_token_value_999",
      stack: "at submit (src/app.tsx:42:10)",
      sourceUrl: "src/app.tsx",
      lineNumber: 42,
      timestampMs: 1700000000000,
      repeatCount: 3,
    },
    "http://localhost:3000/",
  );
  assert.ok(!consoleCite.markdownBody.includes("my_token_value_999"));
  assert.ok(consoleCite.markdownBody.includes("Bearer [REDACTED]"));

  const batch = formatRecentErrorsCitation(
    [
      {
        id: "c1",
        seq: 1,
        level: "error",
        text: "Boom",
        timestampMs: 1000,
        repeatCount: 1,
      },
    ],
    [
      {
        requestId: "r2",
        method: "GET",
        url: "http://localhost:3000/fail",
        resourceType: "Fetch",
        status: 502,
        startedAtMs: 1000,
      },
    ],
    "http://localhost:3000/",
  );
  assert.ok(batch);
  assert.match(batch.label, /1 控制台 \/ 1 网络/);
  assert.equal(filterConsoleEntries([{ id: "1", seq: 1, level: "warn", text: "hello", timestampMs: 1, repeatCount: 1 }], { level: "warn", query: "hel" }).length, 1);
});

test("stripConsoleStyleSpecifiers cleans bare %c specifiers and trailing CSS arguments safely", () => {
  // Single %c with simple CSS argument (e.g. Baidu recruitment banner)
  assert.equal(
    stripConsoleStyleSpecifiers(
      "%c百度2027校园招聘简历投递：https://talent.baidu.com/jobs/list color:red",
    ),
    "百度2027校园招聘简历投递：https://talent.baidu.com/jobs/list",
  );

  // Multiple %c specifiers with chained badge CSS arguments
  assert.equal(
    stripConsoleStyleSpecifiers(
      "%cAntiCode%c v0.4.5 background:#35495e; padding: 2px 6px; border-radius: 3px 0 0 3px; color:#fff background:#41b883; padding: 2px 6px; color:#fff;",
    ),
    "AntiCode v0.4.5",
  );

  // Complex CSS functions & font-family strings
  assert.equal(
    stripConsoleStyleSpecifiers(
      "%cWelcome to DevTools font-family: 'PingFang SC', sans-serif; font-size: 14px; background: linear-gradient(90deg, #ff0, #0ff); color: rgba(0, 0, 0, 0.85)",
    ),
    "Welcome to DevTools",
  );

  // Bare %c without style arguments
  assert.equal(stripConsoleStyleSpecifiers("%cHello %cWorld"), "Hello World");

  // Logs without %c must remain untouched even if they mention CSS declarations
  assert.equal(
    stripConsoleStyleSpecifiers("Applied style: color:red; font-size: 12px"),
    "Applied style: color:red; font-size: 12px",
  );

  // Escaped %%c and percent-encoded URLs must not be mangled
  assert.equal(
    stripConsoleStyleSpecifiers("Literal %%c stays and https://example.com/%c3%a9 stays"),
    "Literal %%c stays and https://example.com/%c3%a9 stays",
  );

  // Non-CSS text after a CSS-looking token inside message must not be truncated
  assert.equal(
    stripConsoleStyleSpecifiers("%cWarning: color:red is invalid background: blue"),
    "Warning: color:red is invalid",
  );

  // appendConsoleEntry applies stripConsoleStyleSpecifiers and folds cleaned duplicates
  let list = [];
  list = appendConsoleEntry(list, {
    id: "1",
    seq: 1,
    level: "log",
    text: "%c百度2027校园招聘 color:red",
    timestampMs: 1000,
  });
  list = appendConsoleEntry(list, {
    id: "2",
    seq: 2,
    level: "log",
    text: "百度2027校园招聘",
    timestampMs: 1050,
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].text, "百度2027校园招聘");
  assert.equal(list[0].repeatCount, 2);
});

test("session and active-tab isolation guards prevent cross-session and cross-tab leakage", () => {
  assert.equal(normalizeBrowserSessionKey(""), "default");
  assert.equal(normalizeBrowserSessionKey("   "), "default");
  assert.equal(normalizeBrowserSessionKey(null), "default");
  assert.equal(
    normalizeBrowserSessionKey('  ["local","/repo","cascade-1"]  '),
    '["local","/repo","cascade-1"]',
  );

  // Tabs carrying a sessionKey must match the active session; tabs without sessionKey stay compatible
  assert.equal(doesTabBelongToSession({ sessionKey: "sess-a" }, "sess-a"), true);
  assert.equal(doesTabBelongToSession({ sessionKey: " sess-a " }, "sess-a"), true);
  assert.equal(doesTabBelongToSession({ sessionKey: "sess-b" }, "sess-a"), false);
  assert.equal(doesTabBelongToSession({ sessionKey: undefined }, "sess-a"), true);
  assert.equal(doesTabBelongToSession({}, "sess-a"), true);

  // Empty tabList events carrying another session's sessionKey must be rejected before clearing state
  assert.equal(doesTabBelongToSession({ sessionKey: "sess-old" }, "sess-current"), false);
  assert.equal(doesTabBelongToSession({ sessionKey: "sess-current" }, "sess-current"), true);

  // DevTools events must strictly match the currently active tabId
  assert.equal(doesDevtoolsEventBelongToActiveTab("nat-1", "nat-1"), true);
  assert.equal(doesDevtoolsEventBelongToActiveTab("nat-2", "nat-1"), false);
  assert.equal(doesDevtoolsEventBelongToActiveTab("nat-1", ""), false);
  assert.equal(doesDevtoolsEventBelongToActiveTab("", "nat-1"), false);
  assert.equal(doesDevtoolsEventBelongToActiveTab(undefined, "nat-1"), false);
});

test("formatElementCitation formats element details in Chinese Markdown, redacts tokens, and clamps length", () => {
  const cite = formatElementCitation({
    selector: "main > button#submit-btn.primary",
    tagName: "BUTTON",
    id: "submit-btn",
    classes: ["primary", "lg"],
    text: "提交订单 Bearer secret_token_123456",
    htmlSnippet: '<button id="submit-btn" class="primary lg">提交订单</button>',
    rect: { x: 120.4, y: 240.6, width: 96.2, height: 36.8 },
    url: "http://localhost:5173/checkout",
    title: "结账页",
  });
  assert.equal(cite.kind, "element");
  assert.match(cite.label, /^页面元素 <button#submit-btn>/);
  assert.ok(cite.markdownBody.includes("# 页面元素引用"));
  assert.ok(cite.markdownBody.includes("结账页 (http://localhost:5173/checkout)"));
  assert.ok(cite.markdownBody.includes("`main > button#submit-btn.primary`"));
  assert.ok(cite.markdownBody.includes("<button> #submit-btn .primary.lg"));
  assert.ok(cite.markdownBody.includes("(120, 241) · 96×37"));
  assert.ok(cite.markdownBody.includes("```html"));
  assert.ok(!cite.markdownBody.includes("secret_token_123456"));
  assert.ok(cite.markdownBody.includes("Bearer [REDACTED]"));

  const huge = formatElementCitation({
    selector: "div.huge",
    tagName: "div",
    htmlSnippet: `<div>${"a".repeat(6000)}</div>`,
  });
  assert.ok(huge.markdownBody.length <= MAX_CITATION_CHARS);
});

test("shouldShowBrowserErrorBanner shows only when active tab exists, devtools closed, and errors exceed dismissed count", () => {
  assert.equal(
    shouldShowBrowserErrorBanner({
      hasActiveTab: true,
      devtoolsOpen: false,
      totalErrors: 3,
      dismissedAtCount: 0,
    }),
    true,
  );
  assert.equal(
    shouldShowBrowserErrorBanner({
      hasActiveTab: true,
      devtoolsOpen: false,
      totalErrors: 3,
      dismissedAtCount: 3,
    }),
    false,
  );
  assert.equal(
    shouldShowBrowserErrorBanner({
      hasActiveTab: true,
      devtoolsOpen: false,
      totalErrors: 4,
      dismissedAtCount: 3,
    }),
    true,
  );
  assert.equal(
    shouldShowBrowserErrorBanner({
      hasActiveTab: true,
      devtoolsOpen: true,
      totalErrors: 5,
      dismissedAtCount: 0,
    }),
    false,
  );
  assert.equal(
    shouldShowBrowserErrorBanner({
      hasActiveTab: false,
      devtoolsOpen: false,
      totalErrors: 5,
      dismissedAtCount: 0,
    }),
    false,
  );
  assert.equal(
    shouldShowBrowserErrorBanner({
      hasActiveTab: true,
      devtoolsOpen: false,
      totalErrors: 0,
      dismissedAtCount: 0,
    }),
    false,
  );
});
