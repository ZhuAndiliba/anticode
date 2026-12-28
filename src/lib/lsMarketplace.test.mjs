import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// Direct static import verifies `lsMarketplace.ts` has zero DOM/Tauri/cross-file runtime deps.
import {
  PLUGIN_CARD_CATALOG_ID_RE,
  extractCatalogIdLeaf,
  extractPluginCardSegments,
  groupAuthProvidersByPlugin,
  isApiKeyProvider,
  isOAuthProvider,
  isSafeExternalAuthUrl,
  isValidCatalogId,
  matchInstalledPlugin,
  normalizeAuthAccounts,
  parseCustomizationHref,
  parsePluginCardLine,
  pluginNeedsSignIn,
  providerNeedsSignIn,
  splitPluginCardBlocks,
} from "./lsMarketplace.ts";
import { isSafeLsPluginId, resolveLsPluginId } from "./lsPlugins.ts";

// --- 1. Catalog ID validation -----------------------------------------------

test("PLUGIN_CARD_CATALOG_ID_RE & isValidCatalogId accept valid IDs and reject unsafe/oversized inputs", () => {
  assert.equal(PLUGIN_CARD_CATALOG_ID_RE.test("antigravity-plugins-official/plugin/github"), true);
  assert.equal(isValidCatalogId("antigravity-plugins-official/plugin/github"), true);
  assert.equal(isValidCatalogId("org.example/skill/my_tool@1.2.3:latest"), true);
  assert.equal(isValidCatalogId("a".repeat(256)), true);

  assert.equal(isValidCatalogId("a".repeat(257)), false);
  assert.equal(isValidCatalogId(""), false);
  assert.equal(isValidCatalogId("   "), false);
  assert.equal(isValidCatalogId(" antigravity/plugin/github"), false);
  assert.equal(isValidCatalogId("antigravity/plugin/github "), false);
  assert.equal(isValidCatalogId("antigravity/plugin/my github"), false);
  assert.equal(isValidCatalogId("antigravity/plugin/github<script>"), false);
  assert.equal(isValidCatalogId("antigravity/plugin/github?x=1"), false);
  assert.equal(isValidCatalogId("antigravity/plugin/github\n"), false);
  assert.equal(isValidCatalogId("../etc/passwd"), false);
  assert.equal(isValidCatalogId("org/../secret"), false);
  assert.equal(isValidCatalogId("."), false);
  assert.equal(isValidCatalogId(".."), false);
  assert.equal(isValidCatalogId(null), false);
  assert.equal(isValidCatalogId(undefined), false);
});

// --- 2. customization:// href parsing ---------------------------------------

test("parseCustomizationHref parses valid plugin dirs and rejects traversal, separators, and control chars", () => {
  assert.equal(parseCustomizationHref("customization://github"), "github");
  assert.equal(parseCustomizationHref("CUSTOMIZATION://github"), "github");
  assert.equal(parseCustomizationHref("  customization://my-plugin_v2.0  "), "my-plugin_v2.0");
  assert.equal(parseCustomizationHref("customization://github/"), "github");
  assert.equal(parseCustomizationHref("customization://my%20plugin"), "my plugin");

  // Reject non-customization schemes and empty targets
  assert.equal(parseCustomizationHref("https://github.com"), null);
  assert.equal(parseCustomizationHref("customization://"), null);
  assert.equal(parseCustomizationHref("customization:///"), null);
  assert.equal(parseCustomizationHref("customization:///github"), null);
  assert.equal(parseCustomizationHref("customization://github//"), null);
  assert.equal(parseCustomizationHref(""), null);
  assert.equal(parseCustomizationHref(null), null);

  // Reject path separators (literal or percent-encoded), traversal, hidden dirs, control chars, oversized
  for (const bad of [
    "customization://..",
    "customization://.",
    "customization://.hidden",
    "customization://a..b",
    "customization://a/b",
    "customization://a\\b",
    "customization://a%2Fb",
    "customization://a%5Cb",
    "customization://..%2Fsecret",
    "customization://%2e%2e",
    "customization://bad\nid",
    "customization://bad\x00id",
    "customization://bad%0Aid",
    "customization://bad%00id",
    "customization://%E0%A4%A",
    `customization://${"x".repeat(129)}`,
  ]) {
    assert.equal(
      parseCustomizationHref(bad),
      null,
      `expected parseCustomizationHref to reject ${JSON.stringify(bad)}`,
    );
  }
});

// --- 3. <plugin-card> parsing & code immunity -------------------------------

