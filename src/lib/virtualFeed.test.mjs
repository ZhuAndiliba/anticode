import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMinimapModelEntries,
  computeAboveViewportScrollDelta,
  computeScrollToIndexTop,
  computeVirtualRange,
  createVirtualFeedState,
  estimateMessageHeight,
  findActiveMinimapIndex,
  formatMinimapSnippet,
  hasMessageCodeBlock,
} from "./virtualFeed.ts";
import {
  captureVirtualReadingAnchor,
  messageReadingIds,
  readingScrollPlan,
  virtualReadingOffsetOf,
} from "./readingPosition.ts";

function makeUniformLayout(count, itemSize = 100, opts = {}) {
  const state = createVirtualFeedState(opts);
  const items = Array.from({ length: count }, (_, i) => ({ id: `m-${i}`, size: itemSize }));
  const layout = state.syncItems(
    items,
    (it) => it.id,
    (it) => it.size,
  );
  return { state, layout, items };
}

test("empty list returns safe empty range, zero scroll target, and empty minimap", () => {
  const { layout } = makeUniformLayout(0);
  const range = computeVirtualRange({
    offsets: layout.offsets,
    totalHeight: layout.totalHeight,
    scrollTop: 200,
    viewportHeight: 600,
    pinnedIndexes: [0, 1],
  });
  assert.deepEqual(range.rows, []);
  assert.equal(range.startIndex, -1);
  assert.equal(range.endIndex, -1);
  assert.equal(range.visibleStartIndex, -1);
  assert.equal(range.visibleEndIndex, -1);
  assert.equal(range.totalHeight, 0);

  assert.equal(
    computeScrollToIndexTop({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      viewportHeight: 600,
      index: 0,
      align: "center",
    }),
    0,
  );
  assert.deepEqual(buildMinimapModelEntries([], layout.offsets, layout.totalHeight), []);
  assert.equal(
    findActiveMinimapIndex({
      offsets: layout.offsets,
      totalHeight: 0,
      scrollTop: 0,
      viewportHeight: 600,
    }),
    -1,
  );
});

test("short list (3 messages) produces identical offsets in seamless and shortListThreshold modes", () => {
  const { layout } = makeUniformLayout(3, 120, { paddingStart: 16, paddingEnd: 24, gap: 12 });
  assert.equal(layout.totalHeight, 16 + 120 * 3 + 12 * 2 + 24);

  const seamless = computeVirtualRange({
    offsets: layout.offsets,
    totalHeight: layout.totalHeight,
    scrollTop: 0,
    viewportHeight: 600,
  });
  const forcedShort = computeVirtualRange({
    offsets: layout.offsets,
    totalHeight: layout.totalHeight,
    scrollTop: 0,
    viewportHeight: 600,
    shortListThreshold: 10,
  });

  assert.equal(seamless.isShortList, false);
  assert.equal(forcedShort.isShortList, true);
  assert.deepEqual(seamless.rows, forcedShort.rows);
  assert.deepEqual(
    seamless.rows.map((r) => [r.index, r.start, r.size, r.end]),
    [
      [0, 16, 120, 136],
      [1, 148, 120, 268],
      [2, 280, 120, 400],
    ],
  );
});

