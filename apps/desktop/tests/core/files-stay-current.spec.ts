import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  installIpcInvokeControl,
  makeGitWorkspace,
  makeWorkspace,
  readIpcInvokeControl,
  selectSidePanel,
} from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";
import type { ScriptedChatRequest, ScriptedReply } from "../helpers/scripted-openai-server";

const LIST_FILES = "pi-gui:list-workspace-files";
const REVEAL_FILE = "pi-gui:reveal-workspace-file";

/** Writes `<name>.txt` into the folder that "Write <folder>/<name>" names, then says "Done". */
function writer({ messages, toolNames }: ScriptedChatRequest): ScriptedReply {
  if (!toolNames.includes("write")) return { text: "A title" };
  const at = messages.map(({ role }) => role).lastIndexOf("user");
  const path = /Write (\S+)/.exec(messages[at]?.content ?? "")?.[1];
  const isWritten = messages.slice(at).some(({ role }) => role === "tool");
  return path && !isWritten
    ? { tool: "write", args: { path, content: `new words in ${path}\n` } }
    : { text: `Done: ${path}` };
}

async function letAgentWrite(window: Page, path: string): Promise<void> {
  await window.getByTestId("composer").fill(`Write ${path}`);
  await window.getByTestId("composer").press("Enter");
  await expect(window.getByTestId("transcript")).toContainText(`Done: ${path}`);
  await expect(window.getByTestId("send")).not.toHaveAttribute("aria-label", "Stop run");
}

const tree = (window: Page) => window.getByTestId("file-workbench-tree");
const file = (window: Page, path: string) => tree(window).locator(`[data-file-path="${path}"]`);

async function makeFolder(name: string, make: (name: string) => Promise<string>): Promise<string> {
  const folder = await make(name);
  await mkdir(join(folder, "notes"));
  await writeFile(join(folder, "notes", "old.txt"), "old words\n");
  await mkdir(join(folder, "plans"));
  await writeFile(join(folder, "plans", "later.txt"), "later\n");
  return folder;
}

for (const [kind, make] of [
  ["without Git", makeWorkspace],
  ["with Git", makeGitWorkspace],
] as const) {
  test(`Files and @ know a new file as soon as the turn is over, ${kind}`, async () => {
    test.setTimeout(90_000);
    const { launch, server, workspace } = await scriptedApp("stay-current", writer, (name) =>
      makeFolder(name, make),
    );
    const harness = await launch("drive");
    try {
      const window = await harness.firstWindow();
      await createNamedThread(window, "Current");
      const composer = window.getByTestId("composer");
      const menu = window.getByTestId("mention-menu");
      // The list from before the turn is known by now.
      await composer.pressSequentially("@old");
      await expect(menu).toContainText("old.txt");

      await letAgentWrite(window, "first.txt");
      await composer.pressSequentially("@first");
      await expect(menu).toContainText("first.txt");
      await composer.fill("");

      await letAgentWrite(window, "notes/second.txt");
      await selectSidePanel(window, "Files");
      await expect(file(window, "first.txt")).toBeVisible();
      await tree(window).getByRole("button", { name: "notes" }).click();
      await expect(file(window, "notes/second.txt")).toBeVisible();

      // Not the agent but another program made these, while Files was away.
      await selectSidePanel(window, "Review");
      await writeFile(join(workspace, "notes", "third.txt"), "three\n");
      await rm(join(workspace, "first.txt"));
      await selectSidePanel(window, "Files");
      await expect(file(window, "notes/third.txt")).toBeVisible();
      await expect(file(window, "first.txt")).toHaveCount(0);

      // So does "Go to file".
      await writeFile(join(workspace, "fourth.txt"), "four\n");
      await window.keyboard.press(desktopShortcut("P"));
      await window.keyboard.type("fourth");
      await expect(
        window.getByTestId("command-palette").getByRole("option", { name: /fourth\.txt/ }),
      ).toBeVisible();
    } finally {
      await harness.close();
      await server.close();
    }
  });
}

