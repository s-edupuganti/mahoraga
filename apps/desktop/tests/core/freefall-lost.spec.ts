import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/screen-lost");
const CLOSED = "Freefall is closed, so the agent cannot use your screen.";
const NOT_CONNECTED = "Freefall is not connected, so the agent cannot use your screen.";
const NEEDS_PERMISSION =
  "Freefall is waiting for a permission from macOS, so the agent cannot use your screen.";
const UNPROVEN = "Freefall is connected, but has not shown yet that it may use your screen";

test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");

/** The app with a model that only answers, and with the stand-in for Freefall when there is one. */
async function openApp(name: string, home: string, freefallApp?: string) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const server = await startScriptedOpenAiServer(({ toolNames, messages }) =>
    toolNames.includes("bash")
      ? { text: `Answered: ${messages.at(-1)?.content}` }
      : { text: "Thread title" },
  );
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: ["scripted-test/scripted"],
  });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "scripted-test",
      defaultModel: "scripted",
      enabledModels: ["scripted-test/scripted"],
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "scripted-test": {
          baseUrl: server.baseUrl,
          api: "openai-completions",
          apiKey: "unused",
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [await makeWorkspace(name)],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: home,
      MAHORAGA_SETUP: "1",
      ...(freefallApp ? { MAHORAGA_FREEFALL_APP: freefallApp } : {}),
    },
  });
  const window = await harness.firstWindow();
  return {
    window,
    composer: window.getByTestId("composer"),
    notice: window.getByTestId("lost-screen"),
    saysNothing: () => expect(window.getByTestId("lost-screen").getByRole("button")).toHaveCount(0),
    send: async (words: string) => {
      const composer = window.getByTestId("composer");
      await composer.fill(words);
      await composer.press("Enter");
      await expect(window.getByTestId("transcript")).toContainText(`Answered: ${words}`);
    },
    screenIs: (status: string) =>
      expect
        .poll(() => window.evaluate(() => globalThis.window.piApp?.getScreenSetup()), {
          timeout: 60_000,
        })
        .toMatchObject({ status }),
    close: async () => {
      await harness.close();
      await server.close();
    },
  };
}

