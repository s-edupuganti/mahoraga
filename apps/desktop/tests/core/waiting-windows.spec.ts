import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { BrowserWindow } from "electron";
import {
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  seedForkSessionFixture,
  selectSession,
  waitForSelectedSessionReady,
  writeProjectExtension,
  type DesktopHarness,
} from "../helpers/electron-app";

/**
 * `/work` goes on until the test takes its file away. `/ask` asks after that, and can have more to
 * do then. `/move` opens a new thread instead. Two other files make it ask before each change of the branch, and hold up the start of
 * each new thread.
 */
const busyExtension = String.raw`
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const untilGone = async (file) => {
  while (existsSync(file)) await new Promise((done) => setTimeout(done, 20));
};

export default function busy(pi) {
  const work = async ({ cwd }) => {
    writeFileSync(join(cwd, "working.txt"), "");
    await untilGone(join(cwd, "working.txt"));
  };
  const ask = async ({ cwd, ui }, title) => {
    const answer = await ui.confirm(title, "It waits for you.");
    appendFileSync(join(cwd, "answers.jsonl"), JSON.stringify([title, answer]) + "\n");
  };
  pi.registerCommand("work", { description: "Works", handler: (_args, ctx) => work(ctx) });
  pi.registerCommand("ask", {
    description: "Works, and then asks",
    handler: async (_args, ctx) => {
      await work(ctx);
      await ask(ctx, "Command. Go on?");
      await untilGone(join(ctx.cwd, "more-work.txt"));
    },
  });
  pi.registerCommand("move", {
    description: "Works, and then opens a new thread",
    handler: async (_args, ctx) => {
      const { cwd } = ctx;
      await work(ctx);
      await ctx.newSession();
      await untilGone(join(cwd, "more-work.txt"));
    },
  });
  pi.on("session_before_tree", async (_event, ctx) => {
    if (existsSync(join(ctx.cwd, "ask-before-branch.txt"))) await ask(ctx, "Branch. Go on?");
  });
  pi.on("session_start", async (_event, { cwd }) => {
    if (!existsSync(join(cwd, "hold-start.txt"))) return;
    writeFileSync(join(cwd, "starting.txt"), "");
    await untilGone(join(cwd, "hold-start.txt"));
  });
}
`;

let harness: DesktopHarness;
let window: Page;
let workspace: string;

test.beforeEach(async () => {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  workspace = await makeWorkspace("waiting-windows");
  await writeProjectExtension(workspace, "busy.ts", busyExtension);
  await seedAgentDir(agentDir);
  const thread = await seedForkSessionFixture(agentDir, workspace);
  harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  window = await harness.firstWindow();
  await selectSession(window, thread.title);
  await waitForSelectedSessionReady(window, thread);
});

test.afterEach(async () => {
  await harness?.close();
});

const file = (name: string) => join(workspace, name);
const question = () => window.getByTestId("extension-dialog");
const yes = () => window.getByTestId("extension-dialog-confirm");
const forkWindow = () => window.getByTestId("fork-modal");
const historyWindow = () => window.getByTestId("tree-modal");
const notice = () => window.getByTestId("extension-notice");
const editor = (page = window) => page.getByTestId("scheduled-task-editor");
const endpointWindow = (page: Page) => page.getByTestId("custom-endpoint-dialog");

/** Starts a command of the extension, which then works until `finish`. */
async function start(command: "/ask" | "/move" | "/work") {
  const composer = window.getByTestId("composer");
  await composer.fill(`${command} `);
  await composer.press("Enter");
  await expect.poll(() => existsSync(file("working.txt"))).toBe(true);
}
const finish = () => rm(file("working.txt"));

/** Fork is pressed, and the app is busy with something else. */
async function fork() {
  const answer = window.locator(".timeline-item--assistant", { hasText: "Second fork answer" });
  await answer.hover();
  await answer.getByTestId("fork-from-message").click();
  await window.getByTestId("fork-modal-confirm").click();
  await expect(forkWindow()).toContainText("Forking…");
}

/** The history window is told to go back to an earlier message. */
async function goBack() {
  const composer = window.getByTestId("composer");
  await composer.fill("/tree");
  await composer.press("Enter");
  await historyWindow().locator(".tree-row__content", { hasText: "Third fork question" }).click();
  await historyWindow().getByRole("button", { name: "Continue" }).click();
  await historyWindow().getByRole("button", { name: "No summary" }).click();
  await historyWindow().getByRole("button", { name: "Switch branch" }).click();
}