test("3000-item long list binary search locates head, middle, and tail windows accurately", () => {
  const count = 3000;
  const state = createVirtualFeedState({ paddingStart: 20, paddingEnd: 40, gap: 10 });
  const items = Array.from({ length: count }, (_, i) => ({
    key: `turn:${i}`,
    est: 80 + (i % 5) * 35,
  }));
  const layout = state.syncItems(
    items,
    (it) => it.key,
    (it) => it.est,
  );

  // Head viewport
  const head = computeVirtualRange({
    offsets: layout.offsets,
    totalHeight: layout.totalHeight,
    scrollTop: 0,
    viewportHeight: 600,
    overscanPx: 0,
    overscanCount: 1,
  });
  assert.equal(head.visibleStartIndex, 0);
  assert.equal(head.startIndex, 0);
  assert.ok(head.rows.length < 15);

  // Middle viewport around index 1500
  const midTarget = layout.offsets[1500].start;
  const mid = computeVirtualRange({
    offsets: layout.offsets,
    totalHeight: layout.totalHeight,
    scrollTop: midTarget,
    viewportHeight: 600,
    overscanPx: 200,
    overscanCount: 2,
  });
  assert.equal(mid.visibleStartIndex, 1500);
  assert.ok(mid.rows.some((r) => r.index === 1500));
  assert.ok(mid.rows.length < 30);
  for (let i = 1; i < mid.rows.length; i++) {
    assert.ok(mid.rows[i].index > mid.rows[i - 1].index);
    assert.ok(mid.rows[i].start > mid.rows[i - 1].start);
  }

  // Tail viewport
  const tailScroll = Math.max(0, layout.totalHeight - 600);
  const tail = computeVirtualRange({
    offsets: layout.offsets,
    totalHeight: layout.totalHeight,
    scrollTop: tailScroll,
    viewportHeight: 600,
    overscanPx: 0,
    overscanCount: 2,
  });
  assert.equal(tail.visibleEndIndex, count - 1);
  assert.equal(tail.endIndex, count - 1);
  assert.equal(tail.rows.at(-1)?.index, count - 1);
});