test("parsePluginCardLine recognizes paired, single-quoted, self-closing, case-insensitive tags and strips inner nodes", () => {
  assert.equal(
    parsePluginCardLine('<plugin-card catalog-id="antigravity-plugins-official/plugin/github"></plugin-card>'),
    "antigravity-plugins-official/plugin/github",
  );
  assert.equal(
    parsePluginCardLine("  <PLUGIN-CARD   CATALOG-ID = 'org/skill/foo'  />  "),
    "org/skill/foo",
  );
  assert.equal(
    parsePluginCardLine('<Plugin-Card data-x="1" catalog-id="a/b/c"></Plugin-Card  >'),
    "a/b/c",
  );
  assert.equal(
    parsePluginCardLine('<plugin-card catalog-id="a/b"><script>alert(1)</script>evil</plugin-card>'),
    "a/b",
  );

  // Reject surrounding prose, inline code, unclosed, multiline, or invalid catalog-id
  assert.equal(parsePluginCardLine('前言 <plugin-card catalog-id="a/b" />'), null);
  assert.equal(parsePluginCardLine('`<plugin-card catalog-id="a/b" />`'), null);
  assert.equal(parsePluginCardLine('<plugin-card catalog-id="a/b">'), null);
  assert.equal(parsePluginCardLine('<plugin-card catalog-id="../evil" />'), null);
  assert.equal(parsePluginCardLine('<plugin-card catalog-id="bad id" />'), null);
  assert.equal(parsePluginCardLine('<plugin-card catalog-id="a/b" />\n<plugin-card catalog-id="c/d" />'), null);
  assert.equal(parsePluginCardLine('<plugin-card-extra catalog-id="a/b" />'), null);
});

test("extractPluginCardSegments splits inline cards, strips malicious children, and never matches code spans/fences", () => {
  assert.equal(splitPluginCardBlocks, extractPluginCardSegments);

  // Single standalone card
  assert.deepEqual(
    extractPluginCardSegments(
      '<plugin-card catalog-id="antigravity-plugins-official/plugin/github"></plugin-card>',
    ),
    [{ type: "pluginCard", catalogId: "antigravity-plugins-official/plugin/github" }],
  );

  // Inline card embedded inside paragraph prose splits cleanly into 3 blocks
  assert.deepEqual(
    extractPluginCardSegments(
      '推荐安装：<plugin-card catalog-id="antigravity-plugins-official/plugin/github"></plugin-card> 安装后即可登录。',
    ),
    [
      { type: "markdown", content: "推荐安装：" },
      { type: "pluginCard", catalogId: "antigravity-plugins-official/plugin/github" },
      { type: "markdown", content: "安装后即可登录。" },
    ],
  );

  // Single quotes, self-closing, case-insensitive, extra spaces, and stripped inner HTML
  assert.deepEqual(
    extractPluginCardSegments(
      "前段\n\n<Plugin-Card  catalog-id = 'mp/plugin/one' ><img src=x onerror=alert(1)>evil</PLUGIN-CARD>\n<plugin-card catalog-id=\"mp/skill/two\"   />\n\n后段",
    ),
    [
      { type: "markdown", content: "前段" },
      { type: "pluginCard", catalogId: "mp/plugin/one" },
      { type: "pluginCard", catalogId: "mp/skill/two" },
      { type: "markdown", content: "后段" },
    ],
  );

  // Never matches inside fenced code blocks (```, ~~~~) or inline backtick spans (`...`, ``...``)
  const withCodeExamples = [
    "用法示例：",
    "```html",
    '<plugin-card catalog-id="example/plugin/in-fence"></plugin-card>',
    "```",
    "~~~markdown",
    '<plugin-card catalog-id="example/plugin/in-tilde" />',
    "~~~",
    '行内示例：`<plugin-card catalog-id="example/plugin/inline-single"></plugin-card>` 与 `` `<plugin-card catalog-id="example/plugin/inline-double" />` ``。',
    '转义示例：\\<plugin-card catalog-id="example/plugin/escaped" />',
    "",
    '<plugin-card catalog-id="antigravity-plugins-official/plugin/github"></plugin-card>',
  ].join("\n");

  const segs = extractPluginCardSegments(withCodeExamples);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].type, "markdown");
  assert.match(segs[0].content, /in-fence/);
  assert.match(segs[0].content, /in-tilde/);
  assert.match(segs[0].content, /inline-single/);
  assert.match(segs[0].content, /inline-double/);
  assert.match(segs[0].content, /escaped/);
  assert.deepEqual(segs[1], {
    type: "pluginCard",
    catalogId: "antigravity-plugins-official/plugin/github",
  });

  // An earlier unclosed tag must NOT swallow a subsequent valid card
  const malformedThenValid = [
    '<plugin-card catalog-id="broken/a"> some text',
    '<plugin-card catalog-id="valid/b"></plugin-card>',
  ].join("\n");
  assert.deepEqual(extractPluginCardSegments(malformedThenValid), [
    { type: "markdown", content: '<plugin-card catalog-id="broken/a"> some text' },
    { type: "pluginCard", catalogId: "valid/b" },
  ]);

  // No cards returns original normalized markdown intact
  assert.deepEqual(extractPluginCardSegments("普通文本\r\n第二行"), [
    { type: "markdown", content: "普通文本\n第二行" },
  ]);
  assert.deepEqual(extractPluginCardSegments(""), []);
});

// --- 4. Installed plugin matching -------------------------------------------

