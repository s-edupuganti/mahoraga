import { isDeepStrictEqual } from "node:util";
import type { BrowserWindow, Rectangle } from "electron";
import { sessionKey, type SessionDriverEvent, type SessionRef } from "@pi-gui/session-driver";
import type { DesktopAppState } from "../../contracts/desktop-state";
import { desktopIpc, type ScreenBarState } from "../../contracts/ipc";
import {
  foundFreefallStopped,
  freefallStepOf,
  screenOutcomeOf,
  type ScreenOutcome,
} from "../../contracts/screen-outcome";
import { SCREEN_ACT_TOOLS, SCREEN_LOOK_TOOLS, screenToolName } from "../../contracts/screen-tools";
import { screenRowWords } from "../../contracts/screen-words";
import { surfaceOf } from "../../contracts/tool-surface";

export const SCREEN_BAR_SIZE = { width: 420, height: 64 } as const;
const EDGE_GAP = 12;
const SETTLE_MS = 250;
/** How long the bar waits for another screen step once the agent does something else. */
const LEAVE_MS = 1_000;
/** How often a run's own bar may fail before its thread gets a full window instead. */
const BAR_TRIES = 3;
/** And how many of those it may get before the thread is stopped, as nobody else could stop it. */
const FULL_TRIES = 2;
const RETRY_MS = 1_000;
/** How long a new window's page may take to ask what to show. */
const START_MS = 15_000;
const STOPPED_UNSEEN =
  "Mahoraga could not keep a Stop button for this thread in sight while it used your screen, so it stopped the thread.";

const overlap = (a: Rectangle, b: Rectangle) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

/** The first free place from the top right down, so no bar covers or moves another. */
export function barBounds(area: Rectangle, taken: readonly Rectangle[] = []): Rectangle {
  const width = Math.min(SCREEN_BAR_SIZE.width, area.width);
  const height = Math.min(SCREEN_BAR_SIZE.height, area.height);
  const x = Math.max(area.x, area.x + area.width - width - EDGE_GAP);
  const last = area.y + area.height - height;
  let place = { x, y: Math.min(area.y + EDGE_GAP, last), width, height };
  while (place.y < last && taken.some((other) => overlap(other, place))) {
    place = { ...place, y: Math.min(place.y + height + EDGE_GAP, last) };
  }
  return place;
}

export function reachableBounds(bounds: Rectangle, area: Rectangle): Rectangle {
  return overlap(bounds, area) ? bounds : { ...bounds, x: area.x, y: area.y };
}

interface ScreenRun {
  readonly sessionRef: SessionRef;
  readonly unsettled: Set<string>;
  /** Screen steps still running, by call. */
  readonly onScreen: Map<string, { readonly toolName: string; readonly input: unknown }>;
  /** Other steps still running, without the scripts that make screen steps. */
  readonly offScreen: Set<string>;
  acted: boolean;
  /** Its last screen step did not work. What helps is in the full window. */
  wentWrong: boolean;
  /** The agent went on to something other than the screen. */
  leaving: boolean;
  asking: boolean;
  dismissed: boolean;
  /** Stops that are on their way. */
  stops: number;
  /** A Stop came from an outdated bar and did nothing. */
  missedStop: boolean;
  /** How often a bar of its own failed, and how many full windows it got instead. */
  failedBars: number;
  fullWindows: number;
  /** A window failed, so the next one waits a little. */
  paused: boolean;
  /** The last action's words and call; a look at its result does not replace them. */
  words: string | undefined;
  namedCall: string | undefined;
}

type ActingRun = Readonly<
  Pick<
    ScreenRun,
    "sessionRef" | "words" | "stops" | "missedStop" | "failedBars" | "fullWindows" | "paused"
  >
>;

const isActing = (run: ScreenRun) => run.acted && !run.asking;
const makesRoom = (run: ScreenRun) => isActing(run) && !run.wentWrong && !run.dismissed;
const isUnsettled = (run: ScreenRun) =>
  run.unsettled.size > 0 && !run.asking && (!run.acted || run.wentWrong);

const NOT_DONE: ReadonlySet<ScreenOutcome | undefined> = new Set<ScreenOutcome>([
  "stopped",
  "failed",
  "partly",
]);

const looks = (step: { readonly toolName: string; readonly input: unknown }) =>
  SCREEN_LOOK_TOOLS.has(screenToolName(freefallStepOf(step).toolName) ?? "");

export class ScreenRuns {
  private readonly runs = new Map<string, ScreenRun>();

