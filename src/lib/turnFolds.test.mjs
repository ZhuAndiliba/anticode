import assert from "node:assert/strict";
import test from "node:test";
import { childReadingFolds } from "./readingPosition.ts";
import {
  TURN_WORK_FOLD_KEY,
  buildTurnFolds,
  classifyToolLabel,
  defaultTurnFoldOpen,
  extractEditedFilesFromSegment,
  formatTurnDuration,
  hasConcreteLiveActivity,
  isErrorSegment,
  isQuietLiveActivityKind,
  isThinkingSegment,
  normalizeEditedFilePath,
  parseDurationTextMs,
  pickActiveStep,
  readTurnFoldOpen,
  resolveFoldState,
  setFoldOverride,
  toggleTurnFoldOpen,
  turnBatchFoldKey,
  turnWorkFoldKey,
  writeTurnFoldOpen,
} from "./turnFolds.ts";

function makeMemoryFolds(forceAllTrue = false) {
  const map = new Map();
  return {
    map,
    folds: {
      read: (key) => (forceAllTrue ? true : map.get(key) === true),
      write: (key, open) => {
        map.set(key, open);
      },
    },
  };
}

test("empty turn produces zero metrics and does not enable process folding", () => {
  const result = buildTurnFolds({ segments: [], streaming: false });
  assert.deepEqual(result.blocks, []);
  assert.deepEqual(result.processBlocks, []);
  assert.deepEqual(result.finalAnswerBlocks, []);
  assert.deepEqual(result.standoutBlocks, []);
  assert.deepEqual(result.batches, []);
  assert.equal(result.canFoldProcess, false);
  assert.equal(result.defaultProcessCollapsed, false);
  assert.equal(result.isRunning, false);
  assert.equal(result.stepCount, 0);
  assert.equal(result.toolCount, 0);
  assert.equal(result.thinkingCount, 0);
  assert.deepEqual(result.editedFiles, []);
  assert.equal(result.durationMs, 0);
  assert.equal(result.hasDuration, false);
  assert.equal(result.hasError, false);
  assert.equal(result.activeStep, null);
  assert.equal(result.workFoldKey, TURN_WORK_FOLD_KEY);
});

test("plain text answer without intermediate steps stays unfolded", () => {
  const result = buildTurnFolds({
    segments: [{ kind: "text", text: "你好，这是纯文本回答。" }],
    streaming: false,
  });
  assert.equal(result.canFoldProcess, false);
  assert.equal(result.defaultProcessCollapsed, false);
  assert.equal(result.processBlocks.length, 0);
  assert.equal(result.finalAnswerBlocks.length, 1);
  assert.equal(result.finalAnswerBlocks[0].text, "你好，这是纯文本回答。");
  assert.equal(result.finalAnswerBlocks[0].isFinalAnswer, true);
  assert.equal(result.stepCount, 0);
});

test("pure thinking turn marks batch as isPureThinking and preserves final answer", () => {
  const result = buildTurnFolds({
    segments: [
      { kind: "thinking", text: "先分析用户需求与约束", durationMs: 1800 },
      { kind: "event", label: "思考：校验边界条件", detail: "Duration: 700ms" },
      { kind: "text", text: "分析完成，建议如下。" },
    ],
    streaming: false,
  });

  assert.equal(result.canFoldProcess, true);
  assert.equal(result.defaultProcessCollapsed, true);
  assert.equal(result.batches.length, 1);
  assert.equal(result.batches[0].isPureThinking, true);
  assert.equal(result.batches[0].thinkingCount, 2);
  assert.equal(result.batches[0].toolCount, 0);
  assert.equal(result.batches[0].stepCount, 2);
  assert.equal(result.thinkingCount, 2);
  assert.equal(result.toolCount, 0);
  assert.equal(result.durationMs, 2500);
  assert.equal(result.hasDuration, true);
  assert.equal(result.finalAnswerBlocks.length, 1);
  assert.equal(result.finalAnswerBlocks[0].text, "分析完成，建议如下。");
});

