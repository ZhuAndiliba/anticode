export type DiffLineChange = {
  originalStartLineNumber: number;
  originalEndLineNumber: number;
  modifiedStartLineNumber: number;
  modifiedEndLineNumber: number;
};

// The Git backend in git_ops.rs replaces a binary side with this exact string.
export const BINARY_DIFF_PLACEHOLDER = "[二进制文件，暂不支持文本差异预览]";

export function isBinaryDiff(original: string, modified: string): boolean {
  return (
    original === BINARY_DIFF_PLACEHOLDER || modified === BINARY_DIFF_PLACEHOLDER ||
    original.includes("\0") || modified.includes("\0")
  );
}

export function diffQuestion(path: string, original: string, modified: string, change: DiffLineChange): string | undefined {
  if (!path || isBinaryDiff(original, modified)) return;
  const oldLines = original.split(/\r?\n/);
  const newLines = modified.split(/\r?\n/);
  const oldStart = Math.max(1, change.originalStartLineNumber + (change.originalEndLineNumber ? 0 : 1));
  const newStart = Math.max(1, change.modifiedStartLineNumber + (change.modifiedEndLineNumber ? 0 : 1));
  const removed = change.originalEndLineNumber ? oldLines.slice(oldStart - 1, change.originalEndLineNumber) : [];
  const added = change.modifiedEndLineNumber ? newLines.slice(newStart - 1, change.modifiedEndLineNumber) : [];
  if (!removed.length && !added.length) return;
  const lead = Math.min(oldStart - 1, newStart - 1, 2);
  const after = Math.min(oldLines.length - oldStart - removed.length + 1, newLines.length - newStart - added.length + 1, 2);
  const oldBefore = oldLines.slice(oldStart - 1 - lead, oldStart - 1);
  const newBefore = newLines.slice(newStart - 1 - lead, newStart - 1);
  const oldAfter = oldLines.slice(oldStart - 1 + removed.length, oldStart - 1 + removed.length + after);
  const newAfter = newLines.slice(newStart - 1 + added.length, newStart - 1 + added.length + after);
  const before = oldBefore.filter((line, i) => line === newBefore[i]);
  const trailing = oldAfter.filter((line, i) => line === newAfter[i]);
  return [
    `${path}#L${newStart}`,
    `@@ -${oldStart},${removed.length} +${newStart},${added.length} @@`,
    ...before.map((line) => `  ${line}`),
    ...removed.map((line) => `- ${line}`),
    ...added.map((line) => `+ ${line}`),
    ...trailing.map((line) => `  ${line}`),
  ].join("\n");
}