/** Writes a task into the open editor and saves it. */
async function save(title: string, page = window) {
  await page.getByTestId("scheduled-task-title").fill(title);
  await page.getByTestId("scheduled-task-instruction").fill("Say hello");
  await page.getByTestId("scheduled-task-save").click();
}

/** Opens the editor for the task of the thread, which is a new one at first. */
async function openTask() {
  await window.getByTestId("thread-header-menu").click();
  await window.locator('[data-thread-action="scheduled-task"]').click();
}
async function saveTask(title: string) {
  await openTask();
  await save(title);
}
const taskTitle = (page = window) => page.getByTestId("scheduled-task-title");

/** A second window of the app, which shows the same thread. */
async function openWindow(): Promise<Page> {
  const opened = harness.electronApp.waitForEvent("window");
  const first = await harness.electronApp.browserWindow(window);
  await first.evaluate(({ webContents }: BrowserWindow) =>
    webContents.sendInputEvent({
      type: "keyDown",
      keyCode: "n",
      modifiers: [process.platform === "darwin" ? "meta" : "control", "shift"],
    }),
  );
  const page = await opened;
  await expect(page.getByTestId("composer")).toBeVisible();
  return page;
}

async function closeAppWindow(page: Page) {
  const appWindow = await harness.electronApp.browserWindow(page);
  const closed = page.waitForEvent("close");
  await appWindow.evaluate((win: BrowserWindow) => win.close());
  await closed;
}

/** Ends once the app has done all that was asked of it before. */
const whenDone = (page: Page) =>
  page.evaluate(async () => {
    await globalThis.window.piApp?.setSidebarCollapsed(false);
  });

/**
 * What `channel` is asked for goes on until the returned function is called, as if it had begun. Or
 * only its `answer` comes that late.
 */
async function holdRequest(channel: string, answer?: "answer") {
  await harness.electronApp.evaluate(
    ({ ipcMain }, { name, isAnswer }) => {
      const { _invokeHandlers: handlers } = ipcMain as unknown as {
        _invokeHandlers: Map<string, (...args: unknown[]) => unknown>;
      };
      const handle = handlers.get(name)!;
      const held = new Promise<void>((resolve) => Object.assign(globalThis, { goOn: resolve }));
      handlers.set(name, async (...args) => {
        if (!isAnswer) await held;
        const answer = await handle(...args);
        await held;
        return answer;
      });
    },
    { name: channel, isAnswer: answer !== undefined },
  );
  return () =>
    harness.electronApp.evaluate(() =>
      (globalThis as typeof globalThis & { goOn: () => void }).goOn(),
    );
}

/**
 * Puts the moment from which a window at work counts as one that waits into the hands of the test.
 * Returns what brings it about.
 */
async function holdWait() {
  await window.evaluate(() => {
    const set = globalThis.setTimeout;
    const later = (then: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms !== 400) return set.call(globalThis, then, ms, ...rest);
      Object.assign(globalThis, { setTimeout: set, endWait: then });
      return -1;
    };
    Object.assign(globalThis, { setTimeout: later });
  });
  return () =>
    window.evaluate(() => (globalThis as typeof globalThis & { endWait: () => void }).endWait());
}

const threads = async () =>
  (await getDesktopState(window)).workspaces.flatMap(({ sessions }) => sessions).length;

const tasks = async (page = window) =>
  (await getDesktopState(page)).scheduledTasks.map(({ title }) => title);

async function answers(): Promise<readonly unknown[]> {
  if (!existsSync(file("answers.jsonl"))) return [];
  const lines = (await readFile(file("answers.jsonl"), "utf8")).trim().split("\n");
  return lines.map((line) => JSON.parse(line) as unknown);
}

test("a command's question comes in front of the fork window that waits for it", async () => {
  await start("/ask");
  await fork();
  await finish();

  // A click that something else is in front of never arrives.
  await expect(question()).toBeFocused();
  await expect(question()).toHaveAttribute("data-ready", "true");
  await yes().click();
  await expect.poll(answers).toEqual([["Command. Go on?", true]]);

  await expect(forkWindow()).toHaveCount(0);
  await expect.poll(threads).toBe(2);
  await expect(window.getByTestId("transcript")).not.toContainText("Third fork question");
});

