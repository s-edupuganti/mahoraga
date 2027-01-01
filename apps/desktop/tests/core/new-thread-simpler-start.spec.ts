import { mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { BuiltInPermissions } from "../../contracts/built-in-permissions";
import { desktopIpc } from "../../contracts/ipc";
import type { PermissionLevel } from "../../contracts/mahoraga";
import type { ScreenSetup } from "../../contracts/setup";
import type { StandInPermissions } from "../../electron/application/built-in-screen-driver";
import { LOCALE_STORAGE_KEY } from "../../src/i18n/preference";
import {
  commitAllInGitRepo,
  createNamedThread,
  getDesktopState,
  initGitRepo,
  launchDesktop,
  makeGitWorkspace,
  makeUserDataDir,
  makeWorkspace,
  openNewThread,
  pasteTinyPng,
  seedAgentDir,
  selectSession,
  type DesktopHarness,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const ASK = "Help me plan my week";
const FILES = "Tell me what is in this folder";
const COMMAND = "Check how much disk space is free";
const SCREEN = "Work out 18% of 240 in Calculator";

const partsOf = (window: Page) => {
  const list = window.getByRole("list", { name: "Things to try" });
  return {
    problem: window.getByTestId("composer-error-banner"),
    box: window.getByTestId("new-thread-composer"),
    folder: window.locator(".new-thread__workspace"),
    local: window.getByRole("button", { name: "Local", exact: true }),
    worktree: window.getByRole("button", { name: "Worktree", exact: true }),
    chosen: window.locator(".new-thread__environment--active"),
    hint: window.locator(".new-thread__hint"),
    start: window.getByRole("button", { name: "Start thread" }),
    examples: list.getByRole("button"),
    example: (text: string) => list.getByRole("button", { name: text, exact: true }),
  };
};

const closing: (() => Promise<void>)[] = [];
test.afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

/** Opens the app on these folders. Its model is a stand-in on this computer. */
async function mac(folders: readonly string[], env: Record<string, string | undefined> = {}) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const server = await startScriptedOpenAiServer(({ toolNames }) => ({
    text: toolNames.includes("bash") ? "Answered." : "Title",
  }));
  closing.push(server.close);
  const model = "scripted-test/scripted";
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: [model],
  });
  const settings = {
    defaultProvider: "scripted-test",
    defaultModel: "scripted",
    enabledModels: [model],
  };
  await writeFile(join(agentDir, "settings.json"), JSON.stringify(settings));
  const provider = {
    baseUrl: server.baseUrl,
    api: "openai-completions",
    apiKey: "unused",
    models: [{ id: "scripted", input: ["text", "image"] }],
  };
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({ providers: { "scripted-test": provider } }),
  );
  return () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: folders,
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: { MAHORAGA_LEVEL: undefined, ...env },
    });
}

const setLevel = (window: Page, level: PermissionLevel) =>
  window.evaluate((next) => globalThis.window.piApp!.setPermissionLevel(next), level);

/** What the page showed beside the model each time that it changed, from its very first picture on. */
async function watchFromTheStart(window: Page): Promise<() => Promise<readonly string[]>> {
  await window.addInitScript(() => {
    const seen: string[] = [];
    (globalThis as unknown as { seen: string[] }).seen = seen;
    new MutationObserver(() => {
      const hint = document.querySelector(".new-thread__hint");
      if (!hint) return;
      const now = hint.querySelector(".new-thread__environment-group") ? "choice" : "none";
      if (seen.at(-1) !== now) seen.push(now);
    }).observe(document, { childList: true, subtree: true });
  });
  return () => window.evaluate(() => (globalThis as unknown as { seen: string[] }).seen);
}