test("overscan boundaries respect overscanPx, overscanCount, and zero overscan", () => {
  const { layout } = makeUniformLayout(50, 100);

  // Scroll at [1000, 1400) -> visible indexes 10..13
  const exact = computeVirtualRange({
    offsets: layout.offsets,
    totalHeight: layout.totalHeight,
    scrollTop: 1000,
    viewportHeight: 400,
    overscanPx: 0,
    overscanCount: 0,
  });
  assert.deepEqual(
    exact.rows.map((r) => r.index),
    [10, 11, 12, 13],
  );

  // Pure count overscan: 2 before and 2 after -> 8..15
  const byCount = computeVirtualRange({
    offsets: layout.offsets,
    totalHeight: layout.totalHeight,
    scrollTop: 1000,
    viewportHeight: 400,
    overscanCount: 2,
  });
  assert.deepEqual(
    byCount.rows.map((r) => r.index),
    [8, 9, 10, 11, 12, 13, 14, 15],
  );

  // Pure pixel overscan: 250px -> [750, 1650) -> 7..16
  const byPx = computeVirtualRange({
    offsets: layout.offsets,
    totalHeight: layout.totalHeight,
    scrollTop: 1000,
    viewportHeight: 400,
    overscanPx: 250,
  });
  assert.deepEqual(
    byPx.rows.map((r) => r.index),
    [7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
  );

  // Clamping at boundaries
  const atTop = computeVirtualRange({
    offsets: layout.offsets,
    totalHeight: layout.totalHeight,
    scrollTop: 50,
    viewportHeight: 200,
    overscanCount: 10,
  });
  assert.equal(atTop.startIndex, 0);

  const atBottom = computeVirtualRange({
    offsets: layout.offsets,
    totalHeight: layout.totalHeight,
    scrollTop: 4850,
    viewportHeight: 200,
    overscanCount: 10,
  });
  assert.equal(atBottom.endIndex, 49);
});

test("pinnedIndexes merges far-away endpoints with deduplication and strict ascending order", () => {
  const { layout } = makeUniformLayout(3000, 100);
  // Visible window around index 1500..1505
  const result = computeVirtualRange({
    offsets: layout.offsets,
    totalHeight: layout.totalHeight,
    scrollTop: 150_000,
    viewportHeight: 600,
    overscanPx: 0,
    overscanCount: 1,
    pinnedIndexes: [2999, 0, 1502, 42, 0, 2999, -3, 3005, 1.5, Number.NaN, 1502],
  });

  const indexes = result.rows.map((r) => r.index);
  assert.deepEqual(indexes, [0, 42, 1499, 1500, 1501, 1502, 1503, 1504, 1505, 1506, 2999]);
  assert.equal(new Set(indexes).size, indexes.length);

  const pinnedMap = new Map(result.rows.map((r) => [r.index, r.pinned]));
  assert.equal(pinnedMap.get(0), true);
  assert.equal(pinnedMap.get(42), true);
  assert.equal(pinnedMap.get(1502), true);
  assert.equal(pinnedMap.get(2999), true);
  assert.equal(pinnedMap.get(1500), false);
  assert.equal(pinnedMap.get(1505), false);
});

test("single measured size update incrementally shifts suffix offsets and caches by stable key", () => {
  const { state } = makeUniformLayout(5, 100, { paddingStart: 10, paddingEnd: 20, gap: 8 });
  // Initial totalHeight = 10 + 500 + 32 + 20 = 562
  assert.equal(state.getLayout().totalHeight, 562);

  const u1 = state.updateMeasuredSize("m-1", 180);
  assert.ok(u1);
  assert.equal(u1.changed, true);
  assert.equal(u1.index, 1);
  assert.equal(u1.itemStart, 118); // 10 + 100 + 8
  assert.equal(u1.oldSize, 100);
  assert.equal(u1.newSize, 180);
  assert.equal(u1.delta, 80);
  assert.equal(u1.totalHeight, 642);

  // Prefix before index 1 untouched; suffix shifted by +80
  assert.equal(state.getOffset(0)?.start, 10);
  assert.equal(state.getOffset(0)?.end, 110);
  assert.equal(state.getOffset(1)?.end, 298);
  assert.equal(state.getOffset(2)?.start, 306);
  assert.equal(state.getOffset(4)?.end, 622);
  assert.equal(state.getOffset(1)?.measured, true);
  assert.equal(state.getMeasuredSize("m-1"), 180);

  // Sub-threshold jitter is ignored
  const uJitter = state.updateMeasuredSize(1, 180.3, 0.5);
  assert.equal(uJitter?.changed, false);
  assert.equal(uJitter?.delta, 0);
  assert.equal(state.getLayout().totalHeight, 642);
});

test("batch measured size updates accumulate above-viewport scroll delta accurately without drift", () => {
  const { state } = makeUniformLayout(10, 100);
  // Viewport starts at scrollTop = 500 (items 0..4 are strictly above: ends 100..500;
  // item 5 is [500, 600) in viewport; item 8 is [800, 900) in/below viewport).
  const batch = state.updateMeasuredSizesBatch(
    [
      { index: 1, size: 150 }, // above: +50
      { index: 4, size: 130 }, // above (end was 500 <= 500 + 1): +30
      { index: 5, size: 220 }, // inside viewport (end was 600 > 501): 0 compensation
      { index: 8, size: 190 }, // below viewport: 0 compensation
    ],
    { prevScrollTop: 500, epsilon: 1 },
  );

  assert.equal(batch.changedCount, 4);
  assert.equal(batch.scrollDelta, 80);
  assert.equal(batch.totalHeight, 1000 + 50 + 30 + 120 + 90);
  assert.equal(state.getOffset(5)?.start, 580); // shifted by exactly +80 -> stays pinned at screen top!
});

test("above-viewport scroll delta compensates growth and shrink strictly above viewport", () => {
  // Completely above viewport: growth
  assert.equal(
    computeAboveViewportScrollDelta({
      prevScrollTop: 500,
      itemStart: 100,
      oldSize: 200,
      newSize: 265,
    }),
    65,
  );

  // Completely above viewport: collapse/shrink
  assert.equal(
    computeAboveViewportScrollDelta({
      prevScrollTop: 500,
      itemStart: 200,
      oldSize: 200,
      newSize: 120,
    }),
    -80,
  );

  // Exactly flush with viewport top within epsilon tolerance (sub-pixel rounding)
  assert.equal(
    computeAboveViewportScrollDelta({
      prevScrollTop: 500,
      itemStart: 300,
      oldSize: 200.4,
      newSize: 250.4,
      epsilon: 1,
    }),
    50,
  );
});

test("in-viewport streaming growth, straddling items, below-viewport, and anchored mode always return 0", () => {
  // Straddling top edge of viewport (starts above, ends inside)
  assert.equal(
    computeAboveViewportScrollDelta({
      prevScrollTop: 500,
      itemStart: 420,
      oldSize: 180,
      newSize: 320,
    }),
    0,
  );

  // Inside viewport streaming growth
  assert.equal(
    computeAboveViewportScrollDelta({
      prevScrollTop: 500,
      itemStart: 620,
      oldSize: 120,
      newSize: 480,
    }),
    0,
  );

  // Below viewport growth
  assert.equal(
    computeAboveViewportScrollDelta({
      prevScrollTop: 500,
      itemStart: 1400,
      oldSize: 100,
      newSize: 300,
    }),
    0,
  );

  // At very top (scrollTop === 0), growing item 0 must not push user away from top
  assert.equal(
    computeAboveViewportScrollDelta({
      prevScrollTop: 0,
      itemStart: 0,
      oldSize: 0,
      newSize: 120,
    }),
    0,
  );

  // Zero-height placeholder sitting exactly at viewport top expanding downwards is in-viewport
  assert.equal(
    computeAboveViewportScrollDelta({
      prevScrollTop: 500,
      itemStart: 500,
      oldSize: 0,
      newSize: 90,
    }),
    0,
  );

  // Anchored bottom-following mode delegates scrolling to bottom anchor logic
  assert.equal(
    computeAboveViewportScrollDelta({
      prevScrollTop: 500,
      itemStart: 100,
      oldSize: 200,
      newSize: 300,
      isAnchored: true,
    }),
    0,
  );
});

test("computeScrollToIndexTop supports start, center, end, and nearest alignments with clamping", () => {
  const { layout } = makeUniformLayout(20, 100); // totalHeight = 2000, viewportHeight = 400 -> maxScroll = 1600

  // start (with margin)
  assert.equal(
    computeScrollToIndexTop({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      viewportHeight: 400,
      index: 8,
      align: "start",
      marginPx: 20,
    }),
    780,
  );

  // center: item 8 is [800, 900], center = 850 -> 850 - 200 = 650
  assert.equal(
    computeScrollToIndexTop({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      viewportHeight: 400,
      index: 8,
      align: "center",
    }),
    650,
  );

  // end: item 8 ends at 900 -> 900 - 400 + 16 = 516
  assert.equal(
    computeScrollToIndexTop({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      viewportHeight: 400,
      index: 8,
      align: "end",
      marginPx: 16,
    }),
    516,
  );

  // nearest: already fully visible -> no movement
  assert.equal(
    computeScrollToIndexTop({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      viewportHeight: 400,
      index: 8,
      align: "nearest",
      currentScrollTop: 700,
    }),
    700,
  );

  // nearest: target is above viewport -> align start
  assert.equal(
    computeScrollToIndexTop({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      viewportHeight: 400,
      index: 4,
      align: "nearest",
      currentScrollTop: 700,
      marginPx: 12,
    }),
    388,
  );

  // nearest: target is below viewport -> align end
  assert.equal(
    computeScrollToIndexTop({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      viewportHeight: 400,
      index: 14,
      align: "nearest",
      currentScrollTop: 700,
      marginPx: 12,
    }),
    1112,
  );

  // Clamping at edges & out-of-range index
  assert.equal(
    computeScrollToIndexTop({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      viewportHeight: 400,
      index: -5,
      align: "center",
    }),
    0,
  );
  assert.equal(
    computeScrollToIndexTop({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      viewportHeight: 400,
      index: 999,
      align: "center",
    }),
    1600,
  );
});

test("estimateMessageHeight differentiates roles, wrapping width, code blocks, images, and tool segments", () => {
  const shortUser = estimateMessageHeight({ role: "you", text: "你好" }, 800);
  const longUser = estimateMessageHeight({ role: "you", text: "这是一段比较长的中文提问内容，用来测试多行折行后的高度估算。".repeat(6) }, 800);
  const narrowUser = estimateMessageHeight({ role: "you", text: "这是一段比较长的中文提问内容，用来测试多行折行后的高度估算。".repeat(6) }, 360);
  const imageUser = estimateMessageHeight({ role: "you", text: "看图", images: [{ id: 1 }, { id: 2 }, { id: 3 }] }, 800);

  assert.ok(shortUser >= 48);
  assert.ok(longUser > shortUser);
  assert.ok(narrowUser > longUser);
  assert.ok(imageUser > shortUser + 120);

  const plainAssistant = estimateMessageHeight({ role: "assistant", text: "Here is a concise explanation." }, 800);
  const codeAssistant = estimateMessageHeight(
    {
      role: "assistant",
      text: "Here is code:\n```ts\nconst a = 1;\nconst b = 2;\nconst c = a + b;\nconsole.log(c);\n```",
    },
    800,
  );
  const toolsAssistant = estimateMessageHeight(
    {
      role: "assistant",
      text: "Done.",
      segments: [
        { kind: "tools", summary: "Read 4 files", items: ["a.ts", "b.ts", "c.ts", "d.ts"] },
        { kind: "event", label: "Thinking", detail: "Plan..." },
        { kind: "task", title: "npm test", status: "running", running: true },
        { kind: "text", text: "Done." },
      ],
    },
    800,
  );
  const errorNotice = estimateMessageHeight({ role: "error", text: "Network timeout" }, 800);

  assert.ok(codeAssistant > plainAssistant + 80);
  assert.ok(toolsAssistant > plainAssistant + 60);
  assert.ok(errorNotice >= 44 && errorNotice < codeAssistant);
});

test("buildMinimapModelEntries derives proportional positions and metadata purely from model + offsets", () => {
  const messages = [
    { role: "you", text: "请帮我写一个虚拟滚动组件" },
    {
      role: "assistant",
      text: "好的，核心实现如下：\n```ts\nexport function run() {}\n```",
      toolCount: 3,
    },
    { role: "error", text: "连接中断" },
    {
      role: "assistant",
      text: "",
      segments: [
        { kind: "tools", summary: "检查 2 个文件", items: ["a.ts", "b.ts"] },
        { kind: "text", text: "已完成修复。" },
      ],
    },
  ];
  const state = createVirtualFeedState();
  const layout = state.syncItems(
    messages,
    (_m, i) => `k:${i}`,
    (m) => estimateMessageHeight(m, 760),
  );

  const entries = buildMinimapModelEntries(messages, layout.offsets, layout.totalHeight);
  assert.equal(entries.length, 4);

  // Sum of heightRatios equals 1 when padding/gap are 0
  const sumHeight = entries.reduce((acc, e) => acc + e.heightRatio, 0);
  assert.ok(Math.abs(sumHeight - 1) < 1e-6);

  // Positions are strictly increasing
  assert.equal(entries[0].topRatio, 0);
  for (let i = 1; i < entries.length; i++) {
    assert.ok(entries[i].topRatio > entries[i - 1].topRatio);
    assert.ok(entries[i].centerRatio > entries[i - 1].centerRatio);
  }

  assert.equal(entries[0].role, "you");
  assert.equal(entries[0].hasCode, false);
  assert.equal(entries[1].role, "assistant");
  assert.equal(entries[1].hasCode, true);
  assert.equal(entries[1].toolCount, 3);
  assert.equal(entries[2].role, "error");
  assert.equal(entries[2].barWidthPx, 15);
  assert.equal(entries[3].snippet.includes("已完成修复"), true);

  // Subset items with explicit `.index` map cleanly back to full offsets table
  const subset = buildMinimapModelEntries(
    [
      { index: 1, role: "assistant", text: messages[1].text },
      { index: 3, role: "assistant", text: "已完成修复。" },
    ],
    layout.offsets,
    layout.totalHeight,
  );
  assert.equal(subset[0].index, 1);
  assert.equal(subset[0].start, layout.offsets[1].start);
  assert.equal(subset[1].index, 3);
  assert.equal(subset[1].start, layout.offsets[3].start);
});

test("findActiveMinimapIndex tracks active turn from virtual offsets without DOM nodes", () => {
  const { layout } = makeUniformLayout(100, 100); // totalHeight = 10000

  // Top snap
  assert.equal(
    findActiveMinimapIndex({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      scrollTop: 5,
      viewportHeight: 500,
    }),
    0,
  );

  // Bottom snap
  assert.equal(
    findActiveMinimapIndex({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      scrollTop: 9495,
      viewportHeight: 500,
    }),
    99,
  );

  // Middle: scrollTop=4000, viewport=500, focalY=4000+175=4175 -> item 41 ([4100, 4200))
  assert.equal(
    findActiveMinimapIndex({
      offsets: layout.offsets,
      totalHeight: layout.totalHeight,
      scrollTop: 4000,
      viewportHeight: 500,
    }),
    41,
  );
});

test("prepending history preserves measured heights by stable reading IDs", () => {
  const state = createVirtualFeedState();
  const initialMessages = [
    { role: "you", stepIndex: 10, text: "Later question" },
    { role: "assistant", text: "Later answer" },
  ];
  const initialIds = messageReadingIds(initialMessages);
  state.syncItems(
    initialMessages,
    (_m, i) => initialIds[i],
    (m) => estimateMessageHeight(m),
  );
  state.updateMeasuredSize("you:10", 142);
  state.updateMeasuredSize("assistant:10:0", 388);

  // Prepend an earlier turn
  const prependedMessages = [
    { role: "you", stepIndex: 1, text: "Earlier question" },
    { role: "assistant", text: "Earlier answer" },
    ...initialMessages,
  ];
  const prependedIds = messageReadingIds(prependedMessages);
  const layout = state.syncItems(
    prependedMessages,
    (_m, i) => prependedIds[i],
    (m) => estimateMessageHeight(m),
  );

  assert.equal(layout.offsets[0].measured, false);
  assert.equal(layout.offsets[1].measured, false);
  assert.equal(layout.offsets[2].key, "you:10");
  assert.equal(layout.offsets[2].measured, true);
  assert.equal(layout.offsets[2].size, 142);
  assert.equal(layout.offsets[3].key, "assistant:10:0");
  assert.equal(layout.offsets[3].measured, true);
  assert.equal(layout.offsets[3].size, 388);
  assert.equal(layout.offsets[3].start, layout.offsets[2].end);
});

test("invalidateMeasured, clearMeasured, and reset manage cache lifecycle cleanly", () => {
  const { state, items } = makeUniformLayout(4, 100);
  state.updateMeasuredSize("m-0", 150);
  state.updateMeasuredSize("m-1", 210);
  assert.equal(state.getMeasuredCount(), 2);

  state.invalidateMeasured(["m-0"]);
  assert.equal(state.getMeasuredCount(), 1);
  assert.equal(state.getOffset(0)?.measured, false);
  assert.equal(state.getOffset(1)?.measured, true);

  state.clearMeasured();
  assert.equal(state.getMeasuredCount(), 0);
  assert.equal(state.getOffset(1)?.measured, false);

  // Re-sync falls back to estimator after clearMeasured
  const afterClear = state.syncItems(
    items,
    (it) => it.id,
    (it) => it.size,
  );
  assert.equal(afterClear.offsets[1].size, 100);

  state.updateMeasuredSize("m-2", 260);
  state.reset();
  assert.equal(state.getMeasuredCount(), 0);
  assert.equal(state.getLayout().offsets.length, 0);
  assert.equal(state.getLayout().totalHeight, 0);
});

test("hasMessageCodeBlock and formatMinimapSnippet handle markdown fences and truncation", () => {
  assert.equal(hasMessageCodeBlock({ role: "you", text: "```js\n1\n```" }), false);
  assert.equal(hasMessageCodeBlock({ role: "assistant", text: "```js\n1\n```" }), true);
  assert.equal(
    hasMessageCodeBlock({
      role: "assistant",
      text: "",
      segments: [{ kind: "text", text: "Example:\n~~~py\nprint(1)\n~~~" }],
    }),
    true,
  );
  assert.equal(formatMinimapSnippet("```ts\nconst x = 1;\n```\nHello **world**!"), "const x = 1; Hello world!");
  assert.equal(formatMinimapSnippet("   ", 80, "(empty)"), "(empty)");
  assert.equal(formatMinimapSnippet("a".repeat(100), 20), `${"a".repeat(20)}…`);
});

test("end-to-end synergy with readingPosition anchor capture and scroll restoration across unmounted turns", () => {
  const count = 500;
  const messages = Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? "you" : "assistant",
    stepIndex: i % 2 === 0 ? i + 1 : undefined,
    text: `Turn ${i} content`,
  }));
  const ids = messageReadingIds(messages);
  const state = createVirtualFeedState();
  state.syncItems(
    messages,
    (_m, i) => ids[i],
    () => 100,
  );

  // Reader is scrolled to scrollTop = 25035 (anchored on turn 250 with offset -35)
  let scrollTop = 25_035;
  const anchor = captureVirtualReadingAnchor(state.getLayout().offsets, scrollTop);
  assert.deepEqual(anchor, { id: ids[250], offset: -35 });

  // Above-viewport turn 10 expands from 100 -> 260 (+160)
  const update = state.updateMeasuredSize(10, 260);
  assert.ok(update);
  const comp = computeAboveViewportScrollDelta({
    prevScrollTop: scrollTop,
    itemStart: update.itemStart,
    oldSize: update.oldSize,
    newSize: update.newSize,
  });
  assert.equal(comp, 160);

  // Also verify readingScrollPlan produces the exact same +160 delta via virtualReadingOffsetOf
  const plan = readingScrollPlan(
    { kind: "anchor", anchor },
    undefined,
    virtualReadingOffsetOf(state.getOffsetByKey, scrollTop),
    Math.max(0, state.getLayout().totalHeight - 600 - scrollTop),
  );
  assert.deepEqual(plan, { delta: 160 });

  // Explicit jump to unmounted turn 5 resolves exact negative delta directly from virtual offsets
  scrollTop += comp;
  const jumpPlan = readingScrollPlan(
    { kind: "anchor", anchor },
    ids[5],
    virtualReadingOffsetOf(state.getOffsetByKey, scrollTop),
    Math.max(0, state.getLayout().totalHeight - 600 - scrollTop),
  );
  assert.deepEqual(jumpPlan, { delta: 500 - scrollTop, jumped: true });
});

