export function isCompositionKey(
  event: Pick<KeyboardEvent, "isComposing" | "keyCode">,
  composing = false,
): boolean {
  return composing || event.isComposing || event.keyCode === 229;
}
