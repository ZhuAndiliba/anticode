import assert from "node:assert/strict";
import test from "node:test";
import { composerDraftFromMessageEdit } from "./composerDraft.ts";
import {
  extractUserDirectives,
  lookupSlashCommandDescription,
  parseLeadingSlashCommand,
  shouldRenderComposerSlashChip,
} from "./slashCommand.ts";

test("parses leading slash commands with or without arguments", () => {
  assert.deepEqual(parseLeadingSlashCommand("/compact"), {
    token: "/compact",
    name: "compact",
    leadingWhitespace: "",
    hasTrailingWhitespace: false,
    rest: "",
    rawRest: "",
    tokenStart: 0,
    tokenEnd: 8,
  });

  const withArgs = parseLeadingSlashCommand("/grill-me 帮我梳理登录方案");
  assert.equal(withArgs?.token, "/grill-me");
  assert.equal(withArgs?.name, "grill-me");
  assert.equal(withArgs?.hasTrailingWhitespace, true);
  assert.equal(withArgs?.rest, "帮我梳理登录方案");

  const multiLine = parseLeadingSlashCommand("  /Code-Review\n检查 diff");
  assert.equal(multiLine?.token, "/Code-Review");
  assert.equal(multiLine?.name, "Code-Review");
  assert.equal(multiLine?.rest, "检查 diff");
});

test("rejects file paths, mid-sentence slashes, and invalid command names", () => {
  assert.equal(parseLeadingSlashCommand("/code/antigravity-desktop/src/main.tsx"), null);
  assert.equal(parseLeadingSlashCommand("/root/.gemini/antigravity"), null);
  assert.equal(parseLeadingSlashCommand("hello /compact"), null);
  assert.equal(parseLeadingSlashCommand("// comment"), null);
  assert.equal(parseLeadingSlashCommand("/"), null);
  assert.equal(parseLeadingSlashCommand("/123"), null);
});

test("composer chip promotion avoids interrupting partial typing", () => {
  const known = [
    { name: "/compact", description: "Compact conversation" },
    { name: "plan", description: "Plan carefully" },
  ];

  assert.equal(shouldRenderComposerSlashChip("/co", known), null);
  assert.equal(shouldRenderComposerSlashChip("/unknown", known), null);
  assert.equal(shouldRenderComposerSlashChip("/compact", known)?.token, "/compact");
  assert.equal(shouldRenderComposerSlashChip("/custom ", known)?.token, "/custom");
  assert.equal(shouldRenderComposerSlashChip("/plan 写方案", known)?.token, "/plan");
  assert.equal(shouldRenderComposerSlashChip(" /compact ", known), null);
});

test("looks up slash command descriptions case-insensitively", () => {
  const known = [
    { name: "/compact", description: "Compact the conversation now." },
    { name: "plan", description: "Plan carefully before executing a task." },
  ];
  assert.equal(lookupSlashCommandDescription("COMPACT", known), "Compact the conversation now.");
  assert.equal(lookupSlashCommandDescription("/plan", known), "Plan carefully before executing a task.");
  assert.equal(lookupSlashCommandDescription("/missing", known), undefined);
});

test("extractUserDirectives extracts /swarm and all built-in/custom slash commands with body", () => {
  const swarmPrompt = "/swarm 处理pr 和3个BUG 4个功能。一起做。自己安排如何协作。";
  const swarm = extractUserDirectives(swarmPrompt);
  assert.deepEqual(swarm.slashCommand, { token: "/swarm", name: "swarm" });
  assert.deepEqual(swarm.skills, []);
  assert.equal(swarm.cleanBody, "处理pr 和3个BUG 4个功能。一起做。自己安排如何协作。");
  assert.equal(swarm.plainCopy, swarmPrompt);

  for (const name of [
    "swarm",
    "compact",
    "plan",
    "grill-me",
    "goal",
    "browser",
    "schedule",
    "teamwork",
    "learn",
    "boost",
    "code-review",
    "my-plugin:workflow_1",
  ]) {
    const raw = `/${name} 执行任务`;
    const extracted = extractUserDirectives(raw);
    assert.deepEqual(extracted.slashCommand, { token: `/${name}`, name });
    assert.equal(extracted.cleanBody, "执行任务");
    assert.equal(extracted.plainCopy, raw);
  }
});