test("a command's question comes in front of the history window that waits for it", async () => {
  await start("/ask");
  await goBack();
  await finish();

  await expect(question()).toBeFocused();
  await expect(question()).toHaveAttribute("data-ready", "true");
  await yes().click();
  await expect.poll(answers).toEqual([["Command. Go on?", true]]);

  await expect(historyWindow()).toHaveCount(0);
  await expect(window.getByTestId("composer")).toHaveValue("Third fork question");
});

test("a question about the change of the branch comes in front of the history window", async () => {
  await writeFile(file("ask-before-branch.txt"), "");
  await goBack();

  await expect(question()).toBeFocused();
  await expect(question()).toHaveAttribute("data-ready", "true");
  await yes().click();
  await expect.poll(answers).toEqual([["Branch. Go on?", true]]);

  await expect(historyWindow()).toHaveCount(0);
  await expect(window.getByTestId("composer")).toHaveValue("Third fork question");
});

test("after the answer the window goes on waiting, and a stray key does not close it", async () => {
  await writeFile(file("more-work.txt"), "");
  await start("/ask");
  await fork();
  await finish();
  await expect(question()).toHaveAttribute("data-ready", "true");
  await window.keyboard.press("Tab");
  await window.keyboard.press("Tab");
  await window.keyboard.press("Enter");
  await expect.poll(answers).toEqual([["Command. Go on?", true]]);
  await expect(question()).toHaveCount(0);

  await expect(forkWindow()).toBeFocused();
  await window.keyboard.press("Enter");
  await window.keyboard.press("Space");
  await expect(forkWindow()).toContainText("Forking…");
  await rm(file("more-work.txt"));
  await expect(forkWindow()).toHaveCount(0);
  await expect.poll(threads).toBe(2);
});

for (const [way, close] of [
  ["Escape", () => window.keyboard.press("Escape")],
  ["Cancel", () => forkWindow().getByRole("button", { name: "Cancel" }).click()],
  ["the ×", () => forkWindow().getByRole("button", { name: "Close fork window" }).click()],
  ["a click beside it", () => window.mouse.click(200, 300)],
] as const)
  test(`closing the fork window with ${way} while it waits forks nothing and says so`, async () => {
    await start("/work");
    await fork();
    await close();

    await expect(forkWindow()).toHaveCount(0);
    await expect(notice()).toHaveText("Nothing was forked.");
    await expect(window.getByTestId("composer")).toBeFocused();

    await finish();
    // The next one goes through, and is the only one. What was said of the first one is gone.
    await fork();
    expect(await notice().count()).toBe(0);
    await expect(forkWindow()).toHaveCount(0);
    await expect.poll(threads).toBe(2);
  });

test("closing the history window while it waits changes nothing and says so", async () => {
  await start("/work");
  await goBack();
  await window.keyboard.press("Escape");

  await expect(historyWindow()).toHaveCount(0);
  await expect(notice()).toHaveText("The branch was not switched.");
  await expect(window.getByTestId("composer")).toBeFocused();

  await finish();
  await start("/work");
  await finish();
  await expect(window.getByTestId("transcript")).toContainText("Third fork answer");
  await expect(window.getByTestId("composer")).toHaveValue("");
  await expect(notice()).toHaveCount(0, { timeout: 15_000 });
});

test("a fork that has begun is not taken back, and the window says so", async () => {
  await writeFile(file("hold-start.txt"), "");
  await fork();
  await expect.poll(() => existsSync(file("starting.txt"))).toBe(true);
  await window.keyboard.press("Escape");

  await expect(forkWindow()).toContainText("The new thread is already being made.");
  await rm(file("hold-start.txt"));
  await expect(forkWindow()).toHaveCount(0);
  await expect.poll(threads).toBe(2);
  await expect(notice()).toHaveCount(0);
});

test("a question waits under a window that does not wait itself", async () => {
  await start("/ask");
  const answer = window.locator(".timeline-item--assistant", { hasText: "Second fork answer" });
  await answer.hover();
  await answer.getByTestId("fork-from-message").click();
  await finish();
  await expect(question()).toBeVisible();
  await expect(question()).toHaveAttribute("data-ready", "false");
  await expect(window.getByTestId("fork-modal-confirm")).toBeFocused();

  // Most forks are done sooner than this, and nothing has to come in front of those.
  const seemsToWait = await holdWait();
  await window.getByTestId("fork-modal-confirm").click();
  await expect(forkWindow()).toContainText("Forking…");
  await window.evaluate(async () => {
    for (let frames = 0; frames < 4; frames += 1)
      await new Promise<unknown>((done) => requestAnimationFrame(done));
  });
  await expect(question()).toHaveAttribute("data-ready", "false");
  await expect(forkWindow()).toBeFocused();

  // Once the fork waits too, the question is what everything waits for.
  await seemsToWait();
  await expect(question()).toBeFocused();
  await expect(question()).toHaveAttribute("data-ready", "true");
  await yes().click();
  await expect(forkWindow()).toHaveCount(0);
  await expect.poll(threads).toBe(2);
});

