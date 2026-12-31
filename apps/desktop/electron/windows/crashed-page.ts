import type { WebContents } from "electron";

/** A page that crashes again this soon would likely go on like that. */
const LIMIT_MS = 60_000;

interface CrashedPageOptions {
  readonly url: string;
  /** Whether the app is on its way out. */
  readonly isLeaving: () => boolean;
  readonly now?: () => number;
}

export interface CrashedPage {
  /**
   * What the window has or gets: the app, the sentence with its button, or nothing more until
   * somebody reloads it.
   */
  readonly shows: () => "app" | "sentence" | "nothing";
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
): CrashedPage {
  let reopenedAt = Number.NEGATIVE_INFINITY;
  let shows: ReturnType<CrashedPage["shows"]> = "app";

  const isSentence = (address: string) => new URL(address).searchParams.get("crashed") === "again";
  const open = (crashed: "once" | "again") => {
    contents.loadURL(`${url}?crashed=${crashed}`).catch((error: unknown) => {
      console.error("[crashed-page] opening the page again failed", error);
    });
  };

  contents.on("did-start-navigation", ({ url: address, isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) shows = isSentence(address) ? "sentence" : "app";
  });
  contents.on("render-process-gone", () => {
    if (shows === "sentence") shows = "nothing";
    // Electron is still clearing the old page away while it tells of this.
    setImmediate(() => {
      if (contents.isDestroyed() || isLeaving() || shows !== "app") return;
      if (now() - reopenedAt < LIMIT_MS) {
        open("again");
      } else {
        reopenedAt = now();
        open("once");
      }
    });
  });
  return { shows: () => shows };
}
