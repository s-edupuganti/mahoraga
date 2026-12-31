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
  /** The last action's words and call; a look at its result does not replace them. */
  words: string | undefined;
  namedCall: string | undefined;
}

type ActingRun = Readonly<Pick<ScreenRun, "sessionRef" | "words">>;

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

  /** The runs that use the screen, oldest first. */
  get acting(): readonly ActingRun[] {
    return [...this.runs.values()].filter(isActing);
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
    if (run) run.dismissed = true;
  }
}

export interface ScreenBar {
  sessionEvent(event: SessionDriverEvent): void;
  stateChanged(state: DesktopAppState): void;
  /** A window went to another thread or view, out of sight or away. */
  windowsChanged(): void;
  /** The app quits: nothing opens or changes any more. */
  end(): void;
  stateFor(window: BrowserWindow | null): ScreenBarState | null;
  /** The thread whose bar this window is. */
  threadIn(window: BrowserWindow | null): SessionRef | undefined;
  /** The person wants to see the thread of this bar. */
  leave(window: BrowserWindow | null): void;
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
  readonly openOwn: (bounds: Rectangle) => BrowserWindow;
  readonly openThread: (sessionRef: SessionRef) => Promise<void>;
}): ScreenBar {
  const runs = new ScreenRuns();
  const bars = new Map<string, Bar>();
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

  const freePlace = (area: Rectangle) =>
    barBounds(
      area,
      [...bars.values()].map(({ window }) => window.getBounds()),
    );

  const setBarBehaviour = (window: BrowserWindow, on: boolean) => {
    window.setAlwaysOnTop(on, "floating");
    window.setVisibleOnAllWorkspaces(on, { skipTransformProcessType: true });
    window.setFullScreenable(!on);
    if (process.platform === "darwin") window.setWindowButtonVisibility(!on);
  };

  const closed = () => update(() => undefined);

  const shrink = ({ sessionRef, words }: ActingRun, window: BrowserWindow) => {
    const bounds = window.getBounds();
    const place = freePlace(options.workAreaOf(bounds));
    const [width = bounds.width, height = bounds.height] = window.getContentSize();
    const zoom = window.webContents.getZoomFactor();
    const minimumSize = window.getMinimumSize();
    const bar: Bar = {
      sessionRef,
      window,
      own: false,
      remove: () => {
        window.off("closed", closed);
        setBarBehaviour(window, false);
        window.setBounds(reachableBounds(bounds, options.workAreaOf(bounds)));
        window.setMinimumSize(minimumSize[0] ?? 0, minimumSize[1] ?? 0);
        publish(window, null);
      },
      state: { words, thread: titleOf(sessionRef), width: width / zoom, height: height / zoom },
    };
    bars.set(sessionKey(sessionRef), bar);
    window.once("closed", closed);
    publish(window, bar.state);
    window.setMinimumSize(0, 0);
    window.setBounds(place);
    setBarBehaviour(window, true);
  };

  const open = ({ sessionRef, words }: ActingRun) => {
    const window = options.openOwn(freePlace(options.workAreaOf()));
    bars.set(sessionKey(sessionRef), {
      sessionRef,
      window,
      own: true,
      remove: () => {
        window.off("closed", closed);
        window.destroy();
      },
      state: { words, thread: titleOf(sessionRef), ...SCREEN_BAR_SIZE },
    });
    window.once("closed", closed);
    setBarBehaviour(window, true);
  };

  /**
   * Where a run's bar belongs: the window that shows its thread, or one of its own when none can
   * become it. None while its thread is open in full, as the Stop there does the same.
   */
  const placeFor = (run: ActingRun, small: boolean): BrowserWindow | "own" | undefined => {
    const showing = options.windowsShowing(run.sessionRef).filter((open) => !open.isDestroyed());
    const current = bars.get(sessionKey(run.sessionRef))?.window;
    if (small && current && showing.includes(current)) return current;
    const inSight = showing.filter((open) => !open.isMinimized());
    if (!small) return inSight.length > 0 ? undefined : "own";
    return inSight.find((open) => !open.isFullScreen()) ?? "own";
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
      const { acting, shown } = runs;
      const places = new Map(
        acting.map((run) => [sessionKey(run.sessionRef), placeFor(run, shown.includes(run))]),
      );
      // First all that end, so that a window is free, and its place too, before another needs it.
      for (const [key, bar] of bars) {
        if (places.get(key) === (bar.own ? "own" : bar.window)) continue;
        bars.delete(key);
        bar.remove();
      }
      for (const run of acting) {
        const key = sessionKey(run.sessionRef);
        const place = places.get(key);
        if (!place) continue;
        const bar = bars.get(key);
        if (!bar) {
          if (place === "own") open(run);
          else shrink(run, place);
          continue;
        }
        const { words } = run;
        const thread = titleOf(run.sessionRef);
        if (bar.state.words === words && bar.state.thread === thread) continue;
        bar.state = { ...bar.state, words, thread };
        publish(bar.window, bar.state);
      }
    } catch (error) {
      console.error("[screen-bar] could not update the window", error);
    }
  };

  const barIn = (window: BrowserWindow | null) =>
    [...bars.values()].find((bar) => bar.window === window);

  return {
    sessionEvent: (event) => update(() => runs.sessionEvent(event)),
    stateChanged: (next) => {
      latest = next;
      update(() => runs.stateChanged(next));
    },
    windowsChanged: closed,
    end: () => {
      ended = true;
    },
    stateFor: (window) => barIn(window)?.state ?? null,
    threadIn: (window) => barIn(window)?.sessionRef,
    leave: (window) => {
      const bar = barIn(window);
      if (!bar) return;
      update(() => runs.dismiss(bar.sessionRef));
      if (!bar.own) return;
      options.openThread(bar.sessionRef).catch((error: unknown) => {
        console.error("[screen-bar] could not open the thread", error);
      });
    },
  };
}
