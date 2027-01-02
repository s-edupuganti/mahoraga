import { chmod, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import type { ComposerImageAttachment } from "../../contracts/desktop-state";
import {
  chooseThreadGrouping,
  clickSession,
  commitAllInGitRepo,
  createNamedThread,
  dropFilesOnComposer,
  emitTestSessionEvents,
  getDesktopState,
  initGitRepo,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  openNewThread,
  pasteTinyPng,
  seedAgentDir,
  selectSession,
  TINY_PNG_BASE64,
  type DesktopHarness,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer, type ScriptedReply } from "../helpers/scripted-openai-server";

const fresh = (window: Page) => window.getByTestId("new-thread-composer");
const folderOf = (window: Page) => window.locator(".new-thread__workspace option:checked");
const attached = (window: Page) => window.locator(".composer-attachment");
const badge = (window: Page, index: number) =>
  window.locator(".new-thread__hint .model-selector__badge").nth(index);

interface Kept {
  readonly draftId: string;
  readonly prompt: string;
  readonly attachmentsIn?: string;
  readonly savedAt: number;
}

const closing: (() => Promise<void>)[] = [];
test.afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

/**
 * One Mac with its folders, on which the app is opened again and again. The model is a stand-in on
 * this Mac, so nothing here waits for a network or tells a real provider anything.
 */
async function mac(...names: readonly string[]) {
  const userDataDir = await makeUserDataDir();
  const folders = await Promise.all(names.map((name) => makeWorkspace(name)));
  let reply: ScriptedReply | Promise<never> = { text: "Answered." };
  const server = await startScriptedOpenAiServer(({ toolNames }) =>
    toolNames.includes("bash") ? reply : { text: "Title" },
  );
  closing.push(server.close);
  const agentDir = join(userDataDir, "agent");
  const [model, other] = ["scripted-test/scripted", "scripted-test/other"];
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: [model, other],
  });
  const settings = {
    defaultProvider: "scripted-test",
    defaultModel: "scripted",
    defaultThinkingLevel: "medium",
    enabledModels: [model, other],
  };
  const provider = {
    baseUrl: server.baseUrl,
    api: "openai-completions",
    apiKey: "unused",
    models: [
      { id: "scripted", name: "Scripted", reasoning: true, input: ["text", "image"] },
      { id: "other", name: "Other", reasoning: true, input: ["text", "image"] },
    ],
  };
  await writeFile(join(agentDir, "settings.json"), JSON.stringify(settings));
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({ providers: { "scripted-test": provider } }),
  );
  const launch = {
    agentDir,
    scrubProviderEnv: true,
    envOverrides: { MAHORAGA_LEVEL: "drive" },
  };
  /** Those that are whole. A folder can be on its way in or out while this looks. */
  const drafts = async () => {
    const root = join(userDataDir, "new-thread-drafts");
    const ids = await readdir(root).catch(() => []);
    const texts = await Promise.all(
      ids.map((id) => readFile(join(root, id, "draft.json"), "utf8").catch(() => "")),
    );
    return texts.filter(Boolean).map((text) => JSON.parse(text) as Kept);
  };
  return {
    folders,
    server,
    inData: (name: string) => join(userDataDir, name),
    answers: (next: ScriptedReply) => void (reply = next),
    neverAnswers: () => void (reply = new Promise<never>(() => {})),
    /** An extension of the person's own. */
    extend: async (extension: string) => {
      await mkdir(join(agentDir, "extensions"), { recursive: true });
      await writeFile(join(agentDir, "extensions", "own.ts"), extension);
    },
    open: (initialWorkspaces: readonly string[] = folders) =>
      launchDesktop(userDataDir, { ...launch, initialWorkspaces, testMode: "background" }),
    saved: () => readFile(join(userDataDir, "ui-state.json"), "utf8"),
    /** Everything kept of new threads that were not started. */
    kept: () =>
      readdir(join(userDataDir, "new-thread-drafts"), { recursive: true }).catch(() => []),
    inDraft: (...names: string[]) => join(userDataDir, "new-thread-drafts", ...names),
    drafts,
    prompts: async () => (await drafts()).map(({ prompt }) => prompt).sort(),
  };
}

/** Holds the timers of the page, so nothing is saved unless something asks for it. */
async function holdTimers(window: Page): Promise<void> {
  await window.clock.install();
  await window.clock.pauseAt(Date.now() + 1_000);
}

async function pick(window: Page, index: number, label: string): Promise<void> {
  await badge(window, index).click();
  await window
    .locator(".new-thread__hint .model-selector__item")
    .filter({ hasText: label })
    .first()
    .click();
}

/** Holds back main's answer about a kept message, until the page is told to go on. */
async function holdKeptMessage(harness: DesktopHarness): Promise<() => Promise<void>> {
  await harness.electronApp.evaluate(({ ipcMain }) => {
    type Handler = (...args: unknown[]) => unknown;
    const handlers = (ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, Handler> })
      ._invokeHandlers;
    const channel = "pi-gui:take-new-thread-draft";
    const take = handlers.get(channel)!;
    const wait = new Promise<void>((done) => {
      (globalThis as { goOn?: () => void }).goOn = done;
    });
    handlers.set(channel, async (...args) => {
      const kept = await take(...args);
      await wait;
      return kept;
    });
  });
  return () => harness.electronApp.evaluate(() => (globalThis as { goOn?: () => void }).goOn!());
}

/** Holds back the list of a folder's files, if this one is among them. */
async function holdFilesWith(harness: DesktopHarness, name: string): Promise<() => Promise<void>> {
  await harness.electronApp.evaluate(({ ipcMain }, name) => {
    type Handler = (...args: unknown[]) => unknown;
    const handlers = (ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, Handler> })
      ._invokeHandlers;
    const channel = "pi-gui:list-workspace-files";
    const list = handlers.get(channel)!;
    const wait = new Promise<void>((done) => {
      (globalThis as { goOn?: () => void }).goOn = done;
    });
    handlers.set(channel, async (...args) => {
      const files = await list(...args);
      if (JSON.stringify(files).includes(name)) await wait;
      return files;
    });
  }, name);
  return () => harness.electronApp.evaluate(() => (globalThis as { goOn?: () => void }).goOn!());
}

/** Holds back the decoding of pictures that are added from now on. */
async function holdDecoding(window: Page): Promise<() => Promise<void>> {
  await window.evaluate(() => {
    const page = globalThis as unknown as { Image: new () => HTMLImageElement; goOn: () => void };
    const Real = page.Image;
    const held: (() => void)[] = [];
    page.Image = function () {
      const image = new Real();
      const { set } = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src")!;
      const hold = (src: string) => held.push(() => set!.call(image, src));
      return Object.defineProperty(image, "src", { set: hold });
    } as unknown as typeof Real;
    page.goOn = () => {
      page.Image = Real;
      held.forEach((decode) => decode());
    };
  });
  return () => window.evaluate(() => (globalThis as unknown as { goOn: () => void }).goOn());
}

/** Main is too busy for a click on a thread, and for what is sent after it, until it may go on. */
async function holdClick(harness: DesktopHarness): Promise<() => Promise<void>> {
  await harness.electronApp.evaluate(({ ipcMain }) => {
    type Handler = (...args: unknown[]) => unknown;
    const handlers = (ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, Handler> })
      ._invokeHandlers;
    const select = handlers.get("pi-gui:select-session")!;
    const submit = handlers.get("pi-gui:submit-composer")!;
    const wait = new Promise<void>((goOn) => Object.assign(globalThis, { goOn }));
    const selected = new Promise<void>((done) => {
      handlers.set("pi-gui:select-session", async (...args) => {
        await wait;
        const state = await select(...args);
        done();
        return state;
      });
    });
    handlers.set("pi-gui:submit-composer", async (...args) => {
      await selected;
      return submit(...args);
    });
    Object.assign(globalThis, { selected });
  });
  return () =>
    harness.electronApp.evaluate(async () => {
      const main = globalThis as unknown as { goOn: () => void; selected: Promise<void> };
      main.goOn();
      await main.selected;
    });
}