test("extractUserDirectives handles standalone slash commands and preserves copy/edit text", () => {
  for (const token of ["/compact", "/swarm", "/plan", "/learn"]) {
    const extracted = extractUserDirectives(token);
    assert.deepEqual(extracted.slashCommand, { token, name: token.slice(1) });
    assert.deepEqual(extracted.skills, []);
    assert.equal(extracted.cleanBody, "");
    assert.equal(extracted.plainCopy, token);

    const editDraft = composerDraftFromMessageEdit(extracted.plainCopy, [], () => "img-1");
    assert.equal(editDraft.rawText, token);
  }

  const withImage = extractUserDirectives("/swarm 检查这张图 [Image #1]");
  assert.deepEqual(withImage.slashCommand, { token: "/swarm", name: "swarm" });
  assert.equal(withImage.cleanBody, "检查这张图 [Image #1]");
  assert.equal(withImage.plainCopy, "/swarm 检查这张图 [Image #1]");
  const editWithImage = composerDraftFromMessageEdit(
    withImage.plainCopy,
    [{ index: 1, name: "shot.png", mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" }],
    () => "img-1",
  );
  assert.equal(editWithImage.rawText, "/swarm 检查这张图 [Image #1]");
  assert.equal(editWithImage.images.length, 1);
});

test("extractUserDirectives handles expanded SKILL blocks and slash+skill combinations cleanly", () => {
  // Aliased expanded fallback (/swarm -> native_swarm) collapses to a single /swarm chip
  const expandedSwarm = extractUserDirectives(
    '/swarm <SKILL>You are requested to use the "native_swarm" skill. The path to the skill file is: /builtin/native_swarm/SKILL.md</SKILL>\n处理pr',
  );
  assert.equal(expandedSwarm.slashCommand, null);
  assert.deepEqual(expandedSwarm.skills, [
    { name: "swarm", path: "/builtin/native_swarm/SKILL.md" },
  ]);
  assert.equal(expandedSwarm.cleanBody, "处理pr");
  assert.equal(expandedSwarm.plainCopy, "/swarm 处理pr");

  // Leading slash command + a different SKILL keeps BOTH chips and preserves order for copy/edit
  const slashPlusSkill = extractUserDirectives(
    '/plan <SKILL>You are requested to use the "plugin-first" skill. The path to the skill file is: /repo/.agents/skills/plugin-first/SKILL.md</SKILL>\n重构菜单',
  );
  assert.deepEqual(slashPlusSkill.slashCommand, { token: "/plan", name: "plan" });
  assert.deepEqual(slashPlusSkill.skills, [
    { name: "plugin-first", path: "/repo/.agents/skills/plugin-first/SKILL.md" },
  ]);
  assert.equal(slashPlusSkill.cleanBody, "重构菜单");
  assert.equal(slashPlusSkill.plainCopy, "/plan /plugin-first 重构菜单");

  // Duplicate same-name skill + leading /cmd avoids duplicating /swarm in chips and plainCopy
  const dupSkill = extractUserDirectives(
    '<SKILL>You are requested to use the "swarm" skill. The path to the skill file is: /skills/swarm/SKILL.md</SKILL>\n/swarm 一起做',
  );
  assert.equal(dupSkill.slashCommand, null);
  assert.deepEqual(dupSkill.skills, [{ name: "swarm", path: "/skills/swarm/SKILL.md" }]);
  assert.equal(dupSkill.cleanBody, "一起做");
  assert.equal(dupSkill.plainCopy, "/swarm 一起做");

  // POSIX paths and mid-sentence commands are untouched
  const pathMsg = extractUserDirectives("/code/antigravity-desktop/src/main.tsx 看一下");
  assert.equal(pathMsg.slashCommand, null);
  assert.equal(pathMsg.cleanBody, "/code/antigravity-desktop/src/main.tsx 看一下");
  assert.equal(pathMsg.plainCopy, "/code/antigravity-desktop/src/main.tsx 看一下");
});
