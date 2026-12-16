import assert from "node:assert/strict";
import test from "node:test";
import {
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
