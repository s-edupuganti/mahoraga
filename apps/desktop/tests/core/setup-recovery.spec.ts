import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { desktopIpc } from "../../contracts/ipc";
import type { ScreenSetup } from "../../contracts/setup";
import { LOCALE_STORAGE_KEY } from "../../src/i18n/preference";
import { launchDesktop, makeUserDataDir, seedAgentDir } from "../helpers/electron-app";

test("setup helps when a missing permission already looks on, and only then", async () => {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: await mkdtemp(join(tmpdir(), "ff-")),
      MAHORAGA_SETUP: "1",
      MAHORAGA_SCREEN_DRIVER: "freefall",
    },
  });
  try {
    const page = await harness.firstWindow();
    // First-launch setup covers Settings. Simulate a language change from another window
    // to keep the same recovery state visible. settings-language.spec.ts covers the picker.
    const setLanguage = async (locale: "en" | "zh-CN") => {
      await page.evaluate(
        ({ key, locale }) => {
          localStorage.setItem(key, locale);
          window.dispatchEvent(new StorageEvent("storage", { key, newValue: locale }));
        },
        { key: LOCALE_STORAGE_KEY, locale },
      );
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
    };
    // The provider sets dir after registering its storage listener. The initial HTML already has lang.
    await expect(page.locator("html")).toHaveAttribute("dir", /^(ltr|rtl)$/);
    await setLanguage("en");
    const setup = page.getByTestId("setup");
    await expect(setup).toBeVisible();

    // Every answer and every request stays in this process: no Freefall, no System Settings.
    const fixture = await harness.electronApp.evaluateHandle(({ ipcMain }, ipc) => {
      const state = {
        next: { status: "starting" } as ScreenSetup,
        reads: 0,
        requests: [] as string[],
      };
      ipcMain.removeHandler(ipc.getScreenSetup);
      ipcMain.handle(ipc.getScreenSetup, () => {
        state.reads++;
        return state.next;
      });
      for (const name of ["openScreenPermission", "useScreenMode", "openScreenApp"] as const) {
        ipcMain.removeHandler(ipc[name]);
        ipcMain.handle(ipc[name], () => void state.requests.push(name));
      }
      return state;
    }, desktopIpc);
    const requests = () => fixture.evaluate((state) => state.requests);
    /** Shows this answer, and waits until setup has asked again after it. */
    const answer = async (
      status: ScreenSetup["status"],
      allowed: readonly (keyof ScreenSetup["allowed"])[],
      more: Partial<ScreenSetup> = {},
    ) => {
      const next: ScreenSetup = {
        status,
        needsChoice: false,
        allowed: {
          "screen-recording": allowed.includes("screen-recording"),
          accessibility: allowed.includes("accessibility"),
          microphone: allowed.includes("microphone"),
        },
        ...more,
      };
      const reads = await fixture.evaluate((state, reply) => {
        state.next = reply;
        return state.reads;
      }, next);
      await expect
        .poll(() => fixture.evaluate((state) => state.reads), { timeout: 15_000 })
        .toBeGreaterThanOrEqual(reads + 2);
    };
    const help = setup.getByTestId("setup-recover");
    const chooseApps = setup.getByText(/Choose Apps/);

    await test.step("it names only the required permissions that are missing", async () => {
      await answer("needs-permission", ["screen-recording"]);
      await expect(help).toContainText("Accessibility");
      await expect(help).not.toContainText("Screen Recording");
      await answer("needs-permission", ["accessibility"]);
      await expect(help).toContainText("Screen Recording");
      await expect(help).not.toContainText("Accessibility");
      await answer("needs-permission", []);
      await expect(help).toContainText("Screen Recording and Accessibility");
      await expect(help).not.toContainText("Microphone");
      await expect(chooseApps).toBeVisible();
    });

    await test.step("both languages explain which copy to choose in the smallest window", async () => {
      await harness.electronApp.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        const [width, height] = window.getMinimumSize();
        window.setSize(width!, height!);
      });
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(560);
      for (const locale of ["en", "zh-CN"] as const) {
        await setLanguage(locale);
        await expect(help).toContainText(
          locale === "en"
            ? /MAHORAGA_FREEFALL_APP.*only that copy.*system Applications folder first.*Applications in your home folder/
            : /MAHORAGA_FREEFALL_APP.*只使用.*先.*系统.*应用程序.*再.*个人文件夹.*应用程序/,
        );
        await expect(help).not.toContainText("/Users/");
        await help.scrollIntoViewIfNeeded();
        await expect(help).toBeInViewport({ ratio: 1 });
        for (const box of [setup, help]) {
          expect(await box.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
        }
      }
      await setLanguage("en");
    });

    await test.step("Choose Apps is reachable only for missing control, in both languages", async () => {
      for (const locale of ["en", "zh-CN"] as const) {
        await setLanguage(locale);
        await answer("needs-permission", ["screen-recording", "microphone"]);
        await expect(chooseApps).toHaveText(
          locale === "en"
            ? "If you see “Choose Apps” in macOS, select only the app you want Freefall to control."
            : "如果 macOS 提示你选择应用（Choose Apps），请只选择要让 Freefall 控制的那个应用。",
        );
        await chooseApps.scrollIntoViewIfNeeded();
        await expect(chooseApps).toBeInViewport({ ratio: 1 });
        const control = setup.getByTestId("setup-accessibility");
        await expect(control).toHaveAttribute("data-allowed", "false");
        const button = control.getByRole("button");
        if (locale === "en")
          await expect(button).toHaveAccessibleName("Open Accessibility settings");
        await button.focus();
        await expect(button).toBeFocused();
        await answer("needs-permission", ["accessibility", "microphone"]);
        await expect(control).toHaveAttribute("data-allowed", "true");
        await expect(setup.getByTestId("setup-screen-recording")).toHaveAttribute(
          "data-allowed",
          "false",
        );
        await expect(chooseApps).toHaveCount(0);
      }
      await setLanguage("en");
      expect(await requests()).toEqual([]);
    });

    await test.step("after quitting Freefall, the button it names opens it once", async () => {
      await expect(help).toContainText("Open Freefall");
      await answer("stopped", []);
      await expect(help).toHaveCount(0);
      await expect(chooseApps).toHaveCount(0);
      await setup.getByRole("button", { name: "Open Freefall" }).click();
      await expect.poll(requests).toEqual(["openScreenApp"]);
      await answer("ready", ["screen-recording", "accessibility"], { mode: "background" });
      await expect(setup.getByText("Ready. Your chats can use the screen.")).toBeVisible();
      await expect(help).toHaveCount(0);
      await expect(chooseApps).toHaveCount(0);
    });

    await test.step("it goes for every other state", async () => {
      await answer("starting", []);
      await expect(setup.getByText("Starting Freefall…")).toBeVisible();
      await expect(help).toHaveCount(0);
      await expect(chooseApps).toHaveCount(0);
      await answer("failed", [], { message: "Not connected" });
      await expect(setup.getByText("Not connected", { exact: true })).toBeVisible();
      await expect(help).toHaveCount(0);
      await expect(chooseApps).toHaveCount(0);
      await answer("needs-permission", ["screen-recording", "accessibility"]);
      await expect(setup.getByText("Freefall is waiting for permission.")).toBeVisible();
      await expect(help).toHaveCount(0);
      await expect(chooseApps).toHaveCount(0);
      expect(await requests()).toEqual(["openScreenApp"]);
    });
  } finally {
    await harness.close();
  }
});
