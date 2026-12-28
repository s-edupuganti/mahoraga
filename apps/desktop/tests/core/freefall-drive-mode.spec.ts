import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import {
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/freefall-drive-mode");

test("setup explains Drive, ticks it when Freefall is in it, and does not require it", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("freefall-drive-mode");
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { HOME: home, MAHORAGA_FREEFALL_APP: freefall.appPath, MAHORAGA_SETUP: "1" },
  });

  try {
    const window = await harness.firstWindow();
    const setup = window.getByTestId("setup");
    const drive = setup.getByTestId("setup-drive");
    const open = setup.getByRole("button", { name: "Open Freefall" });
    const becomes = (text: string) =>
      expect(drive.getByRole("status")).toContainText(text, { timeout: 20_000 });
    const capture = async (name: string) => {
      await setup.getByRole("heading", { name: "Permission level" }).scrollIntoViewIfNeeded();
      for (const theme of ["light", "dark"] as const) {
        await window.evaluate((mode) => globalThis.window.piApp?.setThemeMode(mode), theme);
        await expect
          .poll(() => window.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
          .toBe(theme);
        await window.screenshot({ path: join(ARTIFACTS, `${name}-${theme}.png`) });
      }
    };

    await test.step("nothing about Drive until Freefall is ready", async () => {
      await expect(setup.getByText("Freefall is waiting for permission.")).toBeVisible();
      await expect(drive).toHaveCount(0);
      await freefall.allow();
    });

    await test.step("in Background it says how to turn Drive on", async () => {
      await becomes("Freefall is in Background now");
      await expect(drive).toHaveAttribute("data-allowed", "false");
      await expect(drive).toContainText("your real mouse and keyboard");
      await expect(drive).toContainText("Esc twice stops it");
      await expect(drive).toContainText("Allow Drive mode");
      await expect(open).toHaveCount(1);
      await expect(setup.getByText("Ready. Your chats can use the screen.")).toBeVisible();
      await capture("background");
    });

    await test.step("Guide is named too", async () => {
      freefall.setMode("guide");
      await becomes("Freefall is in Guide now");
    });

    await test.step("practice mode is said alone", async () => {
      freefall.setMode("dry-run");
      await expect(setup.getByText(/^Freefall is in practice mode/)).toBeVisible({
        timeout: 20_000,
      });
      await expect(drive).toHaveCount(0);
      await expect(open).toHaveCount(1);
      await capture("practice");
    });

    await test.step("Drive gets a tick while setup is open", async () => {
      freefall.setMode("drive");
      await becomes("Freefall is in Drive now");
      await expect(drive).toHaveAttribute("data-allowed", "true");
      await expect(drive).not.toContainText("Allow Drive mode");
      await expect(open).toHaveCount(0);
      await capture("drive");
    });

    await test.step("setup closes without Drive, and shows it again from Settings", async () => {
      freefall.setMode("background");
      await becomes("Freefall is in Background now");
      await setup.getByRole("button", { name: "Skip for now" }).click();
      await expect(setup).toHaveCount(0);
      await window.keyboard.press(desktopShortcut(","));
      const settings = window.getByTestId("settings-surface");
      await settings.getByRole("button", { name: "General", exact: true }).click();
      await settings.getByRole("button", { name: "Open setup" }).click();
      await becomes("Freefall is in Background now");
    });
  } finally {
    await harness.close();
    await freefall.quit();
  }
});
