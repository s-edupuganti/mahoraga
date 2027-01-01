import { useEffect, useState, type RefObject } from "react";
import type { PiDesktopApi } from "../../contracts/ipc";
import { restoreTopmostDialogFocus } from "./dialog-focus";

/** Most of what a window is told to do is done sooner, and then nothing has to come in front of it. */
const WAITS_AFTER_MS = 400;

/**
 * Whether a window of the app has been at work for so long that it seems to wait for something. Put
 * it on the window as `data-waits`. A question then comes in front of the window, because its answer
 * can be what the window waits for. Such a window also has to stay closable.
 */
export function useWaits(isAtWork: boolean, windowRef: RefObject<HTMLElement | null>): boolean {
  const [isLong, setIsLong] = useState(false);
  const waits = isAtWork && isLong;

  useEffect(() => {
    if (!isAtWork) return undefined;
    // The button that was pressed is off now, and Escape has to reach the window all the same.
    windowRef.current?.focus({ preventScroll: true });
    const timer = window.setTimeout(() => setIsLong(true), WAITS_AFTER_MS);
    return () => {
      window.clearTimeout(timer);
      setIsLong(false);
    };
  }, [isAtWork, windowRef]);

  useEffect(() => {
    if (!waits) return undefined;
    // If it is still there it is in front again, to show an error, and takes the keyboard back.
    return () => void restoreTopmostDialogFocus();
  }, [waits]);

  return waits;
}

/**
 * For closing a window that waits. What it waits for is not done if it can still be taken back.
 * Otherwise it goes on, and the window has to stay and say so.
 */
export function takeBackRequest(
  api: PiDesktopApi | undefined,
  onBegun: () => void,
  onTakenBack?: () => void,
): void {
  api?.takeBackRequest().then(
    (isTakenBack) => (isTakenBack ? onTakenBack?.() : onBegun()),
    (error: unknown) => {
      console.error("[renderer] takeBackRequest failed", error);
    },
  );
}
