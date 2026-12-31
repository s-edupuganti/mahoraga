import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";

interface StandInDocument {
  readonly kind: "app" | "sentence" | "error";
  readonly address: string;
  /** Its answer ended halfway, so its scripts never run. */
  isBroken: boolean;
  isReady: boolean;
  isFinished: boolean;
}

const kindOf = (address: string) =>
  new URL(address).searchParams.get("crashed") === "again" ? "sentence" : "app";
export const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * A window whose page loads, fails, crashes and closes step by step, and tells of it in the orders
 * that Electron 37 was seen to use. Four of them are easy to miss: a load can commit or fail after
 * a newer one began, `loadURL` is then rejected for a load that goes on, a page can be told to be
 * ready or broken after the next one took its place, and a window that closes is destroyed before
 * its contents are.
 */
export function openStandInWindow(url: string, id = 1) {
  const contents = new EventEmitter();
  const sent: { readonly channel: string; readonly value: unknown }[] = [];
  let here: StandInDocument | undefined;
  /** The load on its way, and the one it took over from, which can still end. */
  let pending: string | undefined;
  let older: string | undefined;
  /** The address of a page that gave way before it was ready. It can still tell of itself. */
  let replaced: string | undefined;
  const is = { crashed: false, closed: false, contentsGone: false, focused: false };
  let onSend = (_channel: string, _value: unknown) => {};

  const isLoading = () => pending !== undefined || (here !== undefined && !here.isFinished);
  const stopIfDone = () => {
    if (!isLoading()) contents.emit("did-stop-loading");
  };
  const start = (address: string) => {
    older = pending;
    pending = address;
    is.crashed = false;
    contents.emit("did-start-navigation", {
      url: address,
      isMainFrame: true,
      isSameDocument: false,
    });
  };
  const put = (kind: StandInDocument["kind"], address: string) => {
    replaced = here && !here.isReady && !here.isBroken ? here.address : undefined;
    here = { kind, address, isBroken: false, isReady: false, isFinished: false };
    is.crashed = false;
  };
  const tellBroken = (address: string) =>
    contents.emit("did-fail-load", {}, -355, "ERR_INCOMPLETE_CHUNKED_ENCODING", address, true);
  const commit = (address: string) => {
    put(kindOf(address), address);
    contents.emit("did-navigate", {}, address, 200, "");
  };
  const fail = (address: string) => {
    put("error", address);
    contents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", address, true);
  };
  /** Settled by whatever Electron tells next, whichever load that is about. */
  const loadURL = (address: string) =>
    new Promise<void>((resolve, reject) => {
      let error: Error | undefined;
      let hasStarted = false;
      const end = (settle: () => void) => {
        for (const [name, listener] of Object.entries(listeners)) contents.off(name, listener);
        settle();
      };
      const listeners = {
        "did-start-navigation": () => {
          if (hasStarted) end(() => reject(new Error("ERR_ABORTED")));
          hasStarted = true;
        },
        "did-fail-load": (_event: unknown, _code: number, words: string) => {
          error ??= new Error(words);
        },
        "did-finish-load": () => end(() => (error ? reject(error) : resolve())),
        "did-stop-loading": () => end(() => reject(error ?? new Error("ERR_FAILED"))),
        destroyed: () => end(() => reject(error ?? new Error("ERR_FAILED"))),
      };
      for (const [name, listener] of Object.entries(listeners)) contents.on(name, listener);
      start(address);
    });

  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => is.closed,
    isFocused: () => is.focused,
    isVisible: () => true,
    isMinimized: () => false,
  });
  Object.defineProperty(window, "webContents", {
    get: () => {
      if (is.closed) throw new TypeError("Object has been destroyed");
      return contents;
    },
  });
  // Tells only of the page that is there, while the contents tell of every page.
  const mainFrame = new EventEmitter();
  Object.defineProperty(mainFrame, "origin", {
    // Chromium gives its error page an origin of its own, and so does a window that is still empty.
    get: () => {
      if (is.crashed || is.contentsGone) throw new Error("Render frame was disposed");
      return here === undefined || here.kind === "error" ? "null" : "file://";
    },
  });
  Object.assign(contents, {
    id,
    isDestroyed: () => is.contentsGone,
    isCrashed: () => is.crashed,
    isLoadingMainFrame: isLoading,
    mainFrame,
    loadURL,
    send: (channel: string, value: unknown) => {
      sent.push({ channel, value });
      onSend(channel, value);
    },
  });
  // The app begins to load before anybody watches it.
  start(url);

  return {
    window: window as unknown as BrowserWindow,
    contents: contents as unknown as BrowserWindow["webContents"],
    events: contents,
    frame: mainFrame,
    is,
    sent,
    onSend: (listener: typeof onSend) => {
      onSend = listener;
    },
    /** What a person would find in the window. */
    shows: (): "app" | "sentence" | "nothing" =>
      here === undefined || here.isBroken || here.kind === "error" ? "nothing" : here.kind,
    /** Whether the app in it runs, so that a person sees it and what is sent arrives. */
    runsApp: () => here?.kind === "app" && here.isReady,
    here: () => here,
    pending: () => pending,
    older: () => older,
    replaced: () => replaced,
    isLoading,
    start,
    commit: () => {
      const address = pending!;
      pending = older = undefined;
      commit(address);
    },
    fail: () => {
      const address = pending!;
      pending = older = undefined;
      fail(address);
    },
    /** The load before ends only now, while the newest is still on its way. */
    commitOlder: () => {
      const address = older!;
      older = undefined;
      commit(address);
    },
    failOlder: () => {
      const address = older!;
      older = undefined;
      fail(address);
    },
    /** The answer of the page that is there ends halfway. */
    breakOff: () => {
      const { address } = here!;
      here!.isBroken = here!.isFinished = true;
      tellBroken(address);
      stopIfDone();
    },
    /** The same of the page before, told only now. Or it was ready just before it gave way. */
    breakOffReplaced: () => {
      const address = replaced!;
      replaced = undefined;
      tellBroken(address);
    },
    readyReplaced: () => {
      replaced = undefined;
      contents.emit("dom-ready");
    },
    /** The load on its way ends without a page of its own. */
    giveUp: () => {
      pending = older = undefined;
      stopIfDone();
    },
    ready: () => {
      here!.isReady = true;
      mainFrame.emit("dom-ready");
      contents.emit("dom-ready");
    },
    finish: () => {
      here!.isFinished = true;
      contents.emit("did-finish-load");
      stopIfDone();
    },
    crash: () => {
      const wasLoading = isLoading();
      here = undefined;
      is.crashed = true;
      if (wasLoading) stopIfDone();
      contents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 5 });
    },
    close: () => {
      is.closed = true;
      window.emit("closed");
    },
    /** Follows the window closing a few milliseconds later. */
    destroyContents: () => {
      is.contentsGone = true;
      contents.emit("destroyed");
    },
  };
}

