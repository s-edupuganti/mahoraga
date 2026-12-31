import { join, resolve } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { OwnPermission } from "../../contracts/ipc";
import type { StandInMacOs } from "../../electron/platform/own-permissions";
import { LOCALE_STORAGE_KEY } from "../../src/i18n/preference";
import {
  createNamedThread,
  desktopShortcut,
  emitTestSessionEvent,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  type DesktopHarness,
} from "../helpers/electron-app";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/setup-own-permissions");
type Answers = Partial<Record<OwnPermission, boolean>>;
const NEITHER: Answers = { "screen-recording": false, accessibility: false };
const BOTH: Answers = { "screen-recording": true, accessibility: true };

async function profile(name: string) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace(name);
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  return (answers: Answers, driver: string | null = "builtin") =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: {
        MAHORAGA_SETUP: "1",
        MAHORAGA_SCREEN_DRIVER: driver ?? undefined,
        MAHORAGA_LEVEL: undefined,
        PI_APP_TEST_OWN_PERMISSIONS: JSON.stringify(answers),
      },
    });
}

/**
 * Notes every call to the real macOS that Mahoraga could make for this, and lets none through. The
 * switch is the mark of a run that Playwright drives, for the runs that leave the test mode out.
 */
async function watchRealMacOs(harness: DesktopHarness) {
  const real = await harness.electronApp.evaluateHandle(
    ({ app, desktopCapturer, shell, systemPreferences }) => {
      const calls: string[] = [];
      const note = (name: string, answer: unknown) => () => {
        calls.push(name);
        return answer;
      };
      const parts = [
        [systemPreferences, "isTrustedAccessibilityClient", false],
        [systemPreferences, "getMediaAccessStatus", "denied"],
        [desktopCapturer, "getSources", Promise.resolve([])],
        [shell, "openExternal", Promise.resolve()],
      ] as const;
      const watched = parts.every(([part, name, answer]) => {
        const noted = note(name, answer);
        Object.assign(part, { [name]: noted });
        return Reflect.get(part, name) === noted;
      });
      return { calls, watched, driven: app.commandLine.hasSwitch("remote-debugging-port") };
    },
  );
  return () => real.evaluate(({ calls, watched, driven }) => ({ calls, watched, driven }));
}

/** The stand-in for macOS in the main process. */
function macOs(harness: DesktopHarness) {
  return {
    did: () =>
      harness.electronApp.evaluate(
        () =>
          (globalThis as unknown as { __PI_APP_TEST_HOOKS: { macOs: StandInMacOs } })
            .__PI_APP_TEST_HOOKS.macOs.did,
      ),
    answer: (answers: Answers) =>
      harness.electronApp.evaluate((_electron, next) => {
        (
          globalThis as unknown as { __PI_APP_TEST_HOOKS: { macOs: StandInMacOs } }
        ).__PI_APP_TEST_HOOKS.macOs.answers = next;
      }, answers),
    /** What Electron says when the person comes back from another app. */
    comeBack: () =>
      harness.electronApp.evaluate(({ app }) => void app.emit("did-become-active", {})),
  };
}

const rows = (page: Page) => ({
  screen: page.getByTestId("setup-own-screen-recording"),
  control: page.getByTestId("setup-own-accessibility"),
  reopen: page.getByTestId("setup-own-reopen"),
  step: page
    .getByTestId("setup")
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: "Let it use your screen" }) }),
});

async function openFromSettings(page: Page) {
  await page.keyboard.press(desktopShortcut(","));
  const settings = page.getByTestId("settings-surface");
  await settings.getByRole("button", { name: "General", exact: true }).click();
  await settings.getByRole("button", { name: "Open setup" }).click();
}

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

async function capture(page: Page, step: Locator, name: string) {
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((mode) => window.piApp?.setThemeMode(mode), theme);
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
      .toBe(theme);
    await page.evaluate(() =>
      Promise.all(document.getAnimations().map((animation) => animation.finished)),
    );
    await step.screenshot({ path: join(ARTIFACTS, `${name}-${theme}.png`) });
  }
}

