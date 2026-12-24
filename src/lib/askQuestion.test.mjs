import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAskQuestionResponses,
  canSubmitAskQuestions,
  createAskQuestionDrafts,
  setAskQuestionWriteIn,
  toggleAskQuestionOption,
  toggleAskQuestionSkip,
} from "./askQuestion.ts";

const sampleQuestions = [
  {
    question: "新版本号定为多少？",
    isMultiSelect: false,
    options: [
      { id: "opt_0", text: "0.3.13" },
      { id: "opt_1", text: "0.4.0" },
    ],
  },
  {
    question: "需要同步执行哪些发布步骤？",
    isMultiSelect: true,
    options: [
      { id: "tag", text: "推送标签" },
      { id: "local", text: "更新本地应用" },
    ],
  },
];

test("single-select switches cleanly and write-in clears radio pick", () => {
  let drafts = createAskQuestionDrafts(sampleQuestions);
  assert.equal(canSubmitAskQuestions(sampleQuestions, drafts), false);

  drafts[0] = toggleAskQuestionOption(sampleQuestions[0], drafts[0], "opt_0");
  assert.deepEqual(drafts[0].selectedOptionIds, ["opt_0"]);

  drafts[0] = toggleAskQuestionOption(sampleQuestions[0], drafts[0], "opt_1");
  assert.deepEqual(drafts[0].selectedOptionIds, ["opt_1"]);

  // Typing a custom answer on single-select clears the preset radio option
  drafts[0] = setAskQuestionWriteIn(sampleQuestions[0], drafts[0], "0.5.0-rc1");
  assert.deepEqual(drafts[0].selectedOptionIds, []);
  assert.equal(drafts[0].writeInResponse, "0.5.0-rc1");

  // Picking a preset option again clears the single-select write-in
  drafts[0] = toggleAskQuestionOption(sampleQuestions[0], drafts[0], "opt_1");
  assert.deepEqual(drafts[0].selectedOptionIds, ["opt_1"]);
  assert.equal(drafts[0].writeInResponse, "");
});

test("multi-select keeps multiple picks plus optional write-in and builds exact LS proto payload", () => {
  const drafts = createAskQuestionDrafts(sampleQuestions);
  drafts[0] = toggleAskQuestionOption(sampleQuestions[0], drafts[0], "opt_1");
  drafts[1] = toggleAskQuestionOption(sampleQuestions[1], drafts[1], "tag");
  drafts[1] = toggleAskQuestionOption(sampleQuestions[1], drafts[1], "local");
  drafts[1] = setAskQuestionWriteIn(sampleQuestions[1], drafts[1], " 附带 Release Notes ");

  assert.equal(canSubmitAskQuestions(sampleQuestions, drafts), true);

  // Toggling an already selected option removes it in multi-select
  drafts[1] = toggleAskQuestionOption(sampleQuestions[1], drafts[1], "tag");
  assert.deepEqual(drafts[1].selectedOptionIds, ["local"]);

  const responses = buildAskQuestionResponses(sampleQuestions, drafts);
  assert.deepEqual(responses, [
    {
      question: "新版本号定为多少？",
      options: [
        { id: "opt_0", text: "0.3.13" },
        { id: "opt_1", text: "0.4.0" },
      ],
      isMultiSelect: false,
      selectedOptionIds: ["opt_1"],
      writeInResponse: "",
      skipped: false,
    },
    {
      question: "需要同步执行哪些发布步骤？",
      options: [
        { id: "tag", text: "推送标签" },
        { id: "local", text: "更新本地应用" },
      ],
      isMultiSelect: true,
      selectedOptionIds: ["local"],
      writeInResponse: "附带 Release Notes",
      skipped: false,
    },
  ]);
});

test("skipping a question clears selections and allows submission", () => {
  const drafts = createAskQuestionDrafts(sampleQuestions);
  drafts[0] = toggleAskQuestionOption(sampleQuestions[0], drafts[0], "opt_0");
  drafts[1] = toggleAskQuestionOption(sampleQuestions[1], drafts[1], "tag");
  drafts[1] = toggleAskQuestionSkip(drafts[1]);

  assert.equal(drafts[1].skipped, true);
  assert.deepEqual(drafts[1].selectedOptionIds, []);
  assert.equal(canSubmitAskQuestions(sampleQuestions, drafts), true);

  const responses = buildAskQuestionResponses(sampleQuestions, drafts);
  assert.equal(responses[1].skipped, true);
  assert.deepEqual(responses[1].selectedOptionIds, []);
  assert.equal(responses[1].writeInResponse, "");
});
