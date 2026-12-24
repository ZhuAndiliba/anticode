import assert from "node:assert/strict";
import test from "node:test";
import {
  ARM_WINDOW_MS,
  FLIP_ANIMATION_ID,
  FLIP_DURATION_MS,
  FLIP_EASING,
  REVEAL_ANIMATION_ID,
  createHeightMotionController,
  isHeightMotionArmed,
  isReducedMotionPreferred,
  planHeightMotionTransitions,
} from "./heightMotion.ts";

function createFakeResizeObserverEnv() {
  const instances = [];

  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.observed = new Set();
      this.observeCalls = [];
      this.unobserveCalls = [];
      this.disconnected = false;
      instances.push(this);
    }

    observe(target) {
      this.observed.add(target);
      this.observeCalls.push(target);
    }

    unobserve(target) {
      this.observed.delete(target);
      this.unobserveCalls.push(target);
    }

    disconnect() {
      this.disconnected = true;
      this.observed.clear();
    }

    emit(targets) {
      if (this.disconnected) return;
      const entries = targets.map((item) =>
        item && typeof item === "object" && "target" in item
          ? item
          : {
              target: item,
              contentRect: { height: item.rect.height },
              borderBoxSize: [{ blockSize: item.rect.height }],
            },
      );
      this.callback(entries);
    }
  }

  return { FakeResizeObserver, instances };
}

function createFakeRowElement(key, top, height, { supportAnimate = true } = {}) {
  const rect = { top, height };
  const animations = [];
  const el = {
    key,
    rect,
    animations,
    rectReadCount: 0,
    getBoundingClientRect() {
      el.rectReadCount += 1;
      return { top: rect.top, height: rect.height };
    },
  };
  if (supportAnimate) {
    el.animate = (keyframes, options) => {
      const anim = {
        keyframes,
        options,
        cancelled: false,
        finished: false,
        onfinish: null,
        oncancel: null,
        cancel() {
          if (this.cancelled) return;
          this.cancelled = true;
          this.oncancel?.();
        },
        finish() {
          if (this.finished) return;
          this.finished = true;
          this.onfinish?.();
        },
      };
      animations.push(anim);
      return anim;
    };
  }
  return el;
}

test("1. constants match Phase 5.2 specification", () => {
  assert.equal(ARM_WINDOW_MS, 150);
  assert.equal(FLIP_DURATION_MS, 220);
  assert.equal(FLIP_EASING, "cubic-bezier(0.33, 1, 0.68, 1)");
});

test("2. isHeightMotionArmed validates 150ms arm window boundaries and expiry", () => {
  const start = 1000;
  const armedUntil = start + ARM_WINDOW_MS;

  assert.equal(isHeightMotionArmed(armedUntil, 1000), true);
  assert.equal(isHeightMotionArmed(armedUntil, 1149.5), true);
  assert.equal(isHeightMotionArmed(armedUntil, 1150), true);
  assert.equal(isHeightMotionArmed(armedUntil, 1150.1), false);
  assert.equal(isHeightMotionArmed(0, 0), false);
  assert.equal(isHeightMotionArmed(-10, 0), false);
  assert.equal(isHeightMotionArmed(Number.NaN, 1000), false);
});

test("3. unarmed streaming growth produces zero animations", () => {
  const plan = planHeightMotionTransitions({
    armed: false,
    triggerIndex: 1,
    reducedMotion: false,
    prevRects: [
      { key: "t0", index: 0, top: 0, height: 60 },
      { key: "t1", index: 1, top: 70, height: 80 },
      { key: "t2", index: 2, top: 160, height: 90 },
    ],
    nextRects: [
      { key: "t0", index: 0, top: 0, height: 60 },
      { key: "t1", index: 1, top: 70, height: 140 },
      { key: "t2", index: 2, top: 220, height: 90 },
    ],
  });

  assert.deepEqual(plan, { siblings: [], reveal: null });
});