test("a question in front of a window that waits still waits under the command window", async () => {
  await start("/ask");
  await fork();
  await finish();
  await expect(question()).toHaveAttribute("data-ready", "true");

  await window.keyboard.press("ControlOrMeta+K");
  await expect(window.getByTestId("command-palette-input")).toBeFocused();
  await expect(question()).toHaveAttribute("data-ready", "false");
  await window.keyboard.press("Escape");
  await expect(question()).toBeFocused();
  await window.keyboard.press("Escape");
  await expect.poll(answers).toEqual([["Command. Go on?", false]]);
  await expect(forkWindow()).toHaveCount(0);
});

test("a window that ends its wait with an error is in front again and has the keyboard", async () => {
  await harness.electronApp.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("pi-gui:navigate-session-tree");
    ipcMain.handle(
      "pi-gui:navigate-session-tree",
      () =>
        new Promise((_resolve, reject) =>
          Object.assign(globalThis, { fail: () => reject(new Error("No such message")) }),
        ),
    );
  });
  await start("/ask");
  await goBack();
  await finish();
  await expect(question()).toBeFocused();

  await harness.electronApp.evaluate(() =>
    (globalThis as typeof globalThis & { fail: () => void }).fail(),
  );
  await expect(window.getByTestId("tree-modal-error")).toContainText("No such message");
  await expect(question()).toHaveAttribute("data-ready", "false");
  await expect(historyWindow().locator(":focus")).toHaveCount(1);
  // Back to the messages, out of the window, and only then a no to the question.
  await window.keyboard.press("Escape");
  await window.keyboard.press("Escape");
  await expect(historyWindow()).toHaveCount(0);
  await expect(question()).toBeFocused();
  expect(await answers()).toEqual([]);
  await window.keyboard.press("Escape");
  await expect.poll(answers).toEqual([["Command. Go on?", false]]);
});

test("closing the editor of a task while its save waits saves nothing and says so", async () => {
  await start("/work");
  for (const close of [
    () => window.keyboard.press("Escape"),
    () => editor().getByRole("button", { name: "Cancel" }).click(),
    () => editor().getByRole("button", { name: "Close" }).click(),
    () => window.mouse.click(200, 300),
  ]) {
    await saveTask("Not this one");
    await expect(window.getByTestId("scheduled-task-save")).toBeDisabled();
    await close();
    await expect(editor()).toHaveCount(0);
    await expect(notice()).toHaveText("The task was not saved.");
    // What was written is still there.
    await openTask();
    await expect(taskTitle()).toHaveValue("Not this one");
    await expect(editor()).toContainText("It is not saved yet.");
    await window.keyboard.press("Escape");
  }

  // The next one goes through, and is the only one.
  await saveTask("This one");
  await finish();
  await expect(editor()).toHaveCount(0);
  expect(await tasks()).toEqual(["This one"]);

  await start("/work");
  await saveTask("Another title");
  await window.keyboard.press("Escape");
  await expect(editor()).toHaveCount(0);
  await finish();
  await whenDone(window);
  expect(await tasks()).toEqual(["This one"]);
  await openTask();
  await expect(taskTitle()).toHaveValue("Another title");
  await expect(editor()).toContainText("The changes are not saved yet.");
});

test("a command's question comes in front of the editor of a task that waits for it", async () => {
  await start("/ask");
  await saveTask("After the answer");
  await finish();

  await expect(question()).toBeFocused();
  await expect(question()).toHaveAttribute("data-ready", "true");
  await yes().click();
  await expect.poll(answers).toEqual([["Command. Go on?", true]]);
  await expect(editor()).toHaveCount(0);
  await expect.poll(tasks).toEqual(["After the answer"]);
});