function makePlugin(overrides = {}) {
  return {
    name: "GitHub",
    kind: "plugin",
    path: "/Users/alice/.gemini/config/plugins/github",
    description: "GitHub integration",
    enabled: true,
    ...overrides,
  };
}

test("matchInstalledPlugin prefers exact installedFromId+marketplace and safely falls back to dir leaf", () => {
  assert.equal(extractCatalogIdLeaf("antigravity-plugins-official/plugin/github"), "github");
  assert.equal(extractCatalogIdLeaf("single-id"), "single-id");

  // 1. Exact match by installedFromId even if local folder was renamed
  const renamed = makePlugin({
    pluginId: "my-custom-github-dir",
    path: "/Users/alice/.gemini/config/plugins/my-custom-github-dir",
    installedFromId: "antigravity-plugins-official/plugin/github",
    installedFromMarketplace: "antigravity-plugins-official",
    installedFromVersion: "1.4.0",
  });
  const matchedExact = matchInstalledPlugin(
    { id: "antigravity-plugins-official/plugin/github", marketplace: "antigravity-plugins-official" },
    [renamed],
  );
  assert.equal(matchedExact, renamed);

  // 2. Rejects same installedFromId from a conflicting marketplace
  const wrongMarketplace = makePlugin({
    pluginId: "github",
    installedFromId: "antigravity-plugins-official/plugin/github",
    installedFromMarketplace: "third-party-mp",
  });
  assert.equal(
    matchInstalledPlugin(
      { id: "antigravity-plugins-official/plugin/github", marketplace: "antigravity-plugins-official" },
      [wrongMarketplace],
    ),
    null,
  );

  // 3. Rejects same folder name when plugin has a different installedFromId
  const thirdPartySameDir = makePlugin({
    pluginId: "github",
    installedFromId: "third-party/plugin/github",
    installedFromMarketplace: "third-party",
  });
  assert.equal(
    matchInstalledPlugin(
      { id: "antigravity-plugins-official/plugin/github", marketplace: "antigravity-plugins-official" },
      [thirdPartySameDir],
    ),
    null,
  );

  // 4. Legacy fallback: no installedFromId, dir name strictly equals leaf, no marketplace conflict
  const legacyDir = makePlugin({
    pluginId: undefined,
    path: "/Users/alice/.gemini/config/plugins/github",
  });
  assert.equal(resolveLsPluginId(legacyDir), "github");
  assert.equal(isSafeLsPluginId(resolveLsPluginId(legacyDir)), true);
  assert.equal(
    matchInstalledPlugin(
      { id: "antigravity-plugins-official/plugin/github", marketplace: "antigravity-plugins-official" },
      [legacyDir],
    ),
    legacyDir,
  );

  // 5. Fallback refuses `.disabled` mismatch and marketplace conflict
  const disabledSuffix = makePlugin({
    pluginId: undefined,
    path: "/Users/alice/.gemini/config/plugins/github.disabled",
  });
  assert.equal(
    matchInstalledPlugin(
      { id: "antigravity-plugins-official/plugin/github", marketplace: "antigravity-plugins-official" },
      [disabledSuffix],
    ),
    null,
  );
  const legacyConflictMp = makePlugin({
    pluginId: "github",
    installedFromMarketplace: "other-marketplace",
  });
  assert.equal(
    matchInstalledPlugin(
      { id: "antigravity-plugins-official/plugin/github", marketplace: "antigravity-plugins-official" },
      [legacyConflictMp],
    ),
    null,
  );

  // 6. Exact match beats legacy fallback regardless of list order
  const exactSecond = makePlugin({
    pluginId: "github-official",
    path: "/Users/alice/.gemini/config/plugins/github-official",
    installedFromId: "antigravity-plugins-official/plugin/github",
    installedFromMarketplace: "antigravity-plugins-official",
  });
  assert.equal(
    matchInstalledPlugin(
      { id: "antigravity-plugins-official/plugin/github", marketplace: "antigravity-plugins-official" },
      [legacyDir, exactSecond],
    ),
    exactSecond,
  );
});

// --- 5. Auth provider & account normalization -------------------------------

function makeProvider(overrides = {}) {
  return {
    plugin: "github",
    provider: "github",
    providerType: "oauth2",
    domains: ["api.github.com"],
    scopes: ["repo"],
    connected: false,
    needsAuth: false,
    signInPending: false,
    clis: ["gh"],
    accounts: [],
    ...overrides,
  };
}

