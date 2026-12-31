import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { desktopIpc, type DesktopNotificationPermissionStatus } from "../../contracts/ipc";
import {
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  type DesktopHarness,
} from "../helpers/electron-app";

async function readSettingsLog(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

type Held = { __looks?: ((status: DesktopNotificationPermissionStatus | "fails") => void)[] };

/** From now on the page's looks at the status wait until the test ends them. */
async function holdLooks(harness: DesktopHarness): Promise<void> {
  await harness.electronApp.evaluate(({ ipcMain }, channel) => {
    const looks: NonNullable<Held["__looks"]> = ((globalThis as Held).__looks = []);
    ipcMain.removeHandler(channel);
    ipcMain.handle(
      channel,
      () =>
        new Promise((resolve, reject) =>
          looks.push((status) =>
            status === "fails" ? reject(new Error("no status")) : resolve(status),
          ),
        ),
    );
  }, desktopIpc.getNotificationPermissionStatus);
}

async function endLooks(
  harness: DesktopHarness,
  status: DesktopNotificationPermissionStatus | "fails",
): Promise<void> {
  const held = () => harness.electronApp.evaluate(() => (globalThis as Held).__looks?.length ?? 0);
  await expect.poll(held, "the page looks").toBeGreaterThan(0);
  await harness.electronApp.evaluate((_, found) => {
    for (const end of (globalThis as Held).__looks?.splice(0) ?? []) end(found);
  }, status);
}

test("a status that macOS never gives is said to be unknown, and leaves the person something to do without asking", async () => {
  const userDataDir = await makeUserDataDir();
  const settingsLogPath = join(userDataDir, "notification-settings.log");
  const requestLogPath = join(userDataDir, "notification-requests.log");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [await makeWorkspace("notification-settings-unknown-workspace")],
    testMode: "background",
    envOverrides: {
      PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS: "unknown",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_RESULT: "granted",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_LOG_PATH: requestLogPath,
      PI_APP_TEST_NOTIFICATION_SETTINGS_LOG_PATH: settingsLogPath,
    },
  });
  try {
    const window = await harness.firstWindow();
    const settings = window.locator(".settings-view");
    const button = (name: string) => window.getByRole("button", { name, exact: true });
    await button("Settings").click();
    await button("Notifications").click();
    await expect(settings).toContainText("Mahoraga could not find out from macOS");
    await expect(settings).not.toContainText("Checking");
    await expect(button("Ask macOS"), "it is not known whether asking makes sense").toHaveCount(0);

    await button("Check again").click();
    await expect(button("Check again")).toBeEnabled();
    await expect(settings).toContainText("Mahoraga could not find out from macOS");

    await button("Open System Settings").click();
    await expect.poll(() => readSettingsLog(settingsLogPath)).not.toBe("");
    expect(await readSettingsLog(requestLogPath), "nothing was asked for").toBe("");
  } finally {
    await harness.close();
  }
});

test("says that it is checking only while it looks, and Check again shows what it finds", async () => {
  const userDataDir = await makeUserDataDir();
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [await makeWorkspace("notification-settings-check-workspace")],
    testMode: "background",
    envOverrides: { PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS: "unknown" },
  });
  try {
    const window = await harness.firstWindow();
    const settings = window.locator(".settings-view");
    const button = (name: string) => window.getByRole("button", { name, exact: true });
    await holdLooks(harness);
    await button("Settings").click();
    await button("Notifications").click();
    await expect(settings).toContainText("Checking…");
    await expect(button("Check again")).toHaveCount(0);

    // Also when there is no answer at all.
    await endLooks(harness, "fails");
    await expect(settings).toContainText("Not known");
    await expect(settings).not.toContainText("Checking");

    await button("Check again").click();
    await expect(settings).toContainText("Checking…");
    await expect(button("Check again")).toBeDisabled();
    await expect(button("Open System Settings")).toBeDisabled();
    await endLooks(harness, "default");
    await expect(button("Ask macOS")).toBeEnabled();
    await expect(button("Check again")).toHaveCount(0);
  } finally {
    await harness.close();
  }
});