  /** The runs that need a bar, oldest first: those that use the screen or missed a Stop. */
  get acting(): readonly ActingRun[] {
    return [...this.runs.values()].filter((run) => isActing(run) || run.missedStop);
  }

  /** Those of them that want their window small. */
  get shown(): readonly ActingRun[] {
    return [...this.runs.values()].filter(makesRoom);
  }

  /** The keys of runs whose action may still be held back. */
  get unsettled(): readonly string[] {
    return this.keysOf(isUnsettled);
  }

  /** The keys of runs that went on to something other than the screen. */
  get leaving(): readonly string[] {
    return this.keysOf((run) => run.leaving);
  }

  /** The keys of runs that wait before the next try to show their Stop. */
  get paused(): readonly string[] {
    return this.keysOf((run) => run.paused);
  }

  private keysOf(matches: (run: ScreenRun) => boolean): readonly string[] {
    return [...this.runs].filter(([, run]) => matches(run)).map(([key]) => key);
  }

  sessionEvent(event: SessionDriverEvent): void {
    const key = sessionKey(event.sessionRef);
    switch (event.type) {
      case "toolStarted": {
        const { callId, toolName, input, parentCallId, sessionRef } = event;
        const run: ScreenRun = this.runs.get(key) ?? {
          sessionRef,
          unsettled: new Set(),
          onScreen: new Map(),
          offScreen: new Set(),
          acted: false,
          wentWrong: false,
          leaving: false,
          asking: false,
          dismissed: false,
          stops: 0,
          missedStop: false,
          failedBars: 0,
          fullWindows: 0,
          paused: false,
          words: undefined,
          namedCall: undefined,
        };
        this.runs.set(key, run);
        if (surfaceOf(toolName) !== "screen") {
          run.offScreen.add(callId);
          run.leaving = run.acted && run.onScreen.size === 0;
          break;
        }
        const step = { toolName, input };
        run.onScreen.set(callId, step);
        if (parentCallId !== undefined) run.offScreen.delete(parentCallId);
        run.leaving = false;
        if (!looks(step)) {
          run.namedCall = callId;
          run.words = screenRowWords({ ...step, status: "running" });
        }
        if (SCREEN_ACT_TOOLS.has(screenToolName(toolName) ?? "")) run.unsettled.add(callId);
        break;
      }
      case "toolFinished": {
        const { callId, success, output } = event;
        const run = this.runs.get(key);
        if (!run) break;
        run.offScreen.delete(callId);
        const asked = run.onScreen.get(callId);
        if (!asked) break;
        run.onScreen.delete(callId);
        const step = { ...asked, status: success ? "success" : "error", output } as const;
        const mayHaveActed = run.unsettled.delete(callId) && success;
        if (
          (success && screenToolName(asked.toolName) === "stop") ||
          foundFreefallStopped(step) === true
        ) {
          run.acted = false;
        } else if (!success || NOT_DONE.has(screenOutcomeOf(step))) {
          run.wentWrong = true;
        } else if (mayHaveActed) {
          run.acted = true;
          run.wentWrong = false;
        }
        run.leaving = run.acted && run.onScreen.size === 0 && run.offScreen.size > 0;
        if (run.namedCall === callId) run.words = screenRowWords(step);
        break;
      }
      case "sessionUpdated":
        if (event.snapshot.status !== "running") this.runs.delete(key);
        break;
      case "runCompleted":
      case "runFailed":
      case "sessionClosed":
        this.runs.delete(key);
        break;
      default:
        break;
    }
  }

  stateChanged(state: DesktopAppState): void {
    for (const [key, run] of this.runs) {
      const { workspaceId, sessionId } = run.sessionRef;
      const session = state.workspaces
        .find(({ id }) => id === workspaceId)
        ?.sessions.find(({ id }) => id === sessionId);
      if (session?.status !== "running") {
        this.runs.delete(key);
        continue;
      }
      run.asking = (state.sessionExtensionUiBySession[key]?.pendingDialogs.length ?? 0) > 0;
    }
  }

  settle(key: string): void {
    const run = this.runs.get(key);
    if (!run || !isUnsettled(run)) return;
    run.acted = true;
    run.wentWrong = false;
  }

  leave(key: string): void {
    const run = this.runs.get(key);
    if (!run?.leaving) return;
    run.leaving = false;
    run.acted = false;
  }

  /** The person wants the full window for the rest of this run. */
  dismiss(sessionRef: SessionRef): void {
    const run = this.runs.get(sessionKey(sessionRef));
    if (!run) return;
    run.dismissed = true;
    run.missedStop = false;
  }

