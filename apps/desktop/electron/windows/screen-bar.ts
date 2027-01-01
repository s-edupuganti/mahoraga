import { isDeepStrictEqual } from "node:util";
import type { BrowserWindow, Rectangle } from "electron";
import {
  sessionKey,
  type SessionDriverEvent,
  type SessionRef,
  type SessionStatus,
} from "@pi-gui/session-driver";
import type { DesktopAppState } from "../../contracts/desktop-state";
import { desktopIpc, type RunTarget, type ScreenBarState } from "../../contracts/ipc";
import { builtInScreenStepKind, builtInScreenTool } from "../../contracts/screen-driver-tools";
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
/** How many bars of its own may fail for a run before it gets a full window instead. */
const BARS = 3;
/** And how many windows it may use up in all before the app stops it, as nobody else could. */
const WINDOWS = BARS + 2;
/** The wait after a window failed, and after a Stop was answered though the run goes on. */
const RETRY_MS = 1_000;
/** How long a new window's page may take to ask what to show, and a Stop to be answered. */
const ANSWER_MS = 15_000;
const UNSEEN =
  "Mahoraga could not keep a Stop button for this thread in sight while it used your screen";
const STOPPED_UNSEEN = `${UNSEEN}, so it stopped the thread.`;
const NOT_STOPPED_UNSEEN = `${UNSEEN}, and could not stop the thread. It keeps trying. You can also press Stop here or quit Mahoraga.`;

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
  /** What a Stop names, so that a late one stops no other run of the thread. */
  readonly runId: string | undefined;
  readonly unsettled: Set<string>;
  /** Screen steps still running, by call. */
  readonly onScreen: Map<string, Step>;
  /** Other steps still running, without the scripts that make screen steps. */
  readonly offScreen: Set<string>;
  acted: boolean;
  /** Its last screen step did not work. What helps is in the full window. */
  wentWrong: boolean;
  /** The agent went on to something other than the screen. */
  leaving: boolean;
  asking: boolean;
  dismissed: boolean;
  /** The last action's words and call; a look at its result does not replace them. */
  words: string | undefined;
  namedCall: string | undefined;
  /** How it ended. Of one that was stopped, all that is told is that its thread is idle. */
  end: "idle" | "other" | undefined;

  // What it took so far to keep its Stop in sight. It is this run's alone and ends with it.
  /** The bars it has had, as a press names the bar it was meant for. */
  readonly barIds: Set<unknown>;
  /** Stops that are on their way. */
  stops: number;
  /** A Stop did not end it: it came from an outdated bar, or it did not work. */
  missedStop: boolean;
  /** Windows that are used up: its own bars that failed, and every full window it got. */
  usedUp: number;
  /** One of them failed, so the next one waits a little. */
  paused: boolean;
  /** None is left, so the app stops it. */
  givenUp: boolean;
}

const isActing = (run: ScreenRun) => run.acted && !run.asking;
const makesRoom = (run: ScreenRun) => isActing(run) && !run.wentWrong && !run.dismissed;
const isUnsettled = (run: ScreenRun) =>
  run.unsettled.size > 0 && !run.asking && (!run.acted || run.wentWrong);

const NOT_DONE: ReadonlySet<ScreenOutcome | undefined> = new Set<ScreenOutcome>([
  "stopped",
  "failed",
  "partly",
]);

type Step = { readonly toolName: string; readonly input: unknown };

/** Whether a step of the built-in driver only looks; undefined for any other step. */
function builtInLooks({ toolName, input }: Step): boolean | undefined {
  const tool = builtInScreenTool(toolName);
  if (tool === undefined) return undefined;
  const kind = builtInScreenStepKind(tool, input);
  return kind === "observe" || kind === "capture";
}

const looks = (step: Step) =>
  builtInLooks(step) ?? SCREEN_LOOK_TOOLS.has(screenToolName(freefallStepOf(step).toolName) ?? "");

const mayAct = (step: Step) =>
  builtInLooks(step) === false || SCREEN_ACT_TOOLS.has(screenToolName(step.toolName) ?? "");

export class ScreenRuns {
  private readonly runs = new Map<string, ScreenRun>();
  /**
   * The id of the run that each thread last had in full. The app can read that a run is over while
   * its last steps are still to be told here. They bring the run back, so this has to outlast it.
   */
  private readonly inFull = new Map<string, string | undefined>();