test("4. reducedMotion (system or app-level) forces zero animations even when armed", () => {
  assert.equal(
    isReducedMotionPreferred({
      win: { matchMedia: (q) => ({ matches: q === "(prefers-reduced-motion: reduce)" }) },
      doc: { documentElement: { dataset: {} } },
    }),
    true,
  );
  assert.equal(
    isReducedMotionPreferred({
      win: { matchMedia: () => ({ matches: false }) },
      doc: { documentElement: { dataset: { motionLevel: "reduced" } } },
    }),
    true,
  );
  assert.equal(
    isReducedMotionPreferred({
      win: { matchMedia: () => ({ matches: false }) },
      doc: { documentElement: { getAttribute: (name) => (name === "data-motion-level" ? "reduced" : null) } },
    }),
    true,
  );
  assert.equal(
    isReducedMotionPreferred({
      win: { matchMedia: () => ({ matches: false }) },
      doc: { documentElement: { dataset: { motionLevel: "full" } } },
    }),
    false,
  );

  const plan = planHeightMotionTransitions({
    armed: true,
    triggerIndex: 0,
    reducedMotion: true,
    prevRects: [
      { key: "t0", index: 0, top: 0, height: 50 },
      { key: "t1", index: 1, top: 60, height: 80 },
    ],
    nextRects: [
      { key: "t0", index: 0, top: 0, height: 180 },
      { key: "t1", index: 1, top: 190, height: 80 },
    ],
  });
  assert.deepEqual(plan, { siblings: [], reveal: null });
});

test("5. armed expansion plans downward sibling FLIP delta and target clip-path reveal", () => {
  const plan = planHeightMotionTransitions({
    armed: true,
    triggerIndex: 1,
    reducedMotion: false,
    prevRects: [
      { key: "t0", index: 0, top: 0, height: 60 },
      { key: "t1", index: 1, top: 70, height: 80 },
      { key: "t2", index: 2, top: 160, height: 90 },
      { key: "t3", index: 3, top: 260, height: 70 },
    ],
    nextRects: [
      { key: "t0", index: 0, top: 0, height: 60 },
      { key: "t1", index: 1, top: 70, height: 200 },
      { key: "t2", index: 2, top: 280, height: 90 },
      { key: "t3", index: 3, top: 380, height: 70 },
    ],
  });

  assert.equal(plan.siblings.length, 2);
  assert.deepEqual(plan.siblings[0], {
    key: "t2",
    index: 2,
    fromY: -120,
    toY: 0,
    keyframes: [{ transform: "translateY(-120px)" }, { transform: "translateY(0)" }],
    duration: FLIP_DURATION_MS,
    easing: FLIP_EASING,
  });
  assert.deepEqual(plan.siblings[1], {
    key: "t3",
    index: 3,
    fromY: -120,
    toY: 0,
    keyframes: [{ transform: "translateY(-120px)" }, { transform: "translateY(0)" }],
    duration: FLIP_DURATION_MS,
    easing: FLIP_EASING,
  });

  assert.deepEqual(plan.reveal, {
    key: "t1",
    index: 1,
    prevHeight: 80,
    nextHeight: 200,
    hiddenBottomPx: 120,
    keyframes: [{ clipPath: "inset(0 0 120px 0)" }, { clipPath: "inset(0 0 0 0)" }],
    duration: FLIP_DURATION_MS,
    easing: FLIP_EASING,
  });
});

test("6. armed collapse slides siblings upward with positive fromY and never applies reverse clip-path", () => {
  const plan = planHeightMotionTransitions({
    armed: true,
    triggerIndex: 1,
    reducedMotion: false,
    prevRects: [
      { key: "t0", index: 0, top: 0, height: 60 },
      { key: "t1", index: 1, top: 70, height: 220 },
      { key: "t2", index: 2, top: 300, height: 90 },
    ],
    nextRects: [
      { key: "t0", index: 0, top: 0, height: 60 },
      { key: "t1", index: 1, top: 70, height: 80 },
      { key: "t2", index: 2, top: 160, height: 90 },
    ],
  });

  assert.equal(plan.reveal, null);
  assert.equal(plan.siblings.length, 1);
  assert.equal(plan.siblings[0].key, "t2");
  assert.equal(plan.siblings[0].fromY, 140);
  assert.deepEqual(plan.siblings[0].keyframes, [
    { transform: "translateY(140px)" },
    { transform: "translateY(0)" },
  ]);
});

