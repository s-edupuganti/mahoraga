import { mock } from "node:test";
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

const settle = (runs: ScreenRuns) => {
  for (const key of runs.unsettled) runs.settle(key);
};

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
    expect(runs.shown.at(-1)).toBeUndefined();
    expect(runs.unsettled).toHaveLength(1);
    settle(runs);
    expect(runs.shown.at(-1)?.sessionRef).toEqual(first);
  });
}

test("looking, asking about the screen and other tools never make room", () => {
  const runs = new ScreenRuns();
  const others = ["observe", "task_status", "tasks", "decide", "stop", "set_mode"].map(screen);
  for (const tool of [...others, "bash", "act"]) {
    runs.sessionEvent(started(tool));
    expect(runs.unsettled).toEqual([]);
    settle(runs);
    runs.sessionEvent(finished(true));
    expect(runs.shown.at(-1)).toBeUndefined();
  }
});

test("a quick step that succeeds makes room, and a blocked or failed one does not", () => {
  const blocked = new ScreenRuns();
  blocked.sessionEvent(started(screen("act")));
  blocked.sessionEvent(finished(false, "c1", text(levelTooLowReason("screen", "act", "talk"))));
  settle(blocked);
  expect(blocked.shown.at(-1)).toBeUndefined();

  const quick = new ScreenRuns();
  quick.sessionEvent(started(screen("act")));
  quick.sessionEvent(finished(true));
  expect(quick.shown.at(-1)).toBeDefined();
});

test("a question holds the window at full size, and only a yes shrinks it", () => {
  for (const yes of [true, false]) {
    const runs = new ScreenRuns();
    runs.sessionEvent(started(screen("act")));
    runs.stateChanged(appState({ asking: true }));
    expect(runs.unsettled).toEqual([]);
    settle(runs);
    expect(runs.shown.at(-1)).toBeUndefined();
    runs.stateChanged(appState());
    expect(runs.unsettled).toHaveLength(1);
    if (!yes) runs.sessionEvent(finished(false));
    settle(runs);
    expect(runs.shown.at(-1) !== undefined).toBe(yes);
  }
});

test("a later question brings the window back until it is answered", () => {
  const runs = new ScreenRuns();
  runs.sessionEvent(started(screen("act")));
  settle(runs);
  runs.stateChanged(appState({ asking: true }));
  expect(runs.shown.at(-1)).toBeUndefined();
  runs.stateChanged(appState());
  expect(runs.shown.at(-1)).toBeDefined();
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
    settle(runs);
    expect(runs.shown.at(-1)).toBeDefined();
    end(runs);
    expect(runs.shown.at(-1)).toBeUndefined();
    runs.sessionEvent(started(screen("act"), "c2"));
    settle(runs);
    expect(runs.shown.at(-1)).toBeDefined();
  });
}

test("a person who opens the window keeps it for the rest of that run", () => {
  const runs = new ScreenRuns();
  runs.sessionEvent(started(screen("act")));
  settle(runs);
  runs.dismiss(first);
  runs.sessionEvent(started(screen("act"), "c2"));
  settle(runs);
  expect(runs.shown.at(-1)).toBeUndefined();
  runs.sessionEvent(failed());
  runs.sessionEvent(started(screen("act"), "c3"));
  settle(runs);
  expect(runs.shown.at(-1)).toBeDefined();
});

test("the window waits for every run that uses the screen", () => {
  const runs = new ScreenRuns();
  runs.sessionEvent(started(screen("act")));
  settle(runs);
  runs.sessionEvent(started(screen("act"), "c1", second));
  settle(runs);
  runs.sessionEvent(failed(first));
  expect(runs.shown.at(-1)?.sessionRef).toEqual(second);
  runs.sessionEvent(failed(second));
  expect(runs.shown.at(-1)).toBeUndefined();
});

test("the bar says what the thread's row says", () => {
  const runs = new ScreenRuns();
  runs.sessionEvent(started(screen("act")));
  settle(runs);
  expect(runs.shown.at(-1)?.words).toBe("Screen step: open Calculator");
  runs.sessionEvent(
    finished(true, "c1", { ...text("open Calculator (ok)"), details: { screenMode: "drive" } }),
  );
  expect(runs.shown.at(-1)?.words).toBe("Acted: open Calculator");
});

