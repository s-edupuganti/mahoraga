import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import type { BrowserWindow, Rectangle } from "electron";
import type { SessionDriverEvent, SessionStatus } from "@pi-gui/session-driver";
import { createEmptyDesktopAppState, type DesktopAppState } from "../../contracts/desktop-state";
import { levelTooLowReason } from "../../contracts/held-step";
import { desktopIpc } from "../../contracts/ipc";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import {
  barBounds,
  createScreenBar,
  reachableBounds,
  SCREEN_BAR_SIZE,
  ScreenRuns,
} from "../../electron/windows/screen-bar";
import { INTERRUPTED, KEYS_SENT } from "./screen-driver-results";

const first = { workspaceId: "w", sessionId: "one" };
const second = { workspaceId: "w", sessionId: "two" };
const timestamp = "2026-12-27T00:00:00.000Z";
const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;
const text = (value: string) => ({ content: [{ type: "text", text: value }] });

const started = (
  toolName: string,
  callId = "c1",
  sessionRef = first,
  runId?: string,
): SessionDriverEvent => ({
  type: "toolStarted",
  sessionRef,
  ...(runId === undefined ? {} : { runId }),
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
const snapshot = (status: SessionStatus, ref = first) => ({
  ref,
  workspace: { workspaceId: "w", path: "/w" },
  title: "One",
  status,
  updatedAt: timestamp,
});

/** What the app hears of a run that was stopped, and of no other. */
const stoppedRun = (sessionRef = first): SessionDriverEvent => ({
  type: "sessionUpdated",
  sessionRef,
  timestamp,
  snapshot: snapshot("idle", sessionRef),
});
const completed = (): SessionDriverEvent => ({
  type: "runCompleted",
  sessionRef: first,
  timestamp,
  snapshot: snapshot("idle"),
});

const settle = (runs: ScreenRuns) => {
  for (const key of runs.unsettled) runs.settle(key);
};

function appState(
  options: { status?: SessionStatus; asking?: boolean; sessions?: string[]; title?: string } = {},
) {
  const { status = "running", asking = false, sessions = ["one", "two"], title = "T" } = options;
  return {
    ...createEmptyDesktopAppState(),
    workspaces: [
      { id: "w", sessions: sessions.map((id) => ({ id, status, title: `${title} ${id}` })) },
    ],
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

test("a built-in step that can act makes room, and one that only looks does not", () => {
  for (const [tool, input, acts] of [
    ["click", { x: 1, y: 2 }, true],
    ["run_steps", { steps: [{ tool: "click", args: { x: 1, y: 2 } }], observe: {} }, true],
    ["get_window_state", { pid: 7 }, false],
    ["get_window_state", { pid: 7, screenshot_out_file: "/tmp/a.png" }, false],
    ["list_windows", {}, false],
  ] as const) {
    const slow = new ScreenRuns();
    slow.sessionEvent({ ...started(builtInScreenToolName(tool)), input } as SessionDriverEvent);
    expect(slow.unsettled, tool).toHaveLength(acts ? 1 : 0);
    settle(slow);
    expect(slow.shown, tool).toHaveLength(acts ? 1 : 0);

    const quick = new ScreenRuns();
    quick.sessionEvent({ ...started(builtInScreenToolName(tool)), input } as SessionDriverEvent);
    quick.sessionEvent(finished(true, "c1", text("✅ Done.")));
    expect(quick.shown, tool).toHaveLength(acts ? 1 : 0);
  }
});

test("a built-in step that the driver refused or broke off keeps the full window", () => {
  const press = { tool: "press_key", args: { key: "b" } };
  const broken = `run_steps: step 2 of 2 failed; 1 step(s) ran before it, 0 not run\n1. press_key ok: ${KEYS_SENT[0]}\n2. press_key ERROR (action): ${INTERRUPTED}`;
  for (const [tool, input, success, reply, words] of [
    ["click", { x: 1, y: 2 }, true, "Refused: no.", "Failed: click the point 1, 2"],
    ["click", { x: 1, y: 2 }, true, "Partly done: no.", "Partly done: click the point 1, 2"],
    ["run_steps", { steps: [press, press] }, false, broken, "Partly done: press “b”; press “b”"],
  ] as const) {
    const runs = new ScreenRuns();
    runs.sessionEvent(started(builtInScreenToolName("click"), "c0"));
    runs.sessionEvent(finished(true, "c0", text("✅ Done.")));
    const [run] = runs.shown;
    expect(run, words).toBeDefined();
    runs.sessionEvent({
      ...started(builtInScreenToolName(tool)),
      input,
    } as SessionDriverEvent);
    runs.sessionEvent(finished(success, "c1", text(reply)));
    expect(runs.shown, words).toEqual([]);
    expect(run?.words).toBe(words);
  }
});

test("a look at the result keeps the words of the built-in step before it", () => {
  const runs = new ScreenRuns();
  runs.sessionEvent(started(builtInScreenToolName("click")));
  runs.sessionEvent(finished(true));
  const words = runs.shown.at(-1)?.words;
  expect(words).toBeTruthy();
  runs.sessionEvent(started(builtInScreenToolName("get_window_state"), "c2"));
  expect(runs.shown.at(-1)?.words).toBe(words);
});

test("a built-in step that was held back or failed keeps the full window", () => {
  for (const reply of [levelTooLowReason("screen", "act", "talk"), "window not found"]) {
    const runs = new ScreenRuns();
    runs.sessionEvent(started(builtInScreenToolName("click")));
    runs.sessionEvent(finished(false, "c1", text(reply)));
    settle(runs);
    expect(runs.shown).toEqual([]);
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
  ["finishes", (runs) => runs.sessionEvent(completed())],
  ["fails", (runs) => runs.sessionEvent(failed())],
  ["is stopped", (runs) => runs.sessionEvent(stoppedRun())],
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
  runs.dismiss(runs.shown[0]!);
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

test("each further bar takes the next free place, and the last one when none is free", () => {
  const area = { x: 0, y: 25, width: 1512, height: 250 };
  const top = barBounds(area);
  const second = barBounds(area, [top]);
  const third = barBounds(area, [top, second]);
  expect(second.y).toBeGreaterThanOrEqual(top.y + top.height);
  expect(third.y).toBeGreaterThanOrEqual(second.y + second.height);
  expect(barBounds(area, [second, third])).toEqual(top);
  expect(barBounds(area, [top, third])).toEqual(second);
  const over = barBounds(area, [top, second, third]);
  expect(over.y + over.height).toBeLessThanOrEqual(area.y + area.height);
});

const FULL = { x: 40, y: 60, width: 1480, height: 980 };

function fakeWindow(opened: Rectangle = FULL) {
  let bounds = opened;
  let onTop = false;
  let destroyed = false;
  let fullScreen = false;
  let minimized = false;
  let hidden = false;
  let overFullScreen: boolean | undefined;
  const closed = new Set<() => void>();
  const sent: unknown[] = [];
  const close = () => {
    destroyed = true;
    const listeners = [...closed];
    closed.clear();
    for (const listener of listeners) listener();
  };
  const window = {
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    isVisible: () => !hidden,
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
    setVisibleOnAllWorkspaces: (
      on: boolean,
      options: { visibleOnFullScreen?: boolean; skipTransformProcessType?: boolean },
    ) => {
      // Without this the Dock icon would come and go.
      expect(options.skipTransformProcessType).toBe(true);
      overFullScreen = on && options.visibleOnFullScreen === true;
    },
    setFullScreenable: () => undefined,
    setWindowButtonVisibility: () => undefined,
    once: (_event: string, listener: () => void) => closed.add(listener),
    off: (_event: string, listener: () => void) => closed.delete(listener),
    destroy: () => close(),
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
    isGone: () => destroyed,
    isOverFullScreen: () => overFullScreen,
    setFullScreen: (next: boolean) => {
      fullScreen = next;
    },
    setMinimized: (next: boolean) => {
      minimized = next;
    },
    setHidden: (next: boolean) => {
      hidden = next;
    },
    close,
  };
}

type StopThread = (sessionRef: typeof first, runId?: string) => Promise<unknown>;

/** `cannotOpen` is asked before each window, and `stopThread` ends the run unless it is given. */
function createBar(
  windowsShowing: (sessionId: string) => readonly BrowserWindow[],
  { cannotOpen = () => false, stopThread }: { cannotOpen?: () => boolean; stopThread?: StopThread },
) {
  /** Every window that was opened only to be a bar. */
  const own: ReturnType<typeof fakeWindow>[] = [];
  /** The full windows that threads got instead. */
  const full: ReturnType<typeof fakeWindow>[] = [];
  const said: unknown[] = [];
  const log: string[] = [];
  const openedThreads: unknown[] = [];
  const stoppedThreads: unknown[] = [];
  const opened = { bars: 0, full: 0 };
  const open = (kind: keyof typeof opened) => {
    opened[kind] += 1;
    if (cannotOpen()) throw new Error("no more windows");
  };
  const bar = createScreenBar({
    windowsShowing: ({ sessionId }) => [
      ...windowsShowing(sessionId),
      ...(sessionId === "one" ? full.filter((fake) => !fake.isGone()) : []).map(
        ({ window }) => window,
      ),
    ],
    isVisible: (window) => window.isVisible() && !window.isMinimized(),
    workAreaOf: () => ({ x: 0, y: 25, width: 1512, height: 900 }),
    openOwn: (bounds) => {
      open("bars");
      const fake = fakeWindow(bounds);
      own.push(fake);
      return fake.window;
    },
    openFull: (sessionRef) => {
      expect(sessionRef).toEqual(first);
      open("full");
      const fake = fakeWindow();
      full.push(fake);
      return fake.window;
    },
    tellThread: async (sessionRef, message) => void said.push([sessionRef, message]),
    log: (error) => log.push(error),
    openThread: async (sessionRef) => void openedThreads.push(sessionRef),
    stopThread: async (sessionRef, runId) => {
      stoppedThreads.push(sessionRef);
      if (stopThread) return stopThread(sessionRef, runId);
      bar.sessionEvent(stoppedRun(sessionRef));
    },
  });
  /** What the page of this window sends now, or later from the bar it showed at the time. */
  const press = ({ window }: Pick<ReturnType<typeof fakeWindow>, "window">) => {
    const id = bar.stateFor(window)?.id;
    return { stop: () => bar.stop(window, id), leave: () => bar.leave(window, id) };
  };
  const threadIn = ({ window }: Pick<ReturnType<typeof fakeWindow>, "window">) =>
    bar.stateFor(window)?.thread;
  const act = (sessionRef = first, callId = "c1") => {
    bar.sessionEvent(started(screen("act"), callId, sessionRef));
    bar.sessionEvent({ ...finished(true, callId), sessionRef } as SessionDriverEvent);
  };
  bar.stateChanged(appState());
  const ownOpen = () => own.filter((fake) => !fake.isGone());
  type Fake = Pick<ReturnType<typeof fakeWindow>, "window">;
  /** Its page asks what to show, as every page does at its start. */
  const start = ({ window }: Fake) => bar.stateFor(window);
  /** Its page has drawn this thread, with its Stop. */
  const draw = ({ window }: Fake, sessionRef = first, runId?: string) =>
    bar.stopShown(window, { ...sessionRef, runId });
  const failLast = (windows: typeof own, reason = "its page ended: crashed") => {
    const last = windows.at(-1)!;
    bar.pageEnded(last.window, reason);
    expect(last.isGone()).toBe(true);
    // A crash during a load is told of twice.
    bar.pageEnded(last.window, reason);
  };
  return {
    ...{ bar, act, own, ownOpen, openedThreads, stoppedThreads, press, threadIn },
    ...{ full, said, log, start, draw, failLast, opened },
    tellLate: ({ window }: Fake) => bar.pageEnded(window, "its page did not load"),
  };
}

function setUp(showing = first, options: Parameters<typeof createBar>[1] = {}) {
  const fake = fakeWindow();
  const created = createBar(
    (sessionId) => (sessionId === showing.sessionId && !fake.isGone() ? [fake.window] : []),
    options,
  );
  created.start(fake);
  created.draw(fake, showing);
  return { ...fake, ...created };
}

test("the window shrinks on top and returns to its exact bounds, however often steps run", () => {
  const { bar, act, now, sent, window, own } = setUp();
  act();
  act(first, "c2");
  expect(now()).toMatchObject({ bounds: SCREEN_BAR_SIZE, onTop: true });
  expect(bar.stateFor(window)).toMatchObject({ width: FULL.width, height: FULL.height });
  bar.sessionEvent(failed());
  expect(now()).toEqual({ bounds: FULL, onTop: false });
  expect(bar.stateFor(window)).toBeNull();
  expect(sent.at(-1)).toBeNull();
  expect(own).toEqual([]);
});

test("clicking the bar gives the window back while the run goes on", () => {
  const { act, now, window, own, openedThreads, press } = setUp();
  act();
  press({ window }).leave();
  act(first, "c2");
  expect(now()).toEqual({ bounds: FULL, onTop: false });
  expect(own).toEqual([]);
  expect(openedThreads).toEqual([]);
});

/** The app reads that a run is over while its last steps are still to be told, and they are then. */
function endKnownFirst(bar: ReturnType<typeof createScreenBar>) {
  bar.stateChanged(appState({ status: "idle" }));
  bar.stateChanged(appState());
}

test("a click on the bar holds for the last steps of the run, though the app knows of its end first", () => {
  const { bar, now, window, press } = setUp();
  const act = (callId: string, runId: string) => {
    bar.sessionEvent(started(screen("act"), callId, first, runId));
    bar.sessionEvent(finished(true, callId));
  };
  act("c1", "run-1");
  press({ window }).leave();
  for (const callId of ["c2", "c3"]) {
    endKnownFirst(bar);
    act(callId, "run-1");
    expect(now()).toEqual(AT_REST);
  }
  bar.sessionEvent(completed());

  // The click was for that run and for no later one.
  act("c4", "run-2");
  expect(now().onTop).toBe(true);
});

test("a run that the app took for ended too early is small again, unless someone clicked its bar", () => {
  const { bar, now } = setUp();
  for (const callId of ["c1", "c2"]) {
    bar.sessionEvent(started(screen("act"), callId, first, "run-1"));
    bar.sessionEvent(finished(true, callId));
    expect(now().onTop).toBe(true);
    endKnownFirst(bar);
    expect(now()).toEqual(AT_REST);
  }
});

test("a full-screen window is not shrunk, and its thread has a bar beside it", () => {
  const { act, now, setFullScreen, ownOpen, bar } = setUp();
  setFullScreen(true);
  act();
  expect(now()).toEqual({ bounds: FULL, onTop: false });
  expect(ownOpen()).toHaveLength(1);
  setFullScreen(false);
  bar.windowsChanged();
  expect(now().onTop).toBe(true);
  expect(ownOpen()).toEqual([]);
});

test("a thread that no window shows gets a bar of its own and leaves every window alone", () => {
  const { bar, act, now, sent, window, own, ownOpen } = setUp(second);
  act();
  expect(now()).toEqual({ bounds: FULL, onTop: false });
  expect(sent).toEqual([]);
  expect(bar.stateFor(window)).toBeNull();

  const [mine] = ownOpen();
  expect(mine!.now()).toMatchObject({ bounds: SCREEN_BAR_SIZE, onTop: true });
  expect(bar.stateFor(mine!.window)).toMatchObject({
    thread: "T one",
    words: "Screen step: open Calculator",
  });

  // More steps and looks keep the same window.
  bar.sessionEvent(started(screen("observe"), "c2"));
  bar.sessionEvent(finished(true, "c2", text("{}")));
  act(first, "c3");
  expect(ownOpen()).toEqual([mine]);
  bar.sessionEvent(failed());
  expect(mine!.isGone()).toBe(true);
  expect(own).toHaveLength(1);
  expect(bar.stateFor(mine!.window)).toBeNull();
});

test("a bar of its own stays when a step fails, and goes when the thread stops its screen work", () => {
  const { bar, act, ownOpen } = setUp(second);
  act();
  const [mine] = ownOpen();
  bar.sessionEvent(started(screen("act"), "c2"));
  bar.sessionEvent(finished(false, "c2", text("Connection closed")));
  expect(ownOpen()).toEqual([mine]);
  act(first, "c3");
  expect(ownOpen()).toEqual([mine]);
  bar.sessionEvent(started(screen("stop"), "c4"));
  bar.sessionEvent(finished(true, "c4", text("stopped")));
  expect(ownOpen()).toEqual([]);

  act(first, "c5");
  expect(ownOpen()).toHaveLength(1);
  bar.sessionEvent(started(screen("act"), "c6"));
  bar.sessionEvent(finished(true, "c6", text("open Calculator (error: mode_unavailable)")));
  expect(ownOpen()).toEqual([]);
});

test("a bar of its own goes while its thread asks and when the thread is gone from the app", () => {
  const { bar, act, ownOpen } = setUp(second);
  act();
  bar.stateChanged(appState({ asking: true }));
  expect(ownOpen()).toEqual([]);
  bar.stateChanged(appState());
  expect(ownOpen()).toHaveLength(1);
  bar.stateChanged(appState({ sessions: ["two"] }));
  expect(ownOpen()).toEqual([]);
});

test("clicking a bar of its own opens its thread, which then stays in the full window", () => {
  const { one, two, open, bar, act, ownOpen, openedThreads, press } = setUpTwo();
  open.set(one, "other");
  act(first);
  const [mine] = ownOpen();
  press(mine!).leave();
  expect(openedThreads).toEqual([first]);
  // Until a window shows the thread, the bar is the only Stop.
  expect(ownOpen()).toEqual([mine]);
  open.set(one, "one");
  bar.windowsChanged();
  expect(ownOpen()).toEqual([]);
  act(first);
  expect(one.now()).toEqual(AT_REST);

  // Minimized or showing another thread, the window no longer has its Stop in sight.
  one.setMinimized(true);
  bar.windowsChanged();
  expect(ownOpen()).toHaveLength(1);
  one.setMinimized(false);
  bar.windowsChanged();
  expect(ownOpen()).toEqual([]);
  open.set(one, "other");
  bar.windowsChanged();
  expect(ownOpen()).toHaveLength(1);
  expect(two.now()).toEqual(AT_REST);
});

test("a bar of its own that someone closes comes back, unless the app quits", () => {
  const { bar, act, own, ownOpen, threadIn } = setUp(second);
  act();
  own[0]!.close();
  expect(ownOpen()).toHaveLength(1);
  expect(threadIn(ownOpen()[0]!)).toBe("T one");
  bar.end();
  ownOpen()[0]!.close();
  act(first, "c2");
  expect(ownOpen()).toEqual([]);
});

test("a window has its thread in sight only once its page has started", () => {
  const { bar, act, ownOpen, open, start } = setUpTwo();
  const late = fakeWindow();
  open.clear();
  act();
  open.set(late, "one");
  bar.windowsChanged();
  expect(ownOpen()).toHaveLength(1);
  expect(late.now()).toEqual(AT_REST);
  start(late);
  expect(ownOpen()).toEqual([]);
  expect(late.now().onTop).toBe(true);
});

test("a bar says a new title of its thread", () => {
  const { bar, act, now, window, sent } = setUp();
  act();
  expect(bar.stateFor(window)?.thread).toBe("T one");
  bar.stateChanged(appState({ title: "New" }));
  expect(sent.at(-1)).toMatchObject({ thread: "New one" });
  const count = sent.length;
  bar.stateChanged(appState({ title: "New" }));
  expect(sent).toHaveLength(count);
  expect(now().onTop).toBe(true);
});

/** Two windows and two running threads; `open` says which thread each window shows. */
function setUpTwo(options: Parameters<typeof createBar>[1] = {}) {
  const one = fakeWindow();
  const two = fakeWindow();
  const open = new Map([
    [one, "one"],
    [two, "two"],
  ]);
  const showing = (sessionId: string) =>
    [...open]
      .filter(([fake, shown]) => shown === sessionId && !fake.isGone())
      .map(([{ window }]) => window);
  const created = createBar(showing, options);
  for (const [fake, thread] of [
    [one, first],
    [two, second],
  ] as const) {
    created.start(fake);
    created.draw(fake, thread);
  }
  return { one, two, open, ...created };
}
const AT_REST = { bounds: FULL, onTop: false };

test("each thread shrinks its own window, and neither bar covers, moves or ends the other", () => {
  const { one, two, bar, act } = setUpTwo();
  act(first);
  const place = one.now();
  act(second);
  act(first);
  act(second);
  expect(one.now()).toEqual(place);
  expect(two.now().onTop).toBe(true);
  expect(two.now().bounds.y).toBeGreaterThanOrEqual(place.bounds.y + place.bounds.height);
  const below = two.now();
  bar.sessionEvent(failed(first));
  expect(one.now()).toEqual(AT_REST);
  expect(two.now()).toEqual(below);
  bar.sessionEvent(failed(second));
  expect(two.now()).toEqual(AT_REST);
});

test("a window that goes to another thread comes back, and the bar follows the thread", () => {
  const { one, two, open, bar, act, own, ownOpen } = setUpTwo();
  act(first);
  const place = one.now();
  open.set(one, "other");
  bar.windowsChanged();
  expect(one.now()).toEqual(AT_REST);
  expect(one.sent.at(-1)).toBeNull();
  expect(two.now()).toEqual(AT_REST);
  // Meanwhile it has a bar of its own, in the same place.
  expect(ownOpen().map((fake) => fake.now())).toEqual([place]);

  open.set(two, "one");
  bar.windowsChanged();
  expect(two.now()).toEqual(place);
  expect(one.now()).toEqual(AT_REST);
  expect(ownOpen()).toEqual([]);
  expect(own).toHaveLength(1);
});

test("opening one bar leaves the other thread's bar as it is", () => {
  const { one, two, bar, act, press } = setUpTwo();
  act(second);
  act(first);
  press(two).leave();
  expect(two.now()).toEqual(AT_REST);
  expect(one.now().onTop).toBe(true);
  act(second);
  bar.sessionEvent(failed(first));
  expect(one.now()).toEqual(AT_REST);
  expect(two.now()).toEqual(AT_REST);
});

test("closing a window that is a bar moves its thread to a bar of its own, and no other thread", () => {
  const { one, two, open, bar, act, ownOpen, threadIn, draw } = setUpTwo();
  act(first);
  act(second);
  const below = two.now();
  one.close();
  expect(two.now()).toEqual(below);
  expect(ownOpen()).toHaveLength(1);
  expect(threadIn(ownOpen()[0]!)).toBe("T one");
  // Another window that shows the thread has its Stop. It was closed on purpose, so none shrinks.
  open.set(two, "one");
  bar.windowsChanged();
  draw(two, first);
  expect(two.now()).toEqual(AT_REST);
  expect(ownOpen().map(threadIn)).toEqual(["T two"]);
  expect(() => bar.sessionEvent(failed(first))).not.toThrow();
});

test("only a bar of its own asks to show over full screen", () => {
  const { one, open, bar, act, ownOpen } = setUpTwo();
  act(first);
  expect(one.isOverFullScreen()).toBe(false);
  one.setFullScreen(true);
  open.set(one, "other");
  bar.windowsChanged();
  expect(ownOpen().map((fake) => fake.isOverFullScreen())).toEqual([true]);
});

test("a thread that only changes its window keeps its place, so no other Stop gets there", () => {
  const { one, two, open, bar, act, ownOpen, threadIn } = setUpTwo();
  // The second thread began first and acted last, so it is the older run with the lower bar.
  bar.sessionEvent(started(screen("observe"), "c0", second));
  open.set(two, "other");
  act(first);
  const place = one.now().bounds;
  act(second);
  const below = ownOpen()[0]!.now().bounds;
  open.set(one, "two");
  bar.windowsChanged();
  expect(threadIn(one)).toBe("T two");
  expect(one.now().bounds).toEqual(below);
  expect(ownOpen().map(threadIn)).toEqual(["T one"]);
  expect(ownOpen()[0]!.now().bounds).toEqual(place);
});

test("a Stop or click from a bar the window no longer is reaches no other thread", async () => {
  const { one, two, open, bar, act, ownOpen, press, stoppedThreads, threadIn } = setUpTwo();
  act(first);
  act(second);
  const late = press(one);
  open.set(two, "other");
  open.set(one, "two");
  bar.windowsChanged();
  expect(threadIn(one)).toBe("T two");
  late.leave();
  expect(one.now().onTop).toBe(true);
  await late.stop();
  expect(stoppedThreads).toEqual([]);
  // The thread that was meant goes on, so its bar says that nothing was stopped, and no other does.
  expect(ownOpen().map(({ window }) => bar.stateFor(window))).toMatchObject([
    { thread: "T one", missedStop: true },
  ]);
  expect(bar.stateFor(one.window)?.missedStop).toBe(false);

  // Back at the first thread it is a new bar, and what the old one sent is still too late.
  open.set(one, "one");
  bar.windowsChanged();
  expect(bar.stateFor(one.window)).toMatchObject({ thread: "T one", missedStop: true });
  late.leave();
  await late.stop();
  expect(stoppedThreads).toEqual([]);
  expect(one.now().onTop).toBe(true);
  await press(one).stop();
  expect(stoppedThreads).toEqual([first]);
  expect(bar.stateFor(one.window)).toBeNull();
  for (const id of [undefined, "0", -1, 99]) await bar.stop(one.window, id);
  expect(stoppedThreads).toEqual([first]);
});

test("a missed Stop gets a bar even where the thread needed none, until it is stopped or opened", async () => {
  for (const end of ["stop", "leave"] as const) {
    const { one, bar, act, ownOpen, press, stoppedThreads } = setUpTwo();
    act(first);
    const late = press(one);
    bar.sessionEvent(started(screen("act"), "c2"));
    bar.sessionEvent(finished(false, "c2", text("Connection closed")));
    expect(one.now()).toEqual(AT_REST);
    expect(ownOpen()).toEqual([]);
    await late.stop();
    expect(stoppedThreads).toEqual([]);
    expect(ownOpen().map(({ window }) => bar.stateFor(window)?.missedStop)).toEqual([true]);
    await press(ownOpen()[0]!)[end]();
    expect(ownOpen()).toEqual([]);
    expect(stoppedThreads).toEqual(end === "stop" ? [first] : []);
  }
});

test("a second press is no missed Stop while the first is ending the run, or once it has ended", async () => {
  let answer = () => {};
  const stopThread = () => new Promise<void>((resolve) => (answer = resolve));
  const { one, bar, act, ownOpen, press } = setUpTwo({ stopThread });
  act(first);
  const twice = press(one);
  const stopping = twice.stop();
  bar.sessionEvent(started(screen("act"), "c2"));
  bar.sessionEvent(finished(false, "c2", text("Operation aborted")));
  expect(one.now()).toEqual(AT_REST);
  await twice.stop();
  expect(ownOpen()).toEqual([]);
  bar.sessionEvent(stoppedRun());
  answer();
  await stopping;
  await twice.stop();
  expect(ownOpen()).toEqual([]);
});

test("a Stop for a run that has ended says nothing about the next run of its thread", async () => {
  for (const tool of ["bash", screen("act")]) {
    const { one, bar, ownOpen, act, press, stoppedThreads } = setUpTwo();
    act(first);
    const late = press(one);
    bar.sessionEvent(completed());
    bar.sessionEvent(started(tool, "next"));
    await late.stop();
    late.leave();
    expect(ownOpen()).toEqual([]);
    expect(one.now()).toEqual(AT_REST);
    bar.sessionEvent(finished(true, "next"));
    if (tool !== "bash") expect(bar.stateFor(one.window)?.missedStop).toBe(false);
    expect(ownOpen()).toEqual([]);
    expect(stoppedThreads).toEqual([]);
  }
});

test("when the page of a window that is a bar ends, its thread gets a bar of its own at once", () => {
  const { one, bar, act, ownOpen, start } = setUpTwo();
  act(first);
  const place = one.now();
  bar.pageEnded(one.window, "its page ended: crashed");
  expect(ownOpen().map((fake) => fake.now())).toEqual([place]);
  expect(one.now()).toEqual(AT_REST);
  // Once a page is there again, the window is its bar as before.
  start(one);
  expect(ownOpen()).toEqual([]);
  expect(one.now()).toEqual(place);
});

for (const [how, leave] of [
  ["minimized", (fake: ReturnType<typeof fakeWindow>, on: boolean) => fake.setMinimized(on)],
  ["hidden", (fake: ReturnType<typeof fakeWindow>, on: boolean) => fake.setHidden(on)],
] as const) {
  test(`a ${how} window has no Stop in sight, as a bar or in full, until it is back`, () => {
    for (const full of [false, true]) {
      const { one, bar, act, ownOpen, press } = setUpTwo();
      act(first);
      if (full) press(one).leave();
      const before = one.now();
      leave(one, true);
      bar.windowsChanged();
      expect(ownOpen()).toHaveLength(1);
      expect(one.now()).toEqual(AT_REST);
      leave(one, false);
      bar.windowsChanged();
      expect(ownOpen()).toEqual([]);
      expect(one.now()).toEqual(before);
    }
  });
}

test("a window in full takes the bar away only once it shows the Stop of that very run", () => {
  const { one, open, bar, act, ownOpen, press, draw } = setUpTwo();
  bar.sessionEvent(started(screen("act"), "c1", first, "run-2"));
  bar.sessionEvent(finished(true));
  draw(one, first, "run-2");
  press(one).leave();
  expect(ownOpen()).toEqual([]);
  for (const [thread, run, bars] of [
    [first, "run-1", 1],
    [second, "run-2", 1],
    [first, "run-2", 0],
    // The page does not always know the id. Its Stop is for whatever runs there then.
    [second, undefined, 1],
    [first, undefined, 0],
  ] as const) {
    draw(one, thread, run);
    expect(ownOpen()).toHaveLength(bars);
  }
  bar.stopShown(one.window, null);
  expect(ownOpen()).toHaveLength(1);
  // It still can become a bar itself.
  open.set(one, "other");
  act(second);
  expect(one.now()).toEqual(AT_REST);
});

test("a Stop names the run of its bar, and a run with a new id is a new one", async () => {
  const named: unknown[] = [];
  const stopThread = async (_thread: typeof first, runId?: string) => void named.push(runId);
  const { one, bar, press } = setUpTwo({ stopThread });
  bar.sessionEvent(started(screen("act"), "c1", first, "run-1"));
  bar.sessionEvent(finished(true));
  const late = press(one);
  // Nothing was told of the end of the first run.
  bar.sessionEvent(started(screen("act"), "c2", first, "run-2"));
  bar.sessionEvent(finished(true, "c2"));
  await late.stop();
  expect(named).toEqual([]);
  expect(bar.stateFor(one.window)?.missedStop).toBe(false);
  press(one)
    .stop()
    .catch(() => undefined);
  expect(named).toEqual(["run-2"]);
});

test("no minimized window becomes a bar", () => {
  const { one, two, open, bar, act, ownOpen } = setUpTwo();
  act(first);
  open.set(one, "other");
  open.set(two, "one");
  two.setMinimized(true);
  bar.windowsChanged();
  expect(one.now()).toEqual(AT_REST);
  expect(two.now()).toEqual(AT_REST);
  expect(ownOpen()).toHaveLength(1);
});

/** Lets answers arrive. The clock of a test stands still for `expect.poll` too. */
const answers = () => new Promise((resolve) => setImmediate(resolve));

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

  test("a bar whose page fails is tried three times with a pause, then its thread gets a full window", () => {
    const { act, own, ownOpen, full, log, draw, failLast, stoppedThreads } = setUp(second);
    act();
    for (let tries = 1; tries <= 3; tries += 1) {
      expect(own).toHaveLength(tries);
      failLast(own);
      act(first, `more-${tries}`);
      mock.timers.tick(999);
      expect(ownOpen()).toEqual([]);
      expect(full).toEqual([]);
      mock.timers.tick(1);
    }
    expect(own).toHaveLength(3);
    expect(full).toHaveLength(1);
    expect(log).toHaveLength(3);
    expect(log[0]).toContain("its page ended: crashed");
    // It stays full, and nothing else opens however long the thread goes on.
    draw(full[0]!);
    act(first, "later");
    mock.timers.tick(60_000);
    expect(full[0]!.now()).toEqual(AT_REST);
    expect([own.length, full.length]).toEqual([3, 1]);
    expect(stoppedThreads).toEqual([]);
  });

  test("one failure and then a good start is a bar like any other", async () => {
    const { act, own, ownOpen, full, start, failLast, press, stoppedThreads } = setUp(second);
    act();
    start(own[0]!);
    failLast(own);
    mock.timers.tick(1_000);
    expect(ownOpen()).toHaveLength(1);
    start(own[1]!);
    mock.timers.tick(20_000);
    expect(ownOpen()).toEqual([own[1]]);
    expect(full).toEqual([]);
    await press(own[1]!).stop();
    expect(stoppedThreads).toEqual([first]);
  });

  test("a page that never starts is not waited for again", () => {
    const { act, own, ownOpen, full, log } = setUp(second);
    act();
    mock.timers.tick(14_999);
    expect(ownOpen()).toHaveLength(1);
    mock.timers.tick(1);
    expect(ownOpen()).toEqual([]);
    mock.timers.tick(1_000);
    expect(own).toHaveLength(1);
    expect(full).toHaveLength(1);
    expect(log).toEqual([expect.stringContaining("did not show it in time")]);
  });

  test("a bar that went as it should is no failure, and a window that shows the thread needs none", () => {
    const { one, open, bar, act, own, full, log, failLast, tellLate } = setUpTwo();
    open.set(one, "other");
    act(first);
    bar.sessionEvent(failed(first));
    tellLate(own[0]!);
    mock.timers.tick(60_000);
    expect(log).toEqual([]);
    act(first);
    failLast(own);
    open.set(one, "one");
    bar.windowsChanged();
    expect(one.now().onTop).toBe(true);
    mock.timers.tick(60_000);
    expect(own).toHaveLength(2);
    expect(full).toEqual([]);
  });

  for (const lost of ["fails", "is closed"] as const) {
    test(`a thread whose full window ${lost} twice is stopped, and says why`, async () => {
      const app = setUp(second);
      const { bar, act, own, full, said, stoppedThreads, draw, failLast } = app;
      act();
      for (let tries = 0; tries < 3; tries += 1) {
        failLast(own);
        mock.timers.tick(1_000);
      }
      for (let tries = 1; tries <= 2; tries += 1) {
        expect(full).toHaveLength(tries);
        expect(stoppedThreads).toEqual([]);
        if (lost === "fails") failLast(full, "its page did not load");
        else {
          draw(full.at(-1)!);
          full.at(-1)!.close();
          bar.windowsChanged();
        }
        mock.timers.tick(1_000);
      }
      expect(stoppedThreads).toEqual([first]);
      await answers();
      expect(said).toEqual([[first, expect.stringContaining("stopped the thread")]]);
      // Below a minute in all, as the time limit of the test hears this clock too.
      mock.timers.tick(20_000);
      expect([own.length, full.length, stoppedThreads.length]).toEqual([3, 2, 1]);
    });
  }

  /** Every window fails, so that only the app can stop the thread. */
  function loseEveryWindow({ own, full, failLast }: ReturnType<typeof setUp>) {
    for (const windows of [own, own, own, full, full]) {
      failLast(windows);
      mock.timers.tick(1_000);
    }
  }

  /** With the waits until the next one. */
  const FAILED_STOPS: readonly (readonly [string, StopThread, readonly number[]])[] = [
    // As the store answers when the driver could not stop it.
    ["is answered though the thread goes on", async () => undefined, [1_000]],
    ["fails", () => Promise.reject(new Error("no")), [1_000]],
    ["is never answered", () => new Promise(() => undefined), [15_000, 1_000]],
  ];
  for (const [how, stopThread, waits] of FAILED_STOPS) {
    test(`a stop by the app that ${how} is told once and tried again until the run has ended`, async () => {
      const app = setUp(second, { stopThread });
      const { bar, act, said, stoppedThreads, log } = app;
      const nextStop = async () => {
        for (const ms of waits) {
          mock.timers.tick(ms);
          await answers();
        }
      };
      act();
      loseEveryWindow(app);
      expect(stoppedThreads).toEqual([first]);
      expect(said).toEqual([]);
      // What the thread does meanwhile asks for nothing more.
      await answers();
      act(first, "still");
      bar.windowsChanged();
      expect(stoppedThreads).toHaveLength(1);
      expect(said).toEqual([]);

      // Below a minute in all, as the time limit of the test hears this clock too.
      for (let tries = 2; tries <= 3; tries += 1) {
        await nextStop();
        expect(stoppedThreads).toHaveLength(tries);
        expect(said).toEqual([[first, expect.stringContaining("could not stop")]]);
      }
      expect(log.filter((line) => !line.startsWith("A "))).toHaveLength(2);

      bar.sessionEvent(stoppedRun());
      await nextStop();
      expect(said).toHaveLength(2);
      expect(said[1]).toEqual([first, expect.stringContaining("so it stopped the thread")]);
      act(first, "next run");
      await answers();
      expect(stoppedThreads).toHaveLength(3);
      expect(said).toHaveLength(2);
    });
  }

  test("a stop whose run ends a moment after the answer has worked", async () => {
    const app = setUp(second, { stopThread: async () => undefined });
    app.act();
    loseEveryWindow(app);
    await answers();
    mock.timers.tick(999);
    await answers();
    app.bar.sessionEvent(stoppedRun());
    mock.timers.tick(1);
    await answers();
    expect(app.said).toEqual([[first, expect.stringContaining("so it stopped the thread")]]);
    expect(app.stoppedThreads).toEqual([first]);
  });

  test("the thread is told that it was stopped, also when the app's state is first to know", async () => {
    const app = setUp(second, { stopThread: async () => undefined });
    app.act();
    loseEveryWindow(app);
    app.bar.stateChanged(appState({ status: "idle" }));
    await answers();
    expect(app.said).toEqual([[first, expect.stringContaining("so it stopped the thread")]]);
  });

  test("a run that finishes by itself while the app tries to stop it is not called stopped", async () => {
    const app = setUp(second, { stopThread: async () => undefined });
    app.act();
    loseEveryWindow(app);
    app.bar.sessionEvent(completed());
    await answers();
    mock.timers.tick(20_000);
    await answers();
    expect(app.said).toEqual([]);
    expect(app.stoppedThreads).toEqual([first]);
  });

  test("a Stop on a bar that does not end the run is told there, and the next one can", async () => {
    let works = false;
    const app = setUp(second, {
      stopThread: async () => {
        if (works) app.bar.sessionEvent(stoppedRun());
      },
    });
    const { bar, act, own, ownOpen, press, start, stoppedThreads } = app;
    act();
    start(own[0]!);
    const stopping = press(own[0]!).stop();
    await answers();
    expect(bar.stateFor(own[0]!.window)?.missedStop).toBe(false);
    mock.timers.tick(1_000);
    await stopping;
    expect(bar.stateFor(own[0]!.window)?.missedStop).toBe(true);
    works = true;
    await press(own[0]!).stop();
    expect(ownOpen()).toEqual([]);
    expect(stoppedThreads).toEqual([first, first]);
  });

  test("windows that cannot even be opened count as failed ones, up to the same limit", async () => {
    const app = setUp(second, { cannotOpen: () => true });
    const { act, opened, stoppedThreads, said, log } = app;
    act();
    for (const [bars, full] of [
      [1, 0],
      [2, 0],
      [3, 0],
      [3, 1],
      [3, 2],
    ]) {
      expect(opened).toEqual({ bars, full });
      expect(stoppedThreads).toEqual([]);
      mock.timers.tick(1_000);
    }
    await answers();
    expect(stoppedThreads).toEqual([first]);
    expect(said).toEqual([[first, expect.stringContaining("so it stopped the thread")]]);
    expect(log.filter((line) => line.includes("no more windows"))).toHaveLength(5);
  });

  test("a window that could not be opened once is opened a moment later", () => {
    let broken = true;
    const { act, ownOpen, opened } = setUp(second, { cannotOpen: () => broken });
    act();
    expect(ownOpen()).toEqual([]);
    broken = false;
    mock.timers.tick(1_000);
    expect(ownOpen()).toHaveLength(1);
    expect(opened).toEqual({ bars: 2, full: 0 });
  });

  test("when the page of a full window ends after a good start, the thread gets the next one", () => {
    const { bar, act, own, full, draw, failLast, stoppedThreads } = setUp(second);
    act();
    for (let tries = 0; tries < 3; tries += 1) {
      failLast(own);
      mock.timers.tick(1_000);
    }
    for (const [index, stops] of [0, 1].entries()) {
      draw(full[index]!);
      mock.timers.tick(5_000);
      expect(full).toHaveLength(index + 1);
      bar.pageEnded(full[index]!.window, "its page ended: crashed");
      expect(stoppedThreads).toHaveLength(stops);
    }
    expect(full).toHaveLength(2);
  });

  test("a full window that shows no Stop in time counts as failed, and stays if a person can use it", async () => {
    const app = setUp(second);
    const { bar, act, own, full, start, draw, failLast, stoppedThreads, said } = app;
    act();
    for (let tries = 0; tries < 3; tries += 1) {
      failLast(own);
      mock.timers.tick(1_000);
    }
    // Its page runs, but the app in it does not come up.
    start(full[0]!);
    mock.timers.tick(14_999);
    expect(full).toHaveLength(1);
    mock.timers.tick(1);
    expect(full[0]!.isGone()).toBe(false);
    mock.timers.tick(1_000);
    expect(full).toHaveLength(2);
    // The second never gets in sight, so nobody can use it either.
    full[1]!.setHidden(true);
    start(full[1]!);
    draw(full[1]!);
    mock.timers.tick(15_000);
    expect(full[1]!.isGone()).toBe(true);
    expect(stoppedThreads).toEqual([]);
    // The first is up after all, and is enough.
    draw(full[0]!);
    mock.timers.tick(5_000);
    expect(stoppedThreads).toEqual([]);
    bar.stopShown(full[0]!.window, null);
    await answers();
    expect(stoppedThreads).toEqual([first]);
    expect(said).toHaveLength(1);
  });

  test("a page that ends while its window still starts counts once, in whichever order it is told", () => {
    const { bar, act, own, full, failLast, stoppedThreads } = setUp(second);
    act();
    for (const windows of [own, own, own, full]) {
      const count = windows.length;
      bar.pageEnded(windows.at(-1)!.window);
      expect(windows).toHaveLength(count);
      failLast(windows);
      bar.windowsChanged();
      expect(windows).toHaveLength(count);
      mock.timers.tick(1_000);
    }
    expect([own.length, full.length]).toEqual([3, 2]);
    expect(stoppedThreads).toEqual([]);
  });

  test("a full window that has not started goes with its run, and the next run starts afresh", () => {
    const { bar, act, own, full, failLast, tellLate, log } = setUp(second);
    act();
    for (let tries = 0; tries < 3; tries += 1) {
      failLast(own);
      mock.timers.tick(1_000);
    }
    expect(full).toHaveLength(1);
    bar.sessionEvent(completed());
    expect(full[0]!.isGone()).toBe(true);
    const lines = log.length;
    act(first, "next");
    tellLate(full[0]!);
    tellLate(own[2]!);
    expect(log).toHaveLength(lines);
    expect(own).toHaveLength(4);
    failLast(own);
    mock.timers.tick(1_000);
    expect([own.length, full.length]).toEqual([5, 1]);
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