test("single tool step merges cleanly before final text answer", () => {
  const result = buildTurnFolds({
    segments: [
      { kind: "tools", summary: "读取文件：src/main.tsx", items: ["读取文件：src/main.tsx"] },
      { kind: "text", text: "已读取入口文件。" },
    ],
    streaming: false,
    startedAtMs: 10_000,
    endedAtMs: 14_200,
  });

  assert.equal(result.batches.length, 1);
  assert.equal(result.batches[0].key, "turn:batch:0");
  assert.equal(result.batches[0].stepCount, 1);
  assert.equal(result.batches[0].toolCount, 1);
  assert.equal(result.batches[0].isPureThinking, false);
  assert.deepEqual(result.actionCounts, { read: 1 });
  assert.equal(result.durationMs, 4200);
  assert.equal(result.hasDuration, true);
  assert.equal(result.canFoldProcess, true);
  assert.equal(result.finalAnswerBlocks.length, 1);
});

test("multi-segment consecutive tools, empty texts, events, and tasks coalesce into one batch while commentary splits batches", () => {
  const result = buildTurnFolds({
    segments: [
      { kind: "tools", summary: "已完成 2 个步骤", items: ["读取文件：src/a.ts", "搜索代码：foo"] },
      { kind: "text", text: "   \n  " },
      { kind: "event", label: "来自 worker 的消息", detail: "检查通过" },
      { kind: "task", taskId: "t1", title: "运行测试", status: "done", duration: "2.5s", exitCode: 0 },
      { kind: "text", text: "阶段说明：接下来开始修改文件。" },
      { kind: "tools", summary: "编辑文件：src/a.ts", items: ["编辑文件：src/a.ts", "运行命令：npm run build"] },
      { kind: "text", text: "第一段终稿" },
      { kind: "text", text: "第二段终稿" },
    ],
    streaming: false,
  });

  // Batch 0 covers segments 0..4 (empty text skipped), then commentary text at 4, then batch 1 at 5..6
  assert.equal(result.batches.length, 2);
  assert.equal(result.batches[0].startIndex, 0);
  assert.equal(result.batches[0].endIndex, 4);
  assert.equal(result.batches[0].stepCount, 4);
  assert.equal(result.batches[0].toolCount, 3);
  assert.equal(result.batches[0].eventCount, 1);
  assert.equal(result.batches[0].taskCount, 1);
  assert.equal(result.batches[0].durationMs, 2500);

  assert.equal(result.batches[1].startIndex, 5);
  assert.equal(result.batches[1].endIndex, 6);
  assert.equal(result.batches[1].stepCount, 2);
  assert.equal(result.batches[1].toolCount, 2);
  assert.deepEqual(result.batches[1].editedFiles, ["src/a.ts"]);

  // Commentary stays in processBlocks (isFinalAnswer=false); trailing texts stay in finalAnswerBlocks
  assert.equal(result.processBlocks.length, 3);
  assert.equal(result.processBlocks[1].kind, "text");
  assert.equal(result.processBlocks[1].isFinalAnswer, false);

  assert.equal(result.finalAnswerBlocks.length, 2);
  assert.equal(result.finalAnswerBlocks[0].text, "第一段终稿");
  assert.equal(result.finalAnswerBlocks[1].text, "第二段终稿");

  assert.equal(result.stepCount, 6);
  assert.equal(result.toolCount, 5);
  assert.deepEqual(result.editedFiles, ["src/a.ts"]);
});

test("edited files deduplicate and normalize across absolute, relative, Windows, URI, and line-range forms", () => {
  assert.equal(
    normalizeEditedFilePath("file:///Users/dev/repo/src/lib/turnFolds.ts#L10-L20", "/Users/dev/repo"),
    "src/lib/turnFolds.ts",
  );
  assert.equal(
    normalizeEditedFilePath("./src\\lib\\../lib/turnFolds.ts:42:8", "/Users/dev/repo"),
    "src/lib/turnFolds.ts",
  );
  assert.equal(
    normalizeEditedFilePath("C:\\Work\\App\\src\\main.tsx:12", "c:/work/app"),
    "src/main.tsx",
  );

  const result = buildTurnFolds({
    workspaceRoot: "/Users/dev/repo",
    segments: [
      {
        kind: "tools",
        summary: "已完成 5 个步骤",
        items: [
          "编辑文件：/Users/dev/repo/src/lib/turnFolds.ts",
          "写入文件：./src/lib/turnFolds.ts:18",
          "Edit: file:///Users/dev/repo/src/lib/turnFolds.ts#L1-L5",
          "修改文件：src\\components\\AssistantTimeline.tsx",
          "查看文件：src/types.ts",
        ],
      },
    ],
    liveActivities: [
      {
        stepId: "s1",
        kind: "edit",
        label: "编辑文件",
        filePath: "/Users/dev/repo/src/components/AssistantTimeline.tsx",
        status: "done",
      },
      {
        stepId: "s2",
        kind: "write",
        label: "写入文件",
        filePath: "/Users/dev/repo/src/lib/turnFolds.test.mjs",
        status: "done",
      },
    ],
    streaming: false,
  });

  assert.deepEqual(result.editedFiles, [
    "src/lib/turnFolds.ts",
    "src/components/AssistantTimeline.tsx",
    "src/lib/turnFolds.test.mjs",
  ]);
  assert.deepEqual(
    extractEditedFilesFromSegment(
      { kind: "tools", summary: "编辑", items: ["Wrote src/foo.ts", "Edited ./src/foo.ts"] },
      "/repo",
    ),
    ["src/foo.ts"],
  );
});

