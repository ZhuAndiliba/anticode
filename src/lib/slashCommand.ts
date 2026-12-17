export type SlashCommandMeta = {
  name: string;
  description?: string;
};

export type LeadingSlashCommand = {
  token: string;
  name: string;
  leadingWhitespace: string;
  hasTrailingWhitespace: boolean;
  rest: string;
  rawRest: string;
  tokenStart: number;
  tokenEnd: number;
};

const LEADING_SLASH_RE = /^(\s*)(\/[a-zA-Z][a-zA-Z0-9_:-]{0,63})((?:\s+[\s\S]*)?)$/;

export function normalizeSlashCommandKey(raw: string): string {
  return raw.trim().replace(/^\/+/, "").toLowerCase();
}

export function parseLeadingSlashCommand(input: string): LeadingSlashCommand | null {
  if (!input) return null;
  const match = input.match(LEADING_SLASH_RE);
  if (!match) return null;
  const leadingWhitespace = match[1] ?? "";
  const token = match[2];
  const rawRest = match[3] ?? "";
  const name = token.slice(1);
  return {
    token,
    name,
    leadingWhitespace,
    hasTrailingWhitespace: rawRest.length > 0,
    rest: rawRest.trim(),
    rawRest,
    tokenStart: leadingWhitespace.length,
    tokenEnd: leadingWhitespace.length + token.length,
  };
}

export function shouldRenderComposerSlashChip(
  input: string,
  knownCommands?: readonly SlashCommandMeta[],
): LeadingSlashCommand | null {
  const parsed = parseLeadingSlashCommand(input);
  if (!parsed || parsed.leadingWhitespace.length > 0) return null;
  if (parsed.hasTrailingWhitespace) return parsed;
  if (!knownCommands || knownCommands.length === 0) return null;
  const key = parsed.name.toLowerCase();
  const isKnown = knownCommands.some((cmd) => normalizeSlashCommandKey(cmd.name) === key);
  return isKnown ? parsed : null;
}

export function lookupSlashCommandDescription(
  nameOrToken: string,
  knownCommands?: readonly SlashCommandMeta[],
): string | undefined {
  if (!knownCommands || knownCommands.length === 0) return undefined;
  const key = normalizeSlashCommandKey(nameOrToken);
  if (!key) return undefined;
  const found = knownCommands.find((cmd) => normalizeSlashCommandKey(cmd.name) === key);
  const desc = found?.description?.trim();
  return desc || undefined;
}

export type ExtractedSkillTag = {
  name: string;
  path?: string;
};

export type ExtractedSlashCommand = {
  token: string;
  name: string;
};

export type ExtractedUserDirectives = {
  slashCommand: ExtractedSlashCommand | null;
  skills: ExtractedSkillTag[];
  cleanBody: string;
  plainCopy: string;
};

function doesSlashMatchSkill(
  slashName: string,
  quotedName?: string,
  folderFallback?: string,
): boolean {
  const lowerSlash = slashName.toLowerCase();
  const normSlash = lowerSlash.replace(/[-_]/g, "");
  const candidates = [quotedName, folderFallback]
    .filter((c): c is string => Boolean(c && c.trim()))
    .map((c) => c.trim().toLowerCase());
  if (candidates.length === 0) return true;
  return candidates.some((cand) => {
    if (cand.replace(/[-_]/g, "") === normSlash) return true;
    return cand.endsWith(`_${lowerSlash}`) || cand.endsWith(`-${lowerSlash}`);
  });
}

export function extractSkillTags(raw: string): {
  skills: ExtractedSkillTag[];
  cleanBody: string;
  plainCopy: string;
} {
  if (!raw || !/<SKILL>/i.test(raw)) {
    return { skills: [], cleanBody: raw, plainCopy: raw };
  }
  const skills: ExtractedSkillTag[] = [];
  const seen = new Set<string>();
  const cleanBody = raw
    .replace(
      /(^|\s)(\/[a-zA-Z][a-zA-Z0-9_:-]{0,63})?\s*<SKILL>([\s\S]*?)<\/SKILL>/gi,
      (_match, leadingWs: string, slashPrefix: string | undefined, inner: string) => {
        const quotedName = inner.match(/use the\s+"([^"]+)"\s+skill/i)?.[1]?.trim();
        const pathMatch = inner.match(/path to the skill file is:\s*([^\s<]+)/i)?.[1]?.trim();
        const folderFallback = pathMatch
          ? pathMatch.replace(/[\\/]SKILL\.md$/i, "").split(/[\\/]/).filter(Boolean).pop()
          : undefined;
        const slashName = slashPrefix ? slashPrefix.slice(1) : undefined;
        const prefixMatchesSkill = Boolean(
          slashName && doesSlashMatchSkill(slashName, quotedName, folderFallback),
        );
        const name = (
          (prefixMatchesSkill ? slashName : undefined) ||
          quotedName ||
          folderFallback ||
          "skill"
        ).trim();
        if (!seen.has(name.toLowerCase())) {
          seen.add(name.toLowerCase());
          skills.push({ name, path: pathMatch });
        }
        if (slashPrefix && !prefixMatchesSkill) {
          return `${leadingWs}${slashPrefix}\n`;
        }
        return "\n";
      },
    )
    .replace(/^\s*\n+/, "")
    .trim();

  const prefixText = skills.map((s) => `/${s.name}`).join(" ");
  const plainCopy = [prefixText, cleanBody].filter(Boolean).join(" ").trim();
  return { skills, cleanBody, plainCopy };
}

export function extractUserDirectives(raw: string): ExtractedUserDirectives {
  const { skills, cleanBody: afterSkills, plainCopy: skillPlainCopy } = extractSkillTags(raw);
  const leading = parseLeadingSlashCommand(afterSkills);
  if (!leading) {
    return { slashCommand: null, skills, cleanBody: afterSkills, plainCopy: skillPlainCopy };
  }
  const duplicatedBySkill = skills.some(
    (s) => s.name.toLowerCase() === leading.name.toLowerCase(),
  );
  const slashCommand = duplicatedBySkill ? null : { token: leading.token, name: leading.name };
  const plainCopy =
    skills.length === 0
      ? raw
      : [
          slashCommand?.token,
          ...skills.map((s) => `/${s.name}`),
          leading.rest,
        ]
          .filter(Boolean)
          .join(" ")
          .trim();
  return {
    slashCommand,
    skills,
    cleanBody: leading.rest,
    plainCopy,
  };
}