test("with Freefall, setup shows its own step and none of Mahoraga's permissions", async () => {
  const launch = await profile("own-freefall");
  for (const driver of [null, "", "built-in"]) {
    const harness = await launch(NEITHER, driver);
    try {
      const page = await harness.firstWindow();
      const setup = page.getByTestId("setup");
      await expect(setup.getByText("Freefall is not installed on this Mac.")).toBeVisible();
      await expect(rows(page).screen).toHaveCount(0);
      await expect(rows(page).control).toHaveCount(0);
      await macOs(harness).comeBack();
      await page.evaluate(() => window.piApp?.allowOwnPermission("accessibility"));
      expect(await macOs(harness).did()).toEqual([]);
    } finally {
      await harness.close();
    }
  }
});

test("setup shows what macOS says, asks only when pressed, and reads again on coming back", async () => {
  const launch = await profile("own-rows");
  const harness = await launch(NEITHER);
  try {
    const page = await harness.firstWindow();
    const real = await watchRealMacOs(harness);
    const system = macOs(harness);
    const setup = page.getByTestId("setup");
    const { screen, control, reopen, step } = rows(page);

    await test.step("both are off, each with its reason and one button, and nothing was asked", async () => {
      await expect(screen.getByRole("status")).toHaveText("Screen Recording Off");
      await expect(control.getByRole("status")).toHaveText("Accessibility Off");
      await expect(screen).toContainText("See what is on your screen");
      await expect(control).toContainText("Click and type for you");
      await expect(screen.getByRole("button")).toHaveAccessibleName("Allow Screen Recording");
      await expect(control.getByRole("button")).toHaveAccessibleName("Allow Accessibility");
      await expect(setup).not.toContainText("Freefall");
      expect(await system.did()).toEqual([]);
      await capture(page, step, "off");
    });

    await test.step("Chinese has words for all of it, in the smallest window too", async () => {
      await harness.electronApp.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        const [width, height] = window.getMinimumSize();
        window.setSize(width!, height!);
      });
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(560);
      for (const locale of ["en", "zh-CN"] as const) {
        await setLanguage(page, locale);
        expect(await setup.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      }
      await expect(screen).toHaveText("屏幕录制查看你屏幕上的内容屏幕录制 未开启允许屏幕录制");
      await expect(control).toHaveText("辅助功能替你点击和输入辅助功能 未开启允许辅助功能");
      await capture(page, step, "off-chinese");
      await setLanguage(page, "en");
    });

    await test.step("the first press asks macOS, with the keyboard as with the mouse", async () => {
      const button = control.getByRole("button");
      await screen.getByRole("button").focus();
      await page.keyboard.press("Tab");
      await expect(button).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(button).toHaveAccessibleName("Open Accessibility settings");
      expect(await system.did()).toEqual(["ask accessibility"]);
      await page.keyboard.press("Enter");
      await expect.poll(system.did).toEqual(["ask accessibility", "open accessibility"]);
    });

    await test.step("turned on in System Settings, it shows when the person is back", async () => {
      await system.answer({ ...NEITHER, accessibility: true });
      await expect(control.getByRole("status")).toHaveText("Accessibility Off");
      await system.comeBack();
      await expect(control.getByRole("status")).toHaveText("Accessibility Allowed");
      await expect(control.getByRole("button")).toHaveCount(0);
      await expect(control).toHaveAttribute("data-allowed", "true");
      // The button had the focus. The next Tab goes on from here, not in the app underneath.
      await page.keyboard.press("Tab");
      await expect(screen.getByRole("button")).toBeFocused();
      await expect(reopen).toHaveCount(0);
    });

    await test.step("after Screen Recording it says that it does not know, and offers to reopen", async () => {
      await screen.getByRole("button").click();
      await expect(screen.getByRole("button")).toHaveAccessibleName(
        "Open Screen Recording settings",
      );
      await expect(screen.getByRole("status")).toHaveText("Screen Recording Off");
      await expect(reopen).toHaveCount(0);
      await system.comeBack();
      await expect(screen.getByRole("status")).toHaveText("Screen Recording Not known");
      await expect(reopen).toContainText("Your chats and drafts stay");
      await expect(reopen).not.toContainText("still working");
      // Still the smallest window, with the longest words: the reason keeps to one line.
      const reason = (await screen.getByText("See what is on your screen").boundingBox())!;
      expect(reason.height).toBeLessThan(30);
      await capture(page, step, "reopen");
      expect((await system.did()).at(-1)).toBe("ask screen-recording");
    });

    await test.step("an answer macOS does not give is not known", async () => {
      await system.answer({});
      await system.comeBack();
      await expect(control.getByRole("status")).toHaveText("Accessibility Not known");
      await expect(control.getByRole("button")).toHaveAccessibleName("Open Accessibility settings");
    });

    await test.step("and without them the person can go on", async () => {
      await setup.getByRole("radio", { name: "Talk" }).click();
      await setup.getByRole("button", { name: "Skip for now" }).click();
      await expect(setup).toHaveCount(0);
      await page.reload();
      await expect(page.getByTestId("sidebar-toggle")).toBeVisible();
      await expect(setup).toHaveCount(0);
    });

    // All of this was the stand-in: nothing here reached this Mac's own permissions.
    expect(await real()).toEqual({ calls: [], watched: true, driven: true });
  } finally {
    await harness.close();
  }
});