test("error steps preserve hasError/errorCount markers and optionally stand out of folds", () => {
  const segments = [
    { kind: "tools", summary: "运行命令：npm test", items: ["运行命令：npm test"] },
    { kind: "task", taskId: "build-1", title: "构建失败", status: "failed", exitCode: 2, duration: "3.2s" },
    { kind: "event", label: "命令执行失败", detail: "Command exited with code 2" },
    { kind: "text", text: "构建遇到类型错误，正在排查。" },
  ];

  const folded = buildTurnFolds({ segments, streaming: false });
  assert.equal(folded.hasError, true);
  assert.equal(folded.errorCount, 2);
  assert.equal(folded.batches.length, 1);
  assert.equal(folded.batches[0].hasError, true);
  assert.equal(folded.batches[0].errorCount, 2);
  assert.equal(folded.standoutBlocks.length, 0);

  const standout = buildTurnFolds({ segments, streaming: false, standoutErrors: true });
  assert.equal(standout.hasError, true);
  assert.equal(standout.errorCount, 2);
  assert.equal(standout.standoutBlocks.length, 2);
  assert.equal(standout.standoutBlocks[0].reason, "error-task");
  assert.equal(standout.standoutBlocks[1].reason, "error-event");
  assert.equal(standout.finalAnswerBlocks.length, 1);

  assert.equal(isErrorSegment({ kind: "task", taskId: "x", title: "ok", status: "done", exitCode: 1 }), true);
  assert.equal(isErrorSegment({ kind: "task", taskId: "x", title: "ok", status: "done", exitCode: 0 }), false);
  assert.equal(isThinkingSegment({ kind: "event", label: "思考过程" }), true);
  assert.equal(isThinkingSegment({ kind: "event", label: "后台任务已完成" }), false);
});

test("custom standout predicate keeps prominent blocks outside process folds", () => {
  const result = buildTurnFolds({
    segments: [
      { kind: "tools", summary: "读取文件", items: ["读取文件：README.md"] },
      { kind: "event", label: "审批计划卡", detail: "等待用户确认" },
      { kind: "tools", summary: "编辑文件", items: ["编辑文件：README.md"] },
      { kind: "text", text: "已更新文档。" },
    ],
    streaming: false,
    isStandoutSegment: (seg) => seg.kind === "event" && seg.label.includes("审批"),
  });

  assert.equal(result.standoutBlocks.length, 1);
  assert.equal(result.standoutBlocks[0].reason, "custom");
  assert.equal(result.standoutBlocks[0].index, 1);
  assert.equal(result.batches.length, 2);
  assert.equal(result.finalAnswerBlocks.length, 1);
});

