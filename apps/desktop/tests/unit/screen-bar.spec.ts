import { expect, test } from "@playwright/test";
import type { BrowserWindow, Rectangle } from "electron";
import type { SessionDriverEvent, SessionStatus } from "@pi-gui/session-driver";
import { createEmptyDesktopAppState, type DesktopAppState } from "../../contracts/desktop-state";
import { levelTooLowReason } from "../../contracts/held-step";
import { desktopIpc } from "../../contracts/ipc";
import {
  barBounds,
  createScreenBar,
  reachableBounds,
  SCREEN_BAR_SIZE,
  ScreenRuns,
} from "../../electron/windows/screen-bar";

const first = { workspaceId: "w", sessionId: "one" };
const second = { workspaceId: "w", sessionId: "two" };
const timestamp = "2026-12-27T00:00:00.000Z";
const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;
const text = (value: string) => ({ content: [{ type: "text", text: value }] });

const started = (toolName: string, callId = "c1", sessionRef = first): SessionDriverEvent => ({
  type: "toolStarted",
  sessionRef,
  timestamp,
  toolName,
  callId,
  input: { lines: ["open Calculator"] },
});
const finished = (
  success: boolean,
  callId = "c1",
  output: unknown = text("open Calculator (ok)"),
): SessionDriverEvent => ({
  type: "toolFinished",
  sessionRef: first,
  timestamp,
  callId,
  success,
  output,
});
const failed = (sessionRef = first): SessionDriverEvent => ({
  type: "runFailed",
  sessionRef,
  timestamp,
  error: { message: "no" },
});
const snapshot = (status: SessionStatus) => ({
  ref: first,
  workspace: { workspaceId: "w", path: "/w" },
  title: "One",
  status,
  updatedAt: timestamp,
});

function appState(options: { status?: SessionStatus; asking?: boolean; sessions?: string[] } = {}) {
  const { status = "running", asking = false, sessions = ["one", "two"] } = options;
  return {
    ...createEmptyDesktopAppState(),
    workspaces: [{ id: "w", sessions: sessions.map((id) => ({ id, status })) }],
    sessionExtensionUiBySession: {
      "w:one": { pendingDialogs: asking ? [{ requestId: "q" }] : [] },
    },
  } as unknown as DesktopAppState;
}

for (const tool of ["act", "point", "run_task"]) {
  test(`${tool} makes room once it is known to run`, () => {
    const runs = new ScreenRuns();
    runs.sessionEvent(started(screen(tool)));
    expect(runs.shown).toBeUndefined();
    expect(runs.unsettled).toBe(true);
    runs.settle();
    expect(runs.shown?.sessionRef).toEqual(first);
  });
}

test("looking, asking about the screen and other tools never make room", () => {
  const runs = new ScreenRuns();
  const others = ["observe", "task_status", "tasks", "decide", "stop", "set_mode"].map(screen);
  for (const tool of [...others, "bash", "act"]) {
    runs.sessionEvent(started(tool));
    expect(runs.unsettled).toBe(false);
    runs.settle();
    runs.sessionEvent(finished(true));
    expect(runs.shown).toBeUndefined();
  }
});

test("a quick step that succeeds makes room, and a blocked or failed one does not", () => {
  const blocked = new ScreenRuns();
  blocked.sessionEvent(started(screen("act")));
  blocked.sessionEvent(finished(false, "c1", text(levelTooLowReason("screen", "act", "talk"))));
  blocked.settle();
  expect(blocked.shown).toBeUndefined();

  const quick = new ScreenRuns();
  quick.sessionEvent(started(screen("act")));
  quick.sessionEvent(finished(true));
  expect(quick.shown).toBeDefined();
});

test("a question holds the window at full size, and only a yes shrinks it", () => {
  for (const yes of [true, false]) {
    const runs = new ScreenRuns();
    runs.sessionEvent(started(screen("act")));
    runs.stateChanged(appState({ asking: true }));
    expect(runs.unsettled).toBe(false);
    runs.settle();
    expect(runs.shown).toBeUndefined();
    runs.stateChanged(appState());
    expect(runs.unsettled).toBe(true);
    if (!yes) runs.sessionEvent(finished(false));
    runs.settle();
    expect(runs.shown !== undefined).toBe(yes);
  }
});

