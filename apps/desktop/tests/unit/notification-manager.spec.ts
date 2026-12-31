import { expect, test } from "@playwright/test";
import type { BrowserWindow } from "electron";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import { connections, onScreen } from "../helpers/electron-stand-in";
import type { DesktopAppStore } from "../../electron/application/app-store";
import type { NotificationPermissionService } from "../../electron/platform/notification-permission";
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
    request: { kind: "confirm", requestId: "q", title: "May I?", message: "" },
  },
} as const;

/** Two threads, of which the person looks at the other one. The test ends each wait before showing. */
function background() {
  let emit: (event: SessionDriverEvent, state: DesktopAppState) => void = () => undefined;
  let changed: (state: DesktopAppState) => void = () => undefined;
  const waits: { readonly end: () => void; readonly wanted: () => boolean }[] = [];
  const store = {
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
  const stop = new NotificationManager(store, () => window, service).start();
  changed(state);
  connections.length = 0;
  onScreen.length = 0;
  return {
    waits,
    questions,
    works: () =>
      change({
        workspaces: [
          { id: "one", sessions: [{ ...session("work"), status: "running" }, session("another")] },
        ],
      } as unknown as Partial<DesktopAppState>),
    stop,
    happens: (what: keyof typeof EVENTS) => {
      if (what === "question") pending("q");
      const sessionRef = { workspaceId: "one", sessionId: "work" };
      emit({ sessionRef, timestamp: "", ...EVENTS[what] } as unknown as SessionDriverEvent, state);
    },
    opens: (selectedSessionId: string) => change({ selectedSessionId }),
    turnsOff: (what: keyof NotificationPreferences) =>
      change({ notificationPreferences: { ...state.notificationPreferences, [what]: false } }),
    questionIsOver: () => pending(),
  };
}
type Background = ReturnType<typeof background>;

test.describe("a notification that waits until macOS has asked", () => {
  test.skip(process.platform !== "darwin", "Only macOS asks when an app shows its first one");
  let testMode: string | undefined;
  test.beforeEach(() => {
    // In test mode nothing is shown. Here only the stand-in is.
    testMode = process.env.PI_APP_TEST_MODE;
    delete process.env.PI_APP_TEST_MODE;
  });
  test.afterEach(() => {
    if (testMode !== undefined) process.env.PI_APP_TEST_MODE = testMode;
  });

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

  test("is still shown when another kind was turned off", async () => {
    const all = background();
    all.happens("completed");
    all.turnsOff("attentionNeeded");
    all.waits[0]!.end();
    await turn();
    expect(onScreen).toEqual(["Agent finished responding"]);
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