test("running turn picks the highest-priority active step for LiveActivityRow", () => {
  // 1. Concrete running live tool beats earlier running thinking & focus
  const activeTool = pickActiveStep({
    streaming: true,
    workspaceRoot: "/repo",
    liveActivities: [
      { stepId: "f1", kind: "focus", label: "分析代码结构", status: "running" },
      { stepId: "t1", kind: "thinking", label: "梳理依赖", status: "running" },
      {
        stepId: "c1",
        kind: "edit",
        label: "编辑文件",
        detail: "turnFolds.ts",
        filePath: "/repo/src/lib/turnFolds.ts",
        status: "in_progress",
      },
      { stepId: "m1", kind: "commentary", label: "跳过 commentary", status: "running" },
    ],
  });
  assert.ok(activeTool);
  assert.equal(activeTool.source, "live");
  assert.equal(activeTool.id, "c1");
  assert.equal(activeTool.kind, "edit");
  assert.equal(activeTool.filePath, "src/lib/turnFolds.ts");
  assert.equal(activeTool.isThinking, false);

  // 2. Running background task wins when no concrete live tool is active
  const runningTask = pickActiveStep({
    streaming: true,
    segments: [
      { kind: "task", taskId: "bg-9", title: "执行单测", command: "npm test", status: "running" },
    ],
    liveActivities: [{ stepId: "t1", kind: "thinking", label: "等待结果", status: "running" }],
  });
  assert.ok(runningTask);
  assert.equal(runningTask.source, "task");
  assert.equal(runningTask.id, "task:bg-9");
  assert.equal(runningTask.label, "执行单测");
  assert.equal(runningTask.detail, "npm test");

  // 3. Streaming with no activities falls back to waiting slot
  const waiting = pickActiveStep({ streaming: true, liveActivities: [], segments: [] });
  assert.ok(waiting);
  assert.equal(waiting.source, "waiting");
  assert.equal(waiting.isThinking, true);

  // 3b. Actively streaming trailing prose with no running tool/task/thinking hides focus/waiting slot
  const streamingProseOnly = pickActiveStep({
    streaming: true,
    textActivelyStreaming: true,
    liveActivities: [
      { stepId: "f1", kind: "focus", label: "Auditing timeline", status: "done" },
      { stepId: "t1", kind: "thinking", label: "已思考", status: "done" },
    ],
    segments: [
      { kind: "tools", summary: "读取文件", items: ["读取文件：src/main.tsx"], running: false },
      { kind: "text", text: "正在流式输出正文回答……" },
    ],
  });
  assert.equal(streamingProseOnly, null);

  // 3b-2. Active running thinking after an intermediate commentary text must still show!
  const streamingTextThenThinking = pickActiveStep({
    streaming: true,
    textActivelyStreaming: true,
    liveActivities: [
      { stepId: "t2", kind: "thinking", label: "思考中", detail: "分析折叠边界条件", status: "running" },
    ],
    segments: [
      { kind: "tools", summary: "已完成 3 个步骤", items: ["读取文件：a.ts", "读取文件：b.ts", "读取文件：c.ts"] },
      { kind: "text", text: "接下来继续排查折叠逻辑。" },
    ],
  });
  assert.ok(streamingTextThenThinking);
  assert.equal(streamingTextThenThinking.id, "t2");
  assert.equal(streamingTextThenThinking.kind, "thinking");
  assert.equal(streamingTextThenThinking.label, "思考中");
  assert.equal(streamingTextThenThinking.detail, "分析折叠边界条件");

  // 3b-3. Stalled trailing text (textActivelyStreaming === false) surfaces latest focus or waiting slot
  // instead of leaving only a blinking cursor, and ignores already-done historical tool items.
  const stalledTextWithFocus = pickActiveStep({
    streaming: true,
    textActivelyStreaming: false,
    liveActivities: [
      { stepId: "f2", kind: "focus", label: "Checking streaming pipeline", status: "done" },
      { stepId: "r1", kind: "read", label: "读取文件", detail: "chat.rs", status: "done" },
    ],
    segments: [
      { kind: "tools", summary: "已完成 3 个步骤", items: ["读取文件：chat.rs"] },
      { kind: "text", text: "先看下流式推送逻辑。" },
    ],
  });
  assert.ok(stalledTextWithFocus);
  assert.equal(stalledTextWithFocus.id, "f2");
  assert.equal(stalledTextWithFocus.label, "Checking streaming pipeline");

  const stalledTextWithoutFocus = pickActiveStep({
    streaming: true,
    textActivelyStreaming: false,
    liveActivities: [
      { stepId: "r1", kind: "read", label: "读取文件", detail: "chat.rs", status: "done" },
    ],
    segments: [
      { kind: "tools", summary: "已完成 3 个步骤", items: ["读取文件：chat.rs"] },
      { kind: "text", text: "先看下流式推送逻辑。" },
    ],
  });
  assert.ok(stalledTextWithoutFocus);
  assert.equal(stalledTextWithoutFocus.source, "waiting");

  // 3c. Concrete running tool still wins even when a trailing text segment already exists
  const streamingTextWithRunningTool = pickActiveStep({
    streaming: true,
    liveActivities: [{ stepId: "cmd2", kind: "command", label: "运行测试", status: "running" }],
    segments: [{ kind: "text", text: "我先跑一下测试。" }],
  });
  assert.equal(streamingTextWithRunningTool?.id, "cmd2");

  // 3d. Shared concrete activity predicate filters quiet thinking/focus/commentary kinds
  assert.equal(isQuietLiveActivityKind("thinking"), true);
  assert.equal(isQuietLiveActivityKind("Focus"), true);
  assert.equal(isQuietLiveActivityKind("command"), false);
  assert.equal(
    hasConcreteLiveActivity([
      { kind: "thinking" },
      { kind: "focus" },
      { kind: "commentary" },
    ]),
    false,
  );
  assert.equal(
    hasConcreteLiveActivity([
      { kind: "thinking" },
      { kind: "command" },
    ]),
    true,
  );

  // 4. Non-running turn returns null
  assert.equal(pickActiveStep({ streaming: false, liveActivities: [], segments: [] }), null);

  // 5. buildTurnFolds running turn does not collapse process and calculates elapsed from startedAtMs/nowMs
  const liveTurn = buildTurnFolds({
    segments: [{ kind: "tools", summary: "读取文件：src/main.tsx", items: ["读取文件：src/main.tsx"] }],
    liveActivities: [{ stepId: "cmd1", kind: "command", label: "运行测试", detail: "npm test", status: "running" }],
    streaming: true,
    startedAtMs: 100_000,
    nowMs: 108_400,
  });
  assert.equal(liveTurn.isRunning, true);
  assert.equal(liveTurn.canFoldProcess, false);
  assert.equal(liveTurn.defaultProcessCollapsed, false);
  assert.equal(liveTurn.durationMs, 8400);
  assert.equal(liveTurn.activeStep?.id, "cmd1");
});

