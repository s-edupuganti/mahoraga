const OPEN_SETUP = "mahoraga:open-setup";

/** Shows first-launch setup again, over whatever view is open. */
export function openSetup(): void {
  window.dispatchEvent(new Event(OPEN_SETUP));
}

export function onOpenSetup(listener: () => void): () => void {
  window.addEventListener(OPEN_SETUP, listener);
  return () => window.removeEventListener(OPEN_SETUP, listener);
}