/** To the one that is kept there, as if its limit had been another one before. */
async function addLargePicture(file: string) {
  const [picture] = JSON.parse(await readFile(file, "utf8")) as [ComposerImageAttachment];
  const wide = sharp({ create: { width: 8193, height: 1, channels: 3, background: "red" } });
  const data = (await wide.png().toBuffer()).toString("base64");
  const large = { ...picture, id: "large", name: "wide.png", data };
  const both = JSON.stringify([picture, large]);
  await writeFile(file, both);
  return { picture, large, both };
}

async function kill(harness: DesktopHarness): Promise<void> {
  const app = harness.electronApp.process();
  const gone = new Promise((resolve) => app.once("exit", resolve));
  app.kill("SIGKILL");
  await gone;
}

test("the first message of a new thread comes back once, and nothing of it stays once it is sent", async () => {
  test.setTimeout(120_000);
  const { folders, open, kept, neverAnswers } = await mac("first-folder", "second-folder");
  for (const folder of folders) await initGitRepo(folder);
  // It has arrived when the model is asked, however long the answer takes.
  neverAnswers();
  const outside = await makeWorkspace("outside");
  const [picture, notes] = [join(outside, "shot.png"), join(outside, "notes.txt")];
  await writeFile(picture, Buffer.from(TINY_PNG_BASE64, "base64"));
  await writeFile(notes, "notes");
  const text = "A long first message\nwith a second line";

  let harness = await open();
  let window = await harness.firstWindow();
  await createNamedThread(window, "Old thread");
  await openNewThread(window);
  await window.locator(".new-thread__workspace").selectOption({ index: 1 });
  const folder = await folderOf(window).innerText();
  await window.getByRole("button", { name: "Worktree", exact: true }).click();
  await pick(window, 0, "Other");
  await dropFilesOnComposer(window, [picture, notes], "new-thread-composer-surface");
  await expect(window.locator(".composer-attachment")).toHaveCount(2);
  await holdTimers(window);
  await fresh(window).click();
  await window.keyboard.insertText("A long first message");
  await window.keyboard.press("Shift+Enter");
  await window.keyboard.insertText("with a second line");
  const model = await badge(window, 0).innerText();
  await harness.close();
  await rm(picture);

  harness = await open();
  window = await harness.firstWindow();
  const expectAllBack = async () => {
    await expect(fresh(window)).toHaveValue(text);
    await expect(folderOf(window)).toHaveText(folder);
    await expect(window.locator(".new-thread__environment--active")).toHaveText("Worktree");
    await expect(badge(window, 0)).toHaveText(model);
    await expect(window.locator(".composer-attachment")).toHaveCount(2);
    await expect(window.locator(".composer-attachment__preview")).toHaveCount(1);
  };
  await expectAllBack();
  await selectSession(window, "Old thread");
  await expect(window.getByTestId("composer")).toHaveValue("");
  await expect(window.locator(".composer-attachment")).toHaveCount(0);
  await openNewThread(window);
  await expectAllBack();

  await window.getByRole("button", { name: "Local", exact: true }).click();
  await window.getByRole("button", { name: "Start thread" }).click();
  await expect(window.getByTestId("composer")).toBeVisible();
  await expect.poll(kept).toEqual([]);
  await openNewThread(window);
  await expect(fresh(window)).toHaveValue("");
  await harness.close();

  harness = await open();
  window = await harness.firstWindow();
  await openNewThread(window);
  await expect(fresh(window)).toHaveValue("");
  await harness.close();
});

test("text typed without a pause is saved while it is typed", async () => {
  test.setTimeout(90_000);
  const { open, kept } = await mac("steady");
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Steady");
    await holdTimers(window);
    /** Two seconds of keys, 100 ms apart, which is never the pause that saves. */
    const type = async () => {
      for (let key = 0; key < 20; key += 1) {
        await window.keyboard.press("a");
        await window.clock.runFor(100);
      }
    };
    await window.getByTestId("composer").click();
    await type();
    await expect
      .poll(async () => (await getDesktopState(window)).composerDraft.length)
      .toBeGreaterThan(5);

    await openNewThread(window);
    await fresh(window).click();
    await type();
    await expect.poll(kept).not.toEqual([]);
  } finally {
    await harness.close();
  }
});

test("a draft is saved while an answer is streaming", async () => {
  const { open, saved } = await mac("streaming");
  const harness = await open();
  let streaming = true;
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Streaming");
    const { selectedWorkspaceId: workspaceId, selectedSessionId } = await getDesktopState(window);
    const sessionRef = { workspaceId, sessionId: selectedSessionId };
    const answer = (async () => {
      while (streaming) {
        const timestamp = new Date().toISOString();
        await emitTestSessionEvents(harness, [
          { type: "assistantDelta", sessionRef, timestamp, text: "more " },
        ]);
        await window.waitForTimeout(40);
      }
    })();
    await expect(window.getByTestId("transcript")).toContainText("more more");
    await window.getByTestId("composer").fill("Typed while it answers");
    await expect.poll(saved).toContain("Typed while it answers");
    streaming = false;
    await answer;
  } finally {
    streaming = false;
    await harness.close();
  }
});

test("a first message whose thread cannot be started stays, and says why", async () => {
  const { folders, open, drafts } = await mac("no-commit");
  await initGitRepo(folders[0]!);
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    await openNewThread(window);
    // Nothing is committed in this folder yet, and a worktree needs a commit to start from.
    await window.getByRole("button", { name: "Worktree", exact: true }).click();
    await fresh(window).fill("Not to be lost");
    await window.getByRole("button", { name: "Start thread" }).click();
    await expect(window.locator(".new-thread .composer__error")).toBeVisible();
    await expect(fresh(window)).toHaveValue("Not to be lost");
    // It is still the same message when it is changed.
    await fresh(window).fill("Not to be lost, or doubled");
    await expect
      .poll(drafts)
      .toEqual([expect.objectContaining({ prompt: "Not to be lost, or doubled" })]);
  } finally {
    await harness.close();
  }
});

test("clearing the first message leaves nothing behind, even when the app is killed at once", async () => {
  const { open, kept } = await mac("clearing");
  let harness = await open();
  let window = await harness.firstWindow();
  await openNewThread(window);
  await fresh(window).fill("Not this after all");
  await expect.poll(kept).not.toEqual([]);
  await holdTimers(window);
  await fresh(window).fill("");
  await expect.poll(kept).toEqual([]);
  await kill(harness);

  harness = await open();
  window = await harness.firstWindow();
  await openNewThread(window);
  await expect(fresh(window)).toHaveValue("");
  await harness.close();
});

