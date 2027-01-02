import type { KeyboardEvent, RefObject } from "react";

export const APP_WINDOW = "[aria-modal='true']";
/** The windows of the app that a question waits under, such as the command window: see `useWaits`. */
export const COVERING_WINDOW = `${APP_WINDOW}:not([data-waits='true'])`;

function getFocusableElements(dialog: HTMLElement): HTMLElement[] {
  return Array.from(
    dialog.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((element) => !element.hasAttribute("disabled") && !element.getAttribute("aria-hidden"));
}

export function trapDialogFocus(
  event: KeyboardEvent<HTMLElement>,
  dialog: HTMLElement | null,
): void {
  if (!dialog) {
    return;
  }

  const focusable = getFocusableElements(dialog);

  if (focusable.length === 0) {
    event.preventDefault();
    return;
  }

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && active === first) {
    event.preventDefault();
    last?.focus();
    return;
  }
  if (!event.shiftKey && active === last) {
    event.preventDefault();
    first?.focus();
  }
}

/** Gives `box` the keyboard with the next frame, unless a window of the app lies over it. */
export function focusUnderWindows(box: RefObject<HTMLElement | null>): void {
  requestAnimationFrame(() => {
    if (!restoreTopmostDialogFocus()) box.current?.focus();
  });
}

export function restoreTopmostDialogFocus(): boolean {
  const last = (windows: string) =>
    Array.from(document.querySelectorAll<HTMLElement>(windows)).at(-1);
  const covering = last(COVERING_WINDOW);
  const dialog = covering ?? last(APP_WINDOW);
  if (!dialog) {
    return false;
  }
  if (!dialog.contains(document.activeElement)) {
    // In a window that waits, the first button would take back what it waits for.
    ((covering && getFocusableElements(covering)[0]) ?? dialog).focus();
  }
  return true;
}
