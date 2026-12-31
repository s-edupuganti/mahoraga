import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { LOCALE_STORAGE_KEY } from "../../src/i18n/preference";
import { launchDesktop, makeUserDataDir, seedAgentDir } from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";

const READY = "Ready. Your chats can use the screen.";
const UNPROVEN = /^Freefall is connected, but has not shown yet that it may use your screen\./;
const SCREEN = ["screen-recording", "accessibility"] as const;

test("setup says that Freefall's permissions are not known, shows none as allowed, and believes a new picture", async () => {
  test.skip(process.platform !== "darwin", "Uses a temporary macOS bundle");
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const home = await mkdtemp(join(tmpdir(), "fu-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  freefall.refuseLooks(true);
  // As a Freefall that Mahoraga does not know yet may write about its permissions.
  const written = join(home, "Library", "Application Support", "Freefall", "readiness.json");
  const newer = JSON.stringify({ version: 2, screen_recording: true, accessibility: true });
  await writeFile(written, newer);
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { HOME: home, MAHORAGA_FREEFALL_APP: freefall.appPath, MAHORAGA_SETUP: "1" },
  });
  try {
    const window = await harness.firstWindow();
    const setup = window.getByTestId("setup");
    const row = (permission: string) => setup.getByTestId(`setup-${permission}`);

    await test.step("nothing is called allowed, missing or ready, and the next step is there", async () => {
      await expect(setup.getByText(UNPROVEN)).toBeVisible({ timeout: 20_000 });
      await expect(setup.getByText(READY)).toHaveCount(0);
      await expect(setup.getByText("Freefall is waiting for permission.")).toHaveCount(0);
      for (const permission of SCREEN) {
        await expect(row(permission)).toHaveAttribute("data-allowed", "false");
        await expect(row(permission).getByText("Allowed")).toHaveCount(0);
        await expect(row(permission).getByRole("button")).toBeEnabled();
      }
      const help = setup.getByTestId("setup-recover");
      await expect(help).toContainText(
        "Is Freefall already on for Screen Recording and Accessibility?",
      );
      await expect(help).toContainText("Then quit Freefall and press Open Freefall here.");
    });

    await test.step("it says so in Chinese too", async () => {
      const setLanguage = (locale: string) =>
        window.evaluate(
          ({ key, locale }) => {
            localStorage.setItem(key, locale);
            globalThis.window.dispatchEvent(new StorageEvent("storage", { key, newValue: locale }));
          },
          { key: LOCALE_STORAGE_KEY, locale },
        );
      await setLanguage("zh-CN");
      await expect(
        setup.getByText(/^Freefall 已连接，但尚未表明它可以使用你的屏幕。/),
      ).toBeVisible();
      await setLanguage("en");
      await expect(setup.getByText(UNPROVEN)).toBeVisible();
    });

    await test.step("a new picture is enough, whatever Freefall wrote", async () => {
      freefall.refuseLooks(false);
      await expect(setup.getByText(READY)).toBeVisible({ timeout: 20_000 });
      await expect(setup.getByText(UNPROVEN)).toHaveCount(0);
      for (const permission of SCREEN)
        await expect(row(permission)).toHaveAttribute("data-allowed", "true");
      await expect(setup.getByTestId("setup-recover")).toHaveCount(0);
    });

    await test.step("what Freefall writes itself still counts", async () => {
      freefall.refuseLooks(true);
      const no = { version: 1, screen_recording: true, accessibility: false };
      await writeFile(written, JSON.stringify(no));
      await expect(setup.getByText("Freefall is waiting for permission.")).toBeVisible({
        timeout: 20_000,
      });
      await expect(row("screen-recording")).toHaveAttribute("data-allowed", "true");
      await expect(row("accessibility")).toHaveAttribute("data-allowed", "false");
    });
    // Nobody clicked, so nothing was opened, restarted or saved.
    expect(existsSync(freefall.opened)).toBe(false);
    expect(await freefall.settings()).toEqual({});
  } finally {
    await harness.close();
    await freefall.quit();
  }
});