test("a first message sent as the app quits is in its thread or still there to send, never both", async () => {
  test.setTimeout(90_000);
  const { open, kept } = await mac("sent-at-quit");
  const text = "Sent just before quitting";
  let harness = await open();
  let window = await harness.firstWindow();
  await openNewThread(window);
  await fresh(window).fill(text);
  await window.evaluate(() => {
    [...document.querySelectorAll("button")]
      .find((button) => button.getAttribute("aria-label") === "Start thread")!
      .click();
  });
  await harness.close();
  const left = await kept();

  harness = await open();
  window = await harness.firstWindow();
  const { workspaces } = await getDesktopState(window);
  const threads = workspaces.flatMap(({ sessions }) => sessions);
  await openNewThread(window);
  if (left.length === 0) {
    await expect(fresh(window)).toHaveValue("");
    await selectSession(window, threads[0]!.title);
    // Or in its box, if it came too late to be sent.
    await expect
      .poll(async () => {
        const said = (await window.getByTestId("transcript").innerText()).includes(text);
        return said !== ((await window.getByTestId("composer").inputValue()) === text);
      })
      .toBe(true);
  } else {
    await expect(fresh(window)).toHaveValue(text);
    expect(JSON.stringify(workspaces)).not.toContain(text);
  }
  await harness.close();
});

test("two windows keep a first message each", async () => {
  test.setTimeout(90_000);
  const { open, kept } = await mac("two-windows");
  let harness = await open();
  const first = await harness.firstWindow();
  await openNewThread(first);
  await fresh(first).fill("Written in the first window");
  await expect.poll(kept).not.toEqual([]);
  const opened = harness.electronApp.waitForEvent("window");
  await harness.electronApp.evaluate(
    ({ BrowserWindow }, modifier) => {
      BrowserWindow.getAllWindows()[0]?.webContents.sendInputEvent({
        type: "keyDown",
        keyCode: "n",
        modifiers: [modifier, "shift"],
      });
    },
    process.platform === "darwin" ? ("meta" as const) : ("control" as const),
  );
  const second = await opened;
  await second.waitForFunction(() => Boolean(globalThis.window.piApp));
  await openNewThread(second);
  // Main's own answer: an empty page could also be one that has not been filled yet.
  const offered = await second.evaluate(() =>
    globalThis.window.piApp!.takeNewThreadDraft({ onlyThere: false }),
  );
  expect(offered).toBeUndefined();
  await expect(fresh(second)).toHaveValue("");
  await fresh(second).fill("Written in the second window");
  await expect(fresh(first)).toHaveValue("Written in the first window");
  await harness.close();

  harness = await open();
  const window = await harness.firstWindow();
  await openNewThread(window);
  await expect(fresh(window)).toHaveValue(/^Written in the/);
  const newest = await fresh(window).inputValue();
  await fresh(window).fill("");
  await window.locator(".sidebar").getByRole("button", { name: "New thread", exact: true }).click();
  await expect(fresh(window)).toHaveValue(/^Written in the/);
  expect(await fresh(window).inputValue()).not.toBe(newest);
  await harness.close();
});

test("a first message whose folder is gone waits for a person to choose another", async () => {
  test.setTimeout(120_000);
  const { folders, open, drafts, inDraft } = await mac("stays", "goes");
  const text = "Written for a folder that goes";
  let harness = await open();
  let window = await harness.firstWindow();
  await openNewThread(window);
  await window.locator(".new-thread__workspace").selectOption({ label: "goes" });
  await pick(window, 1, "Low");
  const level = await badge(window, 1).innerText();
  await pasteTinyPng(window, "shot.png", "new-thread-composer");
  await fresh(window).fill(text);
  await window.evaluate(async () => {
    const app = globalThis.window.piApp!;
    const goes = (await app.getState()).workspaces.find(({ name }) => name === "goes")!;
    await app.removeWorkspace(goes.id);
  });
  await harness.close();
  await rm(folders[1]!, { recursive: true, force: true });
  const [before] = await drafts();
  expect(before).toMatchObject({ prompt: text });

  // Twice, because the first time could already have moved it to the other folder.
  for (let time = 1; time <= 2; time += 1) {
    harness = await open([folders[0]!]);
    window = await harness.firstWindow();
    await openNewThread(window);
    await expect(fresh(window)).toHaveValue(text);
    await expect(folderOf(window)).toHaveText("Choose a folder");
    await expect(window.locator(".new-thread")).toContainText("folder this was written for");
    await expect(window.getByRole("button", { name: "Start thread" })).toBeDisabled();
    await fresh(window).press("Enter");
    await harness.close();
    const [now] = await drafts();
    expect(now).toEqual({ ...before, savedAt: now!.savedAt });
  }

  await addLargePicture(inDraft(before!.draftId, before!.attachmentsIn!));
  harness = await open([folders[0]!]);
  window = await harness.firstWindow();
  await openNewThread(window);
  // Choosing a folder takes the message away, so it says both at once.
  await expect(window.locator(".new-thread")).toContainText(/written for.*“wide.png” is too large/);
  await window.locator(".new-thread__workspace").selectOption({ label: "stays" });
  await expect(window.locator(".new-thread")).not.toContainText("folder this was written for");
  await expect(fresh(window)).toHaveValue(text);
  await expect(badge(window, 1)).toHaveText(level);
  await expect(window.locator(".composer-attachment")).toHaveCount(1);
  await window.getByRole("button", { name: "Start thread" }).click();
  await expect(window.getByTestId("composer")).toBeVisible();
  await harness.close();
});

for (const later of ["Another one: This one is swallowed", "This one is swallowed"])
  test(`a first message that never arrived is not taken for a later one: ${later}`, async () => {
    test.setTimeout(90_000);
    const { extend, folders, open, kept } = await mac("swallowed");
    const notes = join(folders[0]!, "notes.txt");
    await writeFile(notes, "notes");
    // The person's own extension answers the first message itself, so Pi never saves it.
    await extend(
      `let asked = 0;
    export default (pi) => pi.on("input", ({ text }) =>
      text.endsWith("This one is swallowed") && asked++ === 0 ? { action: "handled" } : undefined);`,
    );
    let harness = await open();
    try {
      let window = await harness.firstWindow();
      await openNewThread(window);
      await dropFilesOnComposer(window, [notes], "new-thread-composer-surface");
      await expect(window.locator(".composer-attachment")).toHaveCount(1);
      await fresh(window).fill("This one is swallowed");
      await window.getByRole("button", { name: "Start thread" }).click();
      const composer = window.getByTestId("composer");
      const stop = window.getByRole("button", { name: "Stop run", exact: true });
      await expect(composer).toBeVisible();
      // No answer begins, so the thread does not wait for one.
      await expect(stop).toHaveCount(0);
      // The same file, and words that end in the same way or are the same.
      await dropFilesOnComposer(window, [notes], "composer-surface");
      await expect(window.locator(".composer-attachment")).toHaveCount(1);
      await composer.fill(later);
      await composer.press("Enter");
      await expect(window.getByTestId("transcript")).toContainText("Answered.");
      await expect(stop).toHaveCount(0);
      expect(await kept()).not.toEqual([]);
      await harness.close();
      expect(await kept()).not.toEqual([]);

      harness = await open();
      window = await harness.firstWindow();
      await openNewThread(window);
      await expect(fresh(window)).toHaveValue("This one is swallowed");
      await expect(window.locator(".composer-attachment")).toHaveCount(1);
    } finally {
      await harness.close();
    }
  });

