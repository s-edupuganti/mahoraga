import { inspect } from "node:util";
import { expect, test } from "@playwright/test";
import type { BrowserWindow } from "electron";
import type { SessionDriverEvent, SessionRef } from "@pi-gui/session-driver";
import { connections, onScreen, shown } from "../helpers/electron-stand-in";
import type { DesktopAppStore } from "../../electron/application/app-store";
import { NotificationPermissionService } from "../../electron/platform/notification-permission";
import { NotificationManager } from "../../electron/platform/notification-manager";
import type { DesktopAppState, NotificationPreferences } from "../../contracts/desktop-state";

const turn = () => new Promise((resolve) => setImmediate(resolve));
const EVENTS = {
  completed: { type: "runCompleted", runId: "run", snapshot: { title: "Work" } },
  failed: { type: "runFailed", error: { message: "It failed" } },
  warning: {
    type: "hostUiRequest",
    request: { kind: "notify", requestId: "w", level: "warning", message: "Careful" },
  },
  question: {
    type: "hostUiRequest",
    // Only the title is told outside the app, never the words or the step.
    request: {
      kind: "confirm",
      requestId: "q",
      title: "May I?",
      message: "It writes.",
      step: "ls",
    },
  },
  unloaded: { type: "sessionClosed", reason: "manual" },
} as const;
const WORK = { workspaceId: "one", sessionId: "work" };
const THE_THREAD = /\bwork\b/;

/** The tests of a Mac run on every system, since nothing of the system itself is used. */
function onPlatform(platform: NodeJS.Platform): void {
  let testMode: string | undefined;
  const real = process.platform;
  test.beforeEach(() => {
    // In test mode nothing is shown. Here only the stand-in is.
    testMode = process.env.PI_APP_TEST_MODE;
    delete process.env.PI_APP_TEST_MODE;
    Object.defineProperty(process, "platform", { value: platform });
  });
  test.afterEach(() => {
    if (testMode !== undefined) process.env.PI_APP_TEST_MODE = testMode;
    Object.defineProperty(process, "platform", { value: real });
  });
}