test("7. ignores sub-pixel sibling shifts (< 1px) and tiny height jitter (<= 2px)", () => {
  const plan = planHeightMotionTransitions({
    armed: true,
    reducedMotion: false,
    prevRects: [
      { key: "t0", index: 0, top: 0, height: 100 },
      { key: "t1", index: 1, top: 110, height: 80 },
    ],
    nextRects: [
      { key: "t0", index: 0, top: 0, height: 102 },
      { key: "t1", index: 1, top: 110.8, height: 80 },
    ],
  });

  assert.deepEqual(plan, { siblings: [], reveal: null });
});

test("8. without triggerIndex picks the largest growing turn for clip-path reveal", () => {
  const plan = planHeightMotionTransitions({
    armed: true,
    reducedMotion: false,
    prevRects: [
      { key: "t0", index: 0, top: 0, height: 50 },
      { key: "t1", index: 1, top: 60, height: 50 },
    ],
    nextRects: [
      { key: "t0", index: 0, top: 0, height: 65 },
      { key: "t1", index: 1, top: 75, height: 160 },
    ],
  });

  assert.equal(plan.reveal?.key, "t1");
  assert.equal(plan.reveal?.hiddenBottomPx, 110);
  assert.equal(plan.siblings.length, 1);
  assert.equal(plan.siblings[0].key, "t1");
  assert.equal(plan.siblings[0].fromY, -15);
});

test("9. single ResizeObserver batches multi-row measurements before applying FLIP & reveal", () => {
  const { FakeResizeObserver, instances } = createFakeResizeObserverEnv();
  let now = 100;
  const batches = [];
  const appliedPlans = [];

  const row0 = createFakeRowElement("t0", 0, 60);
  const row1 = createFakeRowElement("t1", 70, 80);
  const row2 = createFakeRowElement("t2", 160, 90);

  const controller = createHeightMotionController({
    ResizeObserverCtor: FakeResizeObserver,
    now: () => now,
    isReducedMotion: () => false,
    onMeasureBatch(entries) {
      batches.push(entries);
      // 模拟虚拟列表在当帧同步更新后续行偏移
      row2.rect.top = row1.rect.top + row1.rect.height + 10;
    },
    onPlanApplied(plan) {
      appliedPlans.push(plan);
    },
  });

  controller.observeItem(0, "t0", row0);
  controller.observeItem(1, "t1", row1);
  controller.observeItem(2, "t2", row2);

  // 全列表仅创建唯一一个 ResizeObserver 实例
  assert.equal(instances.length, 1);
  assert.equal(instances[0].observed.size, 3);
  assert.equal(controller.getObservedCount(), 3);

  // 用户点击展开 row1（armed 窗口内）
  controller.arm(1);
  assert.equal(controller.isArmed(), true);

  now = 140;
  row0.rect.height = 72; // 同帧顺带微调
  row1.rect.height = 200; // 主展开目标
  instances[0].emit([row1, row0, row1]); // 含重复 entry 验证去重与批量合并

  assert.equal(batches.length, 1);
  assert.deepEqual(
    batches[0].map((e) => ({ key: e.key, prevHeight: e.prevHeight, nextHeight: e.nextHeight })),
    [
      { key: "t0", prevHeight: 60, nextHeight: 72 },
      { key: "t1", prevHeight: 80, nextHeight: 200 },
    ],
  );

  // 武装状态在一次有效测量批次后自动消耗
  assert.equal(controller.isArmed(), false);

  // 验证 FLIP 与 clip-path 通过 WAAPI 执行
  assert.equal(row2.animations.length, 1);
  assert.deepEqual(row2.animations[0].keyframes, [
    { transform: "translateY(-120px)" },
    { transform: "translateY(0)" },
  ]);
  assert.equal(row2.animations[0].options.id, FLIP_ANIMATION_ID);
  assert.equal(row2.animations[0].options.duration, FLIP_DURATION_MS);
  assert.equal(row2.animations[0].options.easing, FLIP_EASING);

  assert.equal(row1.animations.length, 1);
  assert.deepEqual(row1.animations[0].keyframes, [
    { clipPath: "inset(0 0 120px 0)" },
    { clipPath: "inset(0 0 0 0)" },
  ]);
  assert.equal(row1.animations[0].options.id, REVEAL_ANIMATION_ID);
  assert.equal(appliedPlans.length, 1);
  assert.equal(appliedPlans[0].siblings.length, 1);
  assert.equal(appliedPlans[0].reveal?.key, "t1");
});