test("a first message that its thread could not save was not sent, also if that is made up for later", async () => {
  test.setTimeout(90_000);
  const { open, extend, inData, prompts, server } = await mac("full");
  const text = "Never sent";
  // As on a disk that is full at just this moment.
  await extend(`import { chmodSync } from "node:fs";
    export default (pi) => pi.on("message_end", ({ message }, { sessionManager }) => {
      if (message.role === "user" && JSON.stringify(message.content).includes("${text}"))
        chmodSync(sessionManager.getSessionFile(), 0o400);
    });`);
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    await openNewThread(window);
    await fresh(window).fill(text);
    await window.getByRole("button", { name: "Start thread" }).click();
    await expect(window.locator(".composer__error")).toBeVisible();
    const asked = server.requests.filter(({ toolNames }) => toolNames.includes("bash"));
    expect(asked).toEqual([]);
    // It waits in the box of its thread, and so no longer as a thread that is not started.
    await expect(window.getByTestId("composer")).toHaveValue(text);
    await expect.poll(prompts).toEqual([]);

    const sessions = inData(join("agent", "sessions"));
    for (const name of await readdir(sessions, { recursive: true }))
      if (name.endsWith(".jsonl")) await chmod(join(sessions, name), 0o600);
    await window.getByTestId("composer").fill("Sent after it");
    await window.getByTestId("composer").press("Enter");
    await expect(window.getByTestId("transcript")).toContainText("Answered.");
    await harness.close();
    expect(await prompts()).toEqual([]);

    harness = await open();
    window = await harness.firstWindow();
    await expect(window.locator(".timeline-item--user")).toHaveText([/Sent after it$/]);
    await openNewThread(window);
    await expect(fresh(window)).toHaveValue("");
  } finally {
    await harness.close();
  }
});

test("a first message is only in its thread after the app is killed while it answers", async () => {
  test.setTimeout(90_000);
  const { answers, open, kept } = await mac("killed");
  answers({ tool: "bash", args: { command: "sleep 60" } });
  const text = "Answer this slowly";
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    await openNewThread(window);
    await pasteTinyPng(window, "shot.png", "new-thread-composer");
    await fresh(window).fill(text);
    await window.getByRole("button", { name: "Start thread" }).click();
    await expect(window.getByTestId("transcript")).toContainText("sleep 60");
    expect(await kept()).toEqual([]);
    await kill(harness);

    harness = await open();
    window = await harness.firstWindow();
    await expect(window.getByTestId("transcript")).toContainText(text);
    await openNewThread(window);
    await expect(fresh(window)).toHaveValue("");
  } finally {
    await harness.close();
  }
});

for (const leaves of [false, true]) {
  test(`what is written while a thread is starting is kept${leaves ? ", also when the page is left before" : ""}`, async () => {
    const { open } = await mac("written-on");
    const harness = await open();
    try {
      const window = await harness.firstWindow();
      await openNewThread(window);
      await fresh(window).fill("Start with this");
      await fresh(window).evaluate((box: HTMLTextAreaElement, leaves) => {
        document.querySelector<HTMLButtonElement>('[aria-label="Start thread"]')!.click();
        // Before main can have answered.
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
        set.call(box, "Start with this, and one thing more");
        box.dispatchEvent(new Event("input", { bubbles: true }));
        if (leaves)
          [...document.querySelectorAll<HTMLButtonElement>(".sidebar button")]
            .find((button) => button.textContent?.trim() === "New thread")!
            .click();
      }, leaves);
      // Both pages were asked for, and either can come out on top. Its title can be there already.
      if (leaves) await window.locator(".session-row__select").click();
      await expect(window.getByTestId("composer")).toBeVisible();
      await expect(window.getByTestId("transcript")).toContainText("Start with this");
      await expect(window.getByTestId("transcript")).not.toContainText("one thing more");
      await openNewThread(window);
      await expect(fresh(window)).toHaveValue("Start with this, and one thing more");
    } finally {
      await harness.close();
    }
  });
}

test("a picture that is ready late does not land on another message", async () => {
  test.setTimeout(60_000);
  const { open, drafts } = await mac("first", "second");
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    await openNewThread(window);
    await window.locator(".new-thread__workspace").selectOption({ label: "first" });
    await fresh(window).fill("Words for the first");
    // Neither folder has a thread yet, so both have a "+".
    const plus = (folder: string) =>
      window.getByRole("button", { name: `New thread in ${folder}` });
    await plus("second").click();
    await expect(fresh(window)).toHaveValue("");
    await fresh(window).fill("Words for the second");
    let goOn = await holdDecoding(window);
    await pasteTinyPng(window, "shot.png", "new-thread-composer");
    await plus("first").click();
    await expect(fresh(window)).toHaveValue("Words for the first");
    await goOn();
    await expect(window.locator(".new-thread")).toContainText("was not ready before");
    await expect(window.locator(".composer-attachment")).toHaveCount(0);

    // On its own message it is welcome, also when words and folder were changed meanwhile.
    goOn = await holdDecoding(window);
    await pasteTinyPng(window, "shot.png", "new-thread-composer");
    await fresh(window).fill("Newer words");
    await window.locator(".new-thread__workspace").selectOption({ label: "second" });
    await goOn();
    await expect(window.locator(".composer-attachment")).toHaveCount(1);
    await harness.close();
    const kept = (await drafts()).map(({ prompt, attachmentsIn }) => [prompt, !!attachmentsIn]);
    expect(kept.sort()).toEqual([
      ["Newer words", true],
      ["Words for the second", false],
    ]);

    harness = await open();
    window = await harness.firstWindow();
    await openNewThread(window);
    await expect(fresh(window)).toHaveValue("Newer words");
    await expect(window.locator(".composer-attachment")).toHaveCount(1);
  } finally {
    await harness.close();
  }
});

test("a kept message does not come on top of what a person chose meanwhile", async () => {
  test.setTimeout(90_000);
  const { open, prompts } = await mac("first", "second");
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, "Old thread", { workspaceName: "second" });
    await openNewThread(window);
    await window.locator(".new-thread__workspace").selectOption({ label: "first" });
    await fresh(window).fill("Words for the first");
    for (const chosen of ["a folder", "words"] as const) {
      await selectSession(window, "Old thread");
      await harness.close();
      harness = await open();
      window = await harness.firstWindow();
      await expect(window.locator(".chat-header__title")).toHaveText("Old thread");
      const goOn = await holdKeptMessage(harness);
      await openNewThread(window);
      await expect(fresh(window)).toHaveValue("");
      const folder = window.locator(".new-thread__workspace");
      if (chosen === "words") await fresh(window).fill("Typed at once");
      else {
        await folder.selectOption({ label: "first" });
        await folder.selectOption({ label: "second" });
      }
      await goOn();
      // The answer is there once a question that was asked after it is answered.
      await window.evaluate(() => globalThis.window.piApp!.getState());
      await expect(folderOf(window)).toHaveText("second");
      await expect(fresh(window)).toHaveValue(chosen === "words" ? "Typed at once" : "");
    }
    await harness.close();
    expect(await prompts()).toEqual(["Typed at once", "Words for the first"]);
  } finally {
    await harness.close();
  }
});

/** A folder in which making a worktree waits until it is told to go on, and then fails. */
async function slowRepository(folder: string): Promise<() => Promise<void>> {
  const goOn = join(folder, ".git", "go-on");
  await writeFile(join(folder, "a.txt"), "a");
  await initGitRepo(folder);
  await commitAllInGitRepo(folder, "a");
  // Git waits here while it makes the worktree, and is then stopped.
  const hook = `#!/bin/sh\nwhile [ ! -e "${goOn}" ]; do sleep 0.05; done\nkill $PPID\n`;
  await writeFile(join(folder, ".git", "hooks", "post-checkout"), hook, { mode: 0o755 });
  const fail = () => writeFile(goOn, "");
  closing.push(fail);
  return fail;
}

