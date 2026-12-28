import assert from "node:assert/strict";
import test from "node:test";
import {
  appendReplySuggestion,
  buildNativeSuggestionCacheKey,
  draftContainsSuggestion,
  findReplySuggestionRemovalRanges,
  isStaleNativeSuggestionResponse,
  normalizeReplySuggestionSource,
  parseNativeSuggestedUserInput,
  recordNativeSuggestionSupport,
  removeReplySuggestion,
  resetNativeSuggestionHostState,
  resolveReplySuggestions,
  shouldFetchNativeSuggestion,
} from "./replySuggestions.ts";

test("appends multiple reply suggestions cleanly and deduplicates repeats", () => {
  const first = appendReplySuggestion("", "把切会话提速 3 项优化一起做了");
  assert.deepEqual(first, {
    nextDraft: "把切会话提速 3 项优化一起做了",
    added: true,
  });

  const dupFirst = appendReplySuggestion(first.nextDraft, "把切会话提速 3 项优化一起做了");
  assert.deepEqual(dupFirst, {
    nextDraft: "把切会话提速 3 项优化一起做了",
    added: false,
  });

  const second = appendReplySuggestion(first.nextDraft, "先只提交当前改动不打包");
  assert.deepEqual(second, {
    nextDraft: "把切会话提速 3 项优化一起做了\n先只提交当前改动不打包",
    added: true,
  });

  const dupSecond = appendReplySuggestion(second.nextDraft, "  先只提交当前改动不打包  ");
  assert.equal(dupSecond.added, false);
  assert.equal(dupSecond.nextDraft, second.nextDraft);
});

test("does not falsely deduplicate shorter suggestion inside a longer distinct phrase", () => {
  assert.equal(draftContainsSuggestion("提交并推送", "提交"), false);
  const appended = appendReplySuggestion("提交并推送", "提交");
  assert.equal(appended.added, true);
  assert.equal(appended.nextDraft, "提交并推送\n提交");
});

test("detects already-present suggestions separated by punctuation or existing prefix", () => {
  assert.equal(draftContainsSuggestion("请顺手处理：先只提交当前改动不打包", "先只提交当前改动不打包"), true);
  assert.equal(
    draftContainsSuggestion("把切会话提速 3 项优化一起做了，先只提交当前改动不打包", "先只提交当前改动不打包"),
    true,
  );
  const afterExisting = appendReplySuggestion("帮我顺便处理以下几件事：\n", "先只提交当前改动不打包");
  assert.equal(afterExisting.added, true);
  assert.equal(afterExisting.nextDraft, "帮我顺便处理以下几件事：\n先只提交当前改动不打包");
});

test("removeReplySuggestion removes single, multi-line, duplicate and CRLF lines cleanly", () => {
  const only = removeReplySuggestion("开始起草 Issue #8 第一期技术方案", "开始起草 Issue #8 第一期技术方案");
  assert.deepEqual(only, { nextDraft: "", removed: true });

  const two = "开始起草 Issue #8 第一期技术方案\n切新分支直接开工写 pluginpkg";
  assert.deepEqual(removeReplySuggestion(two, "开始起草 Issue #8 第一期技术方案"), {
    nextDraft: "切新分支直接开工写 pluginpkg",
    removed: true,
  });
  assert.deepEqual(removeReplySuggestion(two, "切新分支直接开工写 pluginpkg"), {
    nextDraft: "开始起草 Issue #8 第一期技术方案",
    removed: true,
  });

  const three = "第一行\n第二行\n第三行";
  assert.deepEqual(removeReplySuggestion(three, "第二行"), {
    nextDraft: "第一行\n第三行",
    removed: true,
  });

  // Consecutive duplicate lines at start/end must not leave trailing/leading newlines
  assert.deepEqual(removeReplySuggestion("A\nB\nB", "B"), { nextDraft: "A", removed: true });
  assert.deepEqual(removeReplySuggestion("B\nB\nA", "B"), { nextDraft: "A", removed: true });
  assert.deepEqual(removeReplySuggestion("\nB", "B"), { nextDraft: "", removed: true });
  assert.deepEqual(removeReplySuggestion("B\n", "B"), { nextDraft: "", removed: true });
  assert.deepEqual(removeReplySuggestion("A\r\nB\r\nC", "B"), { nextDraft: "A\r\nC", removed: true });

  // Screenshot-like draft with a leading blank line
  const withLeadingBlank = "\n切新分支直接开工写 pluginpkg\n开始起草 Issue #8 第一期技术方案";
  const afterRemoveFirst = removeReplySuggestion(withLeadingBlank, "开始起草 Issue #8 第一期技术方案");
  assert.deepEqual(afterRemoveFirst, {
    nextDraft: "\n切新分支直接开工写 pluginpkg",
    removed: true,
  });
  assert.equal(draftContainsSuggestion(afterRemoveFirst.nextDraft, "开始起草 Issue #8 第一期技术方案"), false);
  const afterRemoveSecond = removeReplySuggestion(afterRemoveFirst.nextDraft, "切新分支直接开工写 pluginpkg");
  assert.deepEqual(afterRemoveSecond, { nextDraft: "", removed: true });

  // Absent suggestion is a no-op
  assert.deepEqual(removeReplySuggestion("提交并推送", "提交"), {
    nextDraft: "提交并推送",
    removed: false,
  });
  assert.deepEqual(removeReplySuggestion("提交并推送\n提交", "提交"), {
    nextDraft: "提交并推送",
    removed: true,
  });
});

