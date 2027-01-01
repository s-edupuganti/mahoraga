const OPEN_SETUP = "mahoraga:open-setup";

/** In `localStorage` once the person has left first-launch setup. */
export const SETUP_DONE_KEY = "mahoraga.setup.done";

/** Shows first-launch setup again, over whatever view is open. */
export function openSetup(): void {
  window.dispatchEvent(new Event(OPEN_SETUP));
}

export function onOpenSetup(listener: () => void): () => void {
  window.addEventListener(OPEN_SETUP, listener);
  return () => window.removeEventListener(OPEN_SETUP, listener);
}
