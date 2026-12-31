import type { BrowserWindow } from "electron";

/** A page that crashes again this soon would likely go on like that. */
const LIMIT_MS = 60_000;

/**
 * What a window has. Only `app` counts as seen and is sent the thread: its page is there, and its
 * scripts have run. In every state but `nothing` the window counts as having its thread open, so a
 * question there stays open. Once no window counts, nobody can answer the question, and it is closed.
 *
 * There is nothing once no page is ready and none is on its way. That is asked when the window has
 * stopped loading, and not taken from one load that failed: Electron can tell of it after a newer
 * load began, and then also rejects the newer `loadURL` for it.
 *
 * | What happens                                   | The state then                         |
 * | ---------------------------------------------- | -------------------------------------- |
 * | A page takes the place of the one before       | `returning` until it is ready, then    |
 * |                                                | `app`, and it gets what was held back  |
 * | Somebody reloads the page                      | as before, until the next one is there |
 * | The app crashes, also while it loads           | `returning`: it is opened again        |
 * | The app crashes again within a minute          | `sentence`: a page with one button     |
 * | Somebody clicks that button                    | as for a reload                        |
 * | The page with the button crashes               | `nothing`                              |
 * | A load fails, or its page breaks off halfway,  | `nothing`                              |
 * | and no newer one is on its way                 |                                        |
 * | A page is told to be ready or broken after     | as before                              |
 * | another one took its place                     |                                        |
 * | Somebody reloads a window that has nothing     | `returning`                            |
 * | The page hangs, or a frame loads or fails      | as before                              |
 * | The app crashes while everything quits         | `returning`, but nothing is opened     |
 * | The window closes                              | it no longer counts or changes         |
 */
export type PageState = "app" | "returning" | "sentence" | "nothing";

/**
 * The app's page in a window. A reload or a crash ends it, and the next page is another one. What
 * takes time holds on to the page it began with, so nothing late reaches a page it is not for.
 */
export interface AppPage {
  readonly isThere: () => boolean;
  /** Sends to this page, and does nothing once it is gone. */
  readonly send: (channel: string, ...values: unknown[]) => void;
}

interface Page extends AppPage {
  readonly isSentence: boolean;
  isReady: boolean;
}

interface CrashedPageOptions {
  readonly url: string;
  /** Whether the app is on its way out. */
  readonly isLeaving: () => boolean;
  readonly now?: () => number;
}

export interface CrashedPage {
  readonly state: () => PageState;
  /** The app's page that is in the window now, also before it is ready. */
  readonly app: () => AppPage | undefined;
  /** The same page, but only in the state `app`. */
  readonly ready: () => AppPage | undefined;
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
  window: BrowserWindow,
  { url, isLeaving, now = () => performance.now() }: CrashedPageOptions,
): CrashedPage {
  const contents = window.webContents;
  const listeners: ((state: PageState) => void)[] = [];
  let state: PageState = "returning";
  let reopenedAt = Number.NEGATIVE_INFINITY;
  /** What is in the window now. */
  let page: Page | undefined;
  /** The address of the newest load. The first one began before this was called. */
  let newest = url;
  /** The app crashed, and is about to be opened again. */
  let isReopening = false;

  // A window that closes is destroyed a moment before its contents are.
  const isClosed = () => window.isDestroyed() || contents.isDestroyed();
  const isSentence = (address: string) => new URL(address).searchParams.get("crashed") === "again";
  const tell = (next: PageState) => {
    if (next === state || isClosed()) return;
    state = next;
    for (const listener of listeners) listener(next);
  };
  const newPage = (address: string): Page => {
    const own: Page = {
      isSentence: isSentence(address),
      isReady: false,
      isThere: () => page === own && !isClosed() && !contents.isCrashed(),
      send: (channel, ...values) => {
        if (own.isThere()) contents.send(channel, ...values);
      },
    };
    return own;
  };
  const app = () => (page && !page.isSentence && page.isThere() ? page : undefined);
  /**
   * Once nothing is on its way, a window without a ready page has nothing. A moment later, because
   * Electron tells that a load ended before it tells of the crash that ended it.
   */
  const settle = () =>
    setImmediate(() => {
      if (page?.isReady || isClosed() || isReopening || contents.isLoadingMainFrame()) return;
      page = undefined;
      tell("nothing");
    });
  const open = (crashed: "once" | "again") => {
    contents.loadURL(`${url}?crashed=${crashed}`).catch((error: unknown) => {
      console.error("[crashed-page] opening the page again failed", error);
      settle();
    });
  };

  contents.on("did-start-navigation", ({ url: address, isMainFrame, isSameDocument }) => {
    if (!isMainFrame || isSameDocument) return;
    newest = address;
    isReopening = false;
    if (state === "nothing") tell("returning");
  });
  // Only now does the page before give way. Until then it is still there, and can still finish.
  contents.on("did-navigate", (_event, address) => {
    const next = newPage(address);
    page = next;
    tell("returning");
    // Not `did-finish-load`, which waits for every picture. And from the frame, because the contents
    // also tell when a page is ready that has already given way.
    contents.mainFrame.once("dom-ready", () => {
      if (page !== next) return;
      next.isReady = true;
      tell(next.isSentence ? "sentence" : "app");
    });
  });
  // The page there gives way only to Chromium's own page about the failure, which has an origin of
  // its own. This is also told of a page that broke off halfway, even after the next one is there.
  contents.on("did-fail-load", () => {
    if (!page?.isThere() || contents.mainFrame.origin !== "null") return;
    page = undefined;
    tell("returning");
  });
  contents.on("did-stop-loading", settle);
  contents.on("render-process-gone", () => {
    page = undefined;
    tell("returning");
    if (isSentence(newest)) return settle();
    isReopening = true;
    // Electron is still clearing the old page away while it tells of this.
    setImmediate(() => {
      if (!isReopening || isClosed() || isLeaving()) return;
      isReopening = false;
      if (now() - reopenedAt < LIMIT_MS) {
        open("again");
      } else {
        reopenedAt = now();
        open("once");
      }
    });
  });
  return {
    state: () => state,
    app,
    ready: () => (state === "app" ? app() : undefined),
    onChange: (listener) => void listeners.push(listener),
  };
}
