import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { BuiltInPermissions } from "../../contracts/built-in-permissions";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import type { StandInPermissions } from "../../electron/application/built-in-screen-driver";
import { createFreefallChoices } from "../../electron/freefall/choices";
import { LOCALE_STORAGE_KEY } from "../../src/i18n/preference";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  type DesktopHarness,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { scriptedApp } from "../helpers/scripted-app";
import type { ScriptedReply } from "../helpers/scripted-openai-server";
import {
  driversStarted,
  endAll,
  standInHelper,
  stillRunning,
} from "../helpers/stand-in-screen-driver";

// Elsewhere the helper cannot run, and everything is as before: unit/built-in-screen-driver.spec.ts.
test.skip(
  `${process.platform}-${process.arch}` !== "darwin-arm64",
  "the driver inside Mahoraga is the default only on a Mac with Apple silicon",
);

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/built-in-screen-by-default");
const FREEFALL_TOOL = "mcp__freefall__write_marker";
const START = builtInScreenToolName("start_session");
const NEITHER: BuiltInPermissions = { appControl: "none", screenRecording: "off" };
const BOTH: BuiltInPermissions = { appControl: "all_apps", screenRecording: "on" };

const NEWS = {
  en: [
    "Mahoraga now uses your screen by itself and no longer starts Freefall. For that it needs two permissions from macOS, which you allow in setup.",
    "Freefall’s mode and its own questions no longer count: at Drive the agent can take over your mouse, and no step on your screen asks you first.",
  ],
  "zh-CN": [
    "Mahoraga 现在自己使用你的屏幕，不再启动 Freefall。为此它需要 macOS 的两项权限，请在设置向导中允许。",
    "Freefall 的模式和它自己的询问不再起作用：在 Drive 级别，智能体可以接管你的鼠标，屏幕上的任何步骤都不会先询问你。",
  ],
} as const;
const NO_STEP_ASKS =
  "No step on your screen asks at Drive: a click there can send, delete or pay at once.";

interface Start {
  /** The variable, when the person set it. */
  readonly driver?: string;
  readonly macOS?: string;
  readonly level?: string;
}

/** One person's Mac: their Freefall, their Mahoraga folder, and a stand-in for the screen helper. */
async function aMac(userDataDir: string, workspace: string) {
  const helper = await realpath(await mkdtemp(join(tmpdir(), "by-default-")));
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  const start = async ({ driver, macOS = "27.3", level }: Start = {}) => {
    const preload = join(helper, "macos.cjs");
    await writeFile(preload, `process.getSystemVersion = () => ${JSON.stringify(macOS)};\n`);
    return launchDesktop(userDataDir, {
      agentDir: join(userDataDir, "agent"),
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      preload,
      envOverrides: {
        HOME: home,
        MAHORAGA_SETUP: "1",
        MAHORAGA_FREEFALL_APP: freefall.appPath,
        MAHORAGA_SCREEN_DRIVER: driver,
        MAHORAGA_SCREEN_HELPER_PATH: standInHelper(helper),
        MAHORAGA_LEVEL: level,
      },
    });
  };
  const end = async () => {
    await freefall.quit();
    endAll(helper);
    expect(stillRunning(helper)).toEqual([]);
    for (const made of [helper, home]) await rm(made, { recursive: true });
  };
  return { home, helper, freefall, start, end };
}

const macSays = (harness: DesktopHarness, answer: BuiltInPermissions) =>
  harness.electronApp.evaluate(({ BrowserWindow }, said) => {
    const { __PI_APP_TEST_HOOKS: hooks } = globalThis as unknown as {
      __PI_APP_TEST_HOOKS: { builtInPermissions: StandInPermissions };
    };
    hooks.builtInPermissions.answer = said;
    BrowserWindow.getAllWindows()[0]!.emit("focus");
  }, answer);

async function setLanguage(page: Page, locale: "en" | "zh-CN") {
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
    await page.screenshot({ path: join(ARTIFACTS, `${name}-${theme}.png`) });
  }
}

const setWidth = (harness: DesktopHarness, width: number | "smallest") =>
  harness.electronApp.evaluate(({ BrowserWindow }, wanted) => {
    const window = BrowserWindow.getAllWindows()[0]!;
    const [width, height] = window.getMinimumSize();
    if (wanted === "smallest") window.setSize(width!, height!);
    else window.setSize(wanted, 900);
  }, width);

const noticeOf = (page: Page) => page.getByTestId("new-driver-notice");