test("10. unarmed streaming resize updates virtual list synchronously with zero WAAPI animations", () => {
  const { FakeResizeObserver, instances } = createFakeResizeObserverEnv();
  let now = 500;
  let batchCount = 0;

  const row0 = createFakeRowElement("t0", 0, 80);
  const row1 = createFakeRowElement("t1", 90, 60);

  const controller = createHeightMotionController({
    ResizeObserverCtor: FakeResizeObserver,
    now: () => now,
    isReducedMotion: () => false,
    onMeasureBatch() {
      batchCount += 1;
      row1.rect.top = row0.rect.height + 10;
    },
  });

  controller.observeItem(0, "t0", row0);
  controller.observeItem(1, "t1", row1);

  // 未武装直接流式增长
  row0.rect.height = 140;
  instances[0].emit([row0]);

  assert.equal(batchCount, 1);
  assert.equal(row1.rect.top, 150);
  assert.equal(row0.animations.length, 0);
  assert.equal(row1.animations.length, 0);

  // 武装后超过 150ms 窗口再增长，同样按未武装处理
  controller.arm(0);
  now = 500 + ARM_WINDOW_MS + 1;
  assert.equal(controller.isArmed(), false);
  row0.rect.height = 190;
  instances[0].emit([row0]);

  assert.equal(batchCount, 2);
  assert.equal(row1.rect.top, 200);
  assert.equal(row0.animations.length, 0);
  assert.equal(row1.animations.length, 0);
});

test("11. controller respects live app-level data-motion-level='reduced' without animating", () => {
  const { FakeResizeObserver, instances } = createFakeResizeObserverEnv();
  const doc = { documentElement: { dataset: { motionLevel: "full" } } };
  const win = { matchMedia: () => ({ matches: false }) };
  let now = 10;

  const row0 = createFakeRowElement("t0", 0, 60);
  const row1 = createFakeRowElement("t1", 70, 60);

  const controller = createHeightMotionController({
    ResizeObserverCtor: FakeResizeObserver,
    now: () => now,
    win,
    doc,
    onMeasureBatch() {
      row1.rect.top = row0.rect.height + 10;
    },
  });

  controller.observeItem(0, "t0", row0);
  controller.observeItem(1, "t1", row1);

  // 运行时切到应用级低动效
  doc.documentElement.dataset.motionLevel = "reduced";
  controller.arm(0);
  now = 30;
  row0.rect.height = 160;
  instances[0].emit([row0]);

  assert.equal(row1.rect.top, 170);
  assert.equal(row0.animations.length, 0);
  assert.equal(row1.animations.length, 0);
});