  /** Returns what to call once the Stop has ended the run or failed. */
  stopSent(sessionRef: SessionRef): () => void {
    const run = this.runs.get(sessionKey(sessionRef));
    if (!run) return () => undefined;
    run.stops += 1;
    run.missedStop = false;
    return () => {
      run.stops -= 1;
    };
  }

  /** A window that was opened for this run failed; `bars` says for how many bars that counts. */
  windowFailed(sessionRef: SessionRef, bars: number): void {
    const run = this.runs.get(sessionKey(sessionRef));
    if (!run) return;
    run.failedBars += bars;
    run.paused = true;
  }

  resume(key: string): void {
    const run = this.runs.get(key);
    if (run) run.paused = false;
  }

  fullWindowOpened(sessionRef: SessionRef): void {
    this.dismiss(sessionRef);
    const run = this.runs.get(sessionKey(sessionRef));
    if (run) run.fullWindows += 1;
  }

  /** Not news for a run that another Stop is ending already. */
  stopMissed(sessionRef: SessionRef): void {
    const run = this.runs.get(sessionKey(sessionRef));
    if (run && run.stops === 0) run.missedStop = true;
  }
}

export interface ScreenBar {
  sessionEvent(event: SessionDriverEvent): void;
  stateChanged(state: DesktopAppState): void;
  /** A window went to another thread or view, out of sight or away. */
  windowsChanged(): void;
  /** The app quits: nothing opens or changes any more. */
  end(): void;
  /** What the page of this window asks at its start, which also tells that it runs. */
  stateFor(window: BrowserWindow | null): ScreenBarState | null;
  /**
   * Stops the thread of this bar. When the window is another bar by now, or none, it stops nothing,
   * and the bar of the thread that was meant says so while its run goes on.
   */
  stop(window: BrowserWindow | null, id: unknown): Promise<void>;
  /** The person wants to see the thread of this bar. Does nothing when the window is another. */
  leave(window: BrowserWindow | null, id: unknown): void;
}

interface Bar {
  readonly sessionRef: SessionRef;
  readonly window: BrowserWindow;
  /** Opened for the bar alone, as no window could become it. */
  readonly own: boolean;
  readonly remove: () => void;
  state: ScreenBarState;
}

