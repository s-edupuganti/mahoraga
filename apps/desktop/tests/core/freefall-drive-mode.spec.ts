import { access, mkdtemp } from "node:fs/promises";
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

test("setup puts Freefall in Drive without anyone opening Freefall", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("freefall-drive-mode");
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  freefall.answer(false);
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
    const useDrive = drive.getByRole("button", { name: "Turn on Drive" });
    const useBackground = drive.getByRole("button", { name: "Use Background" });
    const becomes = (text: string) =>
      expect(drive.getByRole("status")).toContainText(text, { timeout: 20_000 });
    // What Drive does must be readable, not only in the button's hover title.
    const warnsAboutDrive = async () => {
      await expect(useDrive).toBeEnabled();
      const warning = drive.getByText(
        /Drive uses your real mouse and keyboard\. Esc twice stops it/,
      );
      await expect(warning).toBeVisible();
    };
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

    await test.step("a new Freefall waits, closed, for a choice", async () => {
      await expect(useDrive).toBeEnabled();
      await expect(useBackground).toBeEnabled();
      await expect(drive).toContainText("your real mouse and keyboard");
      await expect(drive).toContainText("Esc twice stops it");
      await expect(drive).toContainText("only to the model you choose in Mahoraga");
      await expect(setup.getByTestId("setup-accessibility")).toHaveCount(0);
      await expect(access(freefall.opened)).rejects.toThrow();
      await capture("choose");
    });

    await test.step("Turn on Drive sets it up and opens it", async () => {
      await useDrive.click();
      await expect.poll(freefall.settings, { timeout: 20_000 }).toMatchObject({
        onboarded: true,
        provider: "Local",
        disclosureRecipients: [],
        driveConsent: true,
        mode: "drive",
      });
      await expect
        .poll(() =>
          access(freefall.opened).then(
            () => true,
            () => false,
          ),
        )
        .toBe(true);
      freefall.setMode("drive");
      freefall.answer(true);
      await expect(setup.getByText("Freefall is waiting for permission.")).toBeVisible({
        timeout: 20_000,
      });
      await expect(setup.getByTestId("setup-accessibility")).toBeVisible();
      await capture("permissions");
      await freefall.allow();
    });

    await test.step("Drive gets a tick once Freefall says so", async () => {
      await becomes("Drive is on");
      await expect(drive).toHaveAttribute("data-allowed", "true");
      await expect(useDrive).toHaveCount(0);
      await expect(setup.getByText("Ready. Your chats can use the screen.")).toBeVisible();
      await expect(setup.locator(".setup__permissions")).toHaveAttribute("data-compact", "true");
      await expect(setup.locator(".setup__permissions")).toMatchAriaSnapshot(`
        - list:
          - listitem: /Screen Recording.*Allowed/
          - listitem: /Accessibility.*Allowed/
      `);
      await capture("drive");
    });

    await test.step("Background can be picked instead", async () => {
      await useBackground.click();
      await expect.poll(freefall.settings, { timeout: 20_000 }).toMatchObject({
        mode: "background",
      });
      freefall.setMode("background");
      await becomes("Background is on");
      await expect(useBackground).toHaveCount(0);
      await warnsAboutDrive();
      await capture("background");
    });

    await test.step("Guide and practice mode are named", async () => {
      freefall.setMode("guide");
      await becomes("Guide is on");
      await warnsAboutDrive();
      await capture("guide");
      freefall.setMode("dry-run");
      await expect(setup.getByText(/^Freefall is in practice mode/)).toBeVisible({
        timeout: 20_000,
      });
      await expect(useDrive).toBeEnabled();
    });

    await test.step("setup closes without Drive, and shows it again from Settings", async () => {
      await setup.getByRole("button", { name: "Skip for now" }).click();
      await expect(setup).toHaveCount(0);
      await window.keyboard.press(desktopShortcut(","));
      const settings = window.getByTestId("settings-surface");
      await settings.getByRole("button", { name: "General", exact: true }).click();
      await settings.getByRole("button", { name: "Open setup" }).click();
      await expect(useDrive).toBeEnabled({ timeout: 20_000 });
    });
  } finally {
    await harness.close();
    await freefall.quit();
  }
});
