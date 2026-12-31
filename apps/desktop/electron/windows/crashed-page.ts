import type { WebContents } from "electron";

/** A page that crashes again this soon would likely go on like that. */
const LIMIT_MS = 60_000;

interface CrashedPageOptions {
  readonly url: string;
  /** Whether the app is on its way out. */
  readonly isLeaving: () => boolean;
  readonly now?: () => number;
}

/**
 * Opens a window's page again after its process ended. Why it ended makes no difference: the
 * window is empty until then, and opening the page touches nothing that runs. The page learns from
 * its address that it is back (`?crashed=once`). With `?crashed=again` it shows only a sentence and
 * a button, and if that crashes too, the window is left alone.
 *
 * A page that only hangs is not touched: it can go on with all that it holds.
 */
export function reopenCrashedPage(
  contents: WebContents,
  { url, isLeaving, now = () => performance.now() }: CrashedPageOptions,
): void {
  let reopenedAt = Number.NEGATIVE_INFINITY;
  let showsSentence = false;

  const isSentence = (address: string) => new URL(address).searchParams.get("crashed") === "again";
  const open = (crashed: "once" | "again") => {
    contents.loadURL(`${url}?crashed=${crashed}`).catch((error: unknown) => {
      console.error("[crashed-page] opening the page again failed", error);
    });
  };

  contents.on("did-start-navigation", ({ url: address, isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) showsSentence = isSentence(address);
  });
  contents.on("render-process-gone", () => {
    // Electron is still clearing the old page away while it tells of this.
    setImmediate(() => {
      if (contents.isDestroyed() || isLeaving() || showsSentence) return;
      if (now() - reopenedAt < LIMIT_MS) {
        open("again");
      } else {
        reopenedAt = now();
        open("once");
      }
    });
  });
}