export function createScreenBar(options: {
  /** The windows that have this thread open, the active one first. */
  readonly windowsShowing: (sessionRef: SessionRef) => readonly BrowserWindow[];
  /** Of the display these bounds are on; without them, of the one that has the app's window. */
  readonly workAreaOf: (bounds?: Rectangle) => Rectangle;
  /** `failed` is told when the page of the window ends or cannot be loaded. */
  readonly openOwn: (bounds: Rectangle, failed: (reason: string) => void) => BrowserWindow;
  /** A full window with this thread, in front but without the focus: the agent may be typing. */
  readonly openFull: (sessionRef: SessionRef, failed: (reason: string) => void) => BrowserWindow;
  readonly openThread: (sessionRef: SessionRef) => Promise<void>;
  readonly stopThread: (sessionRef: SessionRef) => Promise<unknown>;
  readonly tellThread: (sessionRef: SessionRef, message: string) => Promise<void>;
  readonly log: (error: string) => void;
}): ScreenBar {
  const runs = new ScreenRuns();
  const bars = new Map<string, Bar>();
  /** The thread of every bar there has been, by its id. */
  const threads: SessionRef[] = [];
  /** Windows opened here whose page has not asked yet, each with its time limit. */
  const starting = new Map<BrowserWindow, ReturnType<typeof setTimeout>>();
  let latest: DesktopAppState | undefined;
  let ended = false;

  const publish = (window: BrowserWindow, next: ScreenBarState | null) => {
    const { webContents } = window;
    if (webContents.isDestroyed() || webContents.isCrashed()) return;
    webContents.send(desktopIpc.screenBarChanged, next);
  };

  const titleOf = ({ workspaceId, sessionId }: SessionRef) =>
    latest?.workspaces
      .find(({ id }) => id === workspaceId)
      ?.sessions.find(({ id }) => id === sessionId)?.title;

  /** A window of its own also shows over full screen: its thread may be nowhere else in sight. */
  const setBarBehaviour = (window: BrowserWindow, on: boolean, own = false) => {
    window.setAlwaysOnTop(on, "floating");
    window.setVisibleOnAllWorkspaces(on, {
      visibleOnFullScreen: own,
      skipTransformProcessType: true,
    });
    window.setFullScreenable(!on);
    if (process.platform === "darwin") window.setWindowButtonVisibility(!on);
  };

  const refresh = () => update(() => undefined);

  const stateOf = ({ sessionRef, words, missedStop }: ActingRun) => ({
    words,
    thread: titleOf(sessionRef),
    missedStop,
  });
  const newId = (sessionRef: SessionRef) => threads.push(sessionRef) - 1;

  const shrink = (run: ActingRun, window: BrowserWindow, place: Rectangle) => {
    const { sessionRef } = run;
    const bounds = window.getBounds();
    const [width = bounds.width, height = bounds.height] = window.getContentSize();
    const zoom = window.webContents.getZoomFactor();
    const minimumSize = window.getMinimumSize();
    const bar: Bar = {
      sessionRef,
      window,
      own: false,
      remove: () => {
        window.off("closed", refresh);
        setBarBehaviour(window, false);
        window.setBounds(reachableBounds(bounds, options.workAreaOf(bounds)));
        window.setMinimumSize(minimumSize[0] ?? 0, minimumSize[1] ?? 0);
        publish(window, null);
      },
      state: {
        id: newId(sessionRef),
        ...stateOf(run),
        width: width / zoom,
        height: height / zoom,
      },
    };
    bars.set(sessionKey(sessionRef), bar);
    window.once("closed", refresh);
    publish(window, bar.state);
    window.setMinimumSize(0, 0);
    window.setBounds(place);
    setBarBehaviour(window, true);
  };

  const started = (window: BrowserWindow) => {
    clearTimeout(starting.get(window));
    starting.delete(window);
  };

  /** Opens a window for a run, and closes it again if its page fails or never starts. */
  const openFor = (
    { sessionRef }: ActingRun,
    kind: "bar" | "full window",
    openWindow: (failed: (reason: string) => void) => BrowserWindow,
  ) => {
    const failed = (reason: string, tries = 1) => {
      const bar = barIn(window);
      // A full window that has started is like any other. One that is closed has failed already.
      if (window.isDestroyed() || (!bar && !starting.has(window))) return;
      options.log(`A ${kind} with the Stop of a thread failed, as ${reason}`);
      update(() => {
        runs.windowFailed(sessionRef, kind === "bar" ? tries : 0);
        if (!bar) return window.destroy();
        bars.delete(sessionKey(sessionRef));
        bar.remove();
      });
    };
    const window = openWindow(failed);
    // One that hangs has cost enough time, so it is not tried again.
    const hangs = () => failed("its page did not start in time", BAR_TRIES);
    starting.set(window, setTimeout(hangs, START_MS));
    window.once("closed", () => started(window));
    return window;
  };

  const openFull = (run: ActingRun) => {
    const { sessionRef } = run;
    runs.fullWindowOpened(sessionRef);
    openFor(run, "full window", (failed) => options.openFull(sessionRef, failed));
  };

  /** Nobody can stop this thread any more, so the app does. */
  const stopUnseen = ({ sessionRef }: ActingRun) => {
    options.log("No window could show the Stop of a thread, so the thread is stopped");
    const done = runs.stopSent(sessionRef);
    options
      .stopThread(sessionRef)
      .then(() => options.tellThread(sessionRef, STOPPED_UNSEEN))
      .catch((error: unknown) => options.log(`Stopping that thread failed: ${String(error)}`))
      .finally(done);
  };

  const open = (run: ActingRun, place: Rectangle) => {
    const { sessionRef } = run;
    const window = openFor(run, "bar", (failed) => options.openOwn(place, failed));
    bars.set(sessionKey(sessionRef), {
      sessionRef,
      window,
      own: true,
      remove: () => {
        window.off("closed", refresh);
        window.destroy();
      },
      state: { id: newId(sessionRef), ...stateOf(run), ...SCREEN_BAR_SIZE },
    });
    window.once("closed", refresh);
    setBarBehaviour(window, true, true);
  };

  /**
   * Where a run's bar belongs: the window that shows its thread, or one of its own when none can
   * become it. None while its thread is open in full, as the Stop there does the same, unless it
   * has to say that a Stop did nothing. None either for a moment after one failed.
   */
  const placeFor = (run: ActingRun, small: boolean): BrowserWindow | "own" | undefined => {
    const showing = options.windowsShowing(run.sessionRef).filter((open) => !open.isDestroyed());
    const current = bars.get(sessionKey(run.sessionRef))?.window;
    if (small && current && showing.includes(current)) return current;
    const inSight = showing.filter((open) => !open.isMinimized());
    const roomy = small ? inSight.find((open) => !open.isFullScreen()) : undefined;
    if (roomy) return roomy;
    const fullIsEnough = (!small && !run.missedStop) || run.failedBars >= BAR_TRIES;
    return run.paused || (inSight.length > 0 && fullIsEnough) ? undefined : "own";
  };

  /** Makes a change to each run that has stayed on the list this long, by a timer of its own. */
  const afterEach = (ms: number, change: (key: string) => void) => {
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    return (keys: readonly string[]) => {
      for (const [key, timer] of timers) {
        if (keys.includes(key)) continue;
        clearTimeout(timer);
        timers.delete(key);
      }
      for (const key of keys) {
        if (timers.has(key)) continue;
        const fire = () => {
          timers.delete(key);
          update(() => change(key));
        };
        timers.set(key, setTimeout(fire, ms));
      }
    };
  };
  const settleSoon = afterEach(SETTLE_MS, (key) => runs.settle(key));
  const leaveSoon = afterEach(LEAVE_MS, (key) => runs.leave(key));
  const retrySoon = afterEach(RETRY_MS, (key) => runs.resume(key));

  const update = (change: () => void) => {
    if (ended) return;
    try {
      change();
      for (const [key, { window, own, sessionRef }] of bars) {
        if (!window.isDestroyed()) continue;
        bars.delete(key);
        if (!own) runs.dismiss(sessionRef);
      }
      settleSoon(runs.unsettled);
      leaveSoon(runs.leaving);
      retrySoon(runs.paused);
      const { acting, shown } = runs;
      const places = new Map(
        acting.map((run) => [sessionKey(run.sessionRef), placeFor(run, shown.includes(run))]),
      );
      // First all that end, so that a window is free before another thread needs it. A thread that
      // only changes its window keeps its place, so that no other's Stop comes under the pointer.
      const kept = new Map<string, Rectangle>();
      for (const [key, bar] of bars) {
        const place = places.get(key);
        if (place === (bar.own ? "own" : bar.window)) continue;
        if (place) kept.set(key, bar.window.getBounds());
        bars.delete(key);
        bar.remove();
      }
      for (const run of acting) {
        const key = sessionKey(run.sessionRef);
        const place = places.get(key);
        if (!place) continue;
        const bar = bars.get(key);
        if (!bar) {
          const own = place === "own";
          if (own && run.failedBars >= BAR_TRIES) {
            if (run.fullWindows < FULL_TRIES) openFull(run);
            else if (run.stops === 0) stopUnseen(run);
            continue;
          }
          const taken = [...bars.values()].map(({ window }) => window.getBounds());
          const bounds =
            kept.get(key) ??
            barBounds(options.workAreaOf(own ? undefined : place.getBounds()), [
              ...taken,
              ...kept.values(),
            ]);
          if (own) open(run, bounds);
          else shrink(run, place, bounds);
          continue;
        }
        const next = { ...bar.state, ...stateOf(run) };
        if (isDeepStrictEqual(next, bar.state)) continue;
        bar.state = next;
        publish(bar.window, next);
      }
    } catch (error) {
      console.error("[screen-bar] could not update the window", error);
    }
  };

  const barIn = (window: BrowserWindow | null) =>
    [...bars.values()].find((bar) => bar.window === window);
  /** Only while the window still is the bar that its page showed when it was pressed. */
  const pressed = (window: BrowserWindow | null, id: unknown) => {
    const bar = barIn(window);
    return bar?.state.id === id ? bar : undefined;
  };

  return {
    sessionEvent: (event) => update(() => runs.sessionEvent(event)),
    stateChanged: (next) => {
      latest = next;
      update(() => runs.stateChanged(next));
    },
    windowsChanged: refresh,
    end: () => {
      ended = true;
    },
    stateFor: (window) => {
      if (window) started(window);
      return barIn(window)?.state ?? null;
    },
    stop: async (window, id) => {
      const bar = pressed(window, id);
      if (!bar) {
        const meant = typeof id === "number" ? threads[id] : undefined;
        if (meant) update(() => runs.stopMissed(meant));
        return;
      }
      const done = runs.stopSent(bar.sessionRef);
      refresh();
      try {
        await options.stopThread(bar.sessionRef);
      } finally {
        done();
      }
    },
    leave: (window, id) => {
      const bar = pressed(window, id);
      if (!bar) return;
      update(() => runs.dismiss(bar.sessionRef));
      if (!bar.own) return;
      options.openThread(bar.sessionRef).catch((error: unknown) => {
        console.error("[screen-bar] could not open the thread", error);
      });
    },
  };
}
