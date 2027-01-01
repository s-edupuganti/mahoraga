import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { BuiltInPermissions } from "../../contracts/built-in-permissions";
import type { StandInPermissions } from "../../electron/application/built-in-screen-driver";
import { LOCALE_STORAGE_KEY } from "../../src/i18n/preference";
import {
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  type DesktopHarness,
} from "../helpers/electron-app";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/setup-built-in-permissions");
const NEITHER: BuiltInPermissions = { appControl: "none", screenRecording: "off" };

/** Only the file counts here: what it would say comes from the stand-in for the permissions. */
const HELPER = process.execPath;

async function launch(
  driver: string | undefined,
  helperPath: string | undefined = HELPER,
): Promise<DesktopHarness> {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  return launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [await makeWorkspace("built-in-permissions")],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      MAHORAGA_SETUP: "1",
      MAHORAGA_SCREEN_DRIVER: driver,
      MAHORAGA_SCREEN_HELPER_PATH: helperPath,
      MAHORAGA_LEVEL: undefined,
    },
  });
}

/** The stand-in for the helper, in the main process. */
async function helperOf(harness: DesktopHarness) {
  const source = await harness.electronApp.evaluateHandle(
    () =>
      (globalThis as unknown as { __PI_APP_TEST_HOOKS: { builtInPermissions: StandInPermissions } })
        .__PI_APP_TEST_HOOKS.builtInPermissions,
  );
  /** What Electron says when the person comes back to the window from another app. */
  const comeBack = () =>
    harness.electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]!.emit("focus");
    });
  return {
    source,
    comeBack,
    did: () => source.evaluate(({ did }) => did),
    /** Without coming back, setup does not look. */
    set: (answer: BuiltInPermissions) =>
      source.evaluate((helper, next) => {
        helper.answer = next;
      }, answer),
  };
}

const partsOf = (page: Page) => {
  const setup = page.getByTestId("setup");
  return {
    setup,
    screen: setup.getByTestId("setup-built-in-screenRecording"),
    control: setup.getByTestId("setup-built-in-appControl"),
    step: setup
      .locator("section")
      .filter({ has: page.getByRole("heading", { name: "Let it use your screen" }) }),
  };
};

async function setLanguage(page: Page, locale: "en" | "zh-CN") {
  // The provider sets dir after it listens to other windows.
  await expect(page.locator("html")).toHaveAttribute("dir", /^(ltr|rtl)$/);
  await page.evaluate(
    ({ key, next }) => {
      localStorage.setItem(key, next);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: next }));
    },
    { key: LOCALE_STORAGE_KEY, next: locale },
  );
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
}

async function capture(page: Page, name: string) {
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((mode) => window.piApp?.setThemeMode(mode), theme);
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
      .toBe(theme);
    await page.evaluate(() =>
      Promise.all(document.getAnimations().map((animation) => animation.finished)),
    );
    await partsOf(page).step.screenshot({ path: join(ARTIFACTS, `${name}-${theme}.png`) });
  }
}

for (const driver of [undefined, "", "built-in"]) {
  test(`with MAHORAGA_SCREEN_DRIVER ${driver === undefined ? "unset" : `"${driver}"`} setup shows Freefall's step as before`, async () => {
    const harness = await launch(driver);
    try {
      const page = await harness.firstWindow();
      const { setup, screen, control, step } = partsOf(page);
      await expect(step.getByText("Freefall is not installed on this Mac.")).toBeVisible();
      await expect(step.getByRole("button", { name: "Install Freefall" })).toBeVisible();
      await expect(screen).toHaveCount(0);
      await expect(control).toHaveCount(0);
      await expect(setup).not.toContainText("Mahoraga Screen");
    } finally {
      await harness.close();
    }
  });
}