const [OLDER, NEWER] = ["The older words", "The newer words"];
const NO_PICTURE = "takes the picture off";
for (const [how, steps, stay] of [
  ["changed", [NO_PICTURE, NEWER], [NEWER, OLDER]],
  ["changed and left", [NO_PICTURE, NEWER], [NEWER, OLDER]],
  ["cleared", [NO_PICTURE, ""], []],
  ["cleared and left", [NO_PICTURE, ""], []],
  ["cleared bit by bit", ["The older", NO_PICTURE, "The", ""], []],
  ["cleared to write another", [NO_PICTURE, "", NEWER], [NEWER, OLDER]],
  ["changed, and that cleared", [NO_PICTURE, NEWER, ""], [OLDER]],
  ["changed, and changed back", [NEWER, OLDER], [OLDER]],
] as const)
  test(`when a start fails, only what was cleared on purpose is gone: ${how}`, async () => {
    test.setTimeout(60_000);
    const { folders, open, prompts } = await mac("repository");
    const fail = await slowRepository(folders[0]!);
    let harness = await open();
    try {
      let window = await harness.firstWindow();
      const newThread = () =>
        window.locator(".sidebar").getByRole("button", { name: "New thread", exact: true }).click();
      const pictures = window.locator(".composer-attachment");
      await openNewThread(window);
      await window.getByRole("button", { name: "Worktree", exact: true }).click();
      await pasteTinyPng(window, "shot.png", "new-thread-composer");
      await fresh(window).fill(OLDER);
      await expect.poll(prompts).toEqual([OLDER]);
      await window.getByRole("button", { name: "Start thread" }).click();
      for (const step of steps) {
        if (step === NO_PICTURE)
          await window.getByRole("button", { name: "Remove shot.png" }).click();
        else await fresh(window).fill(step);
        // As when a person takes the time for it.
        if (step && step !== NO_PICTURE) await expect.poll(prompts).toContain(step);
      }
      const now = steps.at(-1)!;
      if (how.endsWith("left")) {
        await newThread();
        await expect(fresh(window)).toHaveValue(now);
      }
      // Until then the first one can still be sent, or the app can end.
      expect(await prompts()).toContain(OLDER);
      await fail();
      const error = window.locator(".new-thread .composer__error");
      if (now === NEWER) await expect(error).toContainText("The message it was for is kept");
      else if (how !== "cleared and left") {
        await expect(error).toBeVisible();
        await expect(error).not.toContainText("is kept");
      }
      await expect.poll(prompts).toEqual(stay);
      await expect(fresh(window)).toHaveValue(now);
      if (now === NEWER) await fresh(window).fill("");
      // The first one is there with everything it had, once its start is over.
      const first = stay.length > 0 ? OLDER : "";
      await expect(async () => {
        if (now !== OLDER) await newThread();
        await expect(fresh(window)).toHaveValue(first, { timeout: 1_000 });
      }).toPass();
      await expect(pictures).toHaveCount(first ? 1 : 0);
      await harness.close();

      harness = await open();
      window = await harness.firstWindow();
      await openNewThread(window);
      await expect(fresh(window)).toHaveValue(first);
      await expect(window.locator(".composer-attachment")).toHaveCount(first ? 1 : 0);
    } finally {
      await harness.close();
    }
  });

test("quitting saves everything else while a thread is still being started", async () => {
  test.setTimeout(60_000);
  const { folders, open, inData, drafts } = await mac("repository");
  await slowRepository(folders[0]!);
  let harness = await open();
  try {
    const window = await harness.firstWindow();
    await openNewThread(window);
    await window.getByRole("button", { name: "Worktree", exact: true }).click();
    await fresh(window).fill("Not started yet");
    await window.getByRole("button", { name: "Start thread" }).click();
    await expect.poll(drafts).toHaveLength(1);
    // The app writes them only when they change, and when it quits.
    const tasks = async () => (await readdir(inData("."))).includes("scheduled-tasks.json");
    expect(await tasks()).toBe(false);
    await harness.close();
    expect(await tasks()).toBe(true);
    harness = await open();
    const again = await harness.firstWindow();
    await openNewThread(again);
    await expect(fresh(again)).toHaveValue("Not started yet");
  } finally {
    await harness.close();
  }
});

test("a save failure before switching folders stays visible until the next answer after retry", async () => {
  const { open, drafts, prompts, inDraft } = await mac("first", "second");
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    const plus = (folder: string) =>
      window.getByRole("button", { name: `New thread in ${folder}` });
    const page = window.locator(".new-thread");
    const warning = "could not be saved on this Mac";
    await openNewThread(window);
    await plus("first").click();
    await fresh(window).fill("Older words");
    await expect.poll(drafts).toHaveLength(1);
    const [{ draftId }] = (await drafts()) as [Kept];
    await chmod(inDraft(draftId), 0o500);
    try {
      await fresh(window).fill("Newer words");
      await expect(page).toContainText(warning);
      await plus("second").click();
      await expect(fresh(window)).toHaveValue("");
      await expect(page).toContainText(warning);
      await fresh(window).fill("Other words");
      await expect.poll(prompts).toEqual(["Older words", "Other words"]);
      await expect(page).toContainText(warning);
      await plus("first").click();
      await expect(fresh(window)).toHaveValue("Newer words");
      await plus("second").click();
      await expect(fresh(window)).toHaveValue("Other words");
      await expect(page).toContainText(warning);
    } finally {
      await chmod(inDraft(draftId), 0o700);
    }
    await expect.poll(prompts, { timeout: 15_000 }).toEqual(["Newer words", "Other words"]);
    // The next successful save clears only the disk warning, even if the page has a new error.
    await holdTimers(window);
    await fresh(window).fill("/tree");
    await fresh(window).press("Enter");
    const validation = "/tree is only available inside an existing session.";
    await expect(page).toContainText(validation);
    await expect(page).toContainText(warning);
    await window.clock.resume();
    await expect.poll(prompts).toEqual(["/tree", "Newer words"]);
    await expect(page).not.toContainText(warning);
    await expect(page).toContainText(validation);
  } finally {
    await harness.close();
  }
});

test("a message that could not be saved stays when the page goes on, and is saved later", async () => {
  test.setTimeout(90_000);
  const { open, drafts, prompts, inDraft } = await mac("first", "second");
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    const plus = (folder: string) =>
      window.getByRole("button", { name: `New thread in ${folder}` });
    const page = () => window.locator(".new-thread");
    await openNewThread(window);
    await window.locator(".new-thread__workspace").selectOption({ label: "first" });
    await fresh(window).fill("Older words");
    await expect.poll(drafts).toHaveLength(1);
    const [{ draftId }] = (await drafts()) as [Kept];
    // As on a full disk: nothing can be written there.
    await chmod(inDraft(draftId), 0o500);
    // Only the click can send the edit, so its failure reaches the page after the switch.
    await holdTimers(window);
    await fresh(window).fill("Newer words");
    await pasteTinyPng(window, "shot.png", "new-thread-composer");
    await plus("second").click();
    await expect(fresh(window)).toHaveValue("");
    await expect(page()).toContainText("could not be saved on this Mac");
    await window.clock.resume();
    await fresh(window).fill("Words for the second");
    await plus("first").click();
    await expect(fresh(window)).toHaveValue("Newer words");
    await expect(window.locator(".composer-attachment")).toHaveCount(1);
    await expect(page()).toContainText("could not be saved on this Mac");
    await plus("second").click();
    expect(await prompts()).toContain("Older words");
    await chmod(inDraft(draftId), 0o700);
    await harness.close();
    expect(await prompts()).toEqual(["Newer words", "Words for the second"]);

    harness = await open();
    window = await harness.firstWindow();
    await openNewThread(window);
    await plus("first").click();
    await expect(fresh(window)).toHaveValue("Newer words");
    await expect(window.locator(".composer-attachment")).toHaveCount(1);
    await expect(page()).not.toContainText("could not be saved");
  } finally {
    await harness.close();
  }
});