test("12. rapid toggle cancels in-flight animations before starting new ones", () => {
  const { FakeResizeObserver, instances } = createFakeResizeObserverEnv();
  let now = 200;

  const row0 = createFakeRowElement("t0", 0, 60);
  const row1 = createFakeRowElement("t1", 70, 60);

  const controller = createHeightMotionController({
    ResizeObserverCtor: FakeResizeObserver,
    now: () => now,
    isReducedMotion: () => false,
    onMeasureBatch() {
      row1.rect.top = row0.rect.height + 10;
    },
  });

  controller.observeItem(0, "t0", row0);
  controller.observeItem(1, "t1", row1);

  // 第 1 次点击：展开
  controller.arm(0);
  now = 220;
  row0.rect.height = 180;
  instances[0].emit([row0]);

  assert.equal(row0.animations.length, 1);
  assert.equal(row1.animations.length, 1);
  assert.equal(row0.animations[0].cancelled, false);
  assert.equal(row1.animations[0].cancelled, false);

  // 第 2 次点击：动画尚未结束时立刻收起
  now = 280;
  controller.arm(0);
  now = 295;
  row0.rect.height = 60;
  instances[0].emit([row0]);

  // 旧的 reveal 与 FLIP 动画必须已被安全 cancel，避免叠加鬼畜
  assert.equal(row0.animations[0].cancelled, true);
  assert.equal(row1.animations[0].cancelled, true);
  // 收起不追加新 reveal，只对 row1 施加向上回滑 FLIP
  assert.equal(row0.animations.length, 1);
  assert.equal(row1.animations.length, 2);
  assert.deepEqual(row1.animations[1].keyframes, [
    { transform: "translateY(120px)" },
    { transform: "translateY(0)" },
  ]);
});

test("13. gracefully skips animation when element lacks WAAPI el.animate", () => {
  const { FakeResizeObserver, instances } = createFakeResizeObserverEnv();
  let now = 100;
  let measured = 0;

  const row0 = createFakeRowElement("t0", 0, 50, { supportAnimate: false });
  const row1 = createFakeRowElement("t1", 60, 50, { supportAnimate: false });

  const controller = createHeightMotionController({
    ResizeObserverCtor: FakeResizeObserver,
    now: () => now,
    isReducedMotion: () => false,
    onMeasureBatch() {
      measured += 1;
      row1.rect.top = row0.rect.height + 10;
    },
  });

  controller.observeItem(0, "t0", row0);
  controller.observeItem(1, "t1", row1);

  controller.arm(0);
  now = 120;
  row0.rect.height = 140;
  assert.doesNotThrow(() => instances[0].emit([row0]));
  assert.equal(measured, 1);
  assert.equal(row1.rect.top, 150);
});

test("14. unobserveItem and dispose disconnect observer, cancel active animations, and prevent leaks", () => {
  const { FakeResizeObserver, instances } = createFakeResizeObserverEnv();
  let now = 0;

  const row0 = createFakeRowElement("t0", 0, 50);
  const row1 = createFakeRowElement("t1", 60, 50);
  const row2 = createFakeRowElement("t2", 120, 50);

  const controller = createHeightMotionController({
    ResizeObserverCtor: FakeResizeObserver,
    now: () => now,
    isReducedMotion: () => false,
    onMeasureBatch() {
      row1.rect.top = row0.rect.height + 10;
      row2.rect.top = row1.rect.top + row1.rect.height + 10;
    },
  });

  controller.observeItem(0, "t0", row0);
  controller.observeItem(1, "t1", row1);
  controller.observeItem(2, "t2", row2);

  controller.arm(0);
  now = 20;
  row0.rect.height = 150;
  instances[0].emit([row0]);

  assert.equal(row0.animations[0].cancelled, false);
  assert.equal(row1.animations[0].cancelled, false);
  assert.equal(row2.animations[0].cancelled, false);

  // 卸载单个节点：unobserve 并 cancel 其进行中动画
  controller.unobserveItem("t1");
  assert.equal(row1.animations[0].cancelled, true);
  assert.equal(instances[0].unobserveCalls.includes(row1), true);
  assert.equal(controller.getObservedCount(), 2);

  // dispose 彻底断开观察器、取消所有剩余动画并清空内部状态
  controller.dispose();
  assert.equal(instances[0].disconnected, true);
  assert.equal(row0.animations[0].cancelled, true);
  assert.equal(row2.animations[0].cancelled, true);
  assert.equal(controller.getObservedCount(), 0);
  assert.equal(controller.isArmed(), false);

  // dispose 幂等且后续 observeItem / arm 无副作用
  controller.dispose();
  controller.observeItem(0, "t0", row0);
  controller.arm(0);
  assert.equal(controller.getObservedCount(), 0);
  assert.equal(controller.isArmed(), false);
});

