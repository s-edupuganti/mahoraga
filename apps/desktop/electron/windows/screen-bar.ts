import type { BrowserWindow, Rectangle } from "electron";
import { sessionKey, type SessionDriverEvent, type SessionRef } from "@pi-gui/session-driver";
import type { DesktopAppState } from "../../contracts/desktop-state";
import { desktopIpc, type ScreenBarState } from "../../contracts/ipc";
import { SCREEN_ACT_TOOLS, screenToolName } from "../../contracts/screen-tools";
import { screenRowWords } from "../../contracts/screen-words";

export const SCREEN_BAR_SIZE = { width: 420, height: 64 } as const;
const EDGE_GAP = 12;
const SETTLE_MS = 250;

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
  acted: boolean;
  asking: boolean;
  dismissed: boolean;
  step: { readonly callId: string; readonly toolName: string; readonly input: unknown };
  words: string | undefined;
}

const makesRoom = (run: ScreenRun) => run.acted && !run.asking && !run.dismissed;
const isUnsettled = (run: ScreenRun) =>
  run.unsettled.size > 0 && !run.acted && !run.asking && !run.dismissed;

export class ScreenRuns {
  private readonly runs = new Map<string, ScreenRun>();

  get shown(): Pick<ScreenRun, "sessionRef" | "words"> | undefined {
    return [...this.runs.values()].filter(makesRoom).at(-1);
  }

  get unsettled(): boolean {
    return [...this.runs.values()].some(isUnsettled);
  }

  sessionEvent(event: SessionDriverEvent): void {
    const key = sessionKey(event.sessionRef);
    switch (event.type) {
      case "toolStarted": {
        const { callId, toolName, input, sessionRef } = event;
        const step = { callId, toolName, input };
        const words = screenRowWords({ toolName, input, status: "running" });
        const run = this.runs.get(key) ?? {
          sessionRef,
          unsettled: new Set<string>(),
          acted: false,
          asking: false,
          dismissed: false,
          step,
          words,
        };
        run.step = step;
        run.words = words;
        if (SCREEN_ACT_TOOLS.has(screenToolName(toolName) ?? "")) run.unsettled.add(callId);
        this.runs.set(key, run);
        break;
      }
      case "toolFinished": {
        const run = this.runs.get(key);
        if (!run) break;
        if (run.unsettled.delete(event.callId) && event.success) run.acted = true;
        if (run.step.callId === event.callId) {
          run.words = screenRowWords({
            ...run.step,
            status: event.success ? "success" : "error",
            output: event.output,
          });
        }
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

  settle(): void {
    for (const run of this.runs.values()) {
      if (isUnsettled(run)) run.acted = true;
    }
  }

  dismiss(): void {
    for (const run of this.runs.values()) {
      if (makesRoom(run)) run.dismissed = true;
    }
  }
}

export interface ScreenBar {
  sessionEvent(event: SessionDriverEvent): void;
  stateChanged(state: DesktopAppState): void;
  leave(): void;
  stateFor(window: BrowserWindow): ScreenBarState | null;
  runIn(window: BrowserWindow): SessionRef | undefined;
}

interface ShrunkWindow {
  readonly window: BrowserWindow;
  readonly bounds: Rectangle;
  readonly minimumSize: readonly number[];
  readonly forgetClose: () => void;
  state: ScreenBarState;
}

export function createScreenBar(options: {
  readonly window: () => BrowserWindow | null;
  readonly workAreaOf: (bounds: Rectangle) => Rectangle;
}): ScreenBar {
  const runs = new ScreenRuns();
  let shrunk: ShrunkWindow | undefined;
  let settling: ReturnType<typeof setTimeout> | undefined;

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

  const shrink = (words: string | undefined) => {
    const window = options.window();
    if (!window || window.isDestroyed() || window.isMinimized() || window.isFullScreen()) return;
    const bounds = window.getBounds();
    const [width = bounds.width, height = bounds.height] = window.getContentSize();
    const zoom = window.webContents.getZoomFactor();
    const closed = () => {
      shrunk = undefined;
      runs.dismiss();
    };
    window.once("closed", closed);
    shrunk = {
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

  const update = (change: () => void) => {
    try {
      change();
      if (!runs.unsettled) {
        clearTimeout(settling);
        settling = undefined;
      } else {
        settling ??= setTimeout(() => {
          settling = undefined;
          update(() => runs.settle());
        }, SETTLE_MS);
      }
      const run = runs.shown;
      if (!run) restore();
      else if (!shrunk) shrink(run.words);
      else if (shrunk.state.words !== run.words) {
        shrunk.state = { ...shrunk.state, words: run.words };
        publish(shrunk.window, shrunk.state);
      }
    } catch (error) {
      console.error("[screen-bar] could not update the window", error);
    }
  };

  return {
    sessionEvent: (event) => update(() => runs.sessionEvent(event)),
    stateChanged: (state) => update(() => runs.stateChanged(state)),
    leave: () => update(() => runs.dismiss()),
    stateFor: (window) => (shrunk?.window === window ? shrunk.state : null),
    runIn: (window) => (shrunk?.window === window ? runs.shown?.sessionRef : undefined),
  };
}