test("a task that is already being saved is not taken back, and its editor says so", async () => {
  const goOn = await holdRequest("pi-gui:create-scheduled-task");
  await saveTask("Too late");
  await window.keyboard.press("Escape");
  await expect(editor()).toContainText("The task is already being saved.");
  await goOn();
  await expect(editor()).toHaveCount(0);
  expect(await tasks()).toEqual(["Too late"]);
  await expect(notice()).toHaveCount(0);
});

test("a save that is taken back keeps what was written, also beside the same task", async () => {
  const second = await openWindow();
  await second.getByTestId("sidebar-scheduled").click();
  const openSecond = async () => {
    await second.getByTestId("scheduled-task-create").click();
    await second.getByTestId("scheduled-task-setup-manually").click();
  };
  // Both are daily tasks at the same time, whenever the test runs.
  const write = async () => {
    await openSecond();
    await second.getByTestId("scheduled-task-time").fill("09:00");
    await save("Twice", second);
  };
  await write();
  await expect(editor(second)).toHaveCount(0);
  await start("/work");
  await write();
  await second.keyboard.press("Escape");
  await expect(editor(second)).toHaveCount(0);
  await finish();
  await whenDone(second);
  expect(await tasks()).toEqual(["Twice"]);
  // Somebody else makes the same task only then.
  await second.evaluate(async () => {
    const app = globalThis.window.piApp!;
    const [{ title, instruction, schedule, target }] = (await app.getState()).scheduledTasks as [
      Parameters<typeof app.createScheduledTask>[0],
    ];
    await app.createScheduledTask({ title, instruction, schedule, target });
  });
  await openSecond();
  await expect(taskTitle(second)).toHaveValue("Twice");
});

test("a save does not drop what is written in another window meanwhile", async () => {
  const second = await openWindow();
  await second.getByTestId("sidebar-scheduled").click();
  await start("/work");
  await saveTask("The first");
  const openSecond = async () => {
    await second.getByTestId("scheduled-task-create").click();
    await second.getByTestId("scheduled-task-setup-manually").click();
  };
  await openSecond();
  await taskTitle(second).fill("The second");
  await finish();
  await expect(editor()).toHaveCount(0);
  expect(await tasks()).toEqual(["The first"]);
  await second.keyboard.press("Escape");
  await openSecond();
  await expect(taskTitle(second)).toHaveValue("The second");
});

for (const end of ["goes through", "is taken back"])
  test(`a save that ${end} leaves what another window wrote before it`, async () => {
    const second = await openWindow();
    await second.getByTestId("sidebar-scheduled").click();
    const openSecond = async () => {
      await second.getByTestId("scheduled-task-create").click();
      await second.getByTestId("scheduled-task-setup-manually").click();
    };
    await start("/work");
    await openTask();
    await taskTitle().fill("Of the first");
    await window.getByTestId("scheduled-task-instruction").fill("Say hello");
    await openSecond();
    await expect(taskTitle(second)).toHaveValue("Of the first");
    await taskTitle(second).fill("Of the second");
    await second.keyboard.press("Escape");
    await expect(editor(second)).toHaveCount(0);

    await window.getByTestId("scheduled-task-save").click();
    if (end === "is taken back") await window.keyboard.press("Escape");
    else await finish();
    await expect(editor()).toHaveCount(0);
    if (end === "is taken back") await finish();
    await whenDone(window);
    expect(await tasks()).toEqual(end === "is taken back" ? [] : ["Of the first"]);
    await openSecond();
    await expect(taskTitle(second)).toHaveValue("Of the second");
  });

test("a save that is taken back is kept when another window emptied the form before it", async () => {
  const second = await openWindow();
  await second.getByTestId("sidebar-scheduled").click();
  await start("/work");
  await openTask();
  await taskTitle().fill("Of the first");
  await window.getByTestId("scheduled-task-instruction").fill("Say hello");
  await second.getByTestId("scheduled-task-create").click();
  await second.getByTestId("scheduled-task-setup-manually").click();
  await editor(second).getByRole("button", { name: "Start over" }).click();
  await expect(taskTitle(second)).toHaveValue("");

  await window.getByTestId("scheduled-task-save").click();
  await window.keyboard.press("Escape");
  await expect(editor()).toHaveCount(0);
  await finish();
  await whenDone(window);
  await openTask();
  await expect(taskTitle()).toHaveValue("Of the first");
});