test("somebody who used Freefall is told once what is new, and nothing of Freefall is touched", async () => {
  test.setTimeout(180_000);
  const next: ScriptedReply[] = [];
  const { server, userDataDir, workspace } = await scriptedApp("by-default-used", (request) =>
    request.toolNames.includes("bash")
      ? (next.shift() ?? { text: "Done." })
      : { text: "Thread title" },
  );
  const mac = await aMac(userDataDir, workspace);
  await createFreefallChoices(mac.home).save("background");
  const chosen = await mac.freefall.settings();
  let asked = 0;
  const ask = async (page: Page, ...replies: readonly ScriptedReply[]) => {
    next.splice(0, next.length, ...replies, { text: `Answer ${(asked += 1)}.` });
    const before = server.requests.length;
    const composer = page.getByTestId("composer");
    await composer.fill("Go on");
    await composer.press("Enter");
    await expect(page.getByTestId("transcript")).toContainText(`Answer ${asked}.`);
    return server.requests.slice(before).filter(({ toolNames }) => toolNames.includes("bash"));
  };

  try {
    await test.step("before the update the thread works with Freefall, and nothing is new", async () => {
      const harness = await mac.start({ driver: "freefall" });
      try {
        const page = await harness.firstWindow();
        await createNamedThread(page, "Screen thread");
        const initialized = join(mac.freefall.markerDir, "initialized.txt");
        await expect.poll(() => existsSync(initialized), { timeout: 20_000 }).toBe(true);
        await ask(page, { tool: FREEFALL_TOOL, args: { text: "hello" } });
        await expect(page.getByTestId("transcript")).toContainText("Answer 1.");
        expect(await readFile(join(mac.freefall.markerDir, "called.txt"), "utf8")).toBe("hello\n");
        await expect(noticeOf(page)).toHaveCount(0);
      } finally {
        await harness.close();
      }
    });
    // Closed, so that a Mahoraga that works with Freefall would open it now.
    await mac.freefall.quit();
    const ports = await mac.freefall.toolPorts();

    await test.step("the first start after it says what is new, in both languages", async () => {
      const harness = await mac.start();
      try {
        const page = await harness.firstWindow();
        const notice = noticeOf(page);
        await expect(notice.locator("p")).toHaveText([...NEWS.en]);
        await expect(notice).toHaveAttribute("role", "status");
        await expect(page.getByTestId("setup")).toHaveCount(0);
        await capture(page, "notice");

        // Settings covers it for a while and does not answer it.
        await page.getByRole("button", { name: "Settings", exact: true }).click();
        await expect(page.getByTestId("settings-surface")).toBeVisible();
        await expect(notice).toHaveCount(0);
        await page.keyboard.press("Escape");
        await expect(notice).toBeVisible();

        await setLanguage(page, "zh-CN");
        await expect(notice.locator("p")).toHaveText([...NEWS["zh-CN"]]);
        await capture(page, "notice-chinese");
        await setWidth(harness, "smallest");
        await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(560);
        await setLanguage(page, "en");
        // The list of threads lies over a window this small.
        await page.getByTestId("sidebar-drawer-backdrop").click();
        await expect(page.getByTestId("sidebar-drawer-backdrop")).toHaveCount(0);
        // The message box stays in reach below it.
        await expect(page.getByTestId("composer")).toBeInViewport({ ratio: 1 });
        const buttons = notice.getByRole("button");
        await expect(buttons).toHaveText(["Open setup", "Dismiss"]);
        const [first, second] = [buttons.first(), buttons.last()];
        for (const button of [first, second]) await expect(button).toBeInViewport({ ratio: 1 });
        expect((await first.boundingBox())!.y).toBe((await second.boundingBox())!.y);
        await capture(page, "notice-narrow");
        await setWidth(harness, 1280);
        await page.getByTestId("sidebar-toggle").click();
        await expect(page.getByTestId("workspace-list")).toBeVisible();

        // Its button leads to the two permissions, and it is read by then.
        await macSays(harness, NEITHER);
        await notice.getByRole("button", { name: "Open setup" }).click();
        const setup = page.getByTestId("setup");
        await expect(setup.getByTestId("setup-built-in-screenRecording")).toContainText("Off");
        await expect(setup.getByTestId("setup-built-in-appControl")).toContainText("Off");
        await expect(setup).not.toContainText("Freefall");
        await expect(notice).toHaveCount(0);
        await macSays(harness, BOTH);
        await expect(setup.getByRole("img", { name: "Step 3, done" })).toBeVisible();
        await setup.getByRole("button", { name: "Start chatting" }).click();

        // The thread from before the update goes on with the driver inside Mahoraga.
        await selectSession(page, "Screen thread");
        const requests = await ask(
          page,
          { tool: START, args: {} },
          { tool: builtInScreenToolName("list_windows"), args: {} },
        );
        expect(requests[0]?.toolNames).toContain(START);
        for (const { toolNames, messages } of requests) {
          expect(toolNames.filter((name) => name.includes("freefall"))).toEqual([]);
          expect(messages[0]?.content).toContain("mcp__mahoraga_screen__");
          expect(messages[0]?.content).not.toContain("Freefall");
        }
        expect(driversStarted(mac.helper)).toHaveLength(1);
      } finally {
        await harness.close();
      }
    });

    await test.step("the next start says nothing any more", async () => {
      await mac.freefall.start();
      const before = mac.freefall.probes.length;
      const harness = await mac.start();
      try {
        const page = await harness.firstWindow();
        await selectSession(page, "Screen thread");
        // By now an app that had something to say has asked and said it.
        expect(await page.evaluate(() => window.piApp!.getScreenSetup())).toMatchObject({
          status: "stopped",
          needsChoice: false,
        });
        await expect(noticeOf(page)).toHaveCount(0);
        expect(mac.freefall.probes).toHaveLength(before);
      } finally {
        await harness.close();
      }
    });

    // Not opened, not asked, its tools not started, and its settings as the person left them.
    expect(existsSync(mac.freefall.opened)).toBe(false);
    expect(await mac.freefall.toolPorts()).toEqual(ports);
    expect(await mac.freefall.settings()).toEqual(chosen);

    await test.step("with the variable Freefall is back, in the mode they had chosen", async () => {
      const harness = await mac.start({ driver: "freefall" });
      try {
        const page = await harness.firstWindow();
        await expect
          .poll(() => page.evaluate(async () => (await window.piApp!.getScreenSetup())?.mode), {
            timeout: 20_000,
          })
          .toBe("background");
        await expect(noticeOf(page)).toHaveCount(0);
      } finally {
        await harness.close();
      }
    });
    const logs = join(userDataDir, "logs");
    const all = await Promise.all(
      (await readdir(logs)).map((name) => readFile(join(logs, name), "utf8")),
    );
    const log = all.join("");
    expect(log).toContain(" screen-driver.chosen driver=built-in because=default");
    expect(log).toContain(" screen-driver.chosen driver=freefall because=asked-for");
  } finally {
    await server.close();
    await mac.end();
  }
});