test("measured updates replace shifted VirtualItemOffset objects immutably so reactive memos never short-circuit", () => {
  const { state } = makeUniformLayout(5, 100);
  const before0 = state.getOffsetByKey("m-0");
  const before1 = state.getOffsetByKey("m-1");
  const before2 = state.getOffsetByKey("m-2");
  const before4 = state.getOffsetByKey("m-4");
  const beforeOffsetsArr = state.getLayout().offsets;

  const batch = state.updateMeasuredSizesBatch([{ key: "m-1", size: 260 }]);
  assert.equal(batch.changedCount, 1);

  const afterOffsetsArr = state.getLayout().offsets;
  assert.notEqual(afterOffsetsArr, beforeOffsetsArr);
  // Untouched prefix preserves reference; changed item & shifted suffix must be fresh objects
  assert.equal(state.getOffsetByKey("m-0"), before0);
  assert.notEqual(state.getOffsetByKey("m-1"), before1);
  assert.notEqual(state.getOffsetByKey("m-2"), before2);
  assert.notEqual(state.getOffsetByKey("m-4"), before4);
  // Previously published snapshot objects must remain unmutated
  assert.equal(before1?.size, 100);
  assert.equal(before2?.start, 200);
  assert.equal(before4?.start, 400);
  assert.equal(state.getOffsetByKey("m-2")?.start, 360);
  assert.equal(state.getOffsetByKey("m-4")?.start, 560);

  // invalidateMeasured and clearMeasured also replace measured items immutably
  const measured1 = state.getOffsetByKey("m-1");
  state.invalidateMeasured(["m-1"]);
  assert.notEqual(state.getOffsetByKey("m-1"), measured1);
  assert.equal(measured1?.measured, true);
  assert.equal(state.getOffsetByKey("m-1")?.measured, false);
});

test("estimateMessageHeight ignores hidden next-button tags and raw markdown link URLs", () => {
  const plain = estimateMessageHeight(
    {
      role: "assistant",
      text: "已修复 heightMotion.ts 和 virtualFeed.ts。",
    },
    760,
  );
  const withLinksAndButtons = estimateMessageHeight(
    {
      role: "assistant",
      text: [
        "已修复 [heightMotion.ts](file:///Users/zhusiming/code/antigravity-desktop/src/lib/heightMotion.ts#L10-L80) 和 [virtualFeed.ts](file:///Users/zhusiming/code/antigravity-desktop/src/lib/virtualFeed.ts#L850-L1150)。",
        "",
        "[next-button:显示正常了，把本地提交推送到远程] [next-button:还有点小问题，我再截个图给你看]",
      ].join("\n"),
    },
    760,
  );
  assert.ok(Math.abs(withLinksAndButtons - plain) <= 20, `expected <=20px diff, got ${withLinksAndButtons} vs ${plain}`);
});
