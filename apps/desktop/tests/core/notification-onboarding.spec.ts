import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
} from "../helpers/electron-app";
import { emitRunningEvent, readOptionalLog } from "../helpers/notification-events";
import {
  createThread,
  selectSessionByTitle,
  setSessionVisibilityOverride,
} from "../helpers/session-event-test-helpers";

async function openNotificationSettings(window: Page): Promise<void> {
  await window.getByRole("button", { name: "Settings", exact: true }).click();
  await window.getByRole("button", { name: "Notifications", exact: true }).click();
}

async function returnToThreads(window: Page): Promise<void> {
  await window.getByRole("button", { name: "Back to app", exact: true }).click();
}

test("requests notification permission when the user switches away from a running session", async () => {
  const userDataDir = await makeUserDataDir();
  const requestLogPath = join(userDataDir, "notification-onboarding-switch.log");
  const workspacePath = await makeWorkspace("notification-onboarding-switch-workspace");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
    envOverrides: {
      PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS: "default",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_RESULT: "granted",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_LOG_PATH: requestLogPath,
    },
  });

  try {
    const window = await harness.firstWindow();
    const sessionA = await createThread(window, "Onboarding Session A");
    await createThread(window, "Onboarding Session B");
    await setSessionVisibilityOverride(harness, "active");
    await selectSessionByTitle(window, "Onboarding Session A");
    await emitRunningEvent(harness, sessionA, "Switch");

    await expect.poll(() => readOptionalLog(requestLogPath), { timeout: 5_000 }).toBe("");
    await selectSessionByTitle(window, "Onboarding Session B");
    await expect.poll(() => readOptionalLog(requestLogPath), { timeout: 5_000 }).not.toBe("");
    const firstPromptLog = await readOptionalLog(requestLogPath);

    await selectSessionByTitle(window, "Onboarding Session A");
    await selectSessionByTitle(window, "Onboarding Session B");
    await expect
      .poll(() => readOptionalLog(requestLogPath), { timeout: 5_000 })
      .toBe(firstPromptLog);

    await openNotificationSettings(window);
    await expect(window.locator(".settings-view")).toContainText("Enabled");
  } finally {
    await harness.close();
  }
});

test("requests notification permission when the user leaves the threads surface", async () => {
  const userDataDir = await makeUserDataDir();
  const requestLogPath = join(userDataDir, "notification-onboarding-settings.log");
  const workspacePath = await makeWorkspace("notification-onboarding-settings-workspace");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
    envOverrides: {
      PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS: "default",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_RESULT: "granted",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_LOG_PATH: requestLogPath,
    },
  });

  try {
    const window = await harness.firstWindow();
    const session = await createThread(window, "Onboarding Settings Session");
    await setSessionVisibilityOverride(harness, "active");
    await selectSessionByTitle(window, "Onboarding Settings Session");
    await emitRunningEvent(harness, session, "Settings");

    await expect.poll(() => readOptionalLog(requestLogPath), { timeout: 5_000 }).toBe("");
    await window.getByRole("button", { name: "Settings", exact: true }).click();
    await expect.poll(() => readOptionalLog(requestLogPath), { timeout: 5_000 }).not.toBe("");
  } finally {
    await harness.close();
  }
});

test("requests notification permission after a backgrounded session later flips to running", async () => {
  const userDataDir = await makeUserDataDir();
  const requestLogPath = join(userDataDir, "notification-onboarding-late-running.log");
  const workspacePath = await makeWorkspace("notification-onboarding-late-running-workspace");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
    envOverrides: {
      PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS: "default",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_RESULT: "granted",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_LOG_PATH: requestLogPath,
    },
  });

  try {
    const window = await harness.firstWindow();
    const sessionA = await createThread(window, "Late Running Session A");
    await createThread(window, "Late Running Session B");
    await createThread(window, "Late Running Session C");
    await setSessionVisibilityOverride(harness, "active");
    await selectSessionByTitle(window, "Late Running Session A");
    await selectSessionByTitle(window, "Late Running Session B");
    await selectSessionByTitle(window, "Late Running Session C");

    await expect.poll(() => readOptionalLog(requestLogPath), { timeout: 5_000 }).toBe("");
    await emitRunningEvent(harness, sessionA, "LateRunning");
    await expect.poll(() => readOptionalLog(requestLogPath), { timeout: 5_000 }).not.toBe("");
  } finally {
    await harness.close();
  }
});

test("does not request notification permission when all notification categories are disabled", async () => {
  const userDataDir = await makeUserDataDir();
  const requestLogPath = join(userDataDir, "notification-onboarding-disabled.log");
  const workspacePath = await makeWorkspace("notification-onboarding-disabled-workspace");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
    envOverrides: {
      PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS: "default",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_RESULT: "granted",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_LOG_PATH: requestLogPath,
    },
  });

  try {
    const window = await harness.firstWindow();
    const sessionA = await createThread(window, "Disabled Session A");
    await createThread(window, "Disabled Session B");
    await setSessionVisibilityOverride(harness, "active");
    await openNotificationSettings(window);
    const backgroundCompletion = window.getByLabel("Background completion", { exact: true });
    const backgroundFailure = window.getByLabel("Background failures", { exact: true });
    const attentionNeeded = window.getByLabel("Needs input or approval", { exact: true });
    for (const checkbox of [backgroundCompletion, backgroundFailure, attentionNeeded]) {
      await checkbox.click();
      await expect(checkbox).not.toBeChecked();
    }
    await returnToThreads(window);
    await selectSessionByTitle(window, "Disabled Session A");
    await emitRunningEvent(harness, sessionA, "Disabled");
    await selectSessionByTitle(window, "Disabled Session B");

    await expect.poll(() => readOptionalLog(requestLogPath), { timeout: 5_000 }).toBe("");
  } finally {
    await harness.close();
  }
});