test("isOAuthProvider, isApiKeyProvider, normalizeAuthAccounts, providerNeedsSignIn, and groupAuthProvidersByPlugin", () => {
  assert.equal(isOAuthProvider(makeProvider({ providerType: "oauth2" })), true);
  assert.equal(isOAuthProvider(makeProvider({ providerType: "oauth" })), true);
  assert.equal(isOAuthProvider(makeProvider({ providerType: "OAUTH2" })), true);
  assert.equal(isOAuthProvider(makeProvider({ providerType: "api_key" })), false);
  assert.equal(isApiKeyProvider(makeProvider({ providerType: "api_key" })), true);
  assert.equal(isApiKeyProvider(makeProvider({ providerType: "oauth2" })), false);

  // Empty accounts + disconnected -> [] and needs sign in
  const disconnected = makeProvider({ connected: false, accounts: [] });
  assert.deepEqual(normalizeAuthAccounts(disconnected), []);
  assert.equal(providerNeedsSignIn(disconnected), true);

  // Optional provider does not require sign in
  const optionalApi = makeProvider({ providerType: "api_key", optional: true, connected: false });
  assert.equal(providerNeedsSignIn(optionalApi), false);

  // Empty accounts + connected -> synthesized single default account
  const singleLegacy = makeProvider({
    connected: true,
    identity: "octocat",
    needsAuth: false,
    accounts: [],
  });
  assert.deepEqual(normalizeAuthAccounts(singleLegacy), [
    {
      accountId: "",
      alias: "octocat",
      identity: "octocat",
      needsAuth: false,
      isDefault: true,
    },
  ]);
  assert.equal(providerNeedsSignIn(singleLegacy), false);

  // Empty accounts + connected + no identity -> alias falls back to "default"
  const singleNoId = makeProvider({
    connected: true,
    needsAuth: true,
    needsAuthReason: "token expired",
    accounts: [],
  });
  assert.deepEqual(normalizeAuthAccounts(singleNoId), [
    {
      accountId: "",
      alias: "default",
      identity: undefined,
      needsAuth: true,
      needsAuthReason: "token expired",
      isDefault: true,
    },
  ]);
  assert.equal(providerNeedsSignIn(singleNoId), true);

  // Multiple accounts without isDefault: first eligible account respecting `cannotBeDefault` becomes default
  const multiCannotDefault = makeProvider({
    connected: true,
    accounts: [
      { accountId: "remote-1", identity: "corp", needsAuth: false, isDefault: false, cannotBeDefault: true },
      { accountId: "local-1", identity: "personal", needsAuth: false, isDefault: false },
      { accountId: "local-2", identity: "work", needsAuth: true, isDefault: false },
    ],
  });
  const normMulti = normalizeAuthAccounts(multiCannotDefault);
  assert.equal(normMulti[0].isDefault, false);
  assert.equal(normMulti[1].isDefault, true);
  assert.equal(normMulti[2].isDefault, false);
  assert.equal(providerNeedsSignIn(multiCannotDefault), true);
  // Original accounts untouched
  assert.equal(multiCannotDefault.accounts[1].isDefault, false);

  // If all accounts have cannotBeDefault: true, none are forced default
  const allCannotDefault = makeProvider({
    connected: true,
    accounts: [
      { accountId: "r1", identity: "u1", needsAuth: false, isDefault: true, cannotBeDefault: true },
    ],
  });
  const normAllCannot = normalizeAuthAccounts(allCannotDefault);
  assert.equal(normAllCannot[0].isDefault, false);
  assert.equal(providerNeedsSignIn(allCannotDefault), false);

  // Grouping by plugin & pluginNeedsSignIn
  const grouped = groupAuthProvidersByPlugin([
    makeProvider({ plugin: "github", provider: "github", connected: true }),
    makeProvider({ plugin: "slack", provider: "slack", connected: false }),
    makeProvider({ plugin: "github", provider: "ghe", connected: false, optional: true }),
  ]);
  assert.equal(grouped.github.length, 2);
  assert.equal(grouped.slack.length, 1);
  assert.equal(pluginNeedsSignIn(grouped.github), false);
  assert.equal(pluginNeedsSignIn(grouped.slack), true);

  // Safe external auth URL validation (rejects userinfo credentials and unsafe schemes/hosts)
  assert.equal(isSafeExternalAuthUrl("https://github.com/login/oauth/authorize?client_id=1"), true);
  assert.equal(isSafeExternalAuthUrl("http://localhost:8765/callback"), true);
  assert.equal(isSafeExternalAuthUrl("http://127.0.0.1:8765/callback"), true);
  assert.equal(isSafeExternalAuthUrl("http://[::1]:8765/callback"), true);
  assert.equal(isSafeExternalAuthUrl("http://user:pass@localhost:8080/oauth"), false);
  assert.equal(isSafeExternalAuthUrl("https://user@github.com/login/oauth/authorize"), false);
  assert.equal(isSafeExternalAuthUrl("https://:pass@github.com/login/oauth/authorize"), false);
  assert.equal(isSafeExternalAuthUrl("http://user@127.0.0.1:8765/callback"), false);
  assert.equal(isSafeExternalAuthUrl("http://evil.example.com/phish"), false);
  assert.equal(isSafeExternalAuthUrl("javascript:alert(1)"), false);
  assert.equal(isSafeExternalAuthUrl("file:///etc/passwd"), false);
  assert.equal(isSafeExternalAuthUrl("data:image/png;base64,AAAA"), false);
});