test("finished turn defaults to collapsed and supports ReadingFolds manual overrides plus global search hit expansion", () => {
  const { folds } = makeMemoryFolds();
  const scoped = childReadingFolds(folds, "assistant:12");
  const workKey = turnWorkFoldKey();
  const batchKey = turnBatchFoldKey(0);

  assert.equal(workKey, "turn:work");
  assert.equal(turnWorkFoldKey("msg-1"), "msg-1/turn:work");
  assert.equal(batchKey, "turn:batch:0");

  // Default policy: running work is open, finished work is collapsed, batches default collapsed
  assert.equal(defaultTurnFoldOpen("work", { isRunning: true }), true);
  assert.equal(defaultTurnFoldOpen("work", { isRunning: false }), false);
  assert.equal(defaultTurnFoldOpen("batch", { isRunning: true }), false);

  // Before any user click: running -> open, finished -> auto-collapsed
  assert.equal(readTurnFoldOpen(scoped, workKey, true), true);
  assert.equal(readTurnFoldOpen(scoped, workKey, false), false);

  // User clicks to expand finished work fold -> remembered across re-reads
  assert.equal(toggleTurnFoldOpen(scoped, workKey, false), true);
  assert.equal(readTurnFoldOpen(scoped, workKey, false), true);

  // User clicks again to collapse -> stays collapsed even if defaultOpen were true
  assert.equal(toggleTurnFoldOpen(scoped, workKey, false), false);
  assert.equal(readTurnFoldOpen(scoped, workKey, false), false);
  assert.equal(readTurnFoldOpen(scoped, workKey, true), false);

  // Explicit write overrides
  writeTurnFoldOpen(scoped, batchKey, true);
  assert.equal(readTurnFoldOpen(scoped, batchKey, false), true);

  // Global search hit forces all reads to true -> always expands even if previously closed
  const { folds: hitFolds } = makeMemoryFolds(true);
  assert.equal(readTurnFoldOpen(hitFolds, workKey, false), true);
  assert.equal(readTurnFoldOpen(hitFolds, workKey, true), true);

  // Plain map helpers
  let overrides = {};
  assert.equal(resolveFoldState(workKey, false, overrides), false);
  overrides = setFoldOverride(overrides, workKey, true);
  assert.equal(resolveFoldState(workKey, false, overrides), true);
  overrides = setFoldOverride(overrides, workKey, false);
  assert.equal(resolveFoldState(workKey, true, overrides), false);
});