test("a folder without Git offers no worktree, and gets the choice once it has Git", async () => {
  test.setTimeout(90_000);
  const folder = await makeWorkspace("papers");
  const open = await mac([folder]);
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    const { box, local, worktree, hint, start } = partsOf(window);
    await createNamedThread(window, "Earlier");
    await openNewThread(window);
    await expect(window.getByTestId("level-button")).toBeVisible();
    await expect(local).toHaveCount(0);
    await expect(worktree).toHaveCount(0);
    // Nothing takes their place, not even the point that was between them and the model.
    await expect(hint.locator(":scope > *").first()).toHaveClass(/model-selector/);

    await initGitRepo(folder);
    await commitAllInGitRepo(folder, "init");
    await selectSession(window, "Earlier");
    await openNewThread(window);
    await expect(local).toBeVisible();
    await expect(worktree).toBeVisible();

    await rename(join(folder, ".git"), join(folder, "no-git"));
    await selectSession(window, "Earlier");
    await openNewThread(window);
    await expect(worktree).toHaveCount(0);

    await box.fill("Start here");
    await start.click();
    await expect(window.getByTestId("composer")).toBeVisible({ timeout: 15_000 });
    const { workspaces, selectedWorkspaceId } = await getDesktopState(window);
    expect(workspaces.map(({ id }) => id)).toEqual([selectedWorkspaceId]);
  } finally {
    await harness.close();
  }
});

test("the choice is there or not from the first picture of the page on", async () => {
  test.setTimeout(90_000);
  for (const [folder, expected] of [
    [await makeWorkspace("papers"), "none"],
    [await makeGitWorkspace("site"), "choice"],
  ] as const) {
    const open = await mac([folder]);
    let harness = await open();
    try {
      await openNewThread(await harness.firstWindow());
      await harness.close();
      // The app starts on this page now, so nothing opens it and looks at the folder then.
      harness = await open();
      const window = await harness.firstWindow();
      await expect(partsOf(window).box).toBeVisible();
      const seen = await watchFromTheStart(window);
      await window.reload();
      await expect(partsOf(window).box).toBeVisible();
      await expect(window.getByTestId("level-button")).toBeVisible();
      expect(await seen()).toEqual([expected]);
    } finally {
      await harness.close();
    }
  }
});

test("the chosen place stays with a folder that has Git, and a start elsewhere is a plain one", async () => {
  test.setTimeout(90_000);
  const [site, papers] = [await makeGitWorkspace("site"), await makeWorkspace("papers")];
  const open = await mac([site, papers]);
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    const { box, folder, worktree, chosen, start } = partsOf(window);
    await openNewThread(window);
    await folder.selectOption({ label: "site" });
    await expect(chosen).toHaveText("Local");
    await worktree.click();
    await box.fill("Where does this go?");
    await folder.selectOption({ label: "papers" });
    await expect(worktree).toHaveCount(0);
    await folder.selectOption({ label: "site" });
    await expect(chosen).toHaveText("Worktree");

    await folder.selectOption({ label: "papers" });
    await start.click();
    await expect(window.getByTestId("composer")).toBeVisible({ timeout: 15_000 });
    const inPapers = await getDesktopState(window);
    expect(basename(inPapers.selectedWorkspaceId)).toBe("papers");
    expect(inPapers.workspaces).toHaveLength(2);

    await openNewThread(window);
    await folder.selectOption({ label: "site" });
    await worktree.click();
    await box.fill("In its own worktree");
    await start.click();
    await expect
      .poll(async () => {
        const { workspaces, selectedWorkspaceId } = await getDesktopState(window);
        return workspaces.find(({ id }) => id === selectedWorkspaceId)?.kind;
      })
      .toBe("worktree");
  } finally {
    await harness.close();
  }
});