// --- 6. Reactive store (dedupe, caching, account-switch invalidation) -------

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier)
    ) {
      const parentUrl = context.parentURL ?? import.meta.url;
      const candidate = new URL(`${specifier}.ts`, parentUrl);
      if (fs.existsSync(fileURLToPath(candidate))) {
        return nextResolve(pathToFileURL(fileURLToPath(candidate)).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { createLsMarketplaceStore } = await import("./lsMarketplaceStore.ts");

test("lsMarketplaceStore deduplicates catalog requests, upgrades preview, and handles 200 {} not_found", async () => {
  const calls = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const store = createLsMarketplaceStore({
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "get_marketplace_customization") {
        if (args.catalogId === "mp/plugin/missing") return null;
        if (!args.includePreview) {
          await firstGate;
          return {
            id: args.catalogId,
            marketplace: "mp",
            displayName: "GitHub",
            description: "Desc",
            kind: "plugin",
          };
        }
        return {
          id: args.catalogId,
          marketplace: "mp",
          displayName: "GitHub",
          description: "Desc",
          kind: "plugin",
          readme: "# Full Readme",
        };
      }
      return null;
    },
    listen: async () => () => {},
  });

  // Concurrent summary calls share one IPC request
  const p1 = store.loadCatalogEntry("local", "mp/plugin/github");
  const p2 = store.loadCatalogEntry("local", "mp/plugin/github");
  assert.equal(store.getCatalogEntryState("local", "mp/plugin/github").status, "loading");
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.displayName, "GitHub");
  assert.equal(r2.displayName, "GitHub");
  assert.equal(calls.length, 1);

  // Subsequent summary call hits cache
  await store.loadCatalogEntry("local", "mp/plugin/github");
  assert.equal(calls.length, 1);

  // Preview call upgrades cached entry
  const preview = await store.loadCatalogEntry("local", "mp/plugin/github", { includePreview: true });
  assert.equal(preview.readme, "# Full Readme");
  assert.equal(calls.length, 2);
  assert.equal(store.getCatalogEntryState("local", "mp/plugin/github").hasPreview, true);

  // Missing catalog item (`null` from 200 {}) sets status "not_found" and caches it
  const missing = await store.loadCatalogEntry("local", "mp/plugin/missing");
  assert.equal(missing, null);
  assert.equal(store.getCatalogEntryState("local", "mp/plugin/missing").status, "not_found");
  await store.loadCatalogEntry("local", "mp/plugin/missing");
  assert.equal(calls.length, 3);

  // forceRefresh bypasses cache
  await store.loadCatalogEntry("local", "mp/plugin/github", { forceRefresh: true });
  assert.equal(calls.length, 4);

  store.dispose();
});

test("lsMarketplaceStore handles app:account-auth-changed by bumping epoch, canceling OAuth polling, clearing auth, and refreshing on signedIn", async () => {
  let authListener = null;
  let clearedIntervals = 0;
  let clearedTimeouts = 0;
  let focusUnbound = false;
  let currentAccount = "account-A";
  let resolveStaleAuth;
  const staleAuthGate = new Promise((resolve) => {
    resolveStaleAuth = resolve;
  });

  const invokeCalls = [];
  const store = createLsMarketplaceStore({
    invoke: async (cmd, args) => {
      invokeCalls.push({ cmd, args });
      if (cmd === "list_customizations") {
        return {
          plugins: [makePlugin({ pluginId: "github", name: `GitHub (${currentAccount})` })],
        };
      }
      if (cmd === "list_plugin_auth_providers") {
        if (currentAccount === "stale-flight") {
          await staleAuthGate;
          return [makeProvider({ connected: true, identity: "stale-user" })];
        }
        return [
          makeProvider({
            connected: currentAccount === "account-A",
            identity: currentAccount === "account-A" ? "alice" : undefined,
          }),
        ];
      }
      if (cmd === "start_plugin_auth_sign_in") {
        return {
          authUrl: "https://github.com/login/oauth/authorize?state=1",
          accountId: "acc-1",
          mode: "redirect",
        };
      }
      return {};
    },
    listen: async (event, handler) => {
      if (event === "app:account-auth-changed") {
        authListener = handler;
      }
      return () => {
        authListener = null;
      };
    },
    setInterval: () => 101,
    clearInterval: () => {
      clearedIntervals += 1;
    },
    setTimeout: () => 202,
    clearTimeout: () => {
      clearedTimeouts += 1;
    },
    bindWindowFocus: () => () => {
      focusUnbound = true;
    },
  });

  const unsub = store.subscribeHost("local");
  await store.ensureAccountAuthListener();
  assert.ok(authListener, "expected app:account-auth-changed listener registered");

  // Initial load for account-A
  await store.loadInstalledPlugins("local");
  await store.loadAuthProviders("local");
  assert.equal(store.getPluginAuthProviders("local", "github")[0].connected, true);
  assert.equal(store.getHostEpoch("local"), 0);

  // Start an OAuth sign-in & polling loop
  await store.beginOAuthSignIn({ host: "local", pluginId: "github", provider: "github" });
  assert.ok(store.getPendingSignIn("local", "github", "github"));
  store.startOAuthPolling("local", "github", "github");

  // Launch an in-flight auth request that will resolve AFTER account switch (must be discarded)
  currentAccount = "stale-flight";
  const stalePromise = store.loadAuthProviders("local", { forceRefresh: true });

  // Account switches to account-B (signedIn: true)
  currentAccount = "account-B";
  authListener({ payload: { host: "local", signedIn: true } });

  // Synchronously clears old account state, bumps epoch, and stops OAuth polling immediately
  assert.equal(store.getHostEpoch("local"), 1);
  assert.equal(clearedIntervals, 1);
  assert.equal(clearedTimeouts, 1);
  assert.equal(focusUnbound, true);
  assert.equal(store.getPendingSignIn("local", "github", "github"), null);
  assert.deepEqual(store.getPluginAuthProviders("local", "github"), []);

  // Wait for async refresh triggered by signedIn: true to settle
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(store.getPluginAuthProviders("local", "github")[0].connected, false);
  assert.equal(store.getInstalledPlugins("local")[0].name, "GitHub (account-B)");

  // Now let the stale in-flight request resolve; it MUST NOT overwrite account-B state
  resolveStaleAuth();
  await stalePromise;
  assert.equal(store.getPluginAuthProviders("local", "github")[0].connected, false);

  // Signed out event clears auth and installed state without refreshing
  const countBeforeLogout = invokeCalls.length;
  await store.handleAccountAuthChanged({ host: "local", signedIn: false });
  assert.equal(store.getHostEpoch("local"), 2);
  assert.deepEqual(store.getPluginAuthProviders("local", "github"), []);
  assert.equal(store.getAuthProvidersState("local").status, "idle");
  assert.equal(invokeCalls.length, countBeforeLogout);

  // invalidateHostPluginState refreshes installed plugins & auth providers
  await store.invalidateHostPluginState("local");
  assert.equal(store.getInstalledPluginsState("local").status, "ready");
  assert.equal(store.getAuthProvidersState("local").status, "ready");

  unsub();
  store.dispose();
});