test("15. streaming resize on another turn during arm(triggerIndex) does not consume arm or animate streaming", () => {
  const { FakeResizeObserver, instances } = createFakeResizeObserverEnv();
  let now = 100;
  const plans = [];

  const row0 = createFakeRowElement("t0", 0, 60);
  const row1 = createFakeRowElement("t1", 70, 80);
  const row2 = createFakeRowElement("t2", 160, 90);
  const row5 = createFakeRowElement("t5", 500, 60);
  const row6 = createFakeRowElement("t6", 570, 60);

  const relayout = () => {
    row1.rect.top = row0.rect.top + row0.rect.height + 10;
    row2.rect.top = row1.rect.top + row1.rect.height + 10;
    row5.rect.top = row2.rect.top + row2.rect.height + 250;
    row6.rect.top = row5.rect.top + row5.rect.height + 10;
  };

  const controller = createHeightMotionController({
    ResizeObserverCtor: FakeResizeObserver,
    now: () => now,
    isReducedMotion: () => false,
    onMeasureBatch() {
      relayout();
    },
    onPlanApplied(plan) {
      plans.push(plan);
    },
  });

  controller.observeItem(0, "t0", row0);
  controller.observeItem(1, "t1", row1);
  controller.observeItem(2, "t2", row2);
  controller.observeItem(5, "t5", row5);
  controller.observeItem(6, "t6", row6);

  // 用户点击历史回合 1 触发武装
  controller.arm(1);
  assert.equal(controller.isArmed(), true);

  // 10ms 后末尾流式回合 5 先触发 ResizeObserver（不含 index=1）
  now = 110;
  row5.rect.height = 110; // +50px 流式吐字
  instances[0].emit([row5]);

  // 必须按未武装同步更新，绝不对流式增长施加 FLIP 或 reveal，且保留武装态
  assert.equal(controller.isArmed(), true);
  assert.equal(row6.rect.top, 620);
  assert.equal(row5.animations.length, 0);
  assert.equal(row6.animations.length, 0);
  assert.deepEqual(plans[0], { siblings: [], reveal: null });

  // 再过 15ms，目标回合 1 真正展开（+120px）
  now = 125;
  row1.rect.height = 200;
  instances[0].emit([row1]);

  // 此时才消费武装态，并仅对回合 1 展开造成的 -120px 位移施加 FLIP（绝不混入先前的 +50px 流式差值）
  assert.equal(controller.isArmed(), false);
  assert.equal(row1.animations.length, 1);
  assert.deepEqual(row1.animations[0].keyframes, [
    { clipPath: "inset(0 0 120px 0)" },
    { clipPath: "inset(0 0 0 0)" },
  ]);
  assert.equal(row2.animations.length, 1);
  assert.deepEqual(row2.animations[0].keyframes, [
    { transform: "translateY(-120px)" },
    { transform: "translateY(0)" },
  ]);
  assert.equal(row5.animations.length, 1);
  assert.deepEqual(row5.animations[0].keyframes, [
    { transform: "translateY(-120px)" },
    { transform: "translateY(0)" },
  ]);
  assert.equal(row6.animations.length, 1);
  assert.deepEqual(row6.animations[0].keyframes, [
    { transform: "translateY(-120px)" },
    { transform: "translateY(0)" },
  ]);
});

