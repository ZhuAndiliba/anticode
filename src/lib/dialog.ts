export function isBackdropClick(e: MouseEvent & { currentTarget: HTMLDialogElement }): boolean {
  if (e.target !== e.currentTarget) return false;
  const rect = e.currentTarget.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return true;
  return (
    e.clientX < rect.left ||
    e.clientX > rect.right ||
    e.clientY < rect.top ||
    e.clientY > rect.bottom
  );
}