test("formatTurnDuration covers negative, zero, sub-second, rounding carry, minutes, and hours", () => {
  assert.equal(formatTurnDuration(null), "");
  assert.equal(formatTurnDuration(undefined), "");
  assert.equal(formatTurnDuration(Number.NaN), "");
  assert.equal(formatTurnDuration(-500), "");

  assert.equal(formatTurnDuration(0), "<1s");
  assert.equal(formatTurnDuration(0, { zeroAsEmpty: true }), "");
  assert.equal(formatTurnDuration(320), "<1s");
  assert.equal(formatTurnDuration(320, { subSecond: "ms" }), "320ms");
  assert.equal(formatTurnDuration(200, { minSeconds: 1 }), "1s");
  assert.equal(formatTurnDuration(999), "<1s");

  assert.equal(formatTurnDuration(1000), "1s");
  assert.equal(formatTurnDuration(1499), "1s");
  assert.equal(formatTurnDuration(1500), "2s");
  assert.equal(formatTurnDuration(59_400), "59s");
  // Rounding carry: 59.6s must roll over to "1m", never "60s"
  assert.equal(formatTurnDuration(59_600), "1m");

  assert.equal(formatTurnDuration(60_000), "1m");
  assert.equal(formatTurnDuration(65_000), "1m 5s");
  assert.equal(formatTurnDuration(272_000), "4m 32s");
  // 59m 59.7s rolls over to "1h", never "60m"
  assert.equal(formatTurnDuration(3_599_700), "1h");

  assert.equal(formatTurnDuration(3_600_000), "1h");
  assert.equal(formatTurnDuration(3_720_000), "1h 2m");
  assert.equal(formatTurnDuration(3_605_000), "1h 5s");
  assert.equal(formatTurnDuration(3_725_000), "1h 2m 5s");
});

test("parseDurationTextMs parses ms, seconds, compound minutes/hours, Chinese units, and clock strings", () => {
  assert.equal(parseDurationTextMs(""), 0);
  assert.equal(parseDurationTextMs(null), 0);
  assert.equal(parseDurationTextMs("450ms"), 450);
  assert.equal(parseDurationTextMs("1.5s"), 1500);
  assert.equal(parseDurationTextMs("Duration: 3.2 s"), 3200);
  assert.equal(parseDurationTextMs("1m 23s"), 83_000);
  assert.equal(parseDurationTextMs("2m5s"), 125_000);
  assert.equal(parseDurationTextMs("1h 2m 3s"), 3_723_000);
  assert.equal(parseDurationTextMs("1分 15秒"), 75_000);
  assert.equal(parseDurationTextMs("01:23"), 83_000);
  assert.equal(parseDurationTextMs("01:02:03"), 3_723_000);
});

test("legacy activities and toolCount fallback populate turn metrics when segments are absent", () => {
  const fromActivities = buildTurnFolds({
    segments: [],
    activities: [
      { kind: "commentary", text: "先检查配置" },
      { kind: "tool", text: "编辑文件：src/style.css" },
      { kind: "tool", text: "运行命令：npm test" },
    ],
    streaming: false,
  });
  assert.equal(fromActivities.thinkingCount, 1);
  assert.equal(fromActivities.toolCount, 2);
  assert.equal(fromActivities.stepCount, 3);
  assert.deepEqual(fromActivities.editedFiles, ["src/style.css"]);

  const fromToolCount = buildTurnFolds({ segments: [], toolCount: 4, streaming: false });
  assert.equal(fromToolCount.toolCount, 4);
  assert.equal(fromToolCount.stepCount, 4);

  assert.equal(classifyToolLabel("启动子 Agent：verifier").action, "agent");
  assert.equal(classifyToolLabel("列出目录：src/lib").action, "list");
  assert.equal(classifyToolLabel("查找文件：*.ts").action, "search");
});