test("the bar keeps naming the last action while the agent looks at the result", () => {
  const runs = new ScreenRuns();
  runs.sessionEvent(started(screen("act")));
  runs.sessionEvent(
    finished(true, "c1", { ...text("open Calculator (ok)"), details: { screenMode: "drive" } }),
  );
  for (const [index, tool] of ["observe", "decide", "task_status", "tasks"].entries()) {
    const callId = `look-${index}`;
    runs.sessionEvent(started(screen(tool), callId));
    expect(runs.shown.at(-1)?.words).toBe("Acted: open Calculator");
    runs.sessionEvent(finished(true, callId, text("{}")));
    expect(runs.shown.at(-1)?.words).toBe("Acted: open Calculator");
  }
  runs.sessionEvent({ ...started("screen_do", "look"), input: {} } as SessionDriverEvent);
  expect(runs.shown.at(-1)?.words).toBe("Acted: open Calculator");
});

const UNFINISHED: readonly (readonly [string, boolean, unknown])[] = [
  ["finds Freefall stopped", true, text("open Calculator (error: mode_unavailable)")],
  ["is refused", true, text("open Calculator (denied: needs a yes)")],
  ["fails", false, text("Connection closed")],
];
for (const [how, success, output] of UNFINISHED) {
  test(`the window comes back at once when a screen step ${how}, until one works again`, () => {
    const runs = new ScreenRuns();
    runs.sessionEvent(started(screen("act")));
    runs.sessionEvent(finished(true));
    expect(runs.shown.at(-1)).toBeDefined();
    runs.sessionEvent(started(screen("act"), "c2"));
    runs.sessionEvent(finished(success, "c2", output));
    expect(runs.shown.at(-1)).toBeUndefined();
    expect(runs.unsettled).toEqual([]);
    runs.sessionEvent(started(screen("act"), "c3"));
    runs.sessionEvent(finished(true, "c3"));
    expect(runs.shown.at(-1)).toBeDefined();
  });
}

test("the window comes back when the agent stops its screen task, and only for that thread", () => {
  const { one, two, open, bar, act } = setUpTwo();
  act(first);
  act(second);
  bar.sessionEvent(started(screen("run_task"), "c2"));
  bar.sessionEvent(finished(true, "c2", text('{"task_id":1}')));
  bar.sessionEvent(started(screen("task_status"), "c3"));
  bar.sessionEvent(finished(true, "c3", text('{"state":"active"}')));
  expect(one.now().onTop).toBe(true);

  bar.sessionEvent(started(screen("stop"), "c4"));
  expect(one.now().onTop).toBe(true);
  bar.sessionEvent(finished(true, "c4", text("stopped")));
  expect(one.now()).toEqual(AT_REST);
  expect(two.now().onTop).toBe(true);

  // Nothing but another action makes it small again.
  bar.sessionEvent(failed(second));
  bar.sessionEvent(started(screen("observe"), "c5"));
  bar.sessionEvent(finished(true, "c5", text("{}")));
  expect(one.now()).toEqual(AT_REST);
  open.delete(two);
  act(first);
  expect(one.now().onTop).toBe(true);
});

test("a screen step that never worked does not shrink the window, though its reply came", () => {
  const runs = new ScreenRuns();
  runs.sessionEvent(started(screen("act")));
  runs.sessionEvent(finished(true, "c1", text("open Calculator (error: mode_unavailable)")));
  settle(runs);
  expect(runs.shown.at(-1)).toBeUndefined();
});

