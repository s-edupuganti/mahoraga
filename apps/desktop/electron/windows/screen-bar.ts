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

export function barBounds(area: Rectangle): Rectangle {
  const width = Math.min(SCREEN_BAR_SIZE.width, area.width);
  const height = Math.min(SCREEN_BAR_SIZE.height, area.height);
  return {
    x: Math.max(area.x, area.x + area.width - width - EDGE_GAP),
    y: Math.min(area.y + EDGE_GAP, area.y + area.height - height),
    width,
    height,
  };
}

export function reachableBounds(bounds: Rectangle, area: Rectangle): Rectangle {
  const overlaps =
    bounds.x < area.x + area.width &&
    bounds.x + bounds.width > area.x &&
    bounds.y < area.y + area.height &&
    bounds.y + bounds.height > area.y;
  return overlaps ? bounds : { ...bounds, x: area.x, y: area.y };
}

interface ScreenRun {
  readonly sessionRef: SessionRef;
  readonly unsettled: Set<string>;
  /** Screen steps still running, by call. */
  readonly onScreen: Map<string, { readonly toolName: string; readonly input: unknown }>;
  /** Other steps still running, without the scripts that make screen steps. */
  readonly offScreen: Set<string>;
  acted: boolean;
  /** The agent went on to something other than the screen. */
  leaving: boolean;
  asking: boolean;
  dismissed: boolean;
  /** The last action's call and words; a look at its result does not replace them. */
  named: { readonly callId: string; readonly words: string | undefined } | undefined;
}

const makesRoom = (run: ScreenRun) => run.acted && !run.asking && !run.dismissed;
const isUnsettled = (run: ScreenRun) =>
  run.unsettled.size > 0 && !run.acted && !run.asking && !run.dismissed;

const NOT_DONE: ReadonlySet<ScreenOutcome | undefined> = new Set<ScreenOutcome>([
  "stopped",
  "failed",
  "partly",
]);

const looks = (step: { readonly toolName: string; readonly input: unknown }) =>
  SCREEN_LOOK_TOOLS.has(screenToolName(freefallStepOf(step).toolName) ?? "");

export class ScreenRuns {
  private readonly runs = new Map<string, ScreenRun>();

  /** The runs that want their window small, oldest first. */
  get shown(): readonly { readonly sessionRef: SessionRef; readonly words: string | undefined }[] {
    return [...this.runs.values()]
      .filter(makesRoom)
      .map(({ sessionRef, named }) => ({ sessionRef, words: named?.words }));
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
          leaving: false,
          asking: false,
          dismissed: false,
          named: undefined,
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
          run.named = { callId, words: screenRowWords({ ...step, status: "running" }) };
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
        const over =
          !success ||
          screenToolName(asked.toolName) === "stop" ||
          NOT_DONE.has(screenOutcomeOf(step)) ||
          foundFreefallStopped(step);
        if (over) {
          // What went wrong, and the button that helps, are in the full window.
          run.acted = false;
        } else if (mayHaveActed) run.acted = true;
        run.leaving = run.acted && run.onScreen.size === 0 && run.offScreen.size > 0;
        if (run.named?.callId === callId) run.named = { callId, words: screenRowWords(step) };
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
    if (run && isUnsettled(run)) run.acted = true;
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
  /** A window went to another thread or view. */
  windowsChanged(): void;
  leave(): void;
  stateFor(window: BrowserWindow): ScreenBarState | null;
}

interface ShrunkWindow {
  readonly sessionRef: SessionRef;
  readonly window: BrowserWindow;
  readonly bounds: Rectangle;
  readonly minimumSize: readonly number[];
  readonly forgetClose: () => void;
  state: ScreenBarState;
}

export function createScreenBar(options: {
  /** The windows that have this thread open, the active one first. */
  readonly windowsShowing: (sessionRef: SessionRef) => readonly BrowserWindow[];
  readonly workAreaOf: (bounds: Rectangle) => Rectangle;
}): ScreenBar {
  const runs = new ScreenRuns();
  let shrunk: ShrunkWindow | undefined;

  const publish = (window: BrowserWindow, state: ScreenBarState | null) => {
    const { webContents } = window;
    if (webContents.isDestroyed() || webContents.isCrashed()) return;
    webContents.send(desktopIpc.screenBarChanged, state);
  };

  const setBarBehaviour = (window: BrowserWindow, on: boolean) => {
    window.setAlwaysOnTop(on, "floating");
    window.setVisibleOnAllWorkspaces(on, { skipTransformProcessType: true });
    window.setFullScreenable(!on);
    if (process.platform === "darwin") window.setWindowButtonVisibility(!on);
  };

  const shrink = ({ sessionRef, words }: ScreenRuns["shown"][number]) => {
    const window = options
      .windowsShowing(sessionRef)
      .find((open) => !open.isDestroyed() && !open.isMinimized() && !open.isFullScreen());
    if (!window) return;
    const bounds = window.getBounds();
    const [width = bounds.width, height = bounds.height] = window.getContentSize();
    const zoom = window.webContents.getZoomFactor();
    const closed = () => {
      shrunk = undefined;
      update(() => runs.dismiss(sessionRef));
    };
    window.once("closed", closed);
    shrunk = {
      sessionRef,
      window,
      bounds,
      minimumSize: window.getMinimumSize(),
      forgetClose: () => window.off("closed", closed),
      state: { words, width: width / zoom, height: height / zoom },
    };
    publish(window, shrunk.state);
    window.setMinimumSize(0, 0);
    window.setBounds(barBounds(options.workAreaOf(bounds)));
    setBarBehaviour(window, true);
  };

  const restore = () => {
    if (!shrunk) return;
    const { window, bounds, minimumSize, forgetClose } = shrunk;
    shrunk = undefined;
    if (window.isDestroyed()) return;
    forgetClose();
    setBarBehaviour(window, false);
    window.setBounds(reachableBounds(bounds, options.workAreaOf(bounds)));
    window.setMinimumSize(minimumSize[0] ?? 0, minimumSize[1] ?? 0);
    publish(window, null);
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
    try {
      change();
      settleSoon(runs.unsettled);
      leaveSoon(runs.leaving);
      const { shown } = runs;
      const bar = shrunk;
      const current =
        bar &&
        options.windowsShowing(bar.sessionRef).includes(bar.window) &&
        shown.find(({ sessionRef }) => sessionKey(sessionRef) === sessionKey(bar.sessionRef));
      if (!current) {
        restore();
        // Only one window is a bar at a time, as they would cover each other.
        for (const run of [...shown].reverse()) {
          shrink(run);
          if (shrunk) break;
        }
      } else if (bar.state.words !== current.words) {
        bar.state = { ...bar.state, words: current.words };
        publish(bar.window, bar.state);
      }
    } catch (error) {
      console.error("[screen-bar] could not update the window", error);
    }
  };

  return {
    sessionEvent: (event) => update(() => runs.sessionEvent(event)),
    stateChanged: (state) => update(() => runs.stateChanged(state)),
    windowsChanged: () => update(() => undefined),
    leave: () => {
      const bar = shrunk;
      if (bar) update(() => runs.dismiss(bar.sessionRef));
    },
    stateFor: (window) => (shrunk?.window === window ? shrunk.state : null),
  };
}
