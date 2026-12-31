import type { WebContents } from "electron";

/** A page that crashes again this soon would likely go on like that. */
const LIMIT_MS = 60_000;
/** Chromium's code for a load that gave way to another one, or was stopped. The page before stays. */
const ABORTED = -3;

/**
 * What a window has. It counts as showing its thread in every state but `nothing`, so a question
 * there stays open. Once no window counts, nobody can answer the question, and it is closed. The
 * thread is only sent in the state `app`.
 *
 * | What happens                                   | The state then                     |
 * | ---------------------------------------------- | ---------------------------------- |
 * | The page loads, or somebody reloads it         | `app`                              |
 * | The app crashes, also while it loads           | `returning`: it is opened again    |
 * | The app crashes again within a minute          | `sentence`: a page with one button |
 * | Somebody clicks that button                    | `returning`                        |
 * | The app has loaded again                       | `app`, and gets the whole thread   |
 * | The page with the button crashes               | `nothing`                          |
 * | A load fails, and its process lives            | `nothing`                          |
 * | An older load fails after a newer one began    | as before                          |
 * | Somebody reloads a window that has nothing     | `returning`, or `sentence` if that |
 * |                                                | page was the one that did not load |
 * | The page hangs, or a frame loads or fails      | as before                          |
 * | The app crashes while everything quits         | `returning`, but nothing is opened |
 * | The window closes                              | it no longer counts                |
 */
export type PageState = "app" | "returning" | "sentence" | "nothing";

interface CrashedPageOptions {
  readonly url: string;
  /** Whether the app is on its way out. */
  readonly isLeaving: () => boolean;
  readonly now?: () => number;
}

export interface CrashedPage {
  readonly state: () => PageState;
  readonly onChange: (listener: (state: PageState) => void) => void;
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
  const listeners: ((state: PageState) => void)[] = [];
  let state: PageState = "app";
  let reopenedAt = Number.NEGATIVE_INFINITY;
  let newestIsSentence = false;
  /** How many loads have begun, and which of them was the newest at the last crash. */
  let loads = 0;
  let crashedIn = -1;

  const set = (next: PageState) => {
    if (next === state) return;
    state = next;
    for (const listener of listeners) listener(next);
  };
  const failed = (load: number) => {
    if (load < loads || load === crashedIn) return;
    set("nothing");
  };
  const open = (crashed: "once" | "again") => {
    const load = loads + 1;
    contents.loadURL(`${url}?crashed=${crashed}`).catch((error: unknown) => {
      console.error("[crashed-page] opening the page again failed", error);
      // A crash fails the load too, and Electron tells of that first.
      setImmediate(() => failed(load));
    });
  };

  contents.on("did-start-navigation", ({ url: address, isMainFrame, isSameDocument }) => {
    if (!isMainFrame || isSameDocument) return;
    loads += 1;
    newestIsSentence = new URL(address).searchParams.get("crashed") === "again";
    if (newestIsSentence) set("sentence");
    else if (state !== "app") set("returning");
  });
  contents.on("did-finish-load", () => {
    if (state === "returning") set("app");
  });
  contents.on("did-fail-load", (_event, code, _description, _address, isMainFrame) => {
    if (isMainFrame && code !== ABORTED) failed(loads);
  });
  contents.on("render-process-gone", () => {
    crashedIn = loads;
    if (newestIsSentence) return set("nothing");
    set("returning");
    // Electron is still clearing the old page away while it tells of this.
    setImmediate(() => {
      if (contents.isDestroyed() || isLeaving() || loads !== crashedIn) return;
      if (now() - reopenedAt < LIMIT_MS) {
        open("again");
      } else {
        reopenedAt = now();
        open("once");
      }
    });
  });
  return { state: () => state, onChange: (listener) => void listeners.push(listener) };
}