test("a later question brings the window back until it is answered", () => {
  const runs = new ScreenRuns();
  runs.sessionEvent(started(screen("act")));
  runs.settle();
  runs.stateChanged(appState({ asking: true }));
  expect(runs.shown).toBeUndefined();
  runs.stateChanged(appState());
  expect(runs.shown).toBeDefined();
});

const endings: readonly (readonly [string, (runs: ScreenRuns) => void])[] = [
  [
    "finishes",
    (runs) =>
      runs.sessionEvent({
        type: "runCompleted",
        sessionRef: first,
        timestamp,
        snapshot: snapshot("idle"),
      }),
  ],
  ["fails", (runs) => runs.sessionEvent(failed())],
  [
    "is stopped",
    (runs) =>
      runs.sessionEvent({
        type: "sessionUpdated",
        sessionRef: first,
        timestamp,
        snapshot: snapshot("idle"),
      }),
  ],
  [
    "loses its session",
    (runs) =>
      runs.sessionEvent({ type: "sessionClosed", sessionRef: first, timestamp, reason: "ended" }),
  ],
  ["is no longer running in the app", (runs) => runs.stateChanged(appState({ status: "failed" }))],
  ["is gone from the app", (runs) => runs.stateChanged(appState({ sessions: ["two"] }))],
];
for (const [how, end] of endings) {
  test(`the window comes back when the run ${how}`, () => {
    const runs = new ScreenRuns();
    runs.sessionEvent(started(screen("act")));
    runs.settle();
    expect(runs.shown).toBeDefined();
    end(runs);
    expect(runs.shown).toBeUndefined();
    runs.sessionEvent(started(screen("act"), "c2"));
    runs.settle();
    expect(runs.shown).toBeDefined();
  });
}

test("a person who opens the window keeps it for the rest of that run", () => {
  const runs = new ScreenRuns();
  runs.sessionEvent(started(screen("act")));
  runs.settle();
  runs.dismiss();
  runs.sessionEvent(started(screen("act"), "c2"));
  runs.settle();
  expect(runs.shown).toBeUndefined();
  runs.sessionEvent(failed());
  runs.sessionEvent(started(screen("act"), "c3"));
  runs.settle();
  expect(runs.shown).toBeDefined();
});

test("the window waits for every run that uses the screen", () => {
  const runs = new ScreenRuns();
  runs.sessionEvent(started(screen("act")));
  runs.settle();
  runs.sessionEvent(started(screen("act"), "c1", second));
  runs.settle();
  runs.sessionEvent(failed(first));
  expect(runs.shown?.sessionRef).toEqual(second);
  runs.sessionEvent(failed(second));
  expect(runs.shown).toBeUndefined();
});

test("the bar says what the thread's row says", () => {
  const runs = new ScreenRuns();
  runs.sessionEvent(started(screen("act")));
  runs.settle();
  expect(runs.shown?.words).toBe("Screen step: open Calculator");
  runs.sessionEvent(
    finished(true, "c1", { ...text("open Calculator (ok)"), details: { screenMode: "drive" } }),
  );
  expect(runs.shown?.words).toBe("Acted: open Calculator");
  runs.sessionEvent(started("bash", "c2"));
  expect(runs.shown?.words).toBeUndefined();
});

test("the bar sits at the top right inside its display's work area", () => {
  for (const area of [
    { x: 0, y: 25, width: 1512, height: 900 },
    { x: -1920, y: -200, width: 1920, height: 1055 },
    { x: 100, y: 50, width: 300, height: 200 },
  ]) {
    const bar = barBounds(area);
    expect(bar.x).toBeGreaterThanOrEqual(area.x);
    expect(bar.y).toBeGreaterThanOrEqual(area.y);
    expect(bar.x + bar.width).toBeLessThanOrEqual(area.x + area.width);
    expect(bar.y + bar.height).toBeLessThanOrEqual(area.y + area.height);
    expect(bar.x + bar.width / 2).toBeGreaterThanOrEqual(area.x + area.width / 2);
  }
  expect(barBounds({ x: 0, y: 25, width: 1512, height: 900 })).toMatchObject(SCREEN_BAR_SIZE);
});

