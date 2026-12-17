export function isCompositionKey(
  event: Pick<KeyboardEvent, "isComposing" | "keyCode">,
  composing = false,
): boolean {
  return composing || event.isComposing || event.keyCode === 229;
}

type ComposerKey = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">;

export function composerEnterSends(event: ComposerKey, shortcut?: "enter" | "ctrl_enter"): boolean {
  return event.key === "Enter" && (shortcut === "ctrl_enter" ? event.ctrlKey || event.metaKey : !event.shiftKey);
}

export function autocompleteConfirmation(
  event: ComposerKey,
  selected: "slash" | "mention" | "conversation" | undefined,
  lookup: { loading: boolean; retained?: boolean } | undefined,
  shortcut?: "enter" | "ctrl_enter",
): "accept" | "wait" | undefined {
  const tab = event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
  if (event.key !== "Enter" && !tab) return;
  const stale = selected === "mention" && lookup?.retained;
  if (selected && !stale) return "accept";
  if ((stale || lookup?.loading) && (tab || composerEnterSends(event, shortcut))) return "wait";
}