test("starting over, or saving a change, leaves what another window wrote since", async () => {
  await saveTask("The task");
  await expect(editor()).toHaveCount(0);
  const second = await openWindow();
  await second.getByTestId("sidebar-scheduled").click();
  const row = second.getByTestId("scheduled-task-row");
  const openSecond = () => row.getByRole("button", { name: "The task" }).first().click();
  const writeSecond = async (title: string) => {
    await openSecond();
    await taskTitle(second).fill(title);
    await second.keyboard.press("Escape");
    await expect(editor(second)).toHaveCount(0);
  };
  await openTask();
  await taskTitle().fill("Of the first");
  await window.keyboard.press("Escape");
  await openTask();
  await writeSecond("Of the second");
  // It is shown first, and then it can be dropped as well.
  const undo = editor().getByRole("button", { name: "Undo the changes" });
  await undo.click();
  await expect(taskTitle()).toHaveValue("Of the second");
  await undo.click();
  await expect(taskTitle()).toHaveValue("The task");

  await taskTitle().fill("The task of the first");
  await writeSecond("Of the second again");
  await window.getByTestId("scheduled-task-save").click();
  await expect(editor()).toHaveCount(0);
  expect(await tasks()).toEqual(["The task of the first"]);
  await openTask();
  await expect(taskTitle()).toHaveValue("Of the second again");
});

test("the form of a task takes no changes while it is saved, and then again", async () => {
  await saveTask("The task");
  await expect(editor()).toHaveCount(0);
  await start("/work");
  await openTask();
  const frequency = window.getByTestId("scheduled-task-frequency");
  await frequency.selectOption("weekly");
  await save("Another title");
  await expect(editor()).toBeFocused();

  // What is written can still be read and copied.
  await taskTitle().click();
  await window.keyboard.press("ControlOrMeta+A");
  await window.keyboard.type("The task");
  await expect(taskTitle()).toHaveValue("Another title");
  expect(await window.evaluate(() => getSelection()?.toString())).toBe("Another title");
  const texts = ["title", "instruction", "time"].map((name) =>
    window.getByTestId(`scheduled-task-${name}`),
  );
  const choices = [
    frequency,
    window.getByTestId("scheduled-task-workspace"),
    editor().getByRole("radio").first(),
    editor().getByRole("button", { name: "Mon", exact: true }),
  ];
  for (const text of texts) await expect(text).not.toBeEditable();
  for (const choice of choices) await expect(choice).toBeDisabled();
  for (const name of ["Cancel", "Close"])
    await expect(editor().getByRole("button", { name })).toBeEnabled();

  await window.keyboard.press("Escape");
  await expect(editor()).toHaveCount(0);
  await finish();
  await whenDone(window);
  await openTask();
  await expect(taskTitle()).toHaveValue("Another title");
  await expect(frequency).toHaveValue("weekly");
  for (const text of texts) await expect(text).toBeEditable();
  for (const choice of choices) await expect(choice).toBeEnabled();
});

test("no second form is opened over the one of a task that is being saved", async () => {
  await start("/work");
  await saveTask("The task");
  await window.keyboard.press("ControlOrMeta+K");
  await window.getByTestId("command-palette-input").fill("Add scheduled task");
  await window.keyboard.press("Enter");
  await expect(window.getByTestId("command-palette-input")).toHaveCount(0);
  await expect(window.getByTestId("scheduled-task-save")).toBeDisabled();
  await finish();
  await expect(editor()).toHaveCount(0);
  expect(await tasks()).toEqual(["The task"]);
});

test("also over the list of tasks it says that a task was not saved", async () => {
  const second = await openWindow();
  await second.getByTestId("sidebar-scheduled").click();
  await second.getByTestId("scheduled-task-create").click();
  await second.getByTestId("scheduled-task-setup-manually").click();
  await start("/work");
  await save("Not this one", second);
  await second.keyboard.press("Escape");
  await expect(editor(second)).toHaveCount(0);
  await expect(second.getByTestId("extension-notice")).toBeInViewport();
  await expect(second.getByTestId("extension-notice")).toHaveText("The task was not saved.");
  await finish();
  await whenDone(second);
  await expect(second.getByTestId("scheduled-tasks-empty")).toBeVisible();
});

