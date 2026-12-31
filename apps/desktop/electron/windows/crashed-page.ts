import type { BrowserWindow } from "electron";

/** A page that crashes again this soon would likely go on like that. */
const LIMIT_MS = 60_000;
/** Chromium's code for a load that gave way to another one, or was stopped. The page before stays. */
const ABORTED = -3;

/**
 * What a window has. It counts as showing its thread in every state but `nothing`, so a question
 * there stays open. Once no window counts, nobody can answer the question, and it is closed. The
 * thread is only sent in the state `app`.
 *
 * There is nothing once no page is there and none is on its way. That is asked when the window has
 * stopped loading, and not taken from one load that failed: Electron can tell of it after a newer
 * load began, and then also rejects the newer `loadURL` for it.
 *
 * | What happens                                   | The state then                     |
 * | ---------------------------------------------- | ---------------------------------- |
 * | The page loads, or somebody reloads it         | `app`                              |
 * | The app crashes, also while it loads           | `returning`: it is opened again    |
 * | The app crashes again within a minute          | `sentence`: a page with one button |
 * | Somebody clicks that button                    | `returning`                        |
 * | The app is there again                         | `app`, and gets the whole thread   |
 * | The page with the button crashes               | `nothing`                          |
 * | A load fails, and no newer one is on its way   | `nothing`                          |
 * | An older load ends after a newer one began     | as before                          |
 * | Somebody reloads a window that has nothing     | `returning`, or `sentence` if that |
 * |                                                | page was the one that did not load |
 * | The page hangs, or a frame loads or fails      | as before                          |
 * | The app crashes while everything quits         | `returning`, but nothing is opened |
 * | The window closes                              | it no longer counts or changes     |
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

interface CrashedPageOptions {
  readonly url: string;
  /** Whether the app is on its way out. */
  readonly isLeaving: () => boolean;
  readonly now?: () => number;
}

export interface CrashedPage {
  readonly state: () => PageState;
  /** The app's page that is in the window now, also before it has loaded. */
  readonly app: () => AppPage | undefined;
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
  let state: PageState = "app";
  let reopenedAt = Number.NEGATIVE_INFINITY;
  /** What is in the window now. */
  let page: AppPage | "sentence" | undefined;
  /** The newest load. The first one began before this was called. */
  let newest = { address: url, isThere: false, isOver: false };
  /** The app crashed, and is about to be opened again. */
  let isReopening = false;

  // A window that closes is destroyed a moment before its contents are.
  const isClosed = () => window.isDestroyed() || contents.isDestroyed();
  const isSentence = (address: string) => new URL(address).searchParams.get("crashed") === "again";
  const set = (next: PageState) => {
    if (next === state || isClosed()) return;
    state = next;
    for (const listener of listeners) listener(next);
  };
  const newAppPage = (): AppPage => {
    const own: AppPage = {
      isThere: () => page === own && !isClosed() && !contents.isCrashed(),
      send: (channel, ...values) => {
        if (own.isThere()) contents.send(channel, ...values);
      },
    };
    return own;
  };
  /**
   * Once nothing is on its way, the window has what is there. A moment later, because Electron tells
   * that a load ended before it tells of the crash that ended it.
   */
  const settle = () =>
    setImmediate(() => {
      if (isClosed() || isReopening || contents.isLoadingMainFrame()) return;
      set(page === "sentence" ? page : page ? "app" : "nothing");
    });
  const open = (crashed: "once" | "again") => {
    contents.loadURL(`${url}?crashed=${crashed}`).catch((error: unknown) => {
      console.error("[crashed-page] opening the page again failed", error);
      settle();
    });
  };

  contents.on("did-start-navigation", ({ url: address, isMainFrame, isSameDocument }) => {
    if (!isMainFrame || isSameDocument) return;
    newest = { address, isThere: false, isOver: false };
    isReopening = false;
    if (isSentence(address)) set("sentence");
    else if (state !== "app") set("returning");
  });
  // Only now does the page before give way. Until then it is still there, and can still finish.
  contents.on("did-navigate", (_event, address) => {
    page = isSentence(address) ? "sentence" : newAppPage();
    if (address === newest.address) newest.isThere = true;
  });
  // Not `did-finish-load`, which waits for every picture.
  contents.on("dom-ready", () => {
    if (state === "returning" && page && page !== "sentence") set("app");
  });
  contents.on("did-fail-load", (_event, code, _description, address, isMainFrame) => {
    const isLate = newest.isOver || (newest.isThere && address !== newest.address);
    if (isMainFrame && code !== ABORTED && !isLate) page = undefined;
  });
  contents.on("did-stop-loading", () => {
    newest.isOver = true;
    settle();
  });
  contents.on("render-process-gone", () => {
    page = undefined;
    if (isSentence(newest.address)) return settle();
    isReopening = true;
    set("returning");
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
    app: () => (page === "sentence" || !page?.isThere() ? undefined : page),
    onChange: (listener) => void listeners.push(listener),
  };
}