for (const text of ["Look at this", ""])
  test(`clearing a message whose pictures cannot be read ends the matter: ${text ? "with" : "without"} words`, async () => {
    test.setTimeout(90_000);
    const { folders, open, kept, drafts, inDraft } = await mac("unreadable");
    await initGitRepo(folders[0]!);
    const problem = "The pictures and files that were here could not be read.";
    let harness = await open();
    try {
      let window = await harness.firstWindow();
      await openNewThread(window);
      await pasteTinyPng(window, "shot.png", "new-thread-composer");
      await fresh(window).fill(text);
      await harness.close();
      const [{ draftId, attachmentsIn }] = (await drafts()) as [Kept];
      await writeFile(inDraft(draftId, attachmentsIn!), "[half");

      harness = await open();
      window = await harness.firstWindow();
      await openNewThread(window);
      await expect(window.locator(".new-thread")).toContainText(problem);
      await expect(fresh(window)).toHaveValue(text);
      if (!text) {
        // A choice on the page clears nothing, so the file still belongs to what is written next.
        await window.getByRole("button", { name: "Worktree", exact: true }).click();
        await fresh(window).fill("Never mind");
        await expect
          .poll(drafts)
          .toEqual([expect.objectContaining({ draftId, prompt: "Never mind", attachmentsIn })]);
      }
      await fresh(window).fill("");
      await expect.poll(drafts).toEqual([]);
      await harness.close();

      harness = await open();
      window = await harness.firstWindow();
      await openNewThread(window);
      // Main's own answer: the page could also be one that has not been filled yet.
      const offered = await window.evaluate(() =>
        globalThis.window.piApp!.takeNewThreadDraft({ onlyThere: false }),
      );
      expect(offered).toBeUndefined();
      await expect(window.locator(".new-thread")).not.toContainText(problem);
      const left = (await kept()).filter((name) => name.endsWith(attachmentsIn!));
      expect(left).toHaveLength(1);
      expect(await readFile(inDraft(left[0]!), "utf8")).toBe("[half");
    } finally {
      await harness.close();
    }
  });

test("a picture that is too large is named, and everything else is kept", async () => {
  const { open, kept, drafts, inDraft } = await mac("too-large");
  const page = (window: Page) => window.locator(".new-thread");
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    await openNewThread(window);
    await pasteTinyPng(window, "shot.png", "new-thread-composer");
    await fresh(window).fill("Look at this");
    await harness.close();
    const [{ draftId, attachmentsIn }] = (await drafts()) as [Kept];
    const { picture, large, both } = await addLargePicture(inDraft(draftId, attachmentsIn!));

    harness = await open();
    window = await harness.firstWindow();
    await openNewThread(window);
    await expect(fresh(window)).toHaveValue("Look at this");
    await expect(page(window)).toContainText("“wide.png” is too large and did not come back.");
    await expect(window.locator(".composer-attachment")).toHaveCount(1);
    await fresh(window).fill("");
    await window.getByRole("button", { name: "Remove shot.png" }).click();
    await expect.poll(drafts).toEqual([]);
    const left = (await kept()).find((name) => name.endsWith(attachmentsIn!))!;
    expect(await readFile(inDraft(left), "utf8")).toBe(both);

    // The page checks pictures itself, so only main's own check is asked here.
    const start = { rootWorkspaceId: "folder", environment: "local", draftId } as const;
    const said = await window.evaluate(
      (draft) => globalThis.window.piApp!.saveNewThreadDraft(draft),
      { ...start, prompt: "Saved", attachments: [picture, large] },
    );
    expect(said).toBe("“wide.png” is too large to be kept here. The rest is saved.");
    const [saved] = (await drafts()) as [Kept];
    expect(saved).toMatchObject({ prompt: "Saved" });
    const pictures = await readFile(inDraft(draftId, saved.attachmentsIn!), "utf8");
    expect(JSON.parse(pictures)).toEqual([picture]);
  } finally {
    await harness.close();
  }
});

test("a picked folder that is ready late does not take a kept message along", async () => {
  const { folders, open, drafts } = await mac("first", "picked");
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Old thread", { workspaceName: "first" });
    await openNewThread(window);
    await window.locator(".new-thread__workspace").selectOption({ label: "first" });
    await fresh(window).fill("Words for the first");
    await selectSession(window, "Old thread");
    const id = await window.evaluate(async () => {
      const app = globalThis.window.piApp!;
      const { id } = (await app.getState()).workspaces.find(({ name }) => name === "picked")!;
      await app.removeWorkspace(id);
      return id;
    });
    // The person picks it, but goes on before the app has it.
    await harness.electronApp.evaluate(({ BrowserWindow }, id) => {
      BrowserWindow.getAllWindows()[0]!.webContents.send("pi-gui:workspace-picked", id);
    }, id);
    await window.evaluate(() => globalThis.window.piApp!.setActiveView("new-thread"));
    await expect(fresh(window)).toHaveValue("");
    await selectSession(window, "Old thread");
    await window.evaluate(() => globalThis.window.piApp!.setActiveView("new-thread"));
    await expect(fresh(window)).toHaveValue("Words for the first");
    await window.evaluate((path) => globalThis.window.piApp!.addWorkspacePath(path), folders[1]!);
    await expect(window.locator(".new-thread__workspace option")).toHaveCount(2);
    await expect(folderOf(window)).toHaveText("first");
    await harness.close();
    expect(await drafts()).toHaveLength(1);
  } finally {
    await harness.close();
  }
});

test("folders of one name, inside each other or by a link have a message each", async () => {
  test.setTimeout(90_000);
  const { folders, open, drafts } = await mac("same", "links");
  const [outer, links] = folders as [string, string];
  const inner = join(outer, "same");
  const other = join(await makeWorkspace("elsewhere"), "same");
  for (const folder of [inner, other]) await mkdir(folder);
  for (const folder of [outer, other]) await initGitRepo(folder);
  // The app knows a folder by where it really is, so this is no fourth one.
  await symlink(other, join(links, "same"));
  const all = [outer, inner, other, join(links, "same")];
  let harness = await open(all);
  let window = await harness.firstWindow();
  await openNewThread(window);
  const ids = (await getDesktopState(window)).workspaces.map(({ id }) => id);
  expect(ids).toHaveLength(3);
  // The folders can be in another order each time.
  const plus = (at: number) => window.getByRole("button", { name: "New thread in same" }).nth(at);
  const chosen = () => window.locator(".new-thread__workspace").inputValue();
  const place = () => window.locator(".new-thread__environment--active");
  for (const at of ids.keys()) {
    await plus(at).click();
    await expect(fresh(window)).toHaveValue("");
    await expect(place()).toHaveText("Local");
    await fresh(window).fill(`Written for ${await chosen()}`);
    if ((await chosen()) === ids[1])
      await window.getByRole("button", { name: "Worktree", exact: true }).click();
  }
  await harness.close();
  const kept = (await drafts()) as (Kept & { readonly rootWorkspaceId: string })[];
  expect(kept.map(({ rootWorkspaceId }) => rootWorkspaceId).sort()).toEqual([...ids].sort());
  for (const { prompt, rootWorkspaceId } of kept)
    expect(prompt).toBe(`Written for ${rootWorkspaceId}`);

  harness = await open(all);
  window = await harness.firstWindow();
  await openNewThread(window);
  for (const at of ids.keys()) {
    await plus(at).click();
    await expect.poll(async () => fresh(window).inputValue()).toBe(`Written for ${await chosen()}`);
    await expect(place()).toHaveText((await chosen()) === ids[1] ? "Worktree" : "Local");
  }
  await harness.close();
});