test("a new list takes nothing away: no flicker, and what is open stays open", async () => {
  test.setTimeout(90_000);
  const { launch, server } = await scriptedApp("stay-calm", writer, (name) =>
    makeFolder(name, makeWorkspace),
  );
  const harness = await launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Calm");
    await selectSidePanel(window, "Files");
    await tree(window).getByRole("button", { name: "plans" }).click();
    await tree(window).getByRole("button", { name: "notes" }).click();
    await file(window, "notes/old.txt").click();
    const page = window.getByTestId("file-workbench-preview");
    await expect(page).toContainText("old words");

    // Watches every drawing of the panel for a row, a page or a button that goes away for a moment.
    const row = await file(window, "notes/old.txt").elementHandle();
    await window.evaluate(() => {
      const seen: string[] = [];
      Object.assign(globalThis, { seen });
      const panel = document.querySelector('[data-testid="file-workbench"]')!;
      const look = () => {
        if (/Loading/.test(panel.textContent)) seen.push("loading");
        if (!panel.querySelector('[data-testid="file-workbench-preview"]')) seen.push("no page");
        if (!panel.querySelector(".file-workbench__tree-row--selected")) seen.push("no selection");
        if (panel.querySelector('[aria-label="Refresh"]:disabled')) seen.push("button off");
      };
      new MutationObserver(look).observe(panel, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      });
    });
    const seen = () => window.evaluate(() => (globalThis as unknown as { seen: string[] }).seen);

    await letAgentWrite(window, "notes/another.txt");
    await expect(file(window, "notes/another.txt")).toBeVisible();
    // The open page is as new as the list.
    await letAgentWrite(window, "notes/old.txt");
    await expect(page).toContainText("new words in notes/old.txt");
    expect(await seen()).toEqual([]);
    expect(await row!.evaluate((element) => element.isConnected)).toBe(true);

    // The panel comes back as it was left.
    await window.getByTestId("toggle-side-panel").click();
    await expect(window.getByTestId("workbench")).toHaveCount(0);
    await window.getByTestId("toggle-side-panel").click();
    await expect(file(window, "notes/old.txt")).toHaveClass(/--selected/);
    await expect(file(window, "notes/another.txt")).toBeVisible();
    await expect(file(window, "plans/later.txt")).toBeVisible();
  } finally {
    await harness.close();
    await server.close();
  }
});

test("a file that could not be opened elsewhere takes nothing from the next one", async () => {
  const { launch, server } = await scriptedApp("late-open", writer, (name) =>
    makeFolder(name, makeWorkspace),
  );
  const harness = await launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Late");
    await harness.electronApp.evaluate(({ ipcMain }, channel) => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(
        channel,
        () =>
          new Promise((_, reject) => {
            Object.assign(globalThis, { failOpen: () => reject(new Error("No app for it")) });
          }),
      );
    }, REVEAL_FILE);
    await selectSidePanel(window, "Files");
    await tree(window).getByRole("button", { name: "notes" }).click();
    await tree(window).getByRole("button", { name: "plans" }).click();
    const page = window.getByTestId("file-editor");
    const failOpen = async () => {
      await harness.electronApp.evaluate(() =>
        (globalThis as unknown as { failOpen: () => void }).failOpen(),
      );
      // What the page does about it is drawn after this.
      await window.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 50))),
      );
    };

    await file(window, "notes/old.txt").click();
    await expect(page).toContainText("old words");
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await file(window, "plans/later.txt").click();
    await expect(page).toContainText("later");
    await failOpen();
    await expect(page.locator(".file-editor__body")).toHaveText(/later/);

    // The file it was about does say so, as long as it is the open one.
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await failOpen();
    await expect(page).toContainText("No app for it");
  } finally {
    await harness.close();
    await server.close();
  }
});