test("removeReplySuggestion cleans inline clauses, mixed occurrences and cross-line matches without orphans", () => {
  const cases = [
    ["请顺手处理：先只提交当前改动不打包", "先只提交当前改动不打包", "请顺手处理"],
    ["方案 A，方案 B，方案 C", "方案 B", "方案 A，方案 C"],
    ["方案 A，方案 B", "方案 A", "方案 B"],
    ["方案 A，方案 B", "方案 B", "方案 A"],
    ["方案 A， 方案 B， 方案 C", "方案 B", "方案 A， 方案 C"],
    ["方案 A 方案 B 方案 C", "方案 B", "方案 A 方案 C"],
    ["方案 A 方案 B", "方案 B", "方案 A"],
    ["方案 A 方案 B", "方案 A", "方案 B"],
    ["方案 A 方案 B。", "方案 B", "方案 A。"],
    ["方案 A。方案 B", "方案 B", "方案 A。"],
    ["方案 A 方案 B，", "方案 B", "方案 A"],
    ["方案 A，方案 A", "方案 A", ""],
    ["方案 A 方案 A 方案 A", "方案 A", ""],
    ["方案\n请顺手处理：方案", "方案", "请顺手处理"],
    ["方案\n前缀，方案\n方案", "方案", "前缀"],
    ["run\ntest", "run test", ""],
    ["前缀\nrun\ntest\n后缀", "run test", "前缀\n后缀"],
    ["  LS 2.43+  \n其他", "LS 2.43+", "其他"],
  ];
  for (const [draft, suggestion, expected] of cases) {
    const result = removeReplySuggestion(draft, suggestion);
    assert.equal(result.removed, true, `expected removal for ${JSON.stringify(draft)}`);
    assert.equal(result.nextDraft, expected, `draft=${JSON.stringify(draft)} suggestion=${JSON.stringify(suggestion)}`);
    assert.equal(draftContainsSuggestion(result.nextDraft, suggestion), false, `still contains suggestion in ${JSON.stringify(result.nextDraft)}`);
  }

  assert.deepEqual(findReplySuggestionRemovalRanges("", "A"), []);
  assert.deepEqual(findReplySuggestionRemovalRanges("A", "   "), []);
});

test("parseNativeSuggestedUserInput normalizes single, multi-line, empty and oversized inputs", () => {
  assert.deepEqual(parseNativeSuggestedUserInput(""), []);
  assert.deepEqual(parseNativeSuggestedUserInput("   \n\t  "), []);
  assert.deepEqual(parseNativeSuggestedUserInput(null), []);
  assert.deepEqual(parseNativeSuggestedUserInput(undefined), []);

  assert.deepEqual(
    parseNativeSuggestedUserInput("  运行单元测试并检查构建结果  "),
    ["运行单元测试并检查构建结果"],
  );

  // Multi-line bullets, deduplication, and maxItems cap
  assert.deepEqual(
    parseNativeSuggestedUserInput(
      "\n- 补齐单元测试\n- 运行   npm run build\n2. 补齐单元测试\n3. 提交当前改动\n4. 更新文档\n5. 多余项\n",
    ),
    ["补齐单元测试", "运行 npm run build", "提交当前改动", "更新文档"],
  );

  // Length guard drops oversized payloads
  const oversized = "a".repeat(241);
  assert.deepEqual(parseNativeSuggestedUserInput(oversized), []);
  assert.deepEqual(
    parseNativeSuggestedUserInput(`${oversized}\n保留的短建议`, { maxLength: 240 }),
    ["保留的短建议"],
  );
  assert.deepEqual(
    parseNativeSuggestedUserInput("一二三四五六", { maxLength: 5 }),
    [],
  );
});