test("lsMarketplaceStore OAuth polling auto-stops on auth completion and scoped plugin fetch does not pollute full snapshot", async () => {
  let pollCallback = null;
  let cleared = false;
  let connectedNow = false;
  const calls = [];

  const store = createLsMarketplaceStore({
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "list_plugin_auth_providers") {
        if (args.pluginId === "github") {
          return [makeProvider({ plugin: "github", provider: "github", connected: connectedNow })];
        }
        return [
          makeProvider({ plugin: "github", provider: "github", connected: connectedNow }),
          makeProvider({ plugin: "slack", provider: "slack", connected: true }),
        ];
      }
      return {};
    },
    listen: async () => () => {},
    setInterval: (fn) => {
      pollCallback = fn;
      return 301;
    },
    clearInterval: () => {
      cleared = true;
    },
    setTimeout: () => 302,
    clearTimeout: () => {},
    bindWindowFocus: () => () => {},
  });

  // Scoped single-plugin load should NOT make subsequent full load hit partial cache
  await store.loadAuthProviders("local", { pluginId: "github" });
  assert.equal(store.getPluginAuthProviders("local", "github").length, 1);
  assert.equal(store.getPluginAuthProviders("local", "slack").length, 0);

  await store.loadAuthProviders("local");
  assert.equal(store.getPluginAuthProviders("local", "slack").length, 1);
  assert.equal(calls.length, 2);

  // OAuth polling keeps going while disconnected, then auto-stops once connected
  let settledProvider = null;
  store.startOAuthPolling("local", "github", "github", {
    onSettled: (p) => {
      settledProvider = p;
    },
  });
  assert.ok(pollCallback);

  await pollCallback();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(cleared, false);
  assert.equal(settledProvider, null);

  connectedNow = true;
  await pollCallback();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(cleared, true);
  assert.equal(settledProvider?.connected, true);

  store.dispose();
});