test("a chosen Worktree asks for a new choice when its folder has lost its Git", async () => {
  test.setTimeout(120_000);
  const [site, papers] = [await makeGitWorkspace("site"), await makeWorkspace("papers")];
  const loseGit = () => rename(join(site, ".git"), join(site, "no-git"));
  const getGitBack = () => rename(join(site, "no-git"), join(site, ".git"));
  const text = "Change every file";
  const open = await mac([site, papers]);
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    let parts = partsOf(window);
    const expectQuestion = async () => {
      await expect(parts.box).toHaveValue(text);
      await expect(parts.folder.locator("option:checked")).toHaveText("site");
      await expect(parts.chosen).toHaveText("Worktree");
      await expect(parts.problem).toHaveText(
        /^No worktree can be made in this folder now.*back\.$/,
      );
      await expect(parts.start).toBeDisabled();
      // Enter starts a thread too.
      await parts.box.press("Enter");
      await expect(parts.box).toHaveValue(text);
      const { workspaces } = await getDesktopState(window);
      expect(workspaces.flatMap(({ sessions }) => sessions.map(({ title }) => title))).toEqual([
        "Earlier",
      ]);
    };
    const expectNoQuestion = async () => {
      // Nor is anything left of a start that was tried and failed.
      await expect(parts.problem).toHaveCount(0);
      await expect(parts.box).toHaveValue(text);
      await expect(parts.start).toBeEnabled();
    };
    const openAgain = () =>
      window.locator(".sidebar").getByRole("button", { name: "New thread", exact: true }).click();

    await createNamedThread(window, "Earlier");
    await openNewThread(window);
    await parts.folder.selectOption({ label: "site" });
    await parts.worktree.click();
    await parts.box.fill(text);

    await test.step("when the page opens again", async () => {
      await selectSession(window, "Earlier");
      await loseGit();
      await openNewThread(window);
      await expectQuestion();
    });

    await test.step("when the message comes back after a restart", async () => {
      await harness.close();
      harness = await open();
      window = await harness.firstWindow();
      parts = partsOf(window);
      await expectQuestion();
    });

    await test.step("Git that is back ends it, and the choice still stands", async () => {
      await getGitBack();
      await openAgain();
      await expectNoQuestion();
      await expect(parts.chosen).toHaveText("Worktree");
    });

    await test.step("while the page stays open and the app reads its folders again", async () => {
      const readFolders = () =>
        window.evaluate(async () => void (await globalThis.window.piApp!.syncCurrentWorkspace()));
      await loseGit();
      await readFolders();
      await expectQuestion();
      await getGitBack();
      await readFolders();
      await expectNoQuestion();
      await expect(parts.chosen).toHaveText("Worktree");
    });

    await test.step("another folder without Git is a plain start, and this one asks again", async () => {
      await parts.folder.selectOption({ label: "papers" });
      await expectNoQuestion();
      await expect(parts.worktree).toHaveCount(0);
      await loseGit();
      await openAgain();
      await expectNoQuestion();
      await parts.folder.selectOption({ label: "site" });
      await expectQuestion();
    });

    await test.step("Local is the person's own answer", async () => {
      await parts.local.click();
      await expectNoQuestion();
      await expect(parts.worktree).toHaveCount(0);
      await parts.start.click();
      await expect(window.getByTestId("composer")).toBeVisible({ timeout: 15_000 });
      const { workspaces, selectedWorkspaceId } = await getDesktopState(window);
      expect(basename(selectedWorkspaceId)).toBe("site");
      expect(workspaces).toHaveLength(2);
    });
  } finally {
    await harness.close();
  }
});

test("a message taken to another folder without Git starts there plainly, also after a restart", async () => {
  test.setTimeout(90_000);
  const [site, papers] = [await makeGitWorkspace("site"), await makeWorkspace("papers")];
  const open = await mac([site, papers]);
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    let parts = partsOf(window);
    await openNewThread(window);
    await parts.folder.selectOption({ label: "site" });
    await parts.worktree.click();
    await parts.box.fill("Sort these");
    await parts.folder.selectOption({ label: "papers" });
    await harness.close();

    harness = await open();
    window = await harness.firstWindow();
    parts = partsOf(window);
    await expect(parts.box).toHaveValue("Sort these");
    await expect(parts.folder.locator("option:checked")).toHaveText("papers");
    await expect(parts.worktree).toHaveCount(0);
    await expect(parts.problem).toHaveCount(0);
    await parts.start.click();
    await expect(window.getByTestId("composer")).toBeVisible({ timeout: 15_000 });
    const { workspaces, selectedWorkspaceId } = await getDesktopState(window);
    expect(basename(selectedWorkspaceId)).toBe("papers");
    expect(workspaces).toHaveLength(2);
  } finally {
    await harness.close();
  }
});

