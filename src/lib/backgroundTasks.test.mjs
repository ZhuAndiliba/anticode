import assert from "node:assert/strict";
import test from "node:test";
import {
  compactTaskCommandPreview,
  extractSessionBackgroundTasks,
  formatRunningBackgroundTasksTooltip,
  isBackgroundTaskFailed,
  isBackgroundTaskRunning,
  summarizeSessionBackgroundTasks,
} from "./backgroundTasks.ts";

test("extractSessionBackgroundTasks sorts running tasks first (newest first) and deduplicates by taskId", () => {
  const messages = [
    {
      segments: [
        {
          kind: "task",
          taskId: "conv/task-1",
          title: "Early done task",
          command: "echo 1",
          status: "done",
          duration: "2s",
          exitCode: 0,
          logPath: "/tmp/task-1.log",
        },
        {
          kind: "task",
          taskId: "conv/task-2",
          title: "Stuck find command",
          command: "find ~ -maxdepth 3",
          status: "running",
          logPath: "/tmp/task-2.log",
        },
      ],
    },
    {
      segments: [
        {
          kind: "task",
          taskId: "conv/task-3",
          title: "Cargo test",
          command: "cargo test",
          status: "running",
          logPath: "/tmp/task-3.log",
        },
        {
          kind: "task",
          taskId: "conv/task-1",
          title: "Early done task",
          status: "done",
          output: "updated output",
        },
      ],
    },
  ];

  const tasks = extractSessionBackgroundTasks(messages);
  assert.equal(tasks.length, 3);
  assert.deepEqual(
    tasks.map((t) => [t.taskId, t.status]),
    [
      ["conv/task-3", "running"],
      ["conv/task-2", "running"],
      ["conv/task-1", "done"],
    ],
  );
  // Dedup preserves earlier logPath while taking latest output & messageIndex
  assert.equal(tasks[2].logPath, "/tmp/task-1.log");
  assert.equal(tasks[2].output, "updated output");
  assert.equal(tasks[2].messageIndex, 1);
});

test("summarizeSessionBackgroundTasks and tooltip formatting cover running and empty states", () => {
  const empty = summarizeSessionBackgroundTasks([]);
  assert.equal(empty.totalCount, 0);
  assert.equal(empty.runningCount, 0);
  assert.equal(empty.primaryRunningTask, null);
  assert.equal(formatRunningBackgroundTasksTooltip(empty.runningTasks), undefined);

  const summary = summarizeSessionBackgroundTasks([
    {
      segments: [
        {
          kind: "task",
          taskId: "t1",
          title: "find /Users/zhusiming -maxdepth 3",
          status: "running",
        },
        {
          kind: "task",
          taskId: "t2",
          title: "vite build",
          status: "failed",
          exitCode: 2,
        },
      ],
    },
  ]);

  assert.equal(summary.totalCount, 2);
  assert.equal(summary.runningCount, 1);
  assert.equal(summary.primaryRunningTask?.taskId, "t1");
  assert.equal(isBackgroundTaskRunning(summary.tasks[0].status), true);
  assert.equal(isBackgroundTaskFailed(summary.tasks[1]), true);

  const tip = formatRunningBackgroundTasksTooltip(summary.runningTasks);
  assert.ok(tip?.includes("后台任务运行中（1）"));
  assert.ok(tip?.includes("find /Users/zhusiming"));
  assert.equal(compactTaskCommandPreview("  line1\nline2  ", 10), "line1");
  assert.equal(compactTaskCommandPreview("abcdefghijkl", 6), "abcde…");
});