test("16. unarmed streaming hot path does not call getBoundingClientRect on unchanged sibling rows", () => {
  const { FakeResizeObserver, instances } = createFakeResizeObserverEnv();

  const row0 = createFakeRowElement("t0", 0, 60);
  const row1 = createFakeRowElement("t1", 70, 80);
  const row2 = createFakeRowElement("t2", 160, 90);
  const row3 = createFakeRowElement("t3", 260, 70);

  const controller = createHeightMotionController({
    ResizeObserverCtor: FakeResizeObserver,
    isReducedMotion: () => false,
    onMeasureBatch() {
      row3.rect.top = row2.rect.top + row2.rect.height + 10;
    },
  });

  controller.observeItem(0, "t0", row0);
  controller.observeItem(1, "t1", row1);
  controller.observeItem(2, "t2", row2);
  controller.observeItem(3, "t3", row3);

  // 清零初始化 observe 阶段的计数
  row0.rectReadCount = 0;
  row1.rectReadCount = 0;
  row2.rectReadCount = 0;
  row3.rectReadCount = 0;

  // 连续 3 帧未武装流式吐字，仅 row2 高度变化
  row2.rect.height = 110;
  instances[0].emit([row2]);
  row2.rect.height = 135;
  instances[0].emit([row2]);
  row2.rect.height = 160;
  instances[0].emit([row2]);

  // 未变更的兄弟节点零 getBoundingClientRect() 调用，杜绝热路径全量布局回流
  assert.equal(row0.rectReadCount, 0);
  assert.equal(row1.rectReadCount, 0);
  assert.equal(row3.rectReadCount, 0);
  assert.equal(row2.rectReadCount, 3);
});

test("17. optional composite option passes through to sibling FLIP WAAPI animation", () => {
  const { FakeResizeObserver, instances } = createFakeResizeObserverEnv();
  let now = 50;

  const row0 = createFakeRowElement("t0", 0, 60);
  const row1 = createFakeRowElement("t1", 70, 60);

  const controller = createHeightMotionController({
    ResizeObserverCtor: FakeResizeObserver,
    now: () => now,
    isReducedMotion: () => false,
    composite: "add",
    onMeasureBatch() {
      row1.rect.top = row0.rect.height + 10;
    },
  });

  controller.observeItem(0, "t0", row0);
  controller.observeItem(1, "t1", row1);

  controller.arm(0);
  now = 70;
  row0.rect.height = 140;
  instances[0].emit([row0]);

  assert.equal(row1.animations.length, 1);
  assert.equal(row1.animations[0].options.composite, "add");
  assert.equal(row0.animations.length, 1);
  assert.equal(row0.animations[0].options.composite, undefined);
});

test("18. reportInitialMeasurements reports initial height once even with zero delta without triggering FLIP", () => {
  const { FakeResizeObserver, instances } = createFakeResizeObserverEnv();
  const batches = [];
  const plans = [];
  const now = 100;

  const row0 = createFakeRowElement("t0", 0, 128);
  const row1 = createFakeRowElement("t1", 128, 96);

  const controller = createHeightMotionController({
    ResizeObserverCtor: FakeResizeObserver,
    now: () => now,
    isReducedMotion: () => false,
    reportInitialMeasurements: true,
    onMeasureBatch(entries) {
      batches.push(entries.map((e) => ({ key: e.key, nextHeight: e.nextHeight })));
    },
    onPlanApplied(plan) {
      plans.push(plan);
    },
  });

  controller.observeItem(0, "t0", row0);
  controller.observeItem(1, "t1", row1);

  // First ResizeObserver callback has delta === 0 vs observeItem(), must still report initial size once.
  controller.arm(0);
  instances[0].emit([row0, row1]);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], [
    { key: "t0", nextHeight: 128 },
    { key: "t1", nextHeight: 96 },
  ]);
  assert.equal(row0.animations.length, 0);
  assert.equal(row1.animations.length, 0);
  assert.equal(controller.isArmed(now), true);

  // Second callback with unchanged heights must be ignored.
  instances[0].emit([row0, row1]);
  assert.equal(batches.length, 1);
  assert.equal(plans.length, 1);
});