test("setup shows what the helper says, asks only when pressed, and looks again on coming back", async () => {
  const harness = await launch("builtin");
  try {
    const page = await harness.firstWindow();
    const { setup, screen, control, step } = partsOf(page);
    const helper = await helperOf(harness);
    const shows = async (recording: string, apps: string) => {
      await expect(screen.getByRole("status")).toHaveText(`Screen Recording ${recording}`);
      await expect(control.getByRole("status")).toHaveText(`App control ${apps}`);
    };
    /** Said before the person allows it, and still there when it is on. */
    const saysCommandsCanLook = async () => {
      const said = screen.getByText(
        "With this on, commands that run in Mahoraga can take pictures of your screen too, without asking.",
        { exact: true },
      );
      await said.scrollIntoViewIfNeeded();
      await expect(said).toBeInViewport({ ratio: 1 });
    };
    /** One line of text. Beside a long button the reason would get a word or two per line. */
    const reasonHeight = async () =>
      (await control.getByText("Click and type for you").boundingBox())!.height;

    await test.step("before the helper says anything, nothing is known and nothing was asked", async () => {
      await shows("Not known", "Not known");
      await saysCommandsCanLook();
      await expect(screen).toContainText("See what is on your screen");
      await expect(control).toContainText("Click and type for you");
      await expect(screen).toContainText("Listed as “Mahoraga”");
      await expect(control).toContainText("Listed as “Mahoraga Screen”");
      await expect(step).not.toContainText("macOS asks");
      await expect(setup).not.toContainText("Freefall");
      expect(await helper.did()).toEqual([]);
    });

    await test.step("it looks again when the person comes back", async () => {
      await helper.set(NEITHER);
      await helper.comeBack();
      await shows("Off", "Off");
      await saysCommandsCanLook();
      await expect(screen.getByRole("button")).toHaveAccessibleName("Allow Screen Recording");
      await expect(screen.getByRole("button")).toHaveAccessibleDescription(/take pictures of your/);
      // macOS shows no question for this one: the first press makes the request and opens the page.
      await expect(control.getByRole("button")).toHaveAccessibleName("Open App control settings");
      expect(await helper.did()).toEqual([]);
    });

    await test.step("app control says in three steps what to do there, screen recording does not", async () => {
      const steps = control.getByRole("list").getByRole("listitem");
      await expect(steps).toHaveText([
        "In “System & App Protection Override”, press + and look under “Recently Requested”.",
        "Pick “Mahoraga Screen”.",
        /^Choose “Bypass System Protections”, not “Choose Apps”: .*files stay out of reach\.$/,
      ]);
      await expect(control).toContainText("On macOS 27, press the button, and then:");
      await expect(steps.first()).toHaveCSS("display", "list-item");
      await expect(screen.getByRole("listitem")).toHaveCount(0);
      await capture(page, "off");
      await setLanguage(page, "zh-CN");
      await expect(steps).toHaveText([
        /“System & App Protection Override”.*“Recently Requested”/,
        "选择“Mahoraga Screen”。",
        /“Bypass System Protections”.*不要选“Choose Apps”/,
      ]);
      await expect(screen).toContainText("名称：“Mahoraga”");
      await expect(screen).toContainText("在 Mahoraga 中运行的命令也可以截取你的屏幕");
      await capture(page, "off-chinese");
      await setLanguage(page, "en");
    });

    await test.step("the first press asks, the next opens System Settings, by keyboard too", async () => {
      await screen.getByRole("button").focus();
      await page.keyboard.press("Tab");
      const button = control.getByRole("button");
      await expect(button).toBeFocused();
      await page.keyboard.press("Enter");
      await expect.poll(helper.did).toEqual(["ask appControl"]);
      await page.keyboard.press("Enter");
      await expect.poll(helper.did).toEqual(["ask appControl", "open appControl"]);
      await screen.getByRole("button").click();
      await expect(screen.getByRole("button")).toHaveAccessibleName(
        "Open Screen Recording settings",
      );
      expect((await helper.did()).at(-1)).toBe("ask screenRecording");
    });

    await test.step("a list of apps never looks done, and says that file windows will not work", async () => {
      await helper.set({ appControl: "per_app", screenRecording: "on" });
      await helper.comeBack();
      await shows("Allowed", "Only some apps");
      await saysCommandsCanLook();
      await expect(screen).toHaveAttribute("data-allowed", "true");
      await expect(control).toHaveAttribute("data-allowed", "false");
      await expect(control.getByText("✓")).toHaveCount(0);
      await expect(control).toContainText("saving or opening files through a window will not work");
      await expect(control).toContainText(
        "To change that, choose “Bypass System Protections” for “Mahoraga Screen”",
      );
      await expect(control.getByRole("list")).toHaveCount(0);
      await expect(control.getByRole("button")).toHaveAccessibleName("Open App control settings");
      await expect(step).toHaveAttribute("data-done", "false");
      await expect(step.getByRole("img", { name: "Step 3", exact: true })).toBeVisible();
      expect(await reasonHeight()).toBeLessThan(30);
      await capture(page, "per-app");
    });

    await test.step("Chinese says all of it too, and it fits the smallest window", async () => {
      await harness.electronApp.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        const [width, height] = window.getMinimumSize();
        window.setSize(width!, height!);
      });
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(560);
      expect(await reasonHeight()).toBeLessThan(30);
      expect(await setup.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      await capture(page, "per-app-narrow");
      await setLanguage(page, "zh-CN");
      await expect(control).toContainText("控制应用 仅部分应用");
      await expect(control).toContainText("也无法通过窗口存储或打开文件");
      await expect(screen).toContainText("屏幕录制 已允许");
      expect(await setup.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      await capture(page, "per-app-chinese");
      await setLanguage(page, "en");
    });

    await test.step("the whole Mac is done, and the keyboard goes on from there", async () => {
      await control.getByRole("button").focus();
      await helper.set({ appControl: "all_apps", screenRecording: "on" });
      await helper.comeBack();
      await expect(step.getByRole("img", { name: "Step 3, done" })).toBeVisible();
      await shows("Allowed", "Allowed");
      await saysCommandsCanLook();
      await expect(step.getByRole("button")).toHaveCount(0);
      // The button that had the focus is gone. Tab must not end in the app underneath.
      await page.keyboard.press("Tab");
      await expect(setup.locator(":focus")).toHaveCount(1);
      await capture(page, "allowed");
    });

    await test.step("without them the person can go on", async () => {
      await helper.set(NEITHER);
      await helper.comeBack();
      await shows("Off", "Off");
      expect(await setup.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      await capture(page, "off-narrow");
      await setup.getByRole("radio", { name: "Talk" }).click();
      await setup.getByRole("button", { name: "Skip for now" }).click();
      await expect(setup).toHaveCount(0);
    });

    // The mark by which a run that Playwright drives never gets the real helper.
    expect(
      await harness.electronApp.evaluate(({ app }) =>
        app.commandLine.hasSwitch("remote-debugging-port"),
      ),
    ).toBe(true);
  } finally {
    await harness.close();
  }
});

test("a late, missing or failed answer is never shown as what macOS says now", async () => {
  const harness = await launch("builtin");
  try {
    const page = await harness.firstWindow();
    const { screen, step } = partsOf(page);
    const helper = await helperOf(harness);
    const status = screen.getByRole("status");
    await expect(status).toHaveText("Screen Recording Not known");

    await test.step("an answer that a newer one overtook is thrown away", async () => {
      await page.clock.install();
      const answers = await helper.source.evaluateHandle((source) => {
        const waiting: ((answer: BuiltInPermissions) => void)[] = [];
        source.readScreenPermissions = () => new Promise((done) => waiting.push(done));
        return waiting;
      });
      const waiting = () => answers.evaluate(({ length }) => length);
      const answer = (index: number, screenRecording: "on" | "off") =>
        answers.evaluate(
          (all, [which, said]) => all[which]!({ appControl: "none", screenRecording: said }),
          [index, screenRecording] as const,
        );
      await helper.comeBack();
      await expect.poll(waiting).toBe(1);
      await helper.comeBack();
      await expect.poll(waiting).toBe(2);
      await answer(1, "on");
      await expect(status).toHaveText("Screen Recording Allowed");
      await answer(0, "off");
      await helper.comeBack();
      await expect.poll(waiting).toBe(3);
      await expect(status).toHaveText("Screen Recording Allowed");

      // The third never answers.
      await page.clock.runFor(5_000);
      await expect(status).toHaveText("Screen Recording Not known");
      await answer(2, "off");
      await expect(status).toHaveText("Screen Recording Off");
    });

    await test.step("a failed press says why, and the next one tries System Settings", async () => {
      await helper.source.evaluate((source) => {
        source.readScreenPermissions = () => Promise.reject(new Error("The helper is gone."));
        source.askFor = () => Promise.reject(new Error("The helper did not start."));
      });
      await screen.getByRole("button", { name: "Allow Screen Recording" }).click();
      await expect(step.getByRole("alert")).toHaveText("The helper did not start.");
      await expect(status).toHaveText("Screen Recording Not known");
      await screen.getByRole("button", { name: "Open Screen Recording settings" }).click();
      await expect(step.getByRole("alert")).toHaveCount(0);
      expect(await helper.did()).toEqual(["open screenRecording"]);
    });

    await test.step("a helper that refuses is said in plain words, and once", async () => {
      await helper.source.evaluate((source) => {
        const nothing = { appControl: "unknown", screenRecording: "unknown" } as const;
        source.readScreenPermissions = () => Promise.resolve({ ...nothing, problem: "refused" });
        source.askFor = () => Promise.reject(new Error("The helper refused."));
      });
      await helper.comeBack();
      const said =
        "The screen driver did not start: it cannot confirm that Mahoraga is unchanged. Quit and reopen Mahoraga. If that does not help, install it again.";
      await expect(step.getByRole("alert")).toHaveText(said);
      await expect(status).toHaveText("Screen Recording Not known");
      await step.getByRole("button", { name: "Open App control settings" }).click();
      await expect(step.getByRole("alert")).toHaveText(said);
      await capture(page, "refused");
      await setLanguage(page, "zh-CN");
      await expect(step.getByRole("alert")).toHaveText(
        "屏幕驱动程序没有启动，因为它无法确认 Mahoraga 未被改动。请退出 Mahoraga 后重新打开；如果仍然不行，请重新安装。",
      );
    });

    await test.step("every other reason is said in both languages too", async () => {
      const reasons = [
        [
          "missing",
          "The screen driver is missing from this copy of Mahoraga. Install Mahoraga again.",
          "此 Mahoraga 中缺少屏幕驱动程序。请重新安装 Mahoraga。",
        ],
        [
          "not-built",
          "The screen driver is not built yet, and this Mahoraga runs from source. Run “node apps/desktop/scripts/build-screen-helper.mjs --from-source” in its folder once, then start Mahoraga again.",
          "屏幕驱动程序尚未构建，而此 Mahoraga 是从源代码运行的。请在其文件夹中运行一次“node apps/desktop/scripts/build-screen-helper.mjs --from-source”，然后重新启动 Mahoraga。",
        ],
        [
          "macos-too-old",
          "The screen driver needs macOS 15.4 or later. Update macOS in System Settings.",
          "屏幕驱动程序需要 macOS 15.4 或更高版本。请在“系统设置”中更新 macOS。",
        ],
      ] as const;
      for (const [problem, english, chinese] of reasons) {
        await helper.source.evaluate((source, which) => {
          const nothing = { appControl: "unknown", screenRecording: "unknown" } as const;
          source.readScreenPermissions = () =>
            Promise.resolve({
              ...nothing,
              problem: which,
              ...(which === "macos-too-old" ? { needs: "15.4" } : {}),
            });
        }, problem);
        await helper.comeBack();
        await expect(step.getByRole("alert")).toHaveText(chinese);
        await capture(page, `${problem}-zh`);
        await setLanguage(page, "en");
        await expect(step.getByRole("alert")).toHaveText(english);
        await setLanguage(page, "zh-CN");
      }
    });
  } finally {
    await harness.close();
  }
});

test("a build without the helper says so, and a press does not hide that", async () => {
  const harness = await launch("builtin", "");
  try {
    const page = await harness.firstWindow();
    const { screen, step } = partsOf(page);
    const helper = await helperOf(harness);
    await helper.source.evaluate((source) => {
      source.askFor = () => Promise.reject(new Error("The helper did not start."));
    });
    const said = "The screen driver is missing from this copy of Mahoraga. Install Mahoraga again.";
    await expect(step.getByRole("alert")).toHaveText(said);
    await screen.getByRole("button", { name: "Allow Screen Recording" }).click();
    await expect(screen.getByRole("button")).toHaveAccessibleName("Open Screen Recording settings");
    await expect(step.getByRole("alert")).toHaveText(said);
    await capture(page, "missing");
  } finally {
    await harness.close();
  }
});