test("a folder is read when somebody looks, and not again and again", async () => {
  test.setTimeout(90_000);
  const { launch, server, workspace } = await scriptedApp("stay-quiet", writer, (name) =>
    makeFolder(name, makeWorkspace),
  );
  const harness = await launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Quiet");
    const composer = window.getByTestId("composer");
    await composer.pressSequentially("@old");
    await expect(window.getByTestId("mention-menu")).toContainText("old.txt");
    await composer.fill("");
    await installIpcInvokeControl(harness, LIST_FILES, { mode: "passthrough" });
    const readings = async () => (await readIpcInvokeControl(harness, LIST_FILES)).invokeCount;

    // Nobody looks, so nothing is read.
    await letAgentWrite(window, "one.txt");
    expect(await readings()).toBe(0);
    // Once for the @, however long the word gets.
    await composer.pressSequentially("please see @one.txt");
    await expect(window.getByTestId("mention-menu")).toContainText("one.txt");
    expect(await readings()).toBe(1);
    await composer.fill("");
    // Once when Files opens, and once for each turn.
    await selectSidePanel(window, "Files");
    await expect(file(window, "one.txt")).toBeVisible();
    expect(await readings()).toBe(2);
    await letAgentWrite(window, "two.txt");
    await expect(file(window, "two.txt")).toBeVisible();
    expect(await readings()).toBe(3);
    await writeFile(join(workspace, "three.txt"), "three\n");
    await window.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(file(window, "three.txt")).toBeVisible();
    expect(await readings()).toBe(4);
  } finally {
    await harness.close();
    await server.close();
  }
});

test("a filter that finds very many files shows the first and says so", async () => {
  const { launch, server } = await scriptedApp("stay-short", writer, async (name) => {
    const folder = await makeFolder(name, makeWorkspace);
    await Promise.all(
      Array.from({ length: 600 }, (_, index) => writeFile(join(folder, `item-${index}.txt`), "")),
    );
    return folder;
  });
  const harness = await launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Short");
    await selectSidePanel(window, "Files");
    await expect(file(window, "item-599.txt")).toBeAttached();
    const filter = window.getByTestId("file-workbench-filter");
    const explorer = window.getByTestId("file-explorer");
    await filter.fill("item");
    await expect(explorer).toContainText(
      "The first 500 of 600 files. Type more to find the others.",
    );
    await expect(tree(window).locator("[data-file-path]")).toHaveCount(500);
    await filter.fill("item-599");
    await expect(file(window, "item-599.txt")).toBeVisible();
    await expect(explorer).not.toContainText("The first");
  } finally {
    await harness.close();
    await server.close();
  }
});

test("the chosen line of @ stays the chosen one when a newer list comes", async () => {
  test.setTimeout(60_000);
  const { launch, server, workspace } = await scriptedApp("stay-chosen", writer, (name) =>
    makeFolder(name, makeWorkspace),
  );
  await writeFile(join(workspace, "pick-b.txt"), "b\n");
  await writeFile(join(workspace, "pick-c.txt"), "c\n");
  const harness = await launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Chosen");
    const composer = window.getByTestId("composer");
    const menu = window.getByTestId("mention-menu");
    await composer.pressSequentially("@pick");
    await expect(menu).toContainText("pick-b.txt");
    await composer.fill("");
    // The next reading waits until the test lets it go.
    await harness.electronApp.evaluate(({ ipcMain }, channel) => {
      const handlers = (
        ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> }
      )._invokeHandlers;
      const list = handlers.get(channel)!;
      const goes = new Promise<void>((go) => Object.assign(globalThis, { letGo: go }));
      handlers.set(channel, async (...args) => (await goes, list(...args)));
    }, LIST_FILES);
    await writeFile(join(workspace, "pick-a.txt"), "a\n");
    await composer.pressSequentially("@pick");
    await expect(menu).toContainText("pick-b.txt");
    await composer.press("ArrowDown");
    const chosen = menu.locator(".mention-menu__item--active");
    await expect(chosen).toContainText("pick-c.txt");
    await harness.electronApp.evaluate(() =>
      (globalThis as unknown as { letGo: () => void }).letGo(),
    );
    await expect(menu).toContainText("pick-a.txt");
    await expect(chosen).toContainText("pick-c.txt");
    await composer.press("Enter");
    await expect(composer).toHaveValue("@pick-c.txt ");
  } finally {
    await harness.close();
    await server.close();
  }
});
