#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const STABLE_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;
const PRERELEASE_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)$/;
const MERGE_SUBJECT_RE = /^Merge\s+(?:branch|pull request|remote-tracking branch|tag)\b/i;
const CONVENTIONAL_RE = /^([a-zA-Z]+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/;
const PLACEHOLDER_BODY_RE =
  /^AntiCode\s*(?:测试版（dev）)?桌面安装包(?:（目标平台：[^）]+）)?，支持应用内(?:测试通道)?自动更新。?$/;
const INTERNAL_RELEASE_CHORE_RE = /^(?:升级版本至\s*v?\d|准备\s*AntiCode\s*v?\d.*草稿发布)/i;

/**
 * 判断 Release 正文是否仅为旧版自动占位一句话（或空白），没有实际更新详情
 */
export function isPlaceholderReleaseBody(rawBody) {
  const body = String(rawBody || "").trim();
  if (!body) return true;
  if (PLACEHOLDER_BODY_RE.test(body)) return true;
  return false;
}

/**
 * 解析应用版本标签（仅匹配 vX.Y.Z 与 vX.Y.Z-pre.N，自动排除 dev-latest / plugin/* 等非应用标签）
 */
export function parseSemverTag(rawTag) {
  const tag = String(rawTag || "").trim();
  const stable = STABLE_TAG_RE.exec(tag);
  if (stable) {
    return {
      tag,
      major: Number(stable[1]),
      minor: Number(stable[2]),
      patch: Number(stable[3]),
      pre: [],
      isPrerelease: false,
    };
  }
  const pre = PRERELEASE_TAG_RE.exec(tag);
  if (pre) {
    return {
      tag,
      major: Number(pre[1]),
      minor: Number(pre[2]),
      patch: Number(pre[3]),
      pre: pre[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part)),
      isPrerelease: true,
    };
  }
  return null;
}

export function compareParsedSemverDesc(a, b) {
  if (a.major !== b.major) return b.major - a.major;
  if (a.minor !== b.minor) return b.minor - a.minor;
  if (a.patch !== b.patch) return b.patch - a.patch;
  if (a.isPrerelease !== b.isPrerelease) return a.isPrerelease ? 1 : -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i++) {
    const left = a.pre[i];
    const right = b.pre[i];
    if (left === undefined) return 1;
    if (right === undefined) return -1;
    if (left === right) continue;
    if (typeof left === "number" && typeof right === "number") return right - left;
    if (typeof left === "number") return 1;
    if (typeof right === "number") return -1;
    return String(right).localeCompare(String(left));
  }
  return b.tag.localeCompare(a.tag);
}

/**
 * 选择基准标签：
 * - 若传入 documentedTags（真正写过更新详情的历史版本集合），自动跳过只有占位文案的旧版本，
 *   回溯到最近一个写过更新详情的版本，确保历史漏写的版本内容被完整补齐；
 * - stable 通道优先选最近的正式版标签（汇总跨 dev 的完整正式版变更）
 * - dev 通道选最近的任意应用版本标签（只列相对上一版的增量更新）
 */
export function pickBaseTag({ tags, currentTag, channel, documentedTags = null }) {
  const current = String(currentTag || "").trim();
  const currentParsed = parseSemverTag(current);
  const parsed = (tags || [])
    .map(parseSemverTag)
    .filter(Boolean)
    .filter((item) => item.tag !== current)
    .filter((item) => !currentParsed || compareParsedSemverDesc(currentParsed, item) < 0)
    .sort(compareParsedSemverDesc);

  if (parsed.length === 0) return null;

  const docSet =
    Array.isArray(documentedTags) && documentedTags.length > 0
      ? new Set(documentedTags.map((s) => String(s || "").trim()).filter(Boolean))
      : null;

  if (channel === "stable") {
    if (docSet) {
      const latestDocumentedStable = parsed.find((item) => !item.isPrerelease && docSet.has(item.tag));
      if (latestDocumentedStable) return latestDocumentedStable.tag;
    }
    const latestStable = parsed.find((item) => !item.isPrerelease);
    return (latestStable ?? parsed[0]).tag;
  }

  if (docSet) {
    const latestDocumented = parsed.find((item) => docSet.has(item.tag));
    if (latestDocumented) return latestDocumented.tag;
  }
  return parsed[0].tag;
}

export function classifyCommit(subject) {
  const clean = String(subject || "").trim();
  if (!clean || MERGE_SUBJECT_RE.test(clean)) return null;

  const match = CONVENTIONAL_RE.exec(clean);
  if (!match) {
    return { bucket: "other", description: clean };
  }

  const type = match[1].toLowerCase();
  const scope = (match[2] || "").trim().toLowerCase();
  const description = match[4].trim();
  if (!description) return null;
  if (type === "chore" && scope === "release" && INTERNAL_RELEASE_CHORE_RE.test(description)) {
    return null;
  }

  if (type === "feat") return { bucket: "features", description };
  if (type === "fix") return { bucket: "fixes", description };
  if (type === "perf" || type === "refactor") return { bucket: "improvements", description };
  if (["docs", "chore", "ci", "build", "style", "test"].includes(type)) {
    return { bucket: "maintenance", description };
  }
  return { bucket: "other", description };
}