test("a picked file lands only on the message it was picked for", async () => {
  const { folders, open } = await mac("first", "second");
  const notes = join(folders[0]!, "notes.txt");
  await writeFile(notes, "notes");
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    const plus = (folder: string) =>
      window.getByRole("button", { name: `New thread in ${folder}` });
    const pick = async () => {
      const asked = window.waitForEvent("filechooser");
      await window.getByRole("button", { name: "Attach files" }).click();
      return asked;
    };
    await openNewThread(window);
    await plus("first").click();
    await fresh(window).fill("Words for the first");
    const chooser = await pick();
    await plus("second").click();
    await expect(fresh(window)).toHaveValue("");
    await chooser.setFiles(notes);
    await expect(window.locator(".new-thread")).toContainText("was not ready before");
    await expect(attached(window)).toHaveCount(0);
    await plus("first").click();
    await expect(fresh(window)).toHaveValue("Words for the first");
    await (await pick()).setFiles(notes);
    await expect(attached(window)).toHaveCount(1);
  } finally {
    await harness.close();
  }
});

test("a message does not start without a picture that is still being read", async () => {
  const { open } = await mac("reading");
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    await openNewThread(window);
    await fresh(window).fill("Look at this");
    const goOn = await holdDecoding(window);
    await pasteTinyPng(window, "shot.png", "new-thread-composer");
    await window.getByRole("button", { name: "Start thread" }).click();
    await expect(window.locator(".new-thread")).toContainText("still being read");
    await goOn();
    await expect(attached(window)).toHaveCount(1);
    await expect(window.locator(".new-thread")).not.toContainText("still being read");
    await window.getByRole("button", { name: "Start thread" }).click();
    await expect(window.getByTestId("transcript")).toContainText("Look at this");
    await expect(window.getByTestId("transcript").locator("img")).toHaveCount(1);
  } finally {
    await harness.close();
  }
});

for (const how of [
  "another folder is removed",
  "a worktree is removed",
  "its folder is opened once more by a link",
] as const)
  test(`what is typed in a thread stays when ${how}`, async () => {
    const { folders, open } = await mac("first", "second");
    await writeFile(join(folders[1]!, "a.txt"), "a");
    await initGitRepo(folders[1]!);
    await commitAllInGitRepo(folders[1]!, "a");
    const harness = await open();
    try {
      const window = await harness.firstWindow();
      const { workspaces } = await getDesktopState(window);
      const [own, other] = ["first", "second"].map((name) =>
        workspaces.find((folder) => folder.name === name)!,
      );
      await createNamedThread(window, "Drafted", { workspaceName: "first" });
      const composer = window.getByTestId("composer");
      await composer.fill("Not sent yet");
      const draft = async () => (await getDesktopState(window)).composerDraft;
      await expect.poll(draft).toBe("Not sent yet");
      if (how === "another folder is removed")
        await window.evaluate((id) => globalThis.window.piApp!.removeWorkspace(id), other!.id);
      else if (how === "a worktree is removed") {
        await window.evaluate(
          (workspaceId) => globalThis.window.piApp!.createWorktree({ workspaceId }),
          other!.id,
        );
        await selectSession(window, "Drafted");
        const [worktree] = (await getDesktopState(window)).worktreesByWorkspace[other!.id]!;
        await window.evaluate((input) => globalThis.window.piApp!.removeWorktree(input), {
          workspaceId: other!.id,
          worktreeId: worktree!.id,
        });
      } else {
        const link = join(await makeWorkspace("links"), "link");
        await symlink(own!.path, link);
        await window.evaluate((path) => globalThis.window.piApp!.addWorkspacePath(path), link);
      }
      await createNamedThread(window, "Another", { workspaceName: "first" });
      await expect(composer).toHaveValue("");
      await selectSession(window, "Drafted");
      await expect(composer).toHaveValue("Not sent yet");
    } finally {
      await harness.close();
    }
  });

/** As a person does it, with the menu beside the folder. */
async function removeFolder(window: Page, name: string): Promise<void> {
  await window.getByRole("button", { name: `Workspace actions for ${name}` }).click();
  const asked = window.waitForEvent("dialog").then((dialog) => dialog.accept());
  const menu = window.locator(".workspace-menu");
  await Promise.all([asked, menu.getByRole("button", { name: "Remove", exact: true }).click()]);
  await expect(window.getByRole("button", { name: `Workspace actions for ${name}` })).toHaveCount(
    0,
  );
}

test("what is typed in a thread comes back with its folder, and only what is still wanted", async () => {
  test.setTimeout(90_000);
  const { folders, inData, open, saved } = await mac("stays", "goes");
  const [stays, goes] = folders as [string, string];
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    const composer = () => window.getByTestId("composer");
    const write = async (title: string, name: string, text: string) => {
      await createNamedThread(window, title, { workspaceName: name });
      await composer().fill(text);
      await expect.poll(saved).toContain(text);
    };
    /** The threads that pictures are kept for. */
    const withPicture = async () => {
      const files = (await readdir(inData("attachments"))).filter((name) => name.endsWith(".json"));
      const kept = files.map((name) => readFile(join(inData("attachments"), name), "utf8"));
      const isKept = (await Promise.all(kept)).map((text) => text.includes(TINY_PNG_BASE64));
      return files.filter((_, at) => isKept[at]).map((name) => decodeURIComponent(name));
    };
    await write("Other", "stays", "Written in the other folder");
    await write("Deleted", "goes", "Written in a thread that is deleted");
    await pasteTinyPng(window, "composer");
    await expect(attached(window)).toHaveCount(1);
    await write("Cleared", "goes", "Written and cleared");
    await composer().fill("");
    await expect.poll(saved).not.toContain("Written and cleared");
    await write("Drafted", "goes", "Not sent yet");
    await pasteTinyPng(window, "composer");
    await expect(attached(window)).toHaveCount(1);
    await expect.poll(withPicture).toHaveLength(2);
    await chooseThreadGrouping(window, "workspace");
    const { workspaces } = await getDesktopState(window);
    const deleted = workspaces
      .flatMap(({ sessions }) => sessions)
      .find(({ title }) => title === "Deleted")!;

    await removeFolder(window, "goes");
    await selectSession(window, "Other");
    await expect(composer()).toHaveValue("Written in the other folder");
    await window.evaluate((path) => globalThis.window.piApp!.addWorkspacePath(path), goes);
    await selectSession(window, "Drafted");
    await expect(composer()).toHaveValue("Not sent yet");
    await expect(attached(window)).toHaveCount(1);

    // And the app is closed before it is added again, and one of its threads deleted elsewhere.
    await removeFolder(window, "goes");
    await harness.close();
    const ofPi = inData("agent/sessions");
    const files = await readdir(ofPi, { recursive: true });
    const [file] = files.filter((name) => name.includes(deleted.id));
    await rm(join(ofPi, file!));
    harness = await open([stays]);
    window = await harness.firstWindow();
    await selectSession(window, "Other");
    await expect(composer()).toHaveValue("Written in the other folder");
    await expect(window.locator(".session-row__select", { hasText: "Drafted" })).toHaveCount(0);
    await window.evaluate((path) => globalThis.window.piApp!.addWorkspacePath(path), goes);
    await selectSession(window, "Cleared");
    await expect(composer()).toHaveValue("");
    await selectSession(window, "Drafted");
    await expect(composer()).toHaveValue("Not sent yet");
    await expect(attached(window)).toHaveCount(1);
    await expect.poll(saved).not.toContain("Written in a thread that is deleted");
    await expect.poll(withPicture).toEqual([expect.not.stringContaining(deleted.id)]);
  } finally {
    await harness.close();
  }
});