for (const tool of ["bash", "read", "codemode"]) {
  test(`moving on to ${tool} gives the window back, unless a screen step follows in time`, () => {
    const runs = new ScreenRuns();
    runs.sessionEvent(started(screen("act")));
    runs.sessionEvent(finished(true));
    expect(runs.leaving).toEqual([]);

    runs.sessionEvent(started(tool, "c2"));
    expect(runs.leaving).toHaveLength(1);
    expect(runs.shown.at(-1)?.words).toBe("Screen step: open Calculator");
    runs.sessionEvent(started(screen("observe"), "c3"));
    expect(runs.leaving).toEqual([]);
    runs.sessionEvent(finished(true, "c3", text("{}")));

    // A quick command ends before the delay does, and still counts as moving on.
    runs.sessionEvent(started(tool, "c4"));
    runs.sessionEvent(finished(true, "c4", text("")));
    expect(runs.leaving).toHaveLength(1);
    for (const key of runs.leaving) runs.leave(key);
    expect(runs.shown.at(-1)).toBeUndefined();
    expect(runs.leaving).toEqual([]);

    runs.sessionEvent(started(screen("act"), "c5"));
    runs.sessionEvent(finished(true, "c5"));
    expect(runs.shown.at(-1)).toBeDefined();
  });
}

test("a command beside a screen step gives the window back once the screen step is over", () => {
  const runs = new ScreenRuns();
  runs.sessionEvent(started(screen("act")));
  runs.sessionEvent(started("bash", "c2"));
  settle(runs);
  expect(runs.leaving).toEqual([]);
  runs.sessionEvent(finished(true));
  expect(runs.leaving).toHaveLength(1);
});