  /** The runs that need a bar, oldest first: those that use the screen or missed a Stop. */
  get acting(): readonly ScreenRun[] {
    return this.where((run) => isActing(run) || run.missedStop);
  }

  /** Those of them that want their window small. */
  get shown(): readonly ScreenRun[] {
    return this.where(makesRoom);
  }

  /** The runs whose action may still be held back. */
  get unsettled(): readonly ScreenRun[] {
    return this.where(isUnsettled);
  }

  /** The runs that went on to something other than the screen. */
  get leaving(): readonly ScreenRun[] {
    return this.where((run) => run.leaving);
  }

  /** The runs that wait before the next try to show their Stop. */
  get paused(): readonly ScreenRun[] {
    return this.where((run) => run.paused);
  }

  /** The run this was a bar of, while it goes on. */
  withBar(id: unknown): ScreenRun | undefined {
    return this.where((run) => run.barIds.has(id))[0];
  }

  private where(matches: (run: ScreenRun) => boolean): readonly ScreenRun[] {
    return [...this.runs.values()].filter(matches);
  }

  private statusChanged(key: string, status: SessionStatus | undefined): void {
    if (status !== "running") this.end(key, status === "idle" ? "idle" : "other");
  }

  private end(key: string, how: NonNullable<ScreenRun["end"]>): void {
    const run = this.runs.get(key);
    if (run) run.end = how;
    this.runs.delete(key);
  }