async function photograph(window: Page, name: string) {
  for (const theme of ["dark", "light"] as const) {
    await window.evaluate((mode) => globalThis.window.piApp?.setThemeMode(mode), theme);
    await expect
      .poll(() => window.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
      .toBe(theme);
    await window.evaluate(() =>
      Promise.allSettled(document.getAnimations().map(({ finished }) => finished)),
    );
    await window.screenshot({ path: join(ARTIFACTS, `${name}-${theme}.png`) });
  }
}

test("a chat says when Freefall is gone, and one button brings it back", async () => {
  test.setTimeout(300_000);
  const home = await mkdtemp(join(tmpdir(), "fl-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  const { window, composer, notice, saysNothing, send, screenIs, close } = await openApp(
    "freefall-lost",
    home,
    freefall.appPath,
  );
  const open = notice.getByRole("button", { name: "Open Freefall" });
  const restart = notice.getByRole("button", { name: "Restart Freefall" });
  const dismiss = notice.getByRole("button", { name: "Dismiss" });
  let running: ReturnType<typeof freefall.keepRunning> | undefined;

  try {
    await createNamedThread(window, "First thread");
    await createNamedThread(window, "Second thread");
    await screenIs("ready");
    await send("With the screen");
    await saysNothing();

    await test.step("closing Freefall says nothing until the next message", async () => {
      await freefall.quit();
      await screenIs("stopped");
      await composer.fill("Only a draft");
      await saysNothing();
      await send("Without the screen");
      await expect(notice.getByRole("status")).toHaveText(CLOSED);
      await expect(open).toBeVisible();
      expect(existsSync(freefall.opened)).toBe(false);
      await photograph(window, "closed");
    });

    await test.step("dismissed, it stays away in that chat, and another chat says it once", async () => {
      await composer.focus();
      await window.keyboard.press("Shift+Tab");
      await expect(dismiss).toBeFocused();
      await window.keyboard.press("Enter");
      await saysNothing();
      await expect(composer).toBeFocused();
      await send("Still without it");
      await saysNothing();
      await selectSession(window, "First thread");
      await saysNothing();
      await send("Here too");
      await expect(notice).toContainText(CLOSED);
      await selectSession(window, "Second thread");
      await saysNothing();
      await selectSession(window, "First thread");
      await expect(notice).toContainText(CLOSED);
    });

    await test.step("at Talk the agent has no screen to lose", async () => {
      await window.evaluate(() => globalThis.window.piApp?.setPermissionLevel("talk"));
      await saysNothing();
      await window.evaluate(() => globalThis.window.piApp?.setPermissionLevel("drive"));
      await expect(notice).toContainText(CLOSED);
    });

    await test.step("the button opens it, and the notice leaves when the screen is back", async () => {
      await open.click();
      await expect(notice.getByRole("status")).toHaveText("Starting Freefall…");
      await expect(composer).toBeFocused();
      await expect.poll(() => existsSync(freefall.opened), { timeout: 20_000 }).toBe(true);
      await freefall.start();
      await screenIs("ready");
      await saysNothing();
    });

    await test.step("one that is open but not connected says so without a message", async () => {
      await selectSession(window, "Second thread");
      running = freefall.keepRunning();
      await freefall.quit();
      await screenIs("starting");
      await composer.pressSequentially("Half a ");
      await saysNothing();
      const before = await composer.boundingBox();
      await expect(notice.getByRole("status")).toHaveText(NOT_CONNECTED, { timeout: 60_000 });
      await composer.pressSequentially("thought");
      expect(await composer.boundingBox()).toEqual(before);
      await expect(composer).toBeFocused();
      await expect(composer).toHaveValue("Half a thought");
      await photograph(window, "not-connected");
    });

    await test.step("a restart that does not help leads to setup", async () => {
      await window.keyboard.press("Shift+Tab");
      await window.keyboard.press("Shift+Tab");
      await expect(restart).toBeFocused();
      await window.keyboard.press("Enter");
      await expect(notice.getByRole("status")).toHaveText("Starting Freefall…");
      running?.end();
      await expect(notice).toContainText("could not be reopened from here", { timeout: 70_000 });
      await expect(restart).toHaveCount(0);
      await expect(composer).toHaveValue("Half a thought");
      await photograph(window, "restart-failed");
      await notice.getByRole("button", { name: "Open setup" }).click();
      await expect(window.getByTestId("setup")).toBeVisible();
    });

    await test.step("it leaves by itself when Freefall connects after all", async () => {
      await expect(notice).toContainText(NOT_CONNECTED);
      await freefall.start();
      await screenIs("ready");
      await saysNothing();
    });
  } finally {
    running?.end();
    await close();
    await freefall.quit();
  }
});

test("a missing permission shows with the next message, and leads to setup", async () => {
  test.setTimeout(120_000);
  const home = await mkdtemp(join(tmpdir(), "fl-"));
  const freefall = await makeFreefall(home);
  const { window, notice, saysNothing, send, screenIs, close } = await openApp(
    "freefall-lost-permission",
    home,
    freefall.appPath,
  );
  try {
    await createNamedThread(window, "Permission thread");
    await screenIs("needs-permission");
    await saysNothing();
    await send("Look at my screen");
    await expect(notice.getByRole("status")).toHaveText(NEEDS_PERMISSION);
    await photograph(window, "needs-permission");
    await notice.getByRole("button", { name: "Open setup" }).click();
    await expect(window.getByTestId("setup")).toBeVisible();
    expect(existsSync(freefall.opened)).toBe(false);
    await freefall.allow();
    await screenIs("ready");
    await saysNothing();
  } finally {
    await close();
    await freefall.quit();
  }
});

test("a chat and setup say the same when Freefall's permissions are not known", async () => {
  test.setTimeout(120_000);
  const home = await mkdtemp(join(tmpdir(), "fl-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  freefall.refuseLooks(true);
  // Written by a Freefall that Mahoraga does not know yet, so it tells nothing.
  await writeFile(
    join(home, "Library", "Application Support", "Freefall", "readiness.json"),
    JSON.stringify({ version: 2 }),
  );
  const { window, notice, saysNothing, send, screenIs, close } = await openApp(
    "freefall-lost-unproven",
    home,
    freefall.appPath,
  );
  try {
    await createNamedThread(window, "Unproven thread");
    await screenIs("needs-permission");
    await saysNothing();
    await send("Look at my screen");
    await expect(notice.getByRole("status")).toHaveText(`${UNPROVEN}, so the agent cannot use it.`);
    await photograph(window, "unproven");
    await notice.getByRole("button", { name: "Open setup" }).click();
    await expect(window.getByTestId("setup").getByText(UNPROVEN)).toBeVisible();
    freefall.refuseLooks(false);
    await screenIs("ready");
    await saysNothing();
    expect(existsSync(freefall.opened)).toBe(false);
  } finally {
    await close();
    await freefall.quit();
  }
});

test("without Freefall installed a chat says nothing about it", async () => {
  test.setTimeout(120_000);
  const home = await mkdtemp(join(tmpdir(), "fl-"));
  const { window, notice, saysNothing, send, screenIs, close } = await openApp(
    "freefall-lost-none",
    home,
  );
  try {
    await createNamedThread(window, "No screen thread");
    await screenIs("not-installed");
    await send("Hello");
    await saysNothing();
  } finally {
    await close();
  }
});