/** Two threads, of which the person looks at the other one. The test ends each wait before showing. */
function background(permission?: NotificationPermissionService) {
  let emit: (event: SessionDriverEvent, state: DesktopAppState) => void = () => undefined;
  let changed: (state: DesktopAppState) => void = () => undefined;
  const waits: { readonly end: () => void; readonly wanted: () => boolean }[] = [];
  /** A thread sends events from before it is in the state until it is removed. */
  let sendsEvents = true;
  const store = {
    hasSession: ({ sessionId }: SessionRef) =>
      state.workspaces.some(({ sessions }) => sessions.some(({ id }) => id === sessionId)) ||
      (sessionId === "work" && sendsEvents),
    subscribe: (listener: typeof changed) => {
      changed = listener;
      return () => undefined;
    },
    subscribeToSessionEvents: (listener: typeof emit) => {
      emit = listener;
      return () => undefined;
    },
    scheduledTaskBehind: () => undefined,
  } as unknown as DesktopAppStore;
  const questions: (() => boolean)[] = [];
  const service = {
    ensurePermission: (wanted: () => boolean) => {
      questions.push(wanted);
      return new Promise(() => undefined);
    },
    askBeforeNotifying: (wanted: () => boolean) =>
      new Promise<void>((end) => waits.push({ end, wanted })),
  } as unknown as NotificationPermissionService;
  const window = {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    isFocused: () => true,
    show: () => undefined,
    focus: () => undefined,
    on: () => undefined,
    once: () => undefined,
    off: () => undefined,
  } as unknown as BrowserWindow;
  const session = (id: string) => ({ id, title: id, status: "idle" });
  let state = {
    activeView: "threads",
    selectedWorkspaceId: "one",
    selectedSessionId: "another",
    workspaces: [{ id: "one", sessions: [session("work"), session("another")] }],
    sessionExtensionUiBySession: {},
    notificationPreferences: {
      backgroundCompletion: true,
      backgroundFailure: true,
      attentionNeeded: true,
    },
  } as unknown as DesktopAppState;
  const change = (next: Partial<DesktopAppState>) => {
    state = { ...state, ...next };
    changed(state);
  };
  const pending = (...requestIds: readonly string[]) =>
    change({
      sessionExtensionUiBySession: {
        "one:work": { pendingDialogs: requestIds.map((requestId) => ({ requestId })) },
      },
    } as unknown as Partial<DesktopAppState>);
  const list = (...ids: readonly string[]) =>
    change({
      workspaces: [{ id: "one", sessions: ids.map(session) }],
    } as unknown as Partial<DesktopAppState>);
  let open: BrowserWindow | null = window;
  const selected: string[] = [];
  const manager = new NotificationManager(
    store,
    () => open,
    permission ?? service,
    async ({ sessionId }) => {
      selected.push(sessionId);
      open = window;
      change({ selectedSessionId: sessionId });
    },
  );
  const stop = manager.start();
  changed(state);
  connections.length = 0;
  onScreen.length = 0;
  shown.length = 0;
  return {
    waits,
    questions,
    selected,
    /** What the manager itself still remembers. */
    remembers: () => inspect({ ...manager, latestState: 0, store: 0 }, { depth: 9 }),
    removes: () => {
      sendsEvents = false;
      list("another");
    },
    /** From now on these are all there are, besides the one in front. */
    has: (threads: Readonly<Record<string, "running" | "idle">>, published = true) => {
      sendsEvents = "work" in threads;
      const sessions = Object.entries(threads).map(([id, status]) => ({ ...session(id), status }));
      const workspaces = [{ id: "one", sessions: [...sessions, session("another")] }];
      state = { ...state, workspaces } as unknown as DesktopAppState;
      if (published) changed(state);
    },
    /** Its first event can come before the state has it. */
    isNotListedYet: () => list("another"),
    archives: () =>
      change({
        workspaces: [
          { id: "one", sessions: [{ ...session("work"), archivedAt: "now" }, session("another")] },
        ],
      } as unknown as Partial<DesktopAppState>),
    closesWindow: () => {
      open = null;
      manager.trackWindow(null);
    },
    works: () =>
      change({
        workspaces: [
          { id: "one", sessions: [{ ...session("work"), status: "running" }, session("another")] },
        ],
      } as unknown as Partial<DesktopAppState>),
    stop,
    happens: (what: keyof typeof EVENTS) => {
      if (what === "question") pending("q");
      if (what === "unloaded") pending();
      const event = { sessionRef: WORK, timestamp: "", ...EVENTS[what] };
      emit(event as unknown as SessionDriverEvent, state);
    },
    anotherWarns: () => {
      open = null;
      const event = { sessionRef: { ...WORK, sessionId: "another" }, timestamp: "" };
      emit({ ...event, ...EVENTS.warning } as unknown as SessionDriverEvent, state);
    },
    opens: (selectedSessionId: string) => change({ selectedSessionId }),
    turnsOff: (what: keyof NotificationPreferences) =>
      change({ notificationPreferences: { ...state.notificationPreferences, [what]: false } }),
    questionIsOver: () => pending(),
  };
}
type Background = ReturnType<typeof background>;