  sessionEvent(event: SessionDriverEvent): void {
    const key = sessionKey(event.sessionRef);
    switch (event.type) {
      case "toolStarted": {
        const { callId, toolName, input, parentCallId, sessionRef, runId } = event;
        // Only one run goes on in a thread, so one with another id has ended.
        if (this.runs.get(key)?.runId !== runId) this.end(key, "other");
        const run: ScreenRun = this.runs.get(key) ?? {
          sessionRef,
          runId,
          unsettled: new Set(),
          onScreen: new Map(),
          offScreen: new Set(),
          acted: false,
          wentWrong: false,
          leaving: false,
          asking: false,
          dismissed: runId !== undefined && this.inFull.get(key) === runId,
          words: undefined,
          namedCall: undefined,
          end: undefined,
          barIds: new Set(),
          stops: 0,
          missedStop: false,
          usedUp: 0,
          paused: false,
          givenUp: false,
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
        if (mayAct(step)) run.unsettled.add(callId);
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
        this.statusChanged(key, event.snapshot.status);
        break;
      case "runCompleted":
      case "runFailed":
      case "sessionClosed":
        this.end(key, "other");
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
      this.statusChanged(key, session?.status);
      run.asking = (state.sessionExtensionUiBySession[key]?.pendingDialogs.length ?? 0) > 0;
    }
  }

  settle(run: ScreenRun): void {
    if (!isUnsettled(run)) return;
    run.acted = true;
    run.wentWrong = false;
  }

  leave(run: ScreenRun): void {
    if (!run.leaving) return;
    run.leaving = false;
    run.acted = false;
  }

  /** The person wants the full window for the rest of this run. */
  dismiss(run: ScreenRun): void {
    run.dismissed = true;
    run.missedStop = false;
    this.inFull.set(sessionKey(run.sessionRef), run.runId);
  }
}

export interface ScreenBar {
  sessionEvent(event: SessionDriverEvent): void;
  stateChanged(state: DesktopAppState): void;
  /** A window went to another thread or view, out of sight or away. */
  windowsChanged(): void;
  /** This window has no page any more, or a new one that has not asked yet, so no Stop either. */
  pageEnded(window: BrowserWindow, reason: string): void;
  /** For which run the page of this window shows a Stop besides the bar, if any. */
  stopShown(window: BrowserWindow | null, run: RunTarget | null): void;
  /** The app quits: nothing opens or changes any more. */
  end(): void;
  /** What the page of this window asks at its start, which also tells that it runs. */
  stateFor(window: BrowserWindow | null): ScreenBarState | null;
  /**
   * Stops the run of this bar. When the window is another bar by now, or none, it stops nothing. A
   * Stop that did not end the run it was meant for is told on the bar of that run while it goes on.
   */
  stop(window: BrowserWindow | null, id: unknown): Promise<void>;
  /** The person wants to see the thread of this bar. Does nothing when the window is another. */
  leave(window: BrowserWindow | null, id: unknown): void;
}

interface Bar {
  readonly window: BrowserWindow;
  /** Opened for the bar alone, as no window could become it. */
  readonly own: boolean;
  readonly remove: () => void;
  state: ScreenBarState;
}

export function createScreenBar(options: {
  /** The windows that have this thread open, the active one first. */
  readonly windowsShowing: (sessionRef: SessionRef) => readonly BrowserWindow[];
  /** Neither hidden nor minimized. */
  readonly isVisible: (window: BrowserWindow) => boolean;
  /** Of the display these bounds are on; without them, of the one that has the app's window. */
  readonly workAreaOf: (bounds?: Rectangle) => Rectangle;
  readonly openOwn: (bounds: Rectangle) => BrowserWindow;
  /** A full window with this thread, in front but without the focus: the agent may be typing. */
  readonly openFull: (sessionRef: SessionRef) => BrowserWindow;
  readonly openThread: (sessionRef: SessionRef) => Promise<void>;
  /** Stops this run of the thread and no later one, however long it takes to get there. */
  readonly stopThread: (sessionRef: SessionRef, runId: string | undefined) => Promise<unknown>;
  readonly tellThread: (sessionRef: SessionRef, message: string) => Promise<void>;
  readonly log: (error: string) => void;
}): ScreenBar {
  const runs = new ScreenRuns();
  const bars = new Map<ScreenRun, Bar>();
  /** Windows whose page runs, so that it can be a bar, and the run of the Stop it shows besides. */
  const pages = new WeakMap<BrowserWindow, RunTarget | null>();
  /** The window that is being opened for a run, until it shows its Stop. There is none at first. */
  const opening = new Map<ScreenRun, BrowserWindow | undefined>();
  let lastId = 0;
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

  const stateOf = ({ sessionRef, words, missedStop }: ScreenRun) => ({
    words,
    thread: titleOf(sessionRef),
    missedStop,
  });
  const newId = (run: ScreenRun) => {
    run.barIds.add((lastId += 1));
    return lastId;
  };

  const shrink = (run: ScreenRun, window: BrowserWindow, place: Rectangle) => {
    const bounds = window.getBounds();
    const [width = bounds.width, height = bounds.height] = window.getContentSize();
    const zoom = window.webContents.getZoomFactor();
    const minimumSize = window.getMinimumSize();
    const bar: Bar = {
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
        id: newId(run),
        ...stateOf(run),
        width: width / zoom,
        height: height / zoom,
      },
    };
    bars.set(run, bar);
    window.once("closed", refresh);
    publish(window, bar.state);
    window.setMinimumSize(0, 0);
    window.setBounds(place);
    setBarBehaviour(window, true);
  };

  /** A person can see this window and has its page. */
  const isInUse = (window: BrowserWindow) =>
    !window.isDestroyed() && pages.has(window) && options.isVisible(window);
  const showsStop = (window: BrowserWindow, { sessionRef, runId }: ScreenRun) => {
    const shown = pages.get(window);
    return (
      isInUse(window) &&
      shown?.sessionId === sessionRef.sessionId &&
      shown.workspaceId === sessionRef.workspaceId &&
      (shown.runId ?? runId) === (runId ?? shown.runId)
    );
  };

  /** The run that this window was opened for, while it is its bar or has yet to show its Stop. */
  const openedFor = (window: BrowserWindow) =>
    [...opening.keys()].find((run) => opening.get(run) === window) ??
    [...bars.keys()].find((run) => bars.get(run)?.own && bars.get(run)?.window === window);

  /**
   * The one way in which a window opened for a run is given up, whatever went wrong: its page ended,
   * did not load or shows no Stop, or it could not even be opened. The next one waits a little. A
   * full window that a person can use stays: it is like any other by then.
   */
  const lose = (run: ScreenRun, reason: string, window?: BrowserWindow) => {
    const bar = bars.get(run);
    const isBar = run.usedUp < BARS;
    options.log(
      `A ${isBar ? "bar" : "full window"} with the Stop of a thread failed, as ${reason}`,
    );
    if (isBar) run.usedUp += 1;
    run.paused = true;
    opening.delete(run);
    bars.delete(run);
    if (bar) bar.remove();
    else if (window && !isInUse(window)) window.destroy();
  };
  const giveUp = (window: BrowserWindow, reason: string) => {
    const run = openedFor(window);
    if (run) lose(run, reason, window);
  };

  const openFor = (run: ScreenRun, openWindow: () => BrowserWindow) => {
    opening.set(run, undefined);
    try {
      const window = openWindow();
      opening.set(run, window);
      return window;
    } catch (error) {
      lose(run, `it could not be opened: ${String(error)}`);
      return undefined;
    }
  };

  const openBar = (run: ScreenRun, place: Rectangle) => {
    const window = openFor(run, () => options.openOwn(place));
    if (!window) return;
    bars.set(run, {
      window,
      own: true,
      remove: () => {
        window.off("closed", refresh);
        window.destroy();
      },
      state: { id: newId(run), ...stateOf(run), ...SCREEN_BAR_SIZE },
    });
    window.once("closed", refresh);
    setBarBehaviour(window, true, true);
  };

  const openFull = (run: ScreenRun) => {
    run.usedUp += 1;
    runs.dismiss(run);
    openFor(run, () => options.openFull(run.sessionRef));
  };

  /**
   * Asks for the end of a run, and returns why it still goes on, if it does. Only its own end proves
   * that a Stop worked: it can be answered without that, or not at all.
   */
  const stopRun = async (run: ScreenRun): Promise<string | undefined> => {
    run.stops += 1;
    run.missedStop = false;
    let reason = "it still runs";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      });
    try {
      await Promise.race([options.stopThread(run.sessionRef, run.runId), wait(ANSWER_MS)]);
    } catch (error) {
      reason = String(error);
    }
    clearTimeout(timer);
    // The news that it ended can come after the answer.
    if (!run.end) await wait(RETRY_MS);
    run.stops -= 1;
    return run.end ? undefined : reason;
  };

  const tell = ({ sessionRef }: ScreenRun, message: string) => {
    options.tellThread(sessionRef, message).catch((error: unknown) => {
      options.log(`A thread could not be told that its Stop was not in sight: ${String(error)}`);
    });
  };

  /** Nobody can stop this run any more, so the app does, and does not let go before it has ended. */
  const stopUnseen = async (run: ScreenRun) => {
    run.givenUp = true;
    options.log("No window could show the Stop of a thread, so the thread is stopped");
    let reason = await stopRun(run);
    if (reason !== undefined && !ended) {
      options.log(`That thread did not stop, so it is asked again until it does: ${reason}`);
      tell(run, NOT_STOPPED_UNSEEN);
    }
    while (reason !== undefined && !ended) reason = await stopRun(run);
    if (run.end === "idle" && !ended) tell(run, STOPPED_UNSEEN);
  };

  /**
   * Where a run's bar belongs: the window that shows its thread, or one of its own when none can
   * become it yet. None while its thread is open in full, as the Stop there does the same, unless it
   * has to say that a Stop did nothing. None either for a moment after one failed.
   */
  const placeFor = (run: ScreenRun, small: boolean): BrowserWindow | "own" | undefined => {
    const inSight = options.windowsShowing(run.sessionRef).filter(isInUse);
    const current = bars.get(run)?.window;
    if (small && current && inSight.includes(current)) return current;
    const roomy = small ? inSight.find((open) => !open.isFullScreen()) : undefined;
    if (roomy) return roomy;
    const fullIsEnough = (!small && !run.missedStop) || run.usedUp >= BARS;
    const hasStop = inSight.some((open) => showsStop(open, run));
    return run.paused || (hasStop && fullIsEnough) ? undefined : "own";
  };

  /** Makes a change to each of these that has stayed on the list this long, by a timer of its own. */
  const afterEach = <T>(ms: number, change: (item: T) => void) => {
    const timers = new Map<T, ReturnType<typeof setTimeout>>();
    return (items: readonly T[]) => {
      for (const [item, timer] of timers) {
        if (items.includes(item)) continue;
        clearTimeout(timer);
        timers.delete(item);
      }
      for (const item of items) {
        if (timers.has(item)) continue;
        const fire = () => {
          timers.delete(item);
          update(() => change(item));
        };
        timers.set(item, setTimeout(fire, ms));
      }
    };
  };
  const settleSoon = afterEach(SETTLE_MS, (run: ScreenRun) => runs.settle(run));
  const leaveSoon = afterEach(LEAVE_MS, (run: ScreenRun) => runs.leave(run));
  const retrySoon = afterEach(RETRY_MS, (run: ScreenRun) => {
    run.paused = false;
  });
  const startInTime = afterEach(ANSWER_MS, (window: BrowserWindow) => {
    // One that hangs has cost enough time, so it is the last bar.
    const run = openedFor(window);
    if (run) run.usedUp = Math.max(run.usedUp, BARS - 1);
    giveUp(window, "its page did not show it in time");
  });

  const arrange = () => {
    for (const [run, { window, own }] of bars) {
      if (!window.isDestroyed()) continue;
      bars.delete(run);
      if (!own) runs.dismiss(run);
    }
    const { acting, shown } = runs;
    const places = new Map(acting.map((run) => [run, placeFor(run, shown.includes(run))]));
    // First all that end, so that a window is free before another thread needs it. A thread that
    // only changes its window keeps its place, so that no other's Stop comes under the pointer.
    const kept = new Map<ScreenRun, Rectangle>();
    for (const [run, bar] of bars) {
      const place = places.get(run);
      if (place === (bar.own ? "own" : bar.window)) continue;
      if (place) kept.set(run, bar.window.getBounds());
      bars.delete(run);
      bar.remove();
    }
    for (const [run, window] of opening) {
      if (!window) continue;
      const hasStop = barIn(window) ? pages.has(window) : showsStop(window, run);
      if (!hasStop && !window.isDestroyed() && !run.end) continue;
      opening.delete(run);
      if (!isInUse(window) && !window.isDestroyed()) window.destroy();
    }
    for (const run of acting) {
      const place = places.get(run);
      if (!place) continue;
      const bar = bars.get(run);
      if (bar) {
        const next = { ...bar.state, ...stateOf(run) };
        if (isDeepStrictEqual(next, bar.state)) continue;
        bar.state = next;
        publish(bar.window, next);
        continue;
      }
      const own = place === "own";
      if (own && run.usedUp >= BARS) {
        if (run.givenUp || opening.has(run)) continue;
        if (run.usedUp < WINDOWS) openFull(run);
        else {
          stopUnseen(run).catch((error: unknown) => {
            console.error("[screen-bar] could not stop a thread", error);
          });
        }
        continue;
      }
      const taken = [...bars.values()].map(({ window }) => window.getBounds());
      const bounds =
        kept.get(run) ??
        barBounds(options.workAreaOf(own ? undefined : place.getBounds()), [
          ...taken,
          ...kept.values(),
        ]);
      if (own) openBar(run, bounds);
      else shrink(run, place, bounds);
    }
  };

  const update = (change: () => void) => {
    if (ended) return;
    try {
      change();
      arrange();
    } catch (error) {
      console.error("[screen-bar] could not update the window", error);
    } finally {
      // Last, as a window can also fail while it is opened.
      settleSoon(runs.unsettled);
      leaveSoon(runs.leaving);
      retrySoon(runs.paused);
      startInTime([...opening.values()].filter((window) => window !== undefined));
    }
  };

  const barIn = (window: BrowserWindow | null) =>
    [...bars.values()].find((bar) => bar.window === window);
  /** The run of this bar, only while the window still is the one its page showed when pressed. */
  const pressed = (window: BrowserWindow | null, id: unknown) =>
    barIn(window)?.state.id === id ? runs.withBar(id) : undefined;

  return {
    sessionEvent: (event) => update(() => runs.sessionEvent(event)),
    stateChanged: (next) => {
      latest = next;
      update(() => runs.stateChanged(next));
    },
    windowsChanged: refresh,
    pageEnded: (window, reason) =>
      update(() => {
        pages.delete(window);
        giveUp(window, reason);
      }),
    stopShown: (window, run) => {
      if (window) update(() => pages.set(window, run));
    },
    end: () => {
      ended = true;
    },
    stateFor: (window) => {
      if (window && !pages.has(window)) update(() => pages.set(window, null));
      return barIn(window)?.state ?? null;
    },
    stop: async (window, id) => {
      const run = pressed(window, id);
      const meant = run ?? runs.withBar(id);
      if (!meant) return;
      if (run) {
        const stopping = stopRun(run);
        refresh();
        const reason = await stopping;
        if (reason === undefined) return;
        options.log(`The Stop of a thread did not end its run: ${reason}`);
      }
      // Not news while another Stop is ending the run already.
      if (meant.stops === 0) update(() => (meant.missedStop = true));
    },
    leave: (window, id) => {
      const own = barIn(window)?.own;
      const run = pressed(window, id);
      if (!run) return;
      update(() => runs.dismiss(run));
      if (!own) return;
      options.openThread(run.sessionRef).catch((error: unknown) => {
        console.error("[screen-bar] could not open the thread", error);
      });
    },
  };
}