const BUCKET_ORDER = [
  { key: "features", title: "新功能" },
  { key: "fixes", title: "问题修复" },
  { key: "improvements", title: "性能与优化" },
  { key: "maintenance", title: "工程与维护" },
  { key: "other", title: "其他变更" },
];

export function buildReleaseNotes({
  tag,
  channel = "dev",
  targets = "all",
  baseTag = null,
  commits = [],
  customNotes = "",
  repo = "",
}) {
  const manual = String(customNotes || "").trim();
  if (manual) return manual;

  const intro =
    channel === "dev"
      ? `AntiCode 测试版（dev）桌面安装包（目标平台：${targets || "all"}），支持应用内测试通道自动更新。`
      : "AntiCode 桌面安装包，支持应用内自动更新。";

  const buckets = {
    features: [],
    fixes: [],
    improvements: [],
    maintenance: [],
    other: [],
  };

  let includedCount = 0;
  for (const item of commits) {
    const classified = classifyCommit(item?.subject);
    if (!classified) continue;
    const sha = String(item?.sha || "").trim();
    const suffix = sha ? `（\`${sha}\`）` : "";
    buckets[classified.bucket].push(`- ${classified.description}${suffix}`);
    includedCount += 1;
  }

  const sections = [intro];
  for (const { key, title } of BUCKET_ORDER) {
    if (buckets[key].length > 0) {
      sections.push(`### ${title}\n${buckets[key].join("\n")}`);
    }
  }

  if (includedCount === 0) {
    sections.push("本次发布为构建同步或无新增功能提交。");
  }

  if (baseTag && tag) {
    const rangeText = repo
      ? `[${baseTag}...${tag}](https://github.com/${repo}/compare/${baseTag}...${tag})`
      : `\`${baseTag}...${tag}\``;
    sections.push(`变更范围：${rangeText}（共 ${includedCount} 项变更）`);
  } else if (includedCount > 0) {
    sections.push(`本次共包含 ${includedCount} 项变更。`);
  }

  return sections.join("\n\n");
}

function runGit(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

export function generateNotesFromGit({
  tag,
  channel = "dev",
  targets = "all",
  head = "HEAD",
  customNotes = "",
  repo = "",
  documentedTags = null,
}) {
  const manual = String(customNotes || "").trim();
  if (manual) return manual;

  let mergedTags = [];
  try {
    const out = runGit(["tag", "--merged", head]);
    mergedTags = out ? out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  } catch {
    mergedTags = [];
  }

  const baseTag = pickBaseTag({ tags: mergedTags, currentTag: tag, channel, documentedTags });
  const revRange = baseTag ? `${baseTag}..${head}` : head;

  let commits = [];
  try {
    const args = ["log", "--no-merges", "--format=%h%x1f%s"];
    if (!baseTag) args.push("-n", "30");
    args.push(revRange);
    const out = runGit(args);
    if (out) {
      commits = out
        .split(/\r?\n/)
        .map((line) => {
          const [sha, ...rest] = line.split("\x1f");
          return { sha: (sha || "").trim(), subject: rest.join("\x1f").trim() };
        })
        .filter((item) => item.subject);
    }
  } catch {
    commits = [];
  }

  return buildReleaseNotes({
    tag,
    channel,
    targets,
    baseTag,
    commits,
    customNotes,
    repo,
  });
}

function parseCliArgs(argv) {
  const opts = {
    tag: "",
    channel: "dev",
    targets: "all",
    head: "HEAD",
    customNotes: "",
    repo: "",
    documentedTags: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--tag" && next !== undefined) {
      opts.tag = next;
      i += 1;
    } else if (arg === "--channel" && next !== undefined) {
      opts.channel = next;
      i += 1;
    } else if (arg === "--targets" && next !== undefined) {
      opts.targets = next;
      i += 1;
    } else if (arg === "--head" && next !== undefined) {
      opts.head = next;
      i += 1;
    } else if (arg === "--custom-notes" && next !== undefined) {
      opts.customNotes = next;
      i += 1;
    } else if (arg === "--repo" && next !== undefined) {
      opts.repo = next;
      i += 1;
    } else if (arg === "--documented-tags" && next !== undefined) {
      const list = next
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      opts.documentedTags = list.length > 0 ? list : null;
      i += 1;
    }
  }
  return opts;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const opts = parseCliArgs(process.argv.slice(2));
  process.stdout.write(`${generateNotesFromGit(opts)}\n`);
}
