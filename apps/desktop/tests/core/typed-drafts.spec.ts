import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  clickSession,
  createNamedThread,
  dropFilesOnComposer,
  emitTestSessionEvents,
  getDesktopState,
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
const badge = (window: Page, index: number) =>
  window.locator(".new-thread__hint .model-selector__badge").nth(index);

/** One Mac with its folders, on which the app is opened again and again. */
async function mac(...names: readonly string[]) {
  const userDataDir = await makeUserDataDir();
  const folders = await Promise.all(names.map((name) => makeWorkspace(name)));
  let launch = {};
  return {
    folders,
    /** A model that answers as the test says, and an extension of the person's own. */
    answers: async (reply: ScriptedReply, extension = "export default () => {};") => {
      const server = await startScriptedOpenAiServer(({ toolNames }) =>
        toolNames.includes("bash") ? reply : { text: "Title" },
      );
      const agentDir = join(userDataDir, "agent");
      const model = "scripted-test/scripted";
      await seedAgentDir(agentDir, {
        withOpenAiAuth: false,
        withDefaultModel: false,
        enabledModels: [model],
      });
      const files = {
        "settings.json": JSON.stringify({
          defaultProvider: "scripted-test",
          defaultModel: "scripted",
          enabledModels: [model],
        }),
        "models.json": JSON.stringify({
          providers: {
            "scripted-test": {
              baseUrl: server.baseUrl,
              api: "openai-completions",
              apiKey: "unused",
              models: [{ id: "scripted", input: ["text", "image"] }],
            },
          },
        }),
        "extensions/own.ts": extension,
      };
      await mkdir(join(agentDir, "extensions"), { recursive: true });
      for (const [name, text] of Object.entries(files)) await writeFile(join(agentDir, name), text);
      launch = {
        agentDir,
        scrubProviderEnv: true,
        envOverrides: { MAHORAGA_LEVEL: "drive" },
      };
      return server;
    },
    open: (initialWorkspaces: readonly string[] = folders) =>
      launchDesktop(userDataDir, { ...launch, initialWorkspaces, testMode: "background" }),
    saved: () => readFile(join(userDataDir, "ui-state.json"), "utf8"),
    /** Everything kept of new threads that were not started. */
    kept: () =>
      readdir(join(userDataDir, "new-thread-drafts"), { recursive: true }).catch(() => []),
    drafts: async () => {
      const root = join(userDataDir, "new-thread-drafts");
      const texts = (await readdir(root)).map((id) =>
        readFile(join(root, id, "draft.json"), "utf8"),
      );
      return (await Promise.all(texts)).map((text) => JSON.parse(text) as { savedAt: number });
    },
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

async function kill(harness: DesktopHarness): Promise<void> {
  const app = harness.electronApp.process();
  const gone = new Promise((resolve) => app.once("exit", resolve));
  app.kill("SIGKILL");
  await gone;
}

test("the first message of a new thread comes back once, and nothing of it stays once it is sent", async () => {
  test.setTimeout(120_000);
  const { open, kept } = await mac("first-folder", "second-folder");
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
  await pick(window, 0, "GPT-4o");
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
  const { open, drafts } = await mac("no-repository");
  const harness = await open();
  try {
    const window = await harness.firstWindow();
    await openNewThread(window);
    // This folder has no Git, which a worktree needs.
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
    await expect(window.getByTestId("transcript")).toContainText(text);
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
  const { folders, open, drafts } = await mac("stays", "goes");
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

  harness = await open([folders[0]!]);
  window = await harness.firstWindow();
  await openNewThread(window);
  await window.locator(".new-thread__workspace").selectOption({ label: "stays" });
  await expect(window.locator(".new-thread")).not.toContainText("folder this was written for");
  await expect(fresh(window)).toHaveValue(text);
  await expect(badge(window, 1)).toHaveText(level);
  await expect(window.locator(".composer-attachment")).toHaveCount(1);
  await window.getByRole("button", { name: "Start thread" }).click();
  await expect(window.getByTestId("composer")).toBeVisible();
  await harness.close();
});

test("a first message that never arrived is not taken for a later one that did", async () => {
  test.setTimeout(90_000);
  const { answers, open, kept } = await mac("swallowed");
  // The person's own extension answers the first message itself, so Pi never saves it.
  const server = await answers(
    { text: "Answered." },
    `export default (pi) => pi.on("input", ({ text }) =>
      text.includes("swallowed") ? { action: "handled" } : undefined);`,
  );
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    await openNewThread(window);
    await pasteTinyPng(window, "shot.png", "new-thread-composer");
    await fresh(window).fill("This one is swallowed");
    await window.getByRole("button", { name: "Start thread" }).click();
    const composer = window.getByTestId("composer");
    const stop = window.getByRole("button", { name: "Stop run", exact: true });
    await expect(composer).toBeVisible();
    // The app waits for an answer that this extension never lets Pi begin.
    await stop.click();
    await expect(stop).toHaveCount(0);
    await composer.fill("A different one gets through");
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
    await server.close();
  }
});

test("a first message is only in its thread after the app is killed while it answers", async () => {
  test.setTimeout(90_000);
  const { answers, open, kept } = await mac("killed");
  const server = await answers({ tool: "bash", args: { command: "sleep 60" } });
  const text = "Answer this slowly";
  let harness = await open();
  try {
    let window = await harness.firstWindow();
    await openNewThread(window);
    await pasteTinyPng(window, "shot.png", "new-thread-composer");
    await fresh(window).fill(text);
    await window.getByRole("button", { name: "Start thread" }).click();
    await expect(window.getByTestId("transcript")).toContainText("sleep 60");
    // The turn has not ended, so nobody has looked for the message yet.
    expect(await kept()).not.toEqual([]);
    await kill(harness);

    harness = await open();
    window = await harness.firstWindow();
    await expect.poll(kept).toEqual([]);
    await expect(window.getByTestId("transcript")).toContainText(text);
    await openNewThread(window);
    await expect(fresh(window)).toHaveValue("");
  } finally {
    await harness.close();
    await server.close();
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
      // Both pages were asked for, and either can come out on top.
      if (leaves) await clickSession(window, "New thread");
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