test.describe("a notification that waits until macOS has asked", () => {
  onPlatform("darwin");

  test("is shown after that, since showing it would make macOS ask by itself", async () => {
    const all = background();
    all.happens("completed");
    await turn();
    expect(all.waits).toHaveLength(1);
    expect(connections).toEqual([]);
    all.waits[0]!.end();
    await turn();
    expect(onScreen).toEqual(["Agent finished responding"]);
    all.stop();
  });

  for (const [what, when, change] of [
    ["completed", "the app closed", (all: Background) => all.stop()],
    ["completed", "the person opened that thread", (all: Background) => all.opens("work")],
    [
      "completed",
      "the person opened that thread and left it again",
      (all: Background) => {
        all.opens("work");
        all.opens("another");
      },
    ],
    [
      "completed",
      "its kind was turned off",
      (all: Background) => all.turnsOff("backgroundCompletion"),
    ],
    ["failed", "its kind was turned off", (all: Background) => all.turnsOff("backgroundFailure")],
    ["question", "its kind was turned off", (all: Background) => all.turnsOff("attentionNeeded")],
    ["question", "the question was over", (all: Background) => all.questionIsOver()],
    ["question", "its thread was unloaded", (all: Background) => all.happens("unloaded")],
    ["completed", "its thread was removed", (all: Background) => all.removes()],
    ["failed", "its thread was removed", (all: Background) => all.removes()],
    ["warning", "its thread was removed", (all: Background) => all.removes()],
    ["question", "its thread was removed", (all: Background) => all.removes()],
  ] as const)
    test(`${what} is not shown when ${when} meanwhile, and nobody is asked for it`, async () => {
      const all = background();
      all.happens(what);
      await turn();
      expect(all.waits[0]!.wanted()).toBe(true);
      change(all);
      expect(all.waits[0]!.wanted()).toBe(false);
      all.waits[0]!.end();
      await turn();
      expect(connections).toEqual([]);
      all.stop();
    });

  for (const [when, change] of [
    ["another kind was turned off", (all: Background) => all.turnsOff("attentionNeeded")],
    ["its thread was only unloaded", (all: Background) => all.happens("unloaded")],
    ["its thread was archived", (all: Background) => all.archives()],
    ["the window was closed", (all: Background) => all.closesWindow()],
    ["its new thread is still not in the state", (all: Background) => all.isNotListedYet()],
  ] as const)
    test(`is still shown when ${when}, and opens its thread`, async () => {
      const all = background();
      all.happens("completed");
      change(all);
      expect(all.waits[0]!.wanted()).toBe(true);
      all.waits[0]!.end();
      await turn();
      expect(onScreen).toEqual(["Agent finished responding"]);
      shown[0]!.emit("click");
      await turn();
      expect(all.selected).toEqual(["work"]);
      expect(onScreen).toEqual([]);
      all.stop();
    });

  test("goes away with its thread, and a late click opens no other one", async () => {
    const all = background();
    all.happens("completed");
    all.waits[0]!.end();
    await turn();
    expect(onScreen).toHaveLength(1);
    all.removes();
    expect(onScreen).toEqual([]);
    shown[0]!.emit("click");
    await turn();
    expect(all.selected).toEqual([]);
    all.stop();
  });

  test("does not come for an event that was still on its way when its thread was removed", async () => {
    const all = background();
    all.removes();
    all.happens("completed");
    await turn();
    expect(all.waits).toEqual([]);
    expect(onScreen).toEqual([]);
    all.stop();
  });

  for (const order of [
    [0, 1],
    [1, 0],
  ])
    test(`leaves the newest of its thread on the screen when the waits end as ${order.join(", ")}`, async () => {
      const all = background();
      all.happens("warning");
      all.happens("question");
      for (const index of order) {
        all.waits[index]!.end();
        await turn();
        await turn();
      }
      expect(onScreen).toEqual(["May I?"]);
      // It is still known, so opening the thread takes it away.
      all.opens("work");
      expect(onScreen).toEqual([]);
      all.stop();
    });

  test("stays away when it ends after a newer one that the person has already closed", async () => {
    const all = background();
    all.happens("failed");
    all.happens("failed");
    all.waits[1]!.end();
    await turn();
    shown[0]!.emit("close");
    onScreen.length = 0;
    all.waits[0]!.end();
    await turn();
    expect(onScreen).toEqual([]);
    expect(all.remembers()).not.toMatch(THE_THREAD);
    all.stop();
  });

  test("is not kept when it was not wanted any more", async () => {
    const all = background();
    all.happens("failed");
    all.turnsOff("backgroundFailure");
    all.waits[0]!.end();
    await turn();
    expect(shown).toEqual([]);
    expect(all.remembers()).not.toMatch(THE_THREAD);
    all.stop();
  });

  test("still comes when the newer one of its thread is not wanted any more", async () => {
    const all = background();
    all.happens("question");
    all.happens("completed");
    all.turnsOff("backgroundCompletion");
    all.waits[1]!.end();
    await turn();
    all.waits[0]!.end();
    await turn();
    expect(onScreen).toEqual(["May I?"]);
    all.stop();
  });
});