test("the window returns to its exact place unless that display is gone", () => {
  const area = { x: 0, y: 25, width: 1512, height: 900 };
  const partlyOff = { x: -300, y: 40, width: 1480, height: 980 };
  expect(reachableBounds(partlyOff, area)).toEqual(partlyOff);
  expect(reachableBounds({ x: 3000, y: 40, width: 1480, height: 980 }, area)).toEqual({
    x: 0,
    y: 25,
    width: 1480,
    height: 980,
  });
});

const FULL = { x: 40, y: 60, width: 1480, height: 980 };

function fakeWindow() {
  let bounds: Rectangle = FULL;
  let onTop = false;
  let destroyed = false;
  let fullScreen = false;
  let closed: (() => void) | undefined;
  const sent: unknown[] = [];
  const window = {
    isDestroyed: () => destroyed,
    isMinimized: () => false,
    isFullScreen: () => fullScreen,
    getBounds: () => bounds,
    getContentSize: () => [bounds.width, bounds.height],
    setBounds: (next: Rectangle) => {
      bounds = next;
    },
    getMinimumSize: () => [560, 600],
    setMinimumSize: () => undefined,
    setAlwaysOnTop: (next: boolean) => {
      onTop = next;
    },
    setVisibleOnAllWorkspaces: () => undefined,
    setFullScreenable: () => undefined,
    setWindowButtonVisibility: () => undefined,
    once: (_event: string, listener: () => void) => {
      closed = listener;
    },
    off: () => {
      closed = undefined;
    },
    webContents: {
      isDestroyed: () => destroyed,
      isCrashed: () => false,
      getZoomFactor: () => 1,
      send: (channel: string, state: unknown) => {
        if (channel === desktopIpc.screenBarChanged) sent.push(state);
      },
    },
  } as unknown as BrowserWindow;
  return {
    window,
    sent,
    now: () => ({ bounds, onTop }),
    setFullScreen: (next: boolean) => {
      fullScreen = next;
    },
    close: () => {
      destroyed = true;
      closed?.();
    },
  };
}

function setUp() {
  const fake = fakeWindow();
  const bar = createScreenBar({
    window: () => (fake.window.isDestroyed() ? null : fake.window),
    workAreaOf: () => ({ x: 0, y: 25, width: 1512, height: 900 }),
  });
  const act = (callId = "c1") => {
    bar.sessionEvent(started(screen("act"), callId));
    bar.sessionEvent(finished(true, callId));
  };
  return { ...fake, bar, act };
}

test("the window shrinks on top and returns to its exact bounds, however often steps run", () => {
  const { bar, act, now, sent, window } = setUp();
  act();
  act("c2");
  expect(now()).toMatchObject({ bounds: SCREEN_BAR_SIZE, onTop: true });
  expect(bar.runIn(window)).toEqual(first);
  expect(bar.stateFor(window)).toMatchObject({ width: FULL.width, height: FULL.height });
  bar.sessionEvent(failed());
  expect(now()).toEqual({ bounds: FULL, onTop: false });
  expect(bar.runIn(window)).toBeUndefined();
  expect(sent.at(-1)).toBeNull();
});

test("clicking the bar gives the window back while the run goes on", () => {
  const { bar, act, now } = setUp();
  act();
  bar.leave();
  act("c2");
  expect(now()).toEqual({ bounds: FULL, onTop: false });
});

test("a window closed as a bar is left alone, and a full-screen one is not shrunk", () => {
  const closing = setUp();
  closing.act();
  closing.close();
  expect(() => closing.bar.sessionEvent(failed())).not.toThrow();

  const fullScreen = setUp();
  fullScreen.setFullScreen(true);
  fullScreen.act();
  expect(fullScreen.now()).toEqual({ bounds: FULL, onTop: false });
});