test("below Drive the news leaves out what is only true there, and × puts it away", async () => {
  test.setTimeout(90_000);
  const { server, userDataDir, workspace } = await scriptedApp("by-default-look", () => ({
    text: "Done.",
  }));
  const mac = await aMac(userDataDir, workspace);
  await createFreefallChoices(mac.home).save("drive");
  try {
    const before = await mac.start({ driver: "freefall", level: "look" });
    try {
      await createNamedThread(await before.firstWindow(), "An older thread");
    } finally {
      await before.close();
    }
    const harness = await mac.start({ level: "look" });
    try {
      const page = await harness.firstWindow();
      const notice = noticeOf(page);
      await expect(notice.locator("p")).toHaveText([NEWS.en[0]]);
      await notice.getByRole("button", { name: "Dismiss" }).click();
      await expect(notice).toHaveCount(0);
      // Its row is gone too, so the thread has its height back.
      await expect(page.getByTestId("composer")).toBeInViewport({ ratio: 1 });
      await expect(page.getByTestId("setup")).toHaveCount(0);
    } finally {
      await harness.close();
    }
  } finally {
    await server.close();
    await mac.end();
  }
});

for (const hasFreefall of [false, true]) {
  test(`somebody new ${hasFreefall ? "who happens to have Freefall " : ""}is asked for Mahoraga's two permissions, and never reads of Freefall`, async () => {
    test.setTimeout(120_000);
    const userDataDir = await makeUserDataDir();
    await seedAgentDir(join(userDataDir, "agent"), {
      withOpenAiAuth: false,
      withDefaultModel: false,
    });
    const mac = await aMac(userDataDir, await makeWorkspace("by-default-new"));
    if (hasFreefall) await createFreefallChoices(mac.home).save("drive");
    else await rm(mac.freefall.appPath, { recursive: true });
    const readsNothingOfIt = (page: Page) =>
      expect(page.locator("body")).not.toContainText(/freefall/i);
    try {
      const harness = await mac.start();
      try {
        const page = await harness.firstWindow();
        const setup = page.getByTestId("setup");
        await expect(setup.getByTestId("setup-built-in-screenRecording")).toBeVisible();
        await expect(setup.getByTestId("setup-built-in-appControl")).toBeVisible();
        await macSays(harness, NEITHER);
        await expect(setup.getByRole("button", { name: "Allow Screen Recording" })).toBeVisible();
        await readsNothingOfIt(page);
        await expect(setup).toContainText(NO_STEP_ASKS);
        if (!hasFreefall) {
          for (const place of ["screenRecording", "level"] as const) {
            await setup
              .getByTestId(place === "level" ? "setup-level-start" : `setup-built-in-${place}`)
              .scrollIntoViewIfNeeded();
            await capture(page, `setup-${place}`);
          }
          await setWidth(harness, "smallest");
          await capture(page, "setup-narrow");
          await setWidth(harness, 1280);
        }
        await setLanguage(page, "zh-CN");
        await readsNothingOfIt(page);
        await expect(setup.getByRole("heading")).toHaveText([
          "设置 Mahoraga",
          /选择工作文件夹$/,
          /连接模型$/,
          /让它使用你的屏幕$/,
          /权限级别$/,
        ]);
        if (!hasFreefall) await capture(page, "setup-chinese");
        await setLanguage(page, "en");
        await setup.getByRole("button", { name: "Skip for now" }).click();

        await expect(setup).toHaveCount(0);
        await readsNothingOfIt(page);
        await page.getByRole("button", { name: "Settings", exact: true }).click();
        const settings = page.getByTestId("settings-surface");
        for (const section of ["Providers", "Models", "MCP servers", "General"]) {
          await settings.getByRole("button", { name: section, exact: true }).click();
          await readsNothingOfIt(page);
        }
        await expect(settings).toContainText(NO_STEP_ASKS);
        if (!hasFreefall) await capture(page, "settings-level");
        await settings.getByRole("radio", { name: "Look" }).click();
        await settings.getByRole("radio", { name: "Drive" }).click();
        const step = settings.getByRole("dialog");
        await expect(step).toContainText(NO_STEP_ASKS);
        await readsNothingOfIt(page);
        if (!hasFreefall) {
          await step.scrollIntoViewIfNeeded();
          await capture(page, "drive-step");
        }
      } finally {
        await harness.close();
      }
      const again = await mac.start();
      try {
        const page = await again.firstWindow();
        // It opens where the person left it, in Settings.
        await expect(page.getByTestId("settings-surface")).toBeVisible();
        await readsNothingOfIt(page);
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("workspace-list")).toBeVisible();
        await page.evaluate(() => window.piApp!.getScreenSetup());
        await readsNothingOfIt(page);
      } finally {
        await again.close();
      }
      expect(mac.freefall.probes).toEqual([]);
      expect(existsSync(mac.freefall.opened)).toBe(false);
      // The permissions come from the stand-in, and no thread used the screen.
      expect(driversStarted(mac.helper)).toEqual([]);
    } finally {
      await mac.end();
    }
  });
}

