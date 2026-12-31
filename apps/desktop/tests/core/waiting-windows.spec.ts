import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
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
 * do then. Two other files make it ask before each change of the branch, and hold up the start of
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

/** Starts a command of the extension, which then works until `finish`. */
async function start(command: "/ask" | "/work") {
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
  ["the ×", () => forkWindow().getByRole("button", { name: "Close fork modal" }).click()],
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
