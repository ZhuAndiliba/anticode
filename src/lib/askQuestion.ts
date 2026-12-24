export type AskQuestionOption = {
  id: string;
  text: string;
};

export type AskQuestionEntry = {
  question: string;
  options: AskQuestionOption[];
  isMultiSelect?: boolean;
};

export type AskQuestionDraft = {
  selectedOptionIds: string[];
  writeInResponse: string;
  skipped: boolean;
};

export type AskQuestionResponseEntry = {
  question: string;
  options: AskQuestionOption[];
  isMultiSelect: boolean;
  selectedOptionIds: string[];
  writeInResponse: string;
  skipped: boolean;
};

export function emptyAskQuestionDraft(): AskQuestionDraft {
  return { selectedOptionIds: [], writeInResponse: "", skipped: false };
}

export function createAskQuestionDrafts(
  questions: readonly AskQuestionEntry[],
): AskQuestionDraft[] {
  return questions.map(() => emptyAskQuestionDraft());
}

export function toggleAskQuestionOption(
  question: AskQuestionEntry,
  draft: AskQuestionDraft,
  optionId: string,
): AskQuestionDraft {
  if (question.isMultiSelect) {
    const exists = draft.selectedOptionIds.includes(optionId);
    const nextIds = exists
      ? draft.selectedOptionIds.filter((id) => id !== optionId)
      : [...draft.selectedOptionIds, optionId];
    return {
      selectedOptionIds: nextIds,
      writeInResponse: draft.writeInResponse,
      skipped: false,
    };
  }
  return {
    selectedOptionIds: [optionId],
    writeInResponse: "",
    skipped: false,
  };
}

export function setAskQuestionWriteIn(
  question: AskQuestionEntry,
  draft: AskQuestionDraft,
  text: string,
): AskQuestionDraft {
  const hasText = text.trim().length > 0;
  return {
    selectedOptionIds: !question.isMultiSelect && hasText ? [] : draft.selectedOptionIds,
    writeInResponse: text,
    skipped: hasText ? false : draft.skipped,
  };
}

export function toggleAskQuestionSkip(draft: AskQuestionDraft): AskQuestionDraft {
  if (draft.skipped) {
    return { ...draft, skipped: false };
  }
  return { selectedOptionIds: [], writeInResponse: "", skipped: true };
}

export function isAskQuestionAnswered(draft: AskQuestionDraft | undefined): boolean {
  if (!draft) return false;
  return (
    draft.skipped ||
    draft.selectedOptionIds.length > 0 ||
    draft.writeInResponse.trim().length > 0
  );
}

export function canSubmitAskQuestions(
  questions: readonly AskQuestionEntry[],
  drafts: readonly AskQuestionDraft[],
): boolean {
  if (questions.length === 0) return false;
  return questions.every((_, idx) => isAskQuestionAnswered(drafts[idx]));
}

export function buildAskQuestionResponses(
  questions: readonly AskQuestionEntry[],
  drafts: readonly AskQuestionDraft[],
): AskQuestionResponseEntry[] {
  return questions.map((question, idx) => {
    const draft = drafts[idx] ?? emptyAskQuestionDraft();
    const writeIn = draft.skipped ? "" : draft.writeInResponse.trim();
    const selected = draft.skipped ? [] : [...draft.selectedOptionIds];
    return {
      question: question.question,
      options: question.options.map((opt) => ({ id: opt.id, text: opt.text })),
      isMultiSelect: Boolean(question.isMultiSelect),
      selectedOptionIds: selected,
      writeInResponse: writeIn,
      skipped: draft.skipped || (selected.length === 0 && writeIn.length === 0),
    };
  });
}