test("of two windows that wait, each close takes back what the one in front waits for", async () => {
  await start("/work");
  await fork();
  await expect(forkWindow()).toHaveAttribute("data-waits", "true");
  await window.keyboard.press("ControlOrMeta+K");
  await window.getByTestId("command-palette-input").fill("Add scheduled task");
  await window.keyboard.press("Enter");
  await save("Not this one");

  await window.keyboard.press("Escape");
  await expect(editor()).toHaveCount(0);
  await expect(notice()).toHaveText("The task was not saved.");
  await expect(forkWindow()).toContainText("Forking…");
  await expect(forkWindow()).toBeFocused();
  await window.keyboard.press("Escape");
  await expect(forkWindow()).toHaveCount(0);
  await expect(notice()).toHaveText("Nothing was forked.");
  await finish();
  await whenDone(window);
  expect(await tasks()).toEqual([]);
  expect(await threads()).toBe(1);
});

test("an answer that comes late does not close the editor that was opened since", async () => {
  const goOn = await holdRequest("pi-gui:create-scheduled-task", "answer");
  await start("/work");
  await saveTask("Not this one");
  await window.keyboard.press("Escape");
  await expect(notice()).toHaveText("The task was not saved.");
  await window.getByTestId("thread-header-menu").click();
  await window.locator('[data-thread-action="scheduled-task"]').click();
  await window.getByTestId("scheduled-task-title").fill("Still being written");
  await goOn();
  await finish();
  await whenDone(window);
  await expect(window.getByTestId("scheduled-task-title")).toHaveValue("Still being written");
});

/** Another window, in which an endpoint is saved. */
async function saveEndpoint(settings: Page) {
  await settings.getByRole("button", { name: "Add endpoint", exact: true }).click();
  const field = (name: string) => endpointWindow(settings).getByRole("textbox", { name });
  await field("Provider ID").fill("local");
  await field("Base URL").fill("http://127.0.0.1:9/v1");
  await field("Add model ID manually").fill("small");
  await settings.keyboard.press("Enter");
  await endpointWindow(settings).getByRole("button", { name: "Add endpoint" }).click();
}
async function openEndpoints(): Promise<Page> {
  const settings = await openWindow();
  await settings.keyboard.press("ControlOrMeta+,");
  await settings.getByRole("button", { name: "Providers", exact: true }).click();
  return settings;
}
const endpoints = (page: Page) =>
  page.evaluate(async () =>
    (await globalThis.window.piApp!.listCustomProviders()).map(({ providerId }) => providerId),
  );

test("closing the window of an endpoint while it waits saves nothing and says so", async () => {
  const settings = await openEndpoints();
  await start("/work");
  for (const close of [
    () => settings.keyboard.press("Escape"),
    () => endpointWindow(settings).getByRole("button", { name: "Cancel" }).click(),
  ]) {
    await saveEndpoint(settings);
    await close();
    await expect(endpointWindow(settings)).toHaveCount(0);
    await expect(settings.getByText("The endpoint was not saved.")).toBeVisible();
  }
  await finish();
  await whenDone(settings);
  expect(await endpoints(settings)).toEqual([]);

  await saveEndpoint(settings);
  await expect(endpointWindow(settings)).toHaveCount(0);
  await expect(settings.getByText("The endpoint was not saved.")).toHaveCount(0);
  expect(await endpoints(settings)).toEqual(["local"]);
});

test("an answer that comes late does not close the endpoint that was opened since", async () => {
  const settings = await openEndpoints();
  const goOn = await holdRequest("pi-gui:set-custom-provider", "answer");
  await start("/work");
  await saveEndpoint(settings);
  await settings.keyboard.press("Escape");
  await expect(settings.getByText("The endpoint was not saved.")).toBeVisible();
  await settings.getByRole("button", { name: "Add endpoint", exact: true }).click();
  const id = endpointWindow(settings).getByRole("textbox", { name: "Provider ID" });
  await id.fill("still-typing");
  await goOn();
  await finish();
  await whenDone(settings);
  await expect(id).toHaveValue("still-typing");
});

test("an endpoint that is already being saved is not taken back, and its window says so", async () => {
  const settings = await openEndpoints();
  const goOn = await holdRequest("pi-gui:set-custom-provider");
  await saveEndpoint(settings);
  await settings.keyboard.press("Escape");
  await expect(endpointWindow(settings)).toContainText("The endpoint is already being saved.");
  await goOn();
  await expect(endpointWindow(settings)).toHaveCount(0);
  expect(await endpoints(settings)).toEqual(["local"]);
});