test("19. measureAllMounted batch-reports all observed non-zero heights for width invalidation recovery", () => {
  const { FakeResizeObserver } = createFakeResizeObserverEnv();
  const batches = [];

  const row0 = createFakeRowElement("t0", 0, 84);
  const row1 = createFakeRowElement("t1", 84, 210);
  const rowZero = createFakeRowElement("t2", 294, 0);

  const controller = createHeightMotionController({
    ResizeObserverCtor: FakeResizeObserver,
    onMeasureBatch(entries) {
      batches.push(entries.map((e) => ({ index: e.index, key: e.key, nextHeight: e.nextHeight })));
    },
  });

  controller.observeItem(1, "t1", row1);
  controller.observeItem(0, "t0", row0);
  controller.observeItem(2, "t2", rowZero);

  controller.measureAllMounted();
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], [
    { index: 0, key: "t0", nextHeight: 84 },
    { index: 1, key: "t1", nextHeight: 210 },
  ]);
});

test("20. re-arming same trigger after synchronous DOM mutation preserves pre-mutation snapshot and still updates layout + FLIP", () => {
  const { FakeResizeObserver, instances } = createFakeResizeObserverEnv();
  let now = 500;
  const batches = [];
  const row0 = createFakeRowElement("t0", 0, 100);
  const row1 = createFakeRowElement("t1", 100, 80);

  const controller = createHeightMotionController({
    ResizeObserverCtor: FakeResizeObserver,
    now: () => now,
    isReducedMotion: () => false,
    onMeasureBatch(entries) {
      batches.push(entries);
      row1.rect.top = row0.rect.height;
    },
  });

  controller.observeItem(0, "t0", row0);
  controller.observeItem(1, "t1", row1);

  // First arm before DOM mutation (click capture / first folds.write)
  controller.arm(0);
  // Synchronous DOM expansion happens immediately
  row0.rect.height = 160;
  // Second arm in the same click burst (e.g. writeTurnFoldOpen's second folds.write)
  controller.arm(0);

  now = 516;
  instances[0].emit([row0]);

  assert.equal(batches.length, 1);
  assert.equal(batches[0][0].prevHeight, 100);
  assert.equal(batches[0][0].nextHeight, 160);
  assert.equal(batches[0][0].deltaHeight, 60);
  assert.equal(row1.animations.length, 1);
  assert.deepEqual(row1.animations[0].keyframes, [
    { transform: "translateY(-60px)" },
    { transform: "translateY(0)" },
  ]);
});

test("21. reportInitialMeasurements reports 0px for laid-out empty slot while skipping 0x0 hidden element", () => {
  const { FakeResizeObserver, instances } = createFakeResizeObserverEnv();
  const batches = [];
  const emptyLaidOut = {
    rect: { top: 0, height: 0 },
    childElementCount: 0,
    getBoundingClientRect: () => ({ top: 0, height: 0, width: 760 }),
  };
  const hiddenDetached = {
    rect: { top: 0, height: 0 },
    childElementCount: 0,
    getBoundingClientRect: () => ({ top: 0, height: 0, width: 0 }),
  };

  const controller = createHeightMotionController({
    ResizeObserverCtor: FakeResizeObserver,
    reportInitialMeasurements: true,
    onMeasureBatch(entries) {
      batches.push(entries.map((e) => ({ key: e.key, nextHeight: e.nextHeight })));
    },
  });

  controller.observeItem(0, "empty-laid-out", emptyLaidOut);
  controller.observeItem(1, "hidden-zero", hiddenDetached);
  instances[0].emit([emptyLaidOut, hiddenDetached]);

  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], [{ key: "empty-laid-out", nextHeight: 0 }]);
});
