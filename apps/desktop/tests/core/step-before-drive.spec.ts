import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  openNewThread,
} from "../helpers/electron-app";
import { levelsIn } from "../helpers/levels";
import { scriptedApp } from "../helpers/scripted-app";

const levelNow = async (window: Page) => (await getDesktopState(window)).permissionLevel;

const setLevel = async (window: Page, level: "talk" | "look" | "write" | "act") => {
  await window.evaluate((next) => globalThis.window.piApp!.setPermissionLevel(next), level);
  await expect.poll(() => levelNow(window)).toBe(level);
};

async function openSettings(window: Page): Promise<Locator> {
  await window.keyboard.press(desktopShortcut(","));
  const settings = window.getByTestId("settings-surface");
  await settings.getByRole("button", { name: "General", exact: true }).click();
  await expect(settings.getByRole("radiogroup", { name: "Permission level" })).toBeVisible();
  return settings;
}

/** Over Settings, which stays there underneath. */
async function openSetup(window: Page): Promise<Locator> {
  await window.getByRole("button", { name: "Open setup" }).click();
  const setup = window.getByTestId("setup");
  await expect(setup.getByRole("radiogroup", { name: "Permission level" })).toBeVisible();
  return setup;
}

async function launchAt(name: string) {
  const { userDataDir, server, launch } = await scriptedApp(name, () => ({ text: "Fine." }));
  // Setup opens only in an app that has a screen to set up.
  const harness = await launch(undefined, { MAHORAGA_SETUP: "1" });
  const close = async () => {
    await harness.close();
    await server.close();
  };
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Levels");
    await setLevel(window, "look");
    return { userDataDir, harness, window, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test("in Settings and in Setup only the way up to Drive takes a second step", async () => {
  test.setTimeout(120_000);
  const { window, close } = await launchAt("step-before-drive");
  try {
    for (const [place, open] of [
      ["Settings", openSettings],
      ["Setup", openSetup],
    ] as const) {
      const root = await open(window);
      const { level, step, keep, confirm } = levelsIn(root);

      await test.step(`${place}: one press changes nothing, and says what Drive means`, async () => {
        await expect(level("Look")).toBeChecked();
        await level("Drive").click();
        await expect(step).toHaveAccessibleDescription(
          /run commands, edit files and control the screen.*in every chat/s,
        );
        await expect(step).toBeInViewport({ ratio: 1 });
        await expect(level("Look")).toBeChecked();
        await expect(level("Drive")).not.toBeChecked();
        expect(await levelNow(window)).toBe("look");
      });

      await test.step(`${place}: it can be left as it was`, async () => {
        await keep("Look").click();
        await expect(step).toHaveCount(0);
        await expect(level("Look")).toBeFocused();
        await level("Drive").click();
        await expect(keep("Look")).toBeFocused();
        await window.keyboard.press("Escape");
        await expect(step).toHaveCount(0);
        await expect(root).toBeVisible();
        await expect(level("Look")).toBeFocused();
        expect(await levelNow(window)).toBe("look");
      });

      await test.step(`${place}: another level is one press, also from there`, async () => {
        await level("Drive").click();
        await level("Write").click();
        await expect(level("Write")).toBeChecked();
        await expect(step).toHaveCount(0);
        await expect(level("Write")).toBeFocused();
        expect(await levelNow(window)).toBe("write");
      });

      await test.step(`${place}: the second press turns it on, and the way down is one`, async () => {
        await level("Drive").click();
        await confirm.click();
        await expect(level("Drive")).toBeChecked();
        await expect(step).toHaveCount(0);
        await expect(level("Drive")).toBeFocused();
        expect(await levelNow(window)).toBe("drive");
        await level("Act").click();
        await expect(level("Act")).toBeChecked();
        await expect(step).toHaveCount(0);
        expect(await levelNow(window)).toBe("act");
      });

      await test.step(`${place}: the arrow keys lead to the step, and not to Drive`, async () => {
        await level("Act").focus();
        await window.keyboard.press("ArrowDown");
        // Held down, or pressed once more, it says nothing here.
        await expect(keep("Act")).toBeFocused();
        for (let held = 0; held < 5; held += 1) await window.keyboard.down("ArrowDown");
        await window.keyboard.up("ArrowDown");
        await expect(keep("Act")).toBeFocused();
        expect(await levelNow(window)).toBe("act");
        await window.keyboard.press("Enter");
        await expect(step).toHaveCount(0);
        await expect(level("Act")).toBeFocused();
        expect(await levelNow(window)).toBe("act");
      });

      await test.step(`${place}: Drive with the keyboard alone`, async () => {
        await window.keyboard.press("ArrowDown");
        await expect(keep("Act")).toBeFocused();
        // Back at the levels, the way to Drive leads here again.
        await level("Act").focus();
        await window.keyboard.press("ArrowDown");
        await expect(keep("Act")).toBeFocused();
        await window.keyboard.press("Tab");
        await expect(confirm).toBeFocused();
        await expect(confirm).toBeEnabled();
        await window.keyboard.press("Space");
        await expect(level("Drive")).toBeChecked();
        await expect(level("Drive")).toBeFocused();
        await window.keyboard.press("ArrowUp");
        await expect(level("Act")).toBeChecked();
        await expect(step).toHaveCount(0);
      });

      await test.step(`${place}: upwards from the first level it is the same way`, async () => {
        await setLevel(window, "talk");
        await level("Talk").focus();
        await window.keyboard.press("ArrowUp");
        await expect(keep("Talk")).toBeFocused();
        expect(await levelNow(window)).toBe("talk");
      });

      await test.step(`${place}: a level changed elsewhere takes the step away for good`, async () => {
        await setLevel(window, "write");
        await expect(step).toHaveCount(0);
        await expect(level("Write")).toBeFocused();
        await setLevel(window, "talk");
        await expect(level("Talk")).toBeChecked();
        await expect(step).toHaveCount(0);
        await setLevel(window, "look");
      });
    }
  } finally {
    await close();
  }
});

test("a shaky double click, in each of the three places, does not turn on Drive", async () => {
  test.setTimeout(120_000);
  const { window, close } = await launchAt("step-before-drive-shaky");
  /** A press of its own, as macOS counts it when the mouse has moved since the one before. */
  const pressAt = async (place: { readonly x: number; readonly y: number }) => {
    await window.mouse.move(place.x, place.y);
    await window.mouse.down({ clickCount: 1 });
    await window.mouse.up({ clickCount: 1 });
  };
  try {
    // From here on time passes for the window only when the test says so.
    await window.clock.install();
    await window.clock.pauseAt(Date.now() + 60_000);

    let pictures = 0;
    const tryIn = async (root: Locator, askForDrive: () => Promise<void>) => {
      const { step, confirm } = levelsIn(root);
      await askForDrive();
      const { x, y, width, height } = (await confirm.boundingBox())!;
      const middle = { x: x + width / 2, y: y + height / 2 };
      await expect(confirm).toBeDisabled();
      await window.screenshot({ path: test.info().outputPath(`waits-${(pictures += 1)}.png`) });
      await pressAt(middle);
      await window.clock.runFor(500);
      // Clicking on and on starts the wait again.
      await pressAt(middle);
      await window.clock.runFor(500);
      await expect(step).toBeVisible();
      await expect(confirm).toBeDisabled();
      expect(await levelNow(window)).toBe("look");
      await window.clock.runFor(500);
      await expect(confirm).toBeEnabled();
      await pressAt(middle);
      await expect(step).toHaveCount(0);
      await expect.poll(() => levelNow(window)).toBe("drive");
      await setLevel(window, "look");
    };

    await test.step("beside the message box", async () => {
      const menu = window.getByTestId("level-menu");
      await tryIn(menu, async () => {
        await window.getByTestId("level-button").click();
        await menu.getByRole("menuitemradio", { name: "Drive", exact: true }).click();
      });
    });
    await test.step("in Settings", async () => {
      const settings = await openSettings(window);
      await tryIn(settings, () => levelsIn(settings).level("Drive").click());
    });
    await test.step("in Setup", async () => {
      const setup = await openSetup(window);
      await tryIn(setup, () => levelsIn(setup).level("Drive").click());
    });
  } finally {
    await close();
  }
});

test("the step waits while Setup lies over it", async () => {
  const { window, close } = await launchAt("step-before-drive-covered");
  try {
    const inSettings = levelsIn(await openSettings(window));
    await inSettings.level("Drive").click();
    await expect(inSettings.confirm).toBeEnabled();
    const setup = await openSetup(window);
    await expect(inSettings.confirm).toBeDisabled();
    await setup.getByRole("button", { name: "Open full settings" }).click();
    await expect(setup).toHaveCount(0);
    await expect(inSettings.confirm).toBeEnabled();
    expect(await levelNow(window)).toBe("look");
  } finally {
    await close();
  }
});

test("a level that could not be saved says so where it was changed", async () => {
  test.setTimeout(120_000);
  const { userDataDir, window, close } = await launchAt("step-before-drive-not-saved");
  const state = join(userDataDir, "ui-state.json");
  const notSaved = "counts from now on, but it could not be saved";
  // The app can save something else in between.
  const fillDisk = () =>
    expect(async () => {
      await rm(state, { force: true });
      await mkdir(join(state, "in-the-way"), { recursive: true });
    }).toPass();
  const freeDisk = () => rm(state, { recursive: true });
  try {
    for (const [place, open] of [
      ["Settings", openSettings],
      ["Setup", openSetup],
    ] as const)
      await test.step(place, async () => {
        const root = await open(window);
        const { level } = levelsIn(root);
        const note = root.getByRole("alert").filter({ hasText: notSaved });
        await expect(note).toHaveCount(0);
        await fillDisk();
        await level("Talk").click();
        await expect(level("Talk")).toBeChecked();
        await expect(note).toBeVisible();
        await window.screenshot({ path: test.info().outputPath(`not-saved-${place}.png`) });
        await freeDisk();
        await level("Look").click();
        await expect(level("Look")).toBeChecked();
        await expect(note).toHaveCount(0);
      });

    await test.step("the New thread page", async () => {
      await window.getByRole("button", { name: "Start chatting" }).click();
      await openNewThread(window);
      const button = window.getByTestId("level-button");
      const menu = window.getByTestId("level-menu");
      const note = window.getByTestId("composer-error-banner");
      const pick = async (name: string) => {
        await button.click();
        await menu.getByRole("menuitemradio", { name, exact: true }).click();
      };
      await expect(note).toHaveCount(0);
      await fillDisk();
      await pick("Talk");
      await expect(button).toHaveText("Talk: only chats");
      await expect(note).toContainText(notSaved);
      await window.screenshot({ path: test.info().outputPath("not-saved-new-thread.png") });
      await freeDisk();
      await pick("Look");
      await expect(button).toHaveText("Look: asks before any change");
      await expect(note).toHaveCount(0);
    });
  } finally {
    await close();
  }
});

test("the step fits in Settings and in Setup, in every size, theme and language", async () => {
  test.setTimeout(180_000);
  const { harness, window, close } = await launchAt("step-before-drive-looks");
  const resize = (width: number, height: number, zoom: number) =>
    harness.electronApp.evaluate(
      ({ BrowserWindow }, size) => {
        const target = BrowserWindow.getAllWindows()[0]!;
        target.setSize(size.width, size.height);
        target.webContents.setZoomFactor(size.zoom);
      },
      { width, height, zoom },
    );
  // Playwright's own picture leaves out half of a page at 200%.
  const picture = async (name: string) => {
    const png = await harness.electronApp.evaluate(async ({ BrowserWindow }) =>
      (await BrowserWindow.getAllWindows()[0]!.webContents.capturePage())
        .toPNG()
        .toString("base64"),
    );
    await writeFile(test.info().outputPath(`${name}.png`), Buffer.from(png, "base64"));
  };
  const theme = async (mode: "light" | "dark") => {
    await window.evaluate((next) => globalThis.window.piApp?.setThemeMode(next), mode);
    await expect
      .poll(() => window.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
      .toContain(mode);
  };
  /** Opens the step and turns on Drive with the keyboard, which leads to every part of it. */
  const walk = async (root: Locator, name: string, words = { drive: "Drive", look: "Look" }) => {
    const step = root.getByRole("dialog");
    const inStep = step.getByRole("button");
    await root.getByRole("radio", { name: words.drive, exact: true }).click();
    await expect(step.locator("p").first()).toBeInViewport({ ratio: 1 });
    await expect(inStep.last()).toBeEnabled();
    await picture(name);
    const sideways = await step.evaluate((element) => ({
      step: element.scrollWidth > element.clientWidth,
      page: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    }));
    expect(sideways, name).toEqual({ step: false, page: false });
    for (const [key, button] of [
      ["Tab", inStep.last()],
      ["Shift+Tab", inStep.first()],
      ["Tab", inStep.last()],
    ] as const) {
      await window.keyboard.press(key);
      await expect(button).toBeFocused();
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    await window.keyboard.press("Enter");
    await expect(root.getByRole("radio", { name: words.drive, exact: true })).toBeChecked();
    await root.getByRole("radio", { name: words.look, exact: true }).click();
    await expect(root.getByRole("radio", { name: words.look, exact: true })).toBeChecked();
  };
  try {
    for (const [place, open, small] of [
      // Smaller still, the list of sections leaves no room for any of the settings.
      ["settings", openSettings, [1280, 900, 2]],
      ["setup", openSetup, [560, 600, 2]],
    ] as const) {
      const root = await open(window);
      for (const mode of ["light", "dark"] as const) {
        await theme(mode);
        await walk(root, `${place}-${mode}`);
      }
      for (const [name, size] of [
        ["narrow", [560, 600, 1]],
        ["200", small],
      ] as const) {
        await resize(...size);
        await walk(root, `${place}-${name}`);
      }
      await resize(1280, 900, 1);
      await theme("light");
    }
    const speak = (locale: string) =>
      window.evaluate((next) => {
        localStorage.setItem("pi-gui:locale", next);
        globalThis.window.dispatchEvent(new StorageEvent("storage", { key: "pi-gui:locale" }));
      }, locale);
    await speak("zh-CN");
    const words = { drive: "Drive（接管）", look: "Look（查看）" };
    await walk(window.getByTestId("setup"), "setup-chinese", words);
    await window.getByRole("button", { name: "Start chatting" }).click();
    await window.keyboard.press(desktopShortcut(","));
    const settings = window.getByTestId("settings-surface");
    await settings.getByRole("button", { name: "通用", exact: true }).click();
    await walk(settings, "settings-chinese", words);
  } finally {
    await close();
  }
});