test("before the first thread a few examples put a sentence into the box, and later they are gone", async () => {
  test.setTimeout(120_000);
  const open = await mac([await makeWorkspace("papers")]);
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    const { box, examples, example, start } = partsOf(window);
    await openNewThread(window);
    await expect(examples).toHaveText([ASK, FILES, COMMAND]);
    await expect(box).toBeFocused();

    await test.step("a press fills the box, sends nothing, and moves nothing", async () => {
      const before = await box.boundingBox();
      await example(FILES).click();
      await expect(box).toHaveValue(FILES);
      await expect(box).toBeFocused();
      await expect(examples).toHaveCount(0);
      expect(await box.boundingBox()).toEqual(before);
      await expect(start).toBeEnabled();
      const { workspaces } = await getDesktopState(window);
      expect(workspaces.flatMap(({ sessions }) => sessions)).toEqual([]);
      // The caret is behind the sentence, so the person can go on.
      await window.keyboard.type(", please");
      await expect(box).toHaveValue(`${FILES}, please`);
    });

    await test.step("they leave with the first letter and with a picture", async () => {
      await box.fill("");
      await expect(examples).toHaveCount(3);
      await window.keyboard.type("x");
      await expect(examples).toHaveCount(0);
      await box.fill("");
      await pasteTinyPng(window, "shot.png", "new-thread-composer");
      await expect(window.locator(".composer-attachment")).toBeVisible();
      await expect(examples).toHaveCount(0);
      await window.getByRole("button", { name: "Remove shot.png" }).click();
      await expect(examples).toHaveCount(3);
    });

    await test.step("the keyboard reaches each and presses it", async () => {
      await example(ASK).focus();
      await window.keyboard.press("Tab");
      await expect(example(FILES)).toBeFocused();
      await window.keyboard.press("Tab");
      await expect(example(COMMAND)).toBeFocused();
      await window.keyboard.press("Enter");
      await expect(box).toHaveValue(COMMAND);
      await expect(box).toBeFocused();
    });

    await test.step("an example is kept like anything typed", async () => {
      await harness.close();
      harness = await open();
      window = await harness.firstWindow();
      await expect(partsOf(window).box).toHaveValue(COMMAND);
    });

    await test.step("after the first thread they do not come back, not after a restart either", async () => {
      await partsOf(window).start.click();
      await expect(window.getByTestId("composer")).toBeVisible({ timeout: 15_000 });
      await openNewThread(window);
      await expect(partsOf(window).box).toHaveValue("");
      await expect(partsOf(window).examples).toHaveCount(0);
      await expect(window.getByTestId("new-thread-examples")).toHaveCount(0);
      await harness.close();
      harness = await open();
      window = await harness.firstWindow();
      await openNewThread(window);
      await expect(partsOf(window).box).toBeVisible();
      await expect(window.getByTestId("new-thread-examples")).toHaveCount(0);
    });
  } finally {
    await harness.close();
  }
});

test("a first thread in a worktree or in the archive counts too", async () => {
  test.setTimeout(90_000);
  const open = await mac([await makeGitWorkspace("site")]);
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    const { box, worktree, start, examples } = partsOf(window);
    await openNewThread(window);
    await expect(examples).toHaveCount(3);
    await worktree.click();
    await box.fill("In a worktree");
    await start.click();
    await expect(window.getByTestId("composer")).toBeVisible({ timeout: 30_000 });
    await openNewThread(window);
    await expect(box).toBeVisible();
    await expect(window.getByTestId("new-thread-examples")).toHaveCount(0);

    await window.evaluate(async () => {
      const app = globalThis.window.piApp!;
      const { workspaces } = await app.getState();
      for (const { id: workspaceId, sessions } of workspaces)
        for (const { id: sessionId } of sessions)
          await app.archiveSession({ workspaceId, sessionId });
    });
    await expect
      .poll(async () =>
        (await getDesktopState(window)).workspaces
          .flatMap(({ sessions }) => sessions)
          .map(({ archivedAt }) => Boolean(archivedAt)),
      )
      .toEqual([true]);
    await openNewThread(window);
    await expect(box).toBeVisible();
    await expect(window.getByTestId("new-thread-examples")).toHaveCount(0);
  } finally {
    await harness.close();
  }
});