test("resolveReplySuggestions enforces disabled > inline > native priority and clicks reuse appendReplySuggestion", () => {
  assert.deepEqual(
    resolveReplySuggestions({
      enabled: false,
      inlineSuggestions: ["内联建议"],
      nativeSuggestions: ["原生建议"],
    }),
    [],
  );

  // Inline suggestions must never be overridden or merged with native ones
  assert.deepEqual(
    resolveReplySuggestions({
      enabled: true,
      inlineSuggestions: ["内联建议 A", "内联建议 B"],
      nativeSuggestions: ["原生建议 X"],
    }),
    ["内联建议 A", "内联建议 B"],
  );

  // Falls back to native suggestions when inline is empty
  const resolved = resolveReplySuggestions({
    enabled: true,
    inlineSuggestions: [],
    nativeSuggestions: ["运行测试", "检查构建"],
  });
  assert.deepEqual(resolved, ["运行测试", "检查构建"]);

  // Clicking native suggestions reuses appendReplySuggestion with deduplication
  const afterFirst = appendReplySuggestion("", resolved[0]);
  assert.deepEqual(afterFirst, { nextDraft: "运行测试", added: true });
  const afterDup = appendReplySuggestion(afterFirst.nextDraft, resolved[0]);
  assert.deepEqual(afterDup, { nextDraft: "运行测试", added: false });
  const afterSecond = appendReplySuggestion(afterFirst.nextDraft, resolved[1]);
  assert.deepEqual(afterSecond, { nextDraft: "运行测试\n检查构建", added: true });
});

test("buildNativeSuggestionCacheKey produces stable keys with optional stepIndex", () => {
  assert.equal(buildNativeSuggestionCacheKey("local", "cas-1", 4), "local:cas-1:4");
  assert.equal(buildNativeSuggestionCacheKey("local", "cas-1", 4, null), "local:cas-1:4");
  assert.equal(buildNativeSuggestionCacheKey("local", "cas-1", 4, -1), "local:cas-1:4");
  assert.equal(buildNativeSuggestionCacheKey("local", "cas-1", 4, 12), "local:cas-1:4:s12");
  assert.equal(buildNativeSuggestionCacheKey("ssh-prod", "cas-2", 0, 0), "ssh-prod:cas-2:0:s0");
});

test("shouldFetchNativeSuggestion validates every precondition, cache, in-flight and unsupported host", () => {
  const base = {
    showReplySuggestions: true,
    inlineSuggestions: [],
    pending: false,
    resending: false,
    host: "local",
    cascadeId: "cas-123",
    lastMessageRole: "assistant",
    lastMessageText: "已完成改动，可以开始验证。",
    unsupportedHosts: new Set(),
    cacheKey: "local:cas-123:2:s5",
    hasCachedValue: false,
    inFlightKeys: new Set(),
  };

  assert.equal(shouldFetchNativeSuggestion(base), true);
  assert.equal(shouldFetchNativeSuggestion({ ...base, showReplySuggestions: false }), false);
  assert.equal(shouldFetchNativeSuggestion({ ...base, inlineSuggestions: ["已有按钮"] }), false);
  assert.equal(shouldFetchNativeSuggestion({ ...base, pending: true }), false);
  assert.equal(shouldFetchNativeSuggestion({ ...base, resending: true }), false);
  assert.equal(shouldFetchNativeSuggestion({ ...base, cascadeId: "" }), false);
  assert.equal(shouldFetchNativeSuggestion({ ...base, cascadeId: null }), false);
  assert.equal(shouldFetchNativeSuggestion({ ...base, lastMessageRole: "user" }), false);
  assert.equal(shouldFetchNativeSuggestion({ ...base, lastMessageText: "   " }), false);
  assert.equal(shouldFetchNativeSuggestion({ ...base, hasCachedValue: true }), false);
  assert.equal(
    shouldFetchNativeSuggestion({ ...base, inFlightKeys: new Set([base.cacheKey]) }),
    false,
  );

  // Per-host unsupported memory blocks repeated fetches on that host only, and resets on LS restart/upgrade
  const unsupportedAfter404 = recordNativeSuggestionSupport(base.unsupportedHosts, "local", false);
  assert.equal(
    shouldFetchNativeSuggestion({ ...base, unsupportedHosts: unsupportedAfter404 }),
    false,
  );
  assert.equal(
    shouldFetchNativeSuggestion({
      ...base,
      host: "ssh-dev",
      cacheKey: "ssh-dev:cas-123:2:s5",
      unsupportedHosts: unsupportedAfter404,
    }),
    true,
  );

  // Reset single host on restart/upgrade
  const afterSingleReset = resetNativeSuggestionHostState(
    recordNativeSuggestionSupport(unsupportedAfter404, "ssh-dev", false),
    "local",
  );
  assert.equal(afterSingleReset.has("local"), false);
  assert.equal(afterSingleReset.has("ssh-dev"), true);
  assert.equal(
    shouldFetchNativeSuggestion({ ...base, unsupportedHosts: afterSingleReset }),
    true,
  );

  // Reset all hosts
  const afterFullReset = resetNativeSuggestionHostState(afterSingleReset);
  assert.equal(afterFullReset.size, 0);

  // Explicit supported: true clears host from unsupported set
  const afterSupportedTrue = recordNativeSuggestionSupport(unsupportedAfter404, "local", true);
  assert.equal(afterSupportedTrue.has("local"), false);
});