test("reopening for Screen Recording keeps the thread, the draft and the place in setup", async () => {
  const launch = await profile("own-reopen");
  const draft = "Look at the window behind this one";
  let harness = await launch({ ...BOTH, "screen-recording": false });
  try {
    let page = await harness.firstWindow();
    await page.getByTestId("setup").getByRole("button", { name: "Skip for now" }).click();
    await createNamedThread(page, "Screen thread");
    await page.getByTestId("composer").fill(draft);
    await openFromSettings(page);
    const { screen, reopen } = rows(page);
    await screen.getByRole("button").click();
    await expect(screen.getByRole("button")).toHaveAccessibleName("Open Screen Recording settings");
    await macOs(harness).comeBack();

    await test.step("it says when a chat is still working", async () => {
      const state = await getDesktopState(page);
      const sessionRef = {
        workspaceId: state.selectedWorkspaceId,
        sessionId: state.selectedSessionId,
      };
      const workspace = state.workspaces.find(({ id }) => id === sessionRef.workspaceId)!;
      const tell = (status: "running" | "idle") =>
        emitTestSessionEvent(harness, {
          type: "sessionUpdated",
          sessionRef,
          timestamp: new Date().toISOString(),
          snapshot: {
            ref: sessionRef,
            workspace: {
              workspaceId: workspace.id,
              path: workspace.path,
              displayName: workspace.name,
            },
            title: "Screen thread",
            status,
            updatedAt: new Date().toISOString(),
            preview: "",
          },
        });
      await tell("running");
      await expect(reopen).toContainText("A chat is still working. Reopening stops it.");
      await tell("idle");
      await expect(reopen).not.toContainText("still working");
    });

    await test.step("it closes the way the app always does, once, and asks to be opened again", async () => {
      await harness.electronApp.evaluate(({ app }) => {
        // The copy it would open is nobody's to close, so the test opens the next one itself.
        app.relaunch = () => void process.stdout.write("[test] relaunch\n");
      });
      const app = harness.electronApp.process();
      let output = "";
      app.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString()));
      const exited = new Promise((done) => app.once("exit", done));
      await reopen.getByRole("button", { name: "Reopen Mahoraga" }).click();
      await exited;
      expect(output.match(/\[test\] relaunch/g)).toHaveLength(1);
    });

    harness = await launch(BOTH);
    page = await harness.firstWindow();
    const setup = page.getByTestId("setup");
    const back = rows(page);

    await test.step("setup is there again at the same step, which is done", async () => {
      await expect(back.step.getByRole("img", { name: "Step 3, done" })).toBeVisible();
      await expect(back.screen.getByRole("status")).toHaveText("Screen Recording Allowed");
      await expect(back.reopen).toHaveCount(0);
      await expect(back.step).toBeInViewport({ ratio: 1 });
      await expect(back.step.getByRole("list")).toBeFocused();
      await capture(page, back.step, "allowed");
    });

    await test.step("and so are the thread and the draft", async () => {
      await setup.getByRole("button", { name: "Skip for now" }).click();
      await expect(setup).toHaveCount(0);
      // Setup had been opened from Settings, so that is what is under it.
      await expect(page.getByTestId("settings-surface")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("heading", { name: "Screen thread" })).toBeVisible();
      await expect(page.getByTestId("composer")).toHaveValue(draft);
    });

    await test.step("setup does not come back a second time", async () => {
      await harness.close();
      harness = await launch(BOTH);
      page = await harness.firstWindow();
      await expect(page.getByTestId("composer")).toBeVisible();
      await expect(page.getByTestId("setup")).toHaveCount(0);
    });
  } finally {
    await harness.close();
  }
});