test("lsMarketplaceStore concurrent full + plugin-scoped and multi-plugin auth loads never drop each other", async () => {
  let releaseFull;
  let releaseGithub;
  let releaseSlack;
  const fullGate = new Promise((resolve) => {
    releaseFull = resolve;
  });
  const githubGate = new Promise((resolve) => {
    releaseGithub = resolve;
  });
  const slackGate = new Promise((resolve) => {
    releaseSlack = resolve;
  });

  const store = createLsMarketplaceStore({
    invoke: async (cmd, args) => {
      if (cmd === "list_plugin_auth_providers") {
        if (!args.pluginId) {
          await fullGate;
          return [
            makeProvider({ plugin: "github", provider: "github", connected: false }),
            makeProvider({ plugin: "slack", provider: "slack", connected: true, identity: "s-old" }),
            makeProvider({ plugin: "linear", provider: "linear", connected: true, identity: "lin" }),
          ];
        }
        if (args.pluginId === "github") {
          await githubGate;
          return [makeProvider({ plugin: "github", provider: "github", connected: true, identity: "octo-new" })];
        }
        if (args.pluginId === "slack") {
          await slackGate;
          return [makeProvider({ plugin: "slack", provider: "slack", connected: true, identity: "s-new" })];
        }
      }
      return [];
    },
    listen: async () => () => {},
  });

  // Launch full load (seq=1), then github scoped (seq=2), then slack scoped (seq=3) concurrently.
  const pFull = store.loadAuthProviders("local", { syncRemoteSignIns: true });
  const pGithub = store.loadAuthProviders("local", { pluginId: "github", syncRemoteSignIns: true });
  const pSlack = store.loadAuthProviders("local", { pluginId: "slack", syncRemoteSignIns: true });

  // Scoped github resolves FIRST (seq=2), then full resolves (seq=1), then slack resolves (seq=3).
  releaseGithub();
  await pGithub;
  assert.equal(store.getPluginAuthProviders("local", "github")[0].identity, "octo-new");

  releaseFull();
  await pFull;
  // Full snapshot MUST NOT be dropped AND MUST preserve fresher github scoped result (seq=2 > seq=1)
  assert.equal(store.getPluginAuthProviders("local", "linear")[0].identity, "lin");
  assert.equal(store.getPluginAuthProviders("local", "github")[0].identity, "octo-new");

  releaseSlack();
  await pSlack;
  assert.equal(store.getPluginAuthProviders("local", "slack")[0].identity, "s-new");
  assert.equal(store.getPluginAuthProviders("local", "linear")[0].identity, "lin");
  assert.equal(store.getPluginAuthProviders("local", "github")[0].identity, "octo-new");

  store.dispose();
});

test("lsMarketplaceStore startOAuthPolling respects baseline for add-account, reconnect, optional provider, and stale lastSignInError", async () => {
  // Case A: Adding a 2nd account to an already-connected provider must NOT stop on first tick
  {
    let pollCb = null;
    let cleared = false;
    let settled = null;
    let providerState = makeProvider({
      plugin: "github",
      provider: "github",
      connected: true,
      accounts: [{ accountId: "a1", identity: "alice", needsAuth: false, isDefault: true }],
    });

    const store = createLsMarketplaceStore({
      invoke: async () => [providerState],
      listen: async () => () => {},
      setInterval: (fn) => {
        pollCb = fn;
        return 401;
      },
      clearInterval: () => {
        cleared = true;
      },
      setTimeout: () => 402,
      clearTimeout: () => {},
      bindWindowFocus: () => () => {},
    });

    await store.loadAuthProviders("local");
    store.startOAuthPolling("local", "github", "github", {
      onSettled: (p) => {
        settled = p;
      },
    });

    // Tick 1: still only 1 account, signInPending false -> must keep polling
    await pollCb();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(cleared, false);
    assert.equal(settled, null);

    // Tick 2: 2nd account appears -> stops polling and settles
    providerState = makeProvider({
      plugin: "github",
      provider: "github",
      connected: true,
      accounts: [
        { accountId: "a1", identity: "alice", needsAuth: false, isDefault: true },
        { accountId: "a2", identity: "bob", needsAuth: false, isDefault: false },
      ],
    });
    await pollCb();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(cleared, true);
    assert.equal(settled?.accounts.length, 2);
    store.dispose();
  }

  // Case B: Reconnecting an already-connected account settles on signInPending true -> false
  {
    let pollCb = null;
    let cleared = false;
    let settled = null;
    let providerState = makeProvider({
      plugin: "github",
      provider: "github",
      connected: true,
      signInPending: false,
      accounts: [{ accountId: "a1", identity: "alice", needsAuth: false, isDefault: true }],
    });

    const store = createLsMarketplaceStore({
      invoke: async () => [providerState],
      listen: async () => () => {},
      setInterval: (fn) => {
        pollCb = fn;
        return 403;
      },
      clearInterval: () => {
        cleared = true;
      },
      setTimeout: () => 404,
      clearTimeout: () => {},
      bindWindowFocus: () => () => {},
    });

    await store.loadAuthProviders("local");
    store.startOAuthPolling("local", "github", "github", {
      onSettled: (p) => {
        settled = p;
      },
    });

    // Tick 1: signInPending becomes true -> keep polling
    providerState = { ...providerState, signInPending: true };
    await pollCb();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(cleared, false);

    // Tick 2: signInPending drops back to false -> settled even if account list unchanged
    providerState = { ...providerState, signInPending: false };
    await pollCb();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(cleared, true);
    assert.ok(settled);
    store.dispose();
  }

  // Case C: Optional provider (disconnected) & stale lastSignInError must NOT settle on tick 1
  {
    let pollCb = null;
    let cleared = false;
    let settled = null;
    let providerState = makeProvider({
      plugin: "opt",
      provider: "opt",
      optional: true,
      connected: false,
      lastSignInError: "old error from yesterday",
      accounts: [],
    });

    const store = createLsMarketplaceStore({
      invoke: async () => [providerState],
      listen: async () => () => {},
      setInterval: (fn) => {
        pollCb = fn;
        return 405;
      },
      clearInterval: () => {
        cleared = true;
      },
      setTimeout: () => 406,
      clearTimeout: () => {},
      bindWindowFocus: () => () => {},
    });

    await store.loadAuthProviders("local");
    store.startOAuthPolling("local", "opt", "opt", {
      onSettled: (p) => {
        settled = p;
      },
    });

    // Tick 1: same stale error + disconnected optional provider -> keep polling
    await pollCb();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(cleared, false);
    assert.equal(settled, null);

    // Tick 2: LS clears stale error while pending
    providerState = { ...providerState, lastSignInError: undefined, signInPending: true };
    await pollCb();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(cleared, false);

    // Tick 3: New error (even with same message text after clear) -> stops and settles with error
    providerState = {
      ...providerState,
      signInPending: false,
      lastSignInError: "old error from yesterday",
    };
    await pollCb();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(cleared, true);
    assert.equal(settled?.lastSignInError, "old error from yesterday");
    store.dispose();
  }
});