test("isStaleNativeSuggestionResponse discards responses after switch, new message, step change, or pending/resending", () => {
  const req = {
    chatKey: "local:/repo:cas-1",
    messageCount: 4,
    pending: false,
    resending: false,
    cascadeId: "cas-1",
    lastStepIndex: 10,
  };

  assert.equal(isStaleNativeSuggestionResponse(req, { ...req }), false);
  assert.equal(
    isStaleNativeSuggestionResponse(req, { ...req, chatKey: "local:/repo:cas-2" }),
    true,
  );
  assert.equal(
    isStaleNativeSuggestionResponse(req, { ...req, messageCount: 5 }),
    true,
  );
  assert.equal(
    isStaleNativeSuggestionResponse(req, { ...req, pending: true }),
    true,
  );
  assert.equal(
    isStaleNativeSuggestionResponse(req, { ...req, resending: true }),
    true,
  );
  assert.equal(
    isStaleNativeSuggestionResponse(req, { ...req, cascadeId: "cas-forked" }),
    true,
  );
  assert.equal(
    isStaleNativeSuggestionResponse(req, { ...req, lastStepIndex: 11 }),
    true,
  );
});

test("normalizeReplySuggestionSource validates known modes and falls back to auto", () => {
  assert.equal(normalizeReplySuggestionSource("auto"), "auto");
  assert.equal(normalizeReplySuggestionSource("builtin"), "builtin");
  assert.equal(normalizeReplySuggestionSource("native"), "native");
  assert.equal(normalizeReplySuggestionSource("  BUILTIN  "), "builtin");
  assert.equal(normalizeReplySuggestionSource("Native"), "native");
  assert.equal(normalizeReplySuggestionSource(""), "auto");
  assert.equal(normalizeReplySuggestionSource("unknown"), "auto");
  assert.equal(normalizeReplySuggestionSource(undefined), "auto");
  assert.equal(normalizeReplySuggestionSource(null), "auto");
  assert.equal(normalizeReplySuggestionSource(42), "auto");
  assert.equal(normalizeReplySuggestionSource({}), "auto");
});