test("with Freefall the screen is an example only while it acts there and the level lets it", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(120_000);
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  const open = await mac([await makeWorkspace("papers")], {
    HOME: home,
    MAHORAGA_FREEFALL_APP: freefall.appPath,
    MAHORAGA_SETUP: "1",
  });
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    const { examples } = partsOf(window);
    await openNewThread(window);
    await expect(examples).toHaveText([ASK, FILES, COMMAND, SCREEN], { timeout: 20_000 });
    await setLevel(window, "act");
    await expect(examples).toHaveCount(4);
    for (const level of ["write", "look"] as const) {
      await setLevel(window, level);
      await expect(examples).toHaveText([ASK, FILES, COMMAND]);
    }
    await setLevel(window, "talk");
    await expect(examples).toHaveText([ASK]);
    await setLevel(window, "drive");
    await expect(examples).toHaveCount(4);

    // In practice mode it only shows what it would do.
    await harness.close();
    freefall.setMode("dry-run");
    harness = await open();
    window = await harness.firstWindow();
    await openNewThread(window);
    await expect
      .poll(
        async () => (await window.evaluate(() => globalThis.window.piApp!.getScreenSetup()))?.mode,
      )
      .toBe("dry-run");
    const told = await noteScreenAnswers(harness);
    await comeBack(harness);
    await expect.poll(() => told.jsonValue()).toContain("dry-run");
    // An answer to the page that comes after that one, and a picture of the page after both.
    await window.evaluate(async () => {
      await globalThis.window.piApp!.getScreenSetup();
      await new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)));
    });
    await expect(partsOf(window).examples).toHaveText([ASK, FILES, COMMAND]);
  } finally {
    await harness.close();
    await freefall.quit();
  }
});

/** What Electron says when the person comes back to the window from another app. */
const comeBack = (harness: DesktopHarness) =>
  harness.electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.emit("focus");
  });

/** The modes that main tells the page from now on. */
const noteScreenAnswers = (harness: DesktopHarness) =>
  harness.electronApp.evaluateHandle(({ ipcMain }, channel) => {
    type Handler = (...args: unknown[]) => ScreenSetup | null;
    const handlers = (ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, Handler> })
      ._invokeHandlers;
    const answer = handlers.get(channel)!;
    const modes: (string | undefined)[] = [];
    handlers.set(channel, (...args) => {
      const screen = answer(...args);
      modes.push(screen?.mode);
      return screen;
    });
    return modes;
  }, desktopIpc.getScreenSetup);

test("with the driver inside Mahoraga the screen is an example once macOS allows both", async () => {
  test.setTimeout(90_000);
  const open = await mac([await makeWorkspace("papers")], {
    MAHORAGA_SCREEN_DRIVER: "builtin",
    MAHORAGA_SCREEN_HELPER_PATH: process.execPath,
  });
  const harness = await open();
  const answer = (next: BuiltInPermissions) =>
    harness.electronApp.evaluate((_electron, said) => {
      (
        globalThis as unknown as {
          __PI_APP_TEST_HOOKS: { builtInPermissions: StandInPermissions };
        }
      ).__PI_APP_TEST_HOOKS.builtInPermissions.answer = said;
    }, next);
  try {
    const window = await harness.firstWindow();
    const { examples, box } = partsOf(window);
    await openNewThread(window);
    await expect(examples).toHaveText([ASK, FILES, COMMAND]);
    const before = await box.boundingBox();
    await answer({ appControl: "all_apps", screenRecording: "on" });
    await comeBack(harness);
    await expect(examples).toHaveText([ASK, FILES, COMMAND, SCREEN]);
    // The place for it was kept, so nothing moved when it came.
    expect(await box.boundingBox()).toEqual(before);
    await answer({ appControl: "none", screenRecording: "on" });
    await comeBack(harness);
    await expect(examples).toHaveText([ASK, FILES, COMMAND]);
  } finally {
    await harness.close();
  }
});