for (const platform of ["darwin", "linux"] as const)
  test.describe(`on ${platform}`, () => {
    onPlatform(platform);

    for (const [how, end] of [
      ["the person closed it", () => shown[0]!.emit("close")],
      ["the person opened its thread", (all: Background) => all.opens("work")],
      ["its thread was removed", (all: Background) => all.removes()],
    ] as const)
      test(`nothing of a notification is kept once ${how}`, async () => {
        const all = background();
        all.happens("failed");
        all.waits[0]?.end();
        await turn();
        expect(onScreen).toEqual(["It failed"]);
        expect(all.remembers(), "while it is on the screen").toMatch(THE_THREAD);
        end(all);
        await turn();
        // The thread in front is known, whether it had a notification or not.
        all.opens("another");
        all.removes();
        expect(all.remembers()).not.toMatch(THE_THREAD);
        all.stop();
      });

    test("threads that only came to the front leave nothing behind", async () => {
      const all = background();
      for (const what of ["backgroundCompletion", "backgroundFailure", "attentionNeeded"] as const)
        all.turnsOff(what);
      all.opens("work");
      all.opens("another");
      all.removes();
      expect(all.remembers()).not.toMatch(THE_THREAD);
      all.stop();
    });

    test("a warning is shown once in its time, and forgotten after it", async () => {
      const now = Date.now;
      const all = background();
      try {
        const start = now();
        Date.now = () => start;
        for (let times = 0; times < 2; times += 1) all.happens("warning");
        all.waits.forEach(({ end }) => end());
        await turn();
        expect(shown).toHaveLength(1);
        all.removes();
        Date.now = () => start + 30_000;
        all.anotherWarns();
        expect(all.remembers()).not.toMatch(THE_THREAD);
      } finally {
        Date.now = now;
        all.stop();
      }
    });
  });

for (const [when, change] of [
  [
    "every kind of notification was turned off",
    (all: Background) => {
      all.turnsOff("backgroundCompletion");
      all.turnsOff("backgroundFailure");
      expect(all.questions[0]!(), "one kind is still on").toBe(true);
      all.turnsOff("attentionNeeded");
    },
  ],
  ["the app closed", (all: Background) => all.stop()],
  ["its thread was removed", (all: Background) => all.removes()],
] as const)
  test(`work that moved to the background is no reason to ask any more once ${when}`, () => {
    const all = background();
    all.works();
    all.opens("work");
    all.opens("another");
    expect(all.questions).toHaveLength(1);
    expect(all.questions[0]!()).toBe(true);
    change(all);
    expect(all.questions[0]!()).toBe(false);
    all.stop();
  });

test.describe("work that moves to the background while macOS is looked at for another thread", () => {
  /** "work" is the reason to look, and "second" goes to the background before the look has ended. */
  function lookedAtFor() {
    let asked = 0;
    const looks: (() => void)[] = [];
    const service = new NotificationPermissionService(() => null, {
      read: () => new Promise((resolve) => looks.push(() => resolve("default"))),
      request: () => {
        asked += 1;
        return Promise.resolve("asked");
      },
    });
    const all = background(service);
    all.has({ work: "running", second: "running" });
    all.opens("work");
    all.opens("second");
    all.opens("another");
    expect(looks, "one look for both").toHaveLength(1);
    return {
      ...all,
      asked: () => asked,
      endLook: async () => {
        for (const end of looks.splice(0)) end();
        await turn();
      },
      stop: () => {
        all.stop();
        service.dispose();
      },
    };
  }
  type Looked = ReturnType<typeof lookedAtFor>;

  for (const [left, change, asks] of [
    ["the other one still works", (all: Looked) => all.has({ second: "running" }), 1],
    [
      "the other one is in front again",
      (all: Looked) => {
        all.opens("second");
        all.has({ second: "running" });
      },
      0,
    ],
    ["the other one was removed too", (all: Looked) => all.has({}), 0],
    ["the other one was removed just now", (all: Looked) => all.has({}, false), 0],
  ] as const)
    test(`asks ${asks === 1 ? "once" : "nothing"} when the first was removed and ${left}`, async () => {
      const all = lookedAtFor();
      change(all);
      await all.endLook();
      expect(all.asked()).toBe(asks);
      // Nothing that happens later asks a second time, or for one that is gone.
      all.opens("another");
      all.has({ second: "idle" });
      all.has({});
      await all.endLook();
      expect(all.asked()).toBe(asks);
      all.stop();
    });

  test("asks when the other one works again after the first was removed", async () => {
    const all = lookedAtFor();
    all.has({ second: "idle" });
    await all.endLook();
    expect(all.asked()).toBe(0);
    all.has({ second: "running" });
    await all.endLook();
    expect(all.asked()).toBe(1);
    all.has({ second: "idle" });
    all.has({ second: "running" });
    await all.endLook();
    expect(all.asked()).toBe(1);
    all.stop();
  });
});
