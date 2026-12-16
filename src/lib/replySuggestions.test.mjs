import assert from "node:assert/strict";
import test from "node:test";
import { appendReplySuggestion, draftContainsSuggestion } from "./replySuggestions.ts";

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
