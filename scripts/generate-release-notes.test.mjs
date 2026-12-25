import assert from "node:assert/strict";
import test from "node:test";
import {
  buildReleaseNotes,
  classifyCommit,
  parseSemverTag,
  pickBaseTag,
} from "./generate-release-notes.mjs";

test("parseSemverTag parses stable and prerelease app tags and ignores non-app tags", () => {
  assert.deepEqual(parseSemverTag("v0.4.0"), {
    tag: "v0.4.0",
    major: 0,
    minor: 4,
    patch: 0,
    pre: [],
    isPrerelease: false,
  });
  assert.deepEqual(parseSemverTag("v0.4.1-dev.21"), {
    tag: "v0.4.1-dev.21",
    major: 0,
    minor: 4,
    patch: 1,
    pre: ["dev", 21],
    isPrerelease: true,
  });
  assert.equal(parseSemverTag("dev-latest"), null);
  assert.equal(parseSemverTag("plugin/optics-theme/v0.1.0"), null);
});

test("pickBaseTag chooses previous stable for stable channel and previous dev/stable for dev channel", () => {
  const tags = [
    "dev-latest",
    "plugins-archive",
    "plugin/optics-theme/v0.1.0",
    "v0.3.11",
    "v0.4.0",
    "v0.4.1-dev.19",
    "v0.4.1-dev.20",
    "v0.4.1-dev.21",
  ];

  assert.equal(
    pickBaseTag({ tags, currentTag: "v0.4.1-dev.21", channel: "dev" }),
    "v0.4.1-dev.20",
  );
  assert.equal(
    pickBaseTag({ tags, currentTag: "v0.4.1", channel: "stable" }),
    "v0.4.0",
  );
  assert.equal(
    pickBaseTag({ tags: ["v0.4.0", "v0.4.1-dev.19"], currentTag: "v0.4.1-dev.19", channel: "dev" }),
    "v0.4.0",
  );
});

test("classifyCommit groups conventional commits and skips merge commits", () => {
  assert.deepEqual(classifyCommit("feat(settings,workbench): 重构设置页"), {
    bucket: "features",
    description: "重构设置页",
  });
  assert.deepEqual(classifyCommit("fix(chat): 修复续跑正文折叠"), {
    bucket: "fixes",
    description: "修复续跑正文折叠",
  });
  assert.deepEqual(classifyCommit("perf: 降低渲染开销"), {
    bucket: "improvements",
    description: "降低渲染开销",
  });
  assert.deepEqual(classifyCommit("chore(ui): 收紧基线"), {
    bucket: "maintenance",
    description: "收紧基线",
  });
  assert.equal(classifyCommit("Merge branch 'main' into feature"), null);
});

test("buildReleaseNotes renders categorized Chinese changelog and respects customNotes override", () => {
  const auto = buildReleaseNotes({
    tag: "v0.4.1-dev.21",
    channel: "dev",
    targets: "all",
    baseTag: "v0.4.1-dev.20",
    repo: "ZhuAndiliba/anticode",
    commits: [
      { sha: "b95af6c", subject: "chore(github): 新增简体中文 Issue 表单与 PR 模板" },
      { sha: "ae71d96", subject: "feat(chat,settings): 接入智能体回复语言配置并透传至 LS plannerConfig" },
      { sha: "0426cf0", subject: "fix(chat): 补齐流式工具准备与思考状态并防止后台续跑吞掉已输出正文" },
      { sha: "1111111", subject: "Merge pull request #12 from dev/test" },
    ],
  });

  assert.match(auto, /### 新功能\n- 接入智能体回复语言配置并透传至 LS plannerConfig（`ae71d96`）/);
  assert.match(auto, /### 问题修复\n- 补齐流式工具准备与思考状态并防止后台续跑吞掉已输出正文（`0426cf0`）/);
  assert.match(auto, /### 工程与维护\n- 新增简体中文 Issue 表单与 PR 模板（`b95af6c`）/);
  assert.doesNotMatch(auto, /Merge pull request/);
  assert.match(auto, /\[v0\.4\.1-dev\.20\.\.\.v0\.4\.1-dev\.21\]/);
  assert.match(auto, /共 3 项变更/);

  const custom = buildReleaseNotes({
    tag: "v0.4.1",
    channel: "stable",
    customNotes: "### 重点更新\n- 手动编写说明",
  });
  assert.equal(custom, "### 重点更新\n- 手动编写说明");
});