test("lsMarketplaceStore installCustomization refreshes installed plugins and auth with syncRemoteSignIns: true", async () => {
  const calls = [];
  const store = createLsMarketplaceStore({
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "install_marketplace_customization") return { success: true, installDir: "github" };
      if (cmd === "list_customizations") return { plugins: [makePlugin({ pluginId: "github" })] };
      if (cmd === "list_plugin_auth_providers") return [makeProvider({ plugin: "github" })];
      return null;
    },
    listen: async () => () => {},
  });

  const res = await store.installCustomization("local", "mp/plugin/github");
  assert.equal(res.success, true);
  assert.deepEqual(
    calls.find((c) => c.cmd === "list_plugin_auth_providers"),
    {
      cmd: "list_plugin_auth_providers",
      args: { host: "local", syncRemoteSignIns: true },
    },
  );
  assert.equal(store.getInstalledPlugins("local").length, 1);
  assert.equal(store.getPluginAuthProviders("local", "github").length, 1);
  store.dispose();
});

test("lsMarketplaceStore invokes all 7 controlled backend commands with exact camelCase contract", async () => {
  const seen = [];
  const store = createLsMarketplaceStore({
    invoke: async (cmd, args) => {
      seen.push({ cmd, args });
      if (cmd === "install_marketplace_customization") return { success: true, installDir: "github" };
      if (cmd === "start_plugin_auth_sign_in") {
        return { authUrl: "https://example.com/auth", accountId: "a1", mode: "paste" };
      }
      if (cmd === "submit_plugin_auth_secret") return { connected: true, accountId: "a1" };
      if (cmd === "list_plugin_auth_providers") return [];
      if (cmd === "list_customizations") return { plugins: [] };
      return null;
    },
    listen: async () => () => {},
  });

  await store.getMarketplaceCustomization("local", "mp/plugin/github", true);
  await store.installMarketplaceCustomization("local", "mp/plugin/github", "bundle-1");
  await store.listPluginAuthProviders("local", { pluginId: "github", syncRemoteSignIns: true });
  await store.startPluginAuthSignIn({
    host: "ssh-dev",
    pluginId: "github",
    provider: "github",
    accountId: "a1",
    addAccount: true,
    openBrowser: false,
  });
  await store.submitPluginAuthSecret({
    host: "ssh-dev",
    pluginId: "github",
    provider: "github",
    secret: "top-secret-code",
    accountId: "a1",
    addAccount: false,
  });
  await store.signOutPluginAuthProvider({
    host: "ssh-dev",
    pluginId: "github",
    provider: "github",
    accountId: "a1",
  });
  await store.setDefaultPluginAuthAccount({
    host: "ssh-dev",
    pluginId: "github",
    provider: "github",
    accountId: "a1",
  });

  assert.deepEqual(seen, [
    {
      cmd: "get_marketplace_customization",
      args: { host: "local", catalogId: "mp/plugin/github", includePreview: true },
    },
    {
      cmd: "install_marketplace_customization",
      args: { host: "local", catalogId: "mp/plugin/github", bundleId: "bundle-1" },
    },
    {
      cmd: "list_plugin_auth_providers",
      args: { host: "local", pluginId: "github", syncRemoteSignIns: true },
    },
    {
      cmd: "start_plugin_auth_sign_in",
      args: {
        host: "ssh-dev",
        pluginId: "github",
        provider: "github",
        accountId: "a1",
        addAccount: true,
        openBrowser: false,
      },
    },
    {
      cmd: "submit_plugin_auth_secret",
      args: {
        host: "ssh-dev",
        pluginId: "github",
        provider: "github",
        secret: "top-secret-code",
        accountId: "a1",
        addAccount: false,
      },
    },
    {
      cmd: "sign_out_plugin_auth_provider",
      args: { host: "ssh-dev", pluginId: "github", provider: "github", accountId: "a1" },
    },
    {
      cmd: "set_default_plugin_auth_account",
      args: { host: "ssh-dev", pluginId: "github", provider: "github", accountId: "a1" },
    },
  ]);

  store.dispose();
});
