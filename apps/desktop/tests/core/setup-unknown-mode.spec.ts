import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { LOCALE_STORAGE_KEY } from "../../src/i18n/preference";
import { launchDesktop, makeUserDataDir, seedAgentDir } from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";

const READY = "Ready. Your chats can use the screen.";
const UNCONFIRMED = /^Freefall is connected, but has not said which mode it is in/;
/** Mahoraga asks an open Freefall for its mode every 15 seconds. */
const NEXT_LOOK = { timeout: 25_000 };

async function openSetup(prepare: (freefall: Awaited<ReturnType<typeof makeFreefall>>) => void) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  prepare(freefall);
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { HOME: home, MAHORAGA_FREEFALL_APP: freefall.appPath, MAHORAGA_SETUP: "1" },
  });
  const page = await harness.firstWindow();
  const setup = page.getByTestId("setup");
  return {
    freefall,
    page,
    setup,
    step: (label: string) => setup.getByRole("img", { name: label, exact: true }),
    use: (name: string) => setup.getByTestId("setup-drive").getByRole("button", { name }),
    /** How often Freefall was opened. */
    opens: async () =>
      existsSync(freefall.opened)
        ? (await readFile(freefall.opened, "utf8")).trim().split("\n").length
        : 0,
    close: async () => {
      await harness.close();
      await freefall.quit();
    },
  };
}

test("setup does not call a Freefall ready before its mode is known, and follows a late one", async () => {
  test.skip(process.platform !== "darwin", "Uses a temporary macOS bundle");
  const app = await openSetup((freefall) => freefall.setMode(undefined));
  const { freefall, page, setup, step, use } = app;
  try {
    await expect(setup.getByText(UNCONFIRMED)).toBeVisible({ timeout: 20_000 });
    await expect(setup.getByText(READY)).toHaveCount(0);
    await expect(step("Step 3")).toBeVisible();
    await expect(step("Step 3, done")).toHaveCount(0);
    await expect(use("Turn on Drive")).toBeEnabled();
    await expect(use("Use Background")).toBeEnabled();

    const setLanguage = (locale: string) =>
      page.evaluate(
        ({ key, locale }) => {
          localStorage.setItem(key, locale);
          window.dispatchEvent(new StorageEvent("storage", { key, newValue: locale }));
        },
        { key: LOCALE_STORAGE_KEY, locale },
      );
    await setLanguage("zh-CN");
    await expect(setup.getByText(/^Freefall 已连接，但尚未告知/)).toBeVisible();
    await setLanguage("en");
    await expect(setup.getByText(UNCONFIRMED)).toBeVisible();

    freefall.setMode("guide");
    await expect(setup.getByText("Guide is on")).toBeVisible(NEXT_LOOK);
    await expect(setup.getByText(READY)).toBeVisible();
    await expect(setup.getByText(UNCONFIRMED)).toHaveCount(0);
    await expect(step("Step 3, done")).toBeVisible();
    // Nobody clicked, so nothing was opened, restarted or saved.
    expect(await app.opens()).toBe(0);
    expect(await freefall.settings()).toEqual({});
  } finally {
    await app.close();
  }
});

test("a Freefall that refuses every look is not called ready, and changes only on a click", async () => {
  test.skip(process.platform !== "darwin", "Uses a temporary macOS bundle and preferences");
  const app = await openSetup((freefall) => freefall.refuseLooks(true));
  const { freefall, setup, step, use } = app;
  try {
    await expect(setup.getByText(UNCONFIRMED)).toBeVisible({ timeout: 20_000 });
    await expect(setup.getByText(READY)).toHaveCount(0);
    await expect(step("Step 3")).toBeVisible();
    expect(await app.opens()).toBe(0);
    expect(await freefall.settings()).toEqual({});

    await use("Use Background").click();
    await expect.poll(app.opens, NEXT_LOOK).toBe(1);
    expect(await freefall.settings()).toMatchObject({ mode: "background" });
    await expect(setup.getByText(UNCONFIRMED)).toBeVisible(NEXT_LOOK);
    // Only now can a look be answered, so the words below cannot come from before the click.
    freefall.refuseLooks(false);
    await expect(setup.getByText("Background is on")).toBeVisible(NEXT_LOOK);
    await expect(setup.getByText(READY)).toBeVisible();
    await expect(step("Step 3, done")).toBeVisible();
    expect(await app.opens()).toBe(1);
  } finally {
    await app.close();
  }
});