test("a script that works the screen keeps the bar between its steps", () => {
  const runs = new ScreenRuns();
  const inner = (tool: string, callId: string) =>
    ({ ...started(tool, `s/${callId}`), parentCallId: "s" }) as SessionDriverEvent;
  runs.sessionEvent(started("codemode", "s"));
  runs.sessionEvent(inner(screen("act"), "1"));
  runs.sessionEvent(finished(true, "s/1"));
  expect(runs.shown.at(-1)).toBeDefined();
  expect(runs.leaving).toEqual([]);
  runs.sessionEvent(inner("bash", "2"));
  expect(runs.leaving).toHaveLength(1);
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
  let minimized = false;
  let closed: (() => void) | undefined;
  const sent: unknown[] = [];
  const window = {
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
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
    setMinimized: (next: boolean) => {
      minimized = next;
    },
    close: () => {
      destroyed = true;
      closed?.();
    },
  };
}

function setUp(showing = first) {
  const fake = fakeWindow();
  const bar = createScreenBar({
    windowsShowing: ({ sessionId }) =>
      sessionId === showing.sessionId && !fake.window.isDestroyed() ? [fake.window] : [],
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
  expect(bar.stateFor(window)).toMatchObject({ width: FULL.width, height: FULL.height });
  bar.sessionEvent(failed());
  expect(now()).toEqual({ bounds: FULL, onTop: false });
  expect(bar.stateFor(window)).toBeNull();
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

test("a run whose thread no window shows leaves every window alone", () => {
  const { act, now, sent } = setUp(second);
  act();
  expect(now()).toEqual({ bounds: FULL, onTop: false });
  expect(sent).toEqual([]);
});

/** Two windows and two running threads; `open` says which thread each window shows. */
function setUpTwo() {
  const one = fakeWindow();
  const two = fakeWindow();
  const open = new Map([
    [one, "one"],
    [two, "two"],
  ]);
  const bar = createScreenBar({
    windowsShowing: ({ sessionId }) =>
      [...open].filter(([, shown]) => shown === sessionId).map(([{ window }]) => window),
    workAreaOf: () => ({ x: 0, y: 25, width: 1512, height: 900 }),
  });
  const act = (sessionRef: typeof first) => {
    bar.sessionEvent(started(screen("act"), "c1", sessionRef));
    bar.sessionEvent({ ...finished(true), sessionRef } as SessionDriverEvent);
  };
  return { one, two, open, bar, act };
}
const AT_REST = { bounds: FULL, onTop: false };

test("each thread shrinks its own window, one at a time", () => {
  const { one, two, bar, act } = setUpTwo();
  act(first);
  act(second);
  expect(one.now().onTop).toBe(true);
  expect(two.now()).toEqual(AT_REST);
  bar.sessionEvent(failed(first));
  expect(one.now()).toEqual(AT_REST);
  expect(two.now().onTop).toBe(true);
  bar.sessionEvent(failed(second));
  expect(two.now()).toEqual(AT_REST);
});

test("a window that goes to another thread comes back, and the bar follows the thread", () => {
  const { one, two, open, bar, act } = setUpTwo();
  act(first);
  expect(one.now().onTop).toBe(true);
  open.set(one, "other");
  bar.windowsChanged();
  expect(one.now()).toEqual(AT_REST);
  expect(one.sent.at(-1)).toBeNull();
  expect(two.now()).toEqual(AT_REST);

  two.setFullScreen(true);
  open.set(two, "one");
  bar.windowsChanged();
  expect(two.now()).toEqual(AT_REST);
  two.setFullScreen(false);
  bar.windowsChanged();
  expect(two.now().onTop).toBe(true);
  expect(one.now()).toEqual(AT_REST);
});

test("opening one bar leaves the other thread's window free to be one", () => {
  const { one, two, bar, act } = setUpTwo();
  act(second);
  act(first);
  expect(two.now().onTop).toBe(true);
  bar.leave();
  expect(two.now()).toEqual(AT_REST);
  expect(one.now().onTop).toBe(true);
  act(second);
  bar.sessionEvent(failed(first));
  expect(one.now()).toEqual(AT_REST);
  expect(two.now()).toEqual(AT_REST);
});

test("closing one bar leaves the other thread's window free to be one", () => {
  const { one, two, open, bar, act } = setUpTwo();
  act(first);
  act(second);
  expect(one.now().onTop).toBe(true);
  open.delete(one);
  one.close();
  expect(two.now().onTop).toBe(true);
  bar.sessionEvent(failed(second));
  expect(two.now()).toEqual(AT_REST);
});

test("a minimized bar stays one, and no minimized window becomes one", () => {
  const { one, two, open, bar, act } = setUpTwo();
  act(first);
  one.setMinimized(true);
  bar.windowsChanged();
  expect(one.now().onTop).toBe(true);
  open.set(one, "other");
  open.set(two, "one");
  two.setMinimized(true);
  bar.windowsChanged();
  expect(one.now()).toEqual(AT_REST);
  expect(two.now()).toEqual(AT_REST);
});

test.describe("with a clock the test moves", () => {
  test.beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  test.afterEach(() => mock.timers.reset());

  test("a quick command between screen steps does not move the window, and a longer one does", () => {
    const { bar, act, now } = setUp();
    act();
    bar.sessionEvent(started("bash", "c2"));
    mock.timers.tick(999);
    expect(now().onTop).toBe(true);
    bar.sessionEvent(started(screen("observe"), "c3"));
    mock.timers.tick(5_000);
    expect(now().onTop).toBe(true);
    bar.sessionEvent(finished(true, "c3", text("{}")));
    bar.sessionEvent(started("bash", "c4"));
    mock.timers.tick(999);
    expect(now().onTop).toBe(true);
    mock.timers.tick(1);
    expect(now()).toEqual(AT_REST);
  });

  test("each thread has its own second to come back to the screen", () => {
    const { one, two, bar, act } = setUpTwo();
    act(first);
    act(second);
    bar.sessionEvent(started("bash", "c2", first));
    mock.timers.tick(600);
    bar.sessionEvent(started("bash", "c2", second));
    mock.timers.tick(400);
    expect(one.now()).toEqual(AT_REST);
    expect(two.now().onTop).toBe(true);
    mock.timers.tick(599);
    expect(two.now().onTop).toBe(true);
    mock.timers.tick(1);
    expect(two.now()).toEqual(AT_REST);
  });

  test("each thread's step is known to run after its own wait", () => {
    const { one, two, bar } = setUpTwo();
    bar.sessionEvent(started(screen("act")));
    mock.timers.tick(200);
    bar.sessionEvent(started(screen("act"), "c1", second));
    mock.timers.tick(50);
    expect(one.now().onTop).toBe(true);
    bar.sessionEvent(failed(first));
    expect(two.now()).toEqual(AT_REST);
    mock.timers.tick(200);
    expect(two.now().onTop).toBe(true);
  });
});
