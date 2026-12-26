import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { AppView } from "../../contracts/desktop-state";
import {
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  type PiAppWindow,
  seedAgentDir,
} from "../helpers/electron-app";

test("leaving Settings returns to the view it was opened from", async () => {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("settings-return");
  await seedAgentDir(agentDir);
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    const show = (view: AppView) =>
      window.evaluate(async (next) => {
        await (globalThis as unknown as PiAppWindow).piApp?.setActiveView(next);
      }, view);
    const settings = window.getByTestId("settings-surface");
    const back = window.locator(".secondary-surface__back");

    await test.step("a new thread, with its draft", async () => {
      await window
        .locator(".sidebar")
        .getByRole("button", { name: "New thread", exact: true })
        .click();
      const composer = window.getByTestId("new-thread-composer");
      await composer.fill("Half a thought");
      await window.keyboard.press(desktopShortcut(","));
      await expect(settings).toBeVisible();
      await window.getByRole("button", { name: "Providers", exact: true }).click();
      await back.click();
      await expect(composer).toHaveValue("Half a thought");
    });

    await test.step("scheduled tasks, with Escape, by way of Skills", async () => {
      await show("scheduled");
      await window.keyboard.press(desktopShortcut(","));
      await expect(settings).toBeVisible();
      await settings.getByRole("button", { name: "Skills and extensions", exact: true }).click();
      await expect(window.getByTestId("skills-surface")).toBeVisible();
      await window.keyboard.press("Escape");
      await expect.poll(async () => (await getDesktopState(window)).activeView).toBe("scheduled");
    });
  } finally {
    await harness.close();
  }
});