test("shows not enabled yet and enables via Ask macOS", async () => {
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("notification-settings-default-workspace");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
    envOverrides: {
      PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS: "default",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_RESULT: "granted",
    },
  });

  try {
    const window = await harness.firstWindow();
    await window.getByRole("button", { name: "Settings", exact: true }).click();
    await window.getByRole("button", { name: "Notifications", exact: true }).click();

    await expect(window.locator(".settings-view")).toContainText("Not enabled yet");
    await expect(window.locator(".settings-view")).toContainText(
      "macOS has no answer from you yet.",
    );
    await expect(window.getByRole("button", { name: "Ask macOS", exact: true })).toHaveCount(1);
    await expect(
      window.getByRole("button", { name: "Open System Settings", exact: true }),
    ).toHaveCount(1);

    await window.getByRole("button", { name: "Ask macOS", exact: true }).click();

    await expect(window.locator(".settings-view")).toContainText("Enabled");
    await expect(window.getByRole("button", { name: "Ask macOS", exact: true })).toHaveCount(0);
    await expect(
      window.getByRole("button", { name: "Open System Settings", exact: true }),
    ).toHaveCount(0);
  } finally {
    await harness.close();
  }
});

test("once asking again would show nothing, it says so and leads to System Settings", async () => {
  const userDataDir = await makeUserDataDir();
  const settingsLogPath = join(userDataDir, "notification-settings.log");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [await makeWorkspace("notification-settings-asked-workspace")],
    testMode: "background",
    envOverrides: {
      PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS: "default",
      PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_RESULT: "asked",
      PI_APP_TEST_NOTIFICATION_SETTINGS_LOG_PATH: settingsLogPath,
    },
  });

  try {
    const window = await harness.firstWindow();
    const settings = window.locator(".settings-view");
    const ask = window.getByRole("button", { name: "Ask macOS", exact: true });
    await window.getByRole("button", { name: "Settings", exact: true }).click();
    await window.getByRole("button", { name: "Notifications", exact: true }).click();
    await ask.click();

    await expect(settings).toContainText(
      "Mahoraga has asked macOS and cannot ask again right now.",
    );
    await expect(settings).toContainText("macOS has no answer from you yet.");
    await expect(ask).toHaveCount(0);
    await window.getByRole("button", { name: "Open System Settings", exact: true }).click();
    await expect.poll(() => readSettingsLog(settingsLogPath)).not.toBe("");

    // It still says so when the page is opened again.
    await window.getByRole("button", { name: "Back to app", exact: true }).click();
    await window.getByRole("button", { name: "Settings", exact: true }).click();
    await window.getByRole("button", { name: "Notifications", exact: true }).click();
    await expect(settings).toContainText("cannot ask again right now");
    await expect(ask).toHaveCount(0);
  } finally {
    await harness.close();
  }
});

test("shows turned off and opens System Settings when macOS notifications are denied", async () => {
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("notification-settings-denied-workspace");
  const settingsLogPath = join(userDataDir, "notification-settings.log");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
    envOverrides: {
      PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS: "denied",
      PI_APP_TEST_NOTIFICATION_SETTINGS_LOG_PATH: settingsLogPath,
    },
  });

  try {
    const window = await harness.firstWindow();
    await window.getByRole("button", { name: "Settings", exact: true }).click();
    await window.getByRole("button", { name: "Notifications", exact: true }).click();

    await expect(window.locator(".settings-view")).toContainText("Turned off");
    await expect(window.locator(".settings-view")).toContainText(
      "macOS notifications are turned off for Mahoraga",
    );
    await expect(window.getByRole("button", { name: "Ask macOS", exact: true })).toHaveCount(0);
    await expect(
      window.getByRole("button", { name: "Open System Settings", exact: true }),
    ).toHaveCount(1);

    await window.getByRole("button", { name: "Open System Settings", exact: true }).click();
    await expect.poll(() => readSettingsLog(settingsLogPath), { timeout: 5_000 }).not.toBe("");
  } finally {
    await harness.close();
  }
});