test("extended AssistantTimeline segment metadata (category, duration, running) integrates cleanly", () => {
  const finished = buildTurnFolds({
    segments: [
      { kind: "event", label: "梳理方案", detail: "检查依赖关系", category: "thinking", duration: "1.2s" },
      { kind: "tools", summary: "读取文件：src/main.tsx", items: ["读取文件：src/main.tsx"], duration: "800ms" },
      { kind: "event", label: "来自 verifier 的消息", category: "subagent", subagentId: "s-1", subagentTitle: "verifier", duration: "2s" },
      { kind: "text", text: "全部检查通过。" },
    ],
    streaming: false,
  });

  assert.equal(finished.thinkingCount, 1);
  assert.equal(finished.toolCount, 1);
  assert.equal(finished.eventCount, 1);
  assert.equal(finished.stepCount, 3);
  assert.equal(finished.durationMs, 4000);
  assert.equal(finished.actionCounts.agent, 1);
  assert.equal(finished.canFoldProcess, true);

  const runningSeg = buildTurnFolds({
    segments: [
      { kind: "tools", summary: "编辑文件：src/lib/turnFolds.ts", items: ["编辑文件：src/lib/turnFolds.ts"], running: true },
    ],
    streaming: false,
  });
  assert.equal(runningSeg.isRunning, true);
  assert.equal(runningSeg.canFoldProcess, false);
  assert.equal(runningSeg.activeStep?.source, "segment");
  assert.equal(runningSeg.activeStep?.kind, "edit");
  assert.equal(runningSeg.activeStep?.filePath, "src/lib/turnFolds.ts");
});

test("finished turn with Swarm background wakeup trailing tools preserves main assistant reply outside fold", () => {
  const result = buildTurnFolds({
    segments: [
      {
        kind: "tools",
        summary: "已完成 3 个步骤",
        items: ["读取文件：src/lib/turnFolds.ts", "编辑文件：src/lib/turnFolds.ts", "运行命令：npm test"],
      },
      {
        kind: "text",
        text: "先说一句中间说明，接下来跑单测。",
      },
      {
        kind: "tools",
        summary: "运行命令：npm test",
        items: ["运行命令：npm test"],
      },
      {
        kind: "text",
        text: "已完成两项修复并全部通过验证，改动摘要如下：\n1. 修复流式状态展示\n2. 修复折叠吞正文问题",
      },
      {
        kind: "event",
        label: "来自 worker 的消息",
        detail: "后台唤醒检查看板",
        category: "subagent",
      },
      {
        kind: "tools",
        summary: "已完成 2 个步骤",
        items: ["调用工具：read_board", "调用工具：swarm_wait"],
      },
    ],
    streaming: false,
    startedAtMs: 1_000,
    endedAtMs: 42_000,
  });

  // Process can fold, and the latest main reply stays visible outside the fold (never blank!)
  assert.equal(result.canFoldProcess, true);
  assert.equal(result.defaultProcessCollapsed, true);
  assert.equal(result.finalAnswerBlocks.length, 1);
  assert.equal(result.finalAnswerBlocks[0].index, 3);
  assert.equal(result.finalAnswerBlocks[0].isFinalAnswer, true);
  assert.ok(result.finalAnswerBlocks[0].text.includes("已完成两项修复"));

  // Earlier commentary stays inside processBlocks; post-reply swarm tools fold into process steps
  assert.equal(result.stepCount, 7);
  assert.deepEqual(result.editedFiles, ["src/lib/turnFolds.ts"]);
  assert.equal(result.batches.length, 3);
  assert.equal(
    result.processBlocks.some((b) => b.kind === "text" && b.index === 1 && !b.isFinalAnswer),
    true,
  );
  assert.equal(
    result.processBlocks.some((b) => b.kind === "text" && b.index === 3),
    false,
  );

  // Contiguous multi-paragraph main reply followed only by swarm_wait stays intact
  const multiPara = buildTurnFolds({
    segments: [
      { kind: "text", text: "第一段主回复" },
      { kind: "text", text: "   " },
      { kind: "text", text: "第二段主回复" },
      { kind: "tools", summary: "调用工具：swarm_wait", items: ["调用工具：swarm_wait"] },
    ],
    streaming: false,
  });
  assert.equal(multiPara.canFoldProcess, true);
  assert.equal(multiPara.finalAnswerBlocks.length, 2);
  assert.deepEqual(
    multiPara.finalAnswerBlocks.map((b) => b.text),
    ["第一段主回复", "第二段主回复"],
  );

  // buildTurnFolds exposes latestFocus for the live elapsed header
  const withFocus = buildTurnFolds({
    segments: [{ kind: "tools", summary: "读取文件：chat.rs", items: ["读取文件：chat.rs"] }],
    liveActivities: [
      { stepId: "f1", kind: "focus", label: "Auditing stream", status: "done" },
      { stepId: "f2", kind: "focus", label: "Fixing turnFolds", status: "done" },
    ],
    streaming: true,
    startedAtMs: 1000,
    nowMs: 5000,
  });
  assert.equal(withFocus.latestFocus, "Fixing turnFolds");
});