for (const [who, start] of [
  ["on a macOS that is too old for the driver", { macOS: "15.3" }],
  ["with the variable that asks for Freefall", { driver: "freefall" }],
] as const) {
  test(`${who} everything is as before`, async () => {
    const userDataDir = await makeUserDataDir();
    await seedAgentDir(join(userDataDir, "agent"), {
      withOpenAiAuth: false,
      withDefaultModel: false,
    });
    const mac = await aMac(userDataDir, await makeWorkspace("by-default-before"));
    await createFreefallChoices(mac.home).save("drive");
    mac.freefall.setMode("drive");
    try {
      const harness = await mac.start(start);
      try {
        const page = await harness.firstWindow();
        const setup = page.getByTestId("setup");
        await expect(setup.getByText("Ready. Your chats can use the screen.")).toBeVisible({
          timeout: 20_000,
        });
        await expect(setup.getByTestId("setup-drive")).toContainText("Freefall’s mode");
        await expect(setup.getByTestId("setup-built-in-appControl")).toHaveCount(0);
        // Freefall has questions of its own, so this would not be true here.
        await expect(setup).not.toContainText(NO_STEP_ASKS);
        await expect(noticeOf(page)).toHaveCount(0);
        expect(mac.freefall.probes.length).toBeGreaterThan(0);
      } finally {
        await harness.close();
      }
    } finally {
      await mac.end();
    }
  });
}