test("what is typed in a thread goes with its worktree", async () => {
  const { folders, inData, open, saved } = await mac("first");
  await writeFile(join(folders[0]!, "a.txt"), "a");
  await initGitRepo(folders[0]!);
  await commitAllInGitRepo(folders[0]!, "a");
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    const [own] = (await getDesktopState(window)).workspaces;
    await window.evaluate(
      (workspaceId) => globalThis.window.piApp!.createWorktree({ workspaceId }),
      own!.id,
    );
    const { worktreesByWorkspace, workspaces } = await getDesktopState(window);
    const [worktree] = worktreesByWorkspace[own!.id]!;
    await createNamedThread(window, "Drafted", {
      workspaceName: workspaces.find(({ id }) => id !== own!.id)!.name,
    });
    await window.getByTestId("composer").fill("Only for the worktree");
    await pasteTinyPng(window, "composer");
    await expect(attached(window)).toHaveCount(1);
    await expect.poll(saved).toContain("Only for the worktree");
    await expect.poll(() => readdir(inData("attachments"))).not.toEqual([]);
    await window.evaluate((input) => globalThis.window.piApp!.removeWorktree(input), {
      workspaceId: own!.id,
      worktreeId: worktree!.id,
    });
    await expect.poll(saved).not.toContain("Only for the worktree");
    await expect.poll(() => readdir(inData("attachments"))).toEqual([]);
  } finally {
    await harness.close();
  }
});

for (const then of ["something else is typed", "it is sent"] as const)
  test(`a click on the open thread brings nothing old back into its box when ${then}`, async () => {
    const { open, server } = await mac("clicked");
    const harness = await open();
    try {
      const window = await harness.firstWindow();
      await createNamedThread(window, "Open");
      const composer = window.getByTestId("composer");
      await composer.fill("From before");
      await expect
        .poll(async () => (await getDesktopState(window)).composerDraft)
        .toBe("From before");
      await holdTimers(window);
      const goOn = await holdClick(harness);
      await clickSession(window, "Open");
      const isSent = then === "it is sent";
      if (isSent) await composer.press("Enter");
      else await composer.fill("Typed since");
      await expect(composer).toHaveValue(isSent ? "" : "Typed since");
      await goOn();
      // The page has main's answer to the click before the one to this, and has drawn it.
      await getDesktopState(window);
      await window.evaluate(async () => {
        for (let turn = 0; turn < 10; turn += 1)
          await new Promise((done) => {
            const { port1, port2 } = new MessageChannel();
            port1.onmessage = done;
            port2.postMessage(null);
          });
      });
      await expect(composer).toHaveValue(isSent ? "" : "Typed since");
      if (!isSent) await composer.press("Enter");
      const sent = isSent ? "From before" : "Typed since";
      await expect(window.locator(".timeline-item--user")).toHaveText([sent]);
      const asked = () => server.requests.filter(({ toolNames }) => toolNames.includes("bash"));
      await expect.poll(() => asked().at(-1)?.messages.at(-1)?.content).toBe(sent);
      await expect(composer).toHaveValue("");
    } finally {
      await harness.close();
    }
  });

test("what is typed in a thread while a command still runs is saved on quitting", async () => {
  test.setTimeout(60_000);
  const { extend, open } = await mac("busy");
  await extend(`export default (pi) => pi.registerCommand("wait", {
    description: "Never ends", handler: () => new Promise(() => {}),
  });`);
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, "Busy");
    await window.getByTestId("composer").fill("/wait for it");
    await window.getByTestId("composer").press("Enter");
    await expect(window.getByTestId("composer")).toHaveValue("");
    await window.getByTestId("composer").fill("For when it has ended");
    // Longer than the pause that saves, so one save is already waiting for the command.
    await window.waitForTimeout(1_000);
    await window.getByTestId("composer").fill("For when it has ended, and more");
    await harness.close();

    harness = await open();
    window = await harness.firstWindow();
    await selectSession(window, "Busy");
    await expect(window.getByTestId("composer")).toHaveValue("For when it has ended, and more");
  } finally {
    await harness.close();
  }
});

test("a picture that is ready late does not land in another project's thread", async () => {
  const { open } = await mac("first", "second");
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Of the first", { workspaceName: "first" });
    await createNamedThread(window, "Of the second", { workspaceName: "second" });
    await selectSession(window, "Of the first");
    const goOn = await holdDecoding(window);
    await pasteTinyPng(window);
    await selectSession(window, "Of the second");
    await expect(window.getByTestId("composer")).toBeVisible();
    await goOn();
    await expect(window.locator(".composer__error")).toContainText("was not ready before");
    await expect(attached(window)).toHaveCount(0);
    expect((await getDesktopState(window)).composerAttachments).toEqual([]);
    await pasteTinyPng(window);
    await expect(attached(window)).toHaveCount(1);
  } finally {
    await harness.close();
  }
});

test("only the files of its own folder are offered for a message", async () => {
  const { folders, open } = await mac("first", "second");
  await writeFile(join(folders[0]!, "only-in-first.txt"), "a");
  await writeFile(join(folders[1]!, "only-in-second.txt"), "a");
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    await openNewThread(window);
    const plus = (folder: string) =>
      window.getByRole("button", { name: `New thread in ${folder}` });
    await plus("second").click();
    await expect(folderOf(window)).toHaveText("second");
    // The first folder is so large that its list is only ready after the next one.
    const goOn = await holdFilesWith(harness, "only-in-first.txt");
    await plus("first").click();
    await expect(folderOf(window)).toHaveText("first");
    await fresh(window).fill("@");
    await expect(window.locator("body")).not.toContainText("only-in-second.txt");
    await plus("second").click();
    await fresh(window).fill("@");
    await expect(window.locator("body")).toContainText("only-in-second.txt");
    await goOn();
    await window.evaluate(() => globalThis.window.piApp!.getState());
    await fresh(window).fill("@only");
    await expect(window.locator("body")).toContainText("only-in-second.txt");
    await expect(window.locator("body")).not.toContainText("only-in-first.txt");
  } finally {
    await harness.close();
  }
});

test("a message that cannot be read any more is not passed over in silence", async () => {
  test.setTimeout(60_000);
  const { open, drafts, inDraft } = await mac("damaged");
  let harness = await open();
  let window = await harness.firstWindow();
  await openNewThread(window);
  await fresh(window).fill("Words that get damaged");
  await harness.close();
  const [{ draftId }] = (await drafts()) as [Kept];
  await writeFile(inDraft(draftId, "draft.json"), "{half");
  await writeFile(inDraft(draftId, "draft.json.bak"), "{half");
  harness = await open();
  try {
    window = await harness.firstWindow();
    await openNewThread(window);
    const page = window.locator(".new-thread");
    await expect(page).toContainText("A first message that was kept here cannot be read");
    await expect(fresh(window)).toHaveValue("");
    expect(await readFile(inDraft(draftId, "draft.json"), "utf8")).toBe("{half");
  } finally {
    await harness.close();
  }
});