test("does not request notification permission twice after macOS decides during this launch", async () => {
  for (const status of ["denied", "granted"] as const) {
    const userDataDir = await makeUserDataDir(`pi-gui-notification-decides-${status}-`);
    const requestLogPath = join(userDataDir, `notification-onboarding-decides-${status}.log`);
    const workspacePath = await makeWorkspace(
      `notification-onboarding-decides-${status}-workspace`,
    );
    const harness = await launchDesktop(userDataDir, {
      initialWorkspaces: [workspacePath],
      testMode: "background",
      envOverrides: {
        PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS: "default",
        PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_RESULT: status,
        PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_LOG_PATH: requestLogPath,
      },
    });

    try {
      const window = await harness.firstWindow();
      const sessionA = await createThread(window, `${status} Decides Session A`);
      await createThread(window, `${status} Decides Session B`);
      await setSessionVisibilityOverride(harness, "active");
      await selectSessionByTitle(window, `${status} Decides Session A`);
      await emitRunningEvent(harness, sessionA, `${status}Decides`);

      await expect.poll(() => readOptionalLog(requestLogPath), { timeout: 5_000 }).toBe("");
      await selectSessionByTitle(window, `${status} Decides Session B`);
      await expect.poll(() => readOptionalLog(requestLogPath), { timeout: 5_000 }).not.toBe("");
      const firstPromptLog = await readOptionalLog(requestLogPath);

      await selectSessionByTitle(window, `${status} Decides Session A`);
      await selectSessionByTitle(window, `${status} Decides Session B`);
      await expect
        .poll(() => readOptionalLog(requestLogPath), { timeout: 5_000 })
        .toBe(firstPromptLog);
    } finally {
      await harness.close();
    }
  }
});

test("does not request notification permission again after macOS already decided", async () => {
  for (const status of ["denied", "granted"] as const) {
    const userDataDir = await makeUserDataDir(`pi-gui-notification-${status}-`);
    const requestLogPath = join(userDataDir, `notification-onboarding-${status}.log`);
    const workspacePath = await makeWorkspace(`notification-onboarding-${status}-workspace`);
    const harness = await launchDesktop(userDataDir, {
      initialWorkspaces: [workspacePath],
      testMode: "background",
      envOverrides: {
        PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS: status,
        PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_RESULT: "granted",
        PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_LOG_PATH: requestLogPath,
      },
    });

    try {
      const window = await harness.firstWindow();
      const sessionA = await createThread(window, `${status} Session A`);
      await createThread(window, `${status} Session B`);
      await setSessionVisibilityOverride(harness, "active");
      await selectSessionByTitle(window, `${status} Session A`);
      await emitRunningEvent(harness, sessionA, status);
      await selectSessionByTitle(window, `${status} Session B`);

      await expect.poll(() => readOptionalLog(requestLogPath), { timeout: 5_000 }).toBe("");
    } finally {
      await harness.close();
    }
  }
});

test("leaves macOS's notification system alone until there is something to say", async () => {
  test.skip(process.platform !== "darwin", "Only macOS asks for permission when an app connects");
  const userDataDir = await makeUserDataDir();
  // Electron connects to it to answer `isSupported`, and on a new Mac that alone shows the prompt.
  // Counted from before the app's own code runs, so that a call during startup shows too.
  const counter = join(userDataDir, "count-notification-asks.cjs");
  await writeFile(
    counter,
    `const Module = require("node:module");
const load = Module._load;
Module._load = function (request, ...rest) {
  const loaded = load.call(this, request, ...rest);
  if (request === "electron" && loaded.Notification && globalThis.__notificationAsks === undefined) {
    globalThis.__notificationAsks = 0;
    const { Notification } = loaded;
    const isSupported = Notification.isSupported.bind(Notification);
    Notification.isSupported = () => {
      globalThis.__notificationAsks += 1;
      return isSupported();
    };
  }
  return loaded;
};`,
  );
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [await makeWorkspace("notification-connection")],
    testMode: "background",
    preload: counter,
    envOverrides: { PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS: "default" },
  });
  try {
    const window = await harness.firstWindow();
    const asked = () =>
      harness.electronApp.evaluate(
        () => (globalThis as { __notificationAsks?: number }).__notificationAsks,
      );
    // Zero, not missing: the counter was there before the app's own code.
    expect(await asked()).toBe(0);
    await harness.electronApp.evaluate(({ BrowserWindow }) => {
      const [first] = BrowserWindow.getAllWindows();
      first?.emit("blur");
      first?.emit("focus");
    });
    await openNotificationSettings(window);
    await returnToThreads(window);
    await expect(window.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
    expect(await asked()).toBe(0);
  } finally {
    await harness.close();
  }
});

test("does not request notification permission on launch before any work is backgrounded", async () => {
  const userDataDir = await makeUserDataDir();
  const requestLogPath = join(userDataDir, "notification-onboarding-startup.log");
  const workspacePath = await makeWorkspace("notification-onboarding-startup-workspace");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
    envOverrides: {
      PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS: "default",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_RESULT: "granted",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_LOG_PATH: requestLogPath,
    },
  });

  try {
    const window = await harness.firstWindow();
    await expect(window.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
    await expect.poll(() => readOptionalLog(requestLogPath), { timeout: 5_000 }).toBe("");
    expect((await getDesktopState(window)).activeView).toBe("threads");
  } finally {
    await harness.close();
  }
});
