export type ReadingAnchor = { id: string; offset: number };
export type ReadingPosition =
  | { kind: "bottom" }
  | { kind: "anchor"; anchor?: ReadingAnchor }
  | { kind: "prompt"; id: string };

export function messageReadingIds(messages: readonly { role: string; stepIndex?: number }[]): string[] {
  let step = "start";
  let ordinal = 0;
  return messages.map((message) => {
    if (message.stepIndex != null) {
      step = String(message.stepIndex);
      ordinal = 0;
      return `${message.role}:${step}`;
    }
    return `${message.role}:${step}:${ordinal++}`;
  });
}

export function readingScrollPlan(
  position: ReadingPosition,
  explicitId: string | undefined,
  offsetOf: (id: string) => number | undefined,
  bottom: number,
): { delta: number; jumped?: true; stopAtPrompt?: true } | undefined {
  if (explicitId) {
    const offset = offsetOf(explicitId);
    if (offset !== undefined) return { delta: offset, jumped: true };
  }
  if (position.kind === "anchor") {
    const offset = position.anchor && offsetOf(position.anchor.id);
    if (offset !== undefined && position.anchor) return { delta: offset - position.anchor.offset };
    return;
  }
  if (position.kind === "prompt") {
    const offset = offsetOf(position.id);
    if (offset !== undefined && offset <= bottom) return { delta: Math.max(0, offset), stopAtPrompt: true };
  }
  return { delta: bottom };
}

export type ConversationLocation = { host: string; project: string; cascade: string };

export function sameConversation(a: ConversationLocation, b: ConversationLocation) {
  return a.host === b.host && a.project === b.project && a.cascade === b.cascade;
}

export function visitConversation(
  locations: readonly ConversationLocation[],
  index: number,
  current: ConversationLocation,
  next: ConversationLocation,
) {
  if (!current.host) return { locations: [next], index: 0 };
  const stack = [...locations.slice(0, Math.max(0, index)), current, next].slice(-100);
  return { locations: stack, index: stack.length - 1 };
}

export type ReadingFolds = { read: (key: string) => boolean; write: (key: string, open: boolean) => void };

export function childReadingFolds(parent: ReadingFolds | undefined, prefix: string): ReadingFolds | undefined {
  if (!parent) return;
  return {
    read: (key) => parent.read(`${prefix}/${key}`),
    write: (key, open) => parent.write(`${prefix}/${key}`, open),
  };
}