const ALLOWED: BuiltInPermissions = { appControl: "all_apps", screenRecording: "on" };
const FORBIDDEN: BuiltInPermissions = { appControl: "none", screenRecording: "on" };

/** From now on what macOS allows is known only when the test says it, one question at a time. */
async function holdPermissions({ electronApp }: DesktopHarness) {
  const held = await electronApp.evaluateHandle(({ ipcMain }, channel) => {
    const questions: ((answer: BuiltInPermissions) => void)[] = [];
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, () => new Promise((resolve) => questions.push(resolve)));
    return questions;
  }, desktopIpc.readBuiltInPermissions);
  return {
    asked: () => held.evaluate((questions) => questions.length),
    answer: (at: number, said: BuiltInPermissions) =>
      held.evaluate((questions, [at, said]) => questions[at]!(said), [at, said] as const),
  };
}

/** Until the page has shown whatever it had been told before. */
const drawn = (window: Page) =>
  window.evaluate(async () => {
    await globalThis.window.piApp!.getState();
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });

test("the screen is no example again before it is known that it still works", async () => {
  test.setTimeout(90_000);
  const open = await mac([await makeWorkspace("papers")], {
    MAHORAGA_SCREEN_DRIVER: "builtin",
    MAHORAGA_SCREEN_HELPER_PATH: process.execPath,
  });
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    const { examples, box } = partsOf(window);
    const { asked, answer } = await holdPermissions(harness);
    await openNewThread(window);
    await expect.poll(asked).toBe(1);
    await answer(0, ALLOWED);
    await expect(examples).toHaveText([ASK, FILES, COMMAND, SCREEN]);

    await test.step("not when the box is empty again", async () => {
      await box.fill("x");
      await expect(examples).toHaveCount(0);
      await box.fill("");
      await expect.poll(asked).toBe(2);
      await drawn(window);
      await expect(examples).toHaveText([ASK, FILES, COMMAND]);
      await answer(1, FORBIDDEN);
      await drawn(window);
      await expect(examples).toHaveText([ASK, FILES, COMMAND]);
    });

    await test.step("not by an answer from before something changed", async () => {
      await comeBack(harness);
      await expect.poll(asked).toBe(3);
      await comeBack(harness);
      await drawn(window);
      await answer(2, ALLOWED);
      await expect.poll(asked).toBe(4);
      await drawn(window);
      await expect(examples).toHaveText([ASK, FILES, COMMAND]);
      await answer(3, ALLOWED);
      await expect(examples).toHaveText([ASK, FILES, COMMAND, SCREEN]);
    });

    await test.step("and an old answer that says no counts at once", async () => {
      await comeBack(harness);
      await expect.poll(asked).toBe(5);
      // It does not blink each time that the person comes back.
      await drawn(window);
      await expect(examples).toHaveCount(4);
      await comeBack(harness);
      await drawn(window);
      await answer(4, FORBIDDEN);
      await expect.poll(asked).toBe(6);
      await expect(examples).toHaveText([ASK, FILES, COMMAND]);
      await answer(5, FORBIDDEN);
    });
  } finally {
    await harness.close();
  }
});

test("the page speaks Chinese, and its examples fill the box in Chinese", async () => {
  const open = await mac([await makeWorkspace("papers")]);
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    await window.evaluate((key) => localStorage.setItem(key, "zh-CN"), LOCALE_STORAGE_KEY);
    await window.reload();
    await openNewThread(window);
    const box = window.getByTestId("new-thread-composer");
    await expect(window.getByRole("heading", { name: "想做点什么？" })).toBeVisible();
    await expect(box).toHaveAttribute("placeholder", "提个问题，或说说要做什么。输入 / 查看命令");
    const examples = window.getByRole("list", { name: "可以试试" }).getByRole("button");
    await expect(examples).toHaveText([
      "帮我规划这一周",
      "看看这个文件夹里有什么",
      "查一下还剩多少磁盘空间",
    ]);
    await examples.first().click();
    await expect(box).toHaveValue("帮我规划这一周");
  } finally {
    await harness.close();
  }
});
