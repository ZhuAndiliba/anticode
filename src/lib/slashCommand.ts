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