export type StandInWindow = ReturnType<typeof openStandInWindow>;

/** Lets everything that is on its way arrive. */
export async function settleWindow(page: StandInWindow): Promise<void> {
  for (let quiet = 0; quiet < 3;) {
    await nextTick();
    quiet = page.isLoading() && !page.is.closed ? 0 : quiet + 1;
    if (page.is.closed) continue;
    if (page.pending()) page.commit();
    if (page.here()?.isReady === false && !page.here()!.isBroken) page.ready();
    if (page.here()?.isFinished === false) page.finish();
  }
}

/** The steps a window can take now. */
export function stepsOf(page: StandInWindow, url: string): [string, () => unknown][] {
  if (page.is.closed) {
    // For a few milliseconds a closed window's contents still tell of things.
    if (page.is.contentsGone) return [];
    return [
      ["contents go", page.destroyContents],
      ["late crash", page.crash],
      ["late reload", () => page.start(url)],
      ["late stop", page.giveUp],
      ...(page.replaced() === undefined
        ? []
        : ([
            ["late break", page.breakOffReplaced],
            ["late ready", page.readyReplaced],
          ] as [string, () => unknown][])),
    ];
  }
  const here = page.here();
  const isUnfinished = here?.isReady === false && !here.isBroken;
  const steps: [string, (() => unknown) | false | undefined][] = [
    ["reload", () => page.start(url)],
    ["commit", page.pending() !== undefined && page.commit],
    ["fail", page.pending() !== undefined && page.fail],
    ["give up", page.pending() !== undefined && page.giveUp],
    ["older commit", page.older() !== undefined && page.commitOlder],
    ["older fail", page.older() !== undefined && page.failOlder],
    ["break", isUnfinished && here.kind !== "error" && page.breakOff],
    ["older break", page.replaced() !== undefined && page.breakOffReplaced],
    ["older ready", page.replaced() !== undefined && page.readyReplaced],
    ["ready", isUnfinished && page.ready],
    ["finish", here?.isReady && !here.isFinished && page.finish],
    ["crash", (here ?? page.pending()) !== undefined && page.crash],
    ["close", page.close],
  ];
  return steps.filter((step): step is [string, () => unknown] => Boolean(step[1]));
}

/** Runs once for every way to choose, for as long as `run` asks for choices. */
export async function everyOrder(run: (choose: (count: number) => number) => Promise<void>) {
  const path: { pick: number; of: number }[] = [];
  let runs = 0;
  do {
    let at = 0;
    await run((of) => (path[at++] ??= { pick: 0, of }).pick);
    runs += 1;
    path.length = at;
    while (path.length > 0 && path.at(-1)!.pick + 1 >= path.at(-1)!.of) path.pop();
    if (path.length > 0) path.at(-1)!.pick += 1;
  } while (path.length > 0);
  return runs;
}

/** The same choices for the same seed. */
export function randomChoices(seed: number): (count: number) => number {
  let state = seed;
  return (count) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * count);
  };
}