for (const [name, channel] of [
  ["a task", "pi-gui:create-scheduled-task"],
  ["an endpoint", "pi-gui:set-custom-provider"],
] as const)
  test(`a save of ${name} that fails just as its window is closed leaves it usable`, async () => {
    const isTask = channel === "pi-gui:create-scheduled-task";
    const page = isTask ? window : await openEndpoints();
    // The page hears that the save failed, and only then that it was too late to take it back.
    await harness.electronApp.evaluate(({ ipcMain }, failing) => {
      let fail = () => {};
      ipcMain.removeHandler(failing);
      ipcMain.handle(
        failing,
        () => new Promise((_resolve, reject) => (fail = () => reject(new Error("No room")))),
      );
      ipcMain.removeHandler("pi-gui:take-back-request");
      ipcMain.handle("pi-gui:take-back-request", async () => {
        fail();
        await new Promise((resolve) => setImmediate(resolve));
        return false;
      });
    }, channel);
    await (isTask ? saveTask("No room for this") : saveEndpoint(page));
    await page.keyboard.press("Escape");
    const open = isTask ? editor() : endpointWindow(page);
    await expect(open).toContainText("No room");
    if (isTask) {
      await expect(taskTitle()).toHaveValue("No room for this");
      await expect(taskTitle()).toBeEditable();
      await expect(page.getByTestId("scheduled-task-frequency")).toBeEnabled();
    }
    await whenDone(page);
    await expect(open).not.toContainText("already being saved");
    await page.keyboard.press("Escape");
    await expect(open).toHaveCount(0);
  });

test("closing the whole window of the app takes back what it waits for", async () => {
  const second = await openWindow();
  await start("/work");
  await fork();
  await closeAppWindow(window);
  await finish();
  await whenDone(second);
  const { workspaces } = await getDesktopState(second);
  expect(workspaces.flatMap(({ sessions }) => sessions)).toHaveLength(1);
});

test("a task that is being saved is kept when the whole window of the app is closed", async () => {
  const second = await openWindow();
  await start("/work");
  await saveTask("Kept");
  await expect(editor()).toBeVisible();
  await closeAppWindow(window);
  await finish();
  await whenDone(second);
  const { scheduledTasks } = await getDesktopState(second);
  expect(scheduledTasks.map(({ title }) => title)).toEqual(["Kept"]);
  // So it is not there again as something that is not saved.
  await second.getByTestId("sidebar-scheduled").click();
  await second.getByTestId("scheduled-task-create").click();
  await second.getByTestId("scheduled-task-setup-manually").click();
  await expect(taskTitle(second)).toHaveValue("");
});

test("a task that is paused stays so when the window of the app is closed after that", async () => {
  await saveTask("Paused");
  await expect(editor()).toHaveCount(0);
  const second = await openWindow();
  await second.getByTestId("sidebar-scheduled").click();
  await start("/work");
  await second.getByRole("button", { name: "Actions for Paused" }).click();
  await second.getByRole("button", { name: "Pause", exact: true }).click();
  await closeAppWindow(second);
  await finish();
  await whenDone(window);
  const { scheduledTasks } = await getDesktopState(window);
  expect(scheduledTasks.map(({ status }) => status)).toEqual(["paused"]);
});

for (const goesOn of [false, true])
  test(`a command that opens another thread${goesOn ? " and goes on" : ""} ends the switch that waits`, async () => {
    if (goesOn) await writeFile(file("more-work.txt"), "");
    const { selectedWorkspaceId, selectedSessionId } = await getDesktopState(window);
    await start("/move");
    await goBack();
    await finish();
    await expect.poll(threads).toBe(2);
    await expect(window.getByTestId("transcript")).not.toContainText("Third fork answer");
    // It still waits, so it stays until somebody closes it or its turn comes.
    if (goesOn) {
      await expect(historyWindow()).toBeFocused();
      await window.keyboard.press("Escape");
    }

    await expect(historyWindow()).toHaveCount(0);
    await expect(notice()).toHaveText("The branch was not switched.");
    await rm(file("more-work.txt"), { force: true });
    await whenDone(window);
    await expect(window.getByTestId("transcript")).not.toContainText("fork answer");
    await window.evaluate(
      async (target) => {
        await globalThis.window.piApp?.selectSession(target);
      },
      { workspaceId: selectedWorkspaceId, sessionId: selectedSessionId },
    );
    await expect(window.getByTestId("transcript")).toContainText("Third fork answer");
  });