test("resolveReplySuggestions handles auto, builtin and native sources cleanly", () => {
  for (const source of ["auto", "builtin", "native"]) {
    assert.deepEqual(
      resolveReplySuggestions({
        enabled: false,
        source,
        inlineSuggestions: ["内联建议"],
        nativeSuggestions: ["原生建议"],
      }),
      [],
    );
  }

  // auto: inline priority with native fallback
  assert.deepEqual(
    resolveReplySuggestions({
      enabled: true,
      source: "auto",
      inlineSuggestions: ["内联 A"],
      nativeSuggestions: ["原生 X"],
    }),
    ["内联 A"],
  );
  assert.deepEqual(
    resolveReplySuggestions({
      enabled: true,
      source: "auto",
      inlineSuggestions: [],
      nativeSuggestions: ["原生 X"],
    }),
    ["原生 X"],
  );

  // builtin: strictly inline only, never falls back to native
  assert.deepEqual(
    resolveReplySuggestions({
      enabled: true,
      source: "builtin",
      inlineSuggestions: ["内联 A"],
      nativeSuggestions: ["原生 X"],
    }),
    ["内联 A"],
  );
  assert.deepEqual(
    resolveReplySuggestions({
      enabled: true,
      source: "builtin",
      inlineSuggestions: [],
      nativeSuggestions: ["原生 X"],
    }),
    [],
  );

  // native: strictly native only, ignores inline suggestions
  assert.deepEqual(
    resolveReplySuggestions({
      enabled: true,
      source: "native",
      inlineSuggestions: ["内联 A"],
      nativeSuggestions: ["原生 X", "原生 Y"],
    }),
    ["原生 X", "原生 Y"],
  );
  assert.deepEqual(
    resolveReplySuggestions({
      enabled: true,
      source: "native",
      inlineSuggestions: ["内联 A"],
      nativeSuggestions: [],
    }),
    [],
  );

  // invalid source falls back to auto
  assert.deepEqual(
    resolveReplySuggestions({
      enabled: true,
      source: "invalid",
      inlineSuggestions: ["内联 A"],
      nativeSuggestions: ["原生 X"],
    }),
    ["内联 A"],
  );
});

test("shouldFetchNativeSuggestion respects auto, builtin and native source modes", () => {
  const base = {
    showReplySuggestions: true,
    inlineSuggestions: [],
    pending: false,
    resending: false,
    host: "local",
    cascadeId: "cas-123",
    lastMessageRole: "assistant",
    lastMessageText: "已完成改动，可以开始验证。",
    unsupportedHosts: new Set(),
    cacheKey: "local:cas-123:2:s5",
    hasCachedValue: false,
    inFlightKeys: new Set(),
  };

  // builtin never fetches native suggestions from LS
  assert.equal(shouldFetchNativeSuggestion({ ...base, source: "builtin" }), false);
  assert.equal(
    shouldFetchNativeSuggestion({ ...base, source: "builtin", inlineSuggestions: ["已有按钮"] }),
    false,
  );

  // auto fetches only when inlineSuggestions is empty
  assert.equal(shouldFetchNativeSuggestion({ ...base, source: "auto" }), true);
  assert.equal(
    shouldFetchNativeSuggestion({ ...base, source: "auto", inlineSuggestions: ["已有按钮"] }),
    false,
  );

  // native fetches even when inlineSuggestions is non-empty, while still enforcing all guards
  assert.equal(shouldFetchNativeSuggestion({ ...base, source: "native" }), true);
  assert.equal(
    shouldFetchNativeSuggestion({ ...base, source: "native", inlineSuggestions: ["已有按钮"] }),
    true,
  );
  assert.equal(
    shouldFetchNativeSuggestion({
      ...base,
      source: "native",
      inlineSuggestions: ["已有按钮"],
      showReplySuggestions: false,
    }),
    false,
  );
  assert.equal(
    shouldFetchNativeSuggestion({
      ...base,
      source: "native",
      inlineSuggestions: ["已有按钮"],
      pending: true,
    }),
    false,
  );
  assert.equal(
    shouldFetchNativeSuggestion({
      ...base,
      source: "native",
      inlineSuggestions: ["已有按钮"],
      resending: true,
    }),
    false,
  );
  assert.equal(
    shouldFetchNativeSuggestion({
      ...base,
      source: "native",
      inlineSuggestions: ["已有按钮"],
      lastMessageRole: "user",
    }),
    false,
  );
  assert.equal(
    shouldFetchNativeSuggestion({
      ...base,
      source: "native",
      inlineSuggestions: ["已有按钮"],
      lastMessageText: "   ",
    }),
    false,
  );
  assert.equal(
    shouldFetchNativeSuggestion({
      ...base,
      source: "native",
      inlineSuggestions: ["已有按钮"],
      unsupportedHosts: new Set(["local"]),
    }),
    false,
  );
  assert.equal(
    shouldFetchNativeSuggestion({
      ...base,
      source: "native",
      inlineSuggestions: ["已有按钮"],
      hasCachedValue: true,
    }),
    false,
  );
  assert.equal(
    shouldFetchNativeSuggestion({
      ...base,
      source: "native",
      inlineSuggestions: ["已有按钮"],
      inFlightKeys: new Set([base.cacheKey]),
    }),
    false,
  );
});
