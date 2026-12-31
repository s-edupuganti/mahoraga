import { expect, test } from "@playwright/test";
import type { BrowserWindow } from "electron";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import { connections } from "../helpers/electron-stand-in";
import type { DesktopAppStore } from "../../electron/application/app-store";
import type { NotificationPermissionService } from "../../electron/platform/notification-permission";
import { NotificationManager } from "../../electron/platform/notification-manager";
import type { DesktopAppState } from "../../contracts/desktop-state";

const turn = () => new Promise((resolve) => setImmediate(resolve));
const sessionRef = { workspaceId: "one", sessionId: "done" };

/** A thread that nobody looks at ends, while the test decides when macOS's question is over. */
function finishedInTheBackground() {
  let emit: (event: SessionDriverEvent, state: DesktopAppState) => void = () => undefined;
  let asked = 0;
  let answered: () => void = () => undefined;
  const store = {
    subscribe: () => () => undefined,
    subscribeToSessionEvents: (listener: typeof emit) => {
      emit = listener;
      return () => undefined;
    },
  } as unknown as DesktopAppStore;
  const service = {
    askBeforeNotifying: () => {
      asked += 1;
      return new Promise<void>((resolve) => (answered = resolve));
    },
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
  const state = {
    activeView: "threads",
    selectedWorkspaceId: "one",
    selectedSessionId: "another",
    workspaces: [],
    notificationPreferences: {
      backgroundCompletion: true,
      backgroundFailure: true,
      attentionNeeded: true,
    },
  } as unknown as DesktopAppState;
  const stop = new NotificationManager(store, () => window, service).start();
  connections.length = 0;
  const event = {
    type: "runCompleted",
    sessionRef,
    timestamp: new Date(0).toISOString(),
    runId: "run",
    snapshot: { title: "Done" },
  } as unknown as SessionDriverEvent;
  emit(event, state);
  return { stop, state, asked: () => asked, answered: () => answered() };
}

test.describe("the first notification", () => {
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

  test("waits until the app has asked, since showing it would ask by itself", async () => {
    const { stop, asked, answered } = finishedInTheBackground();
    await turn();
    expect(asked()).toBe(1);
    expect(connections).toEqual([]);
    answered();
    await turn();
    expect(connections).toEqual(["notification"]);
    stop();
  });

  for (const [when, leave] of [
    ["the app closes", ({ stop }: ReturnType<typeof finishedInTheBackground>) => stop()],
    [
      "the person opens that thread",
      ({ state }: ReturnType<typeof finishedInTheBackground>) =>
        Object.assign(state, { selectedSessionId: sessionRef.sessionId }),
    ],
  ] as const)
    test(`is not shown when ${when} while macOS is asking`, async () => {
      const all = finishedInTheBackground();
      await turn();
      leave(all);
      all.answered();
      await turn();
      expect(connections).toEqual([]);
      all.stop();
    });
});
