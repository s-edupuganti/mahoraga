import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  makeGitWorkspace,
  openNewThread,
  pasteTinyPng,
  selectSession,
  type DesktopHarness,
} from "../helpers/electron-app";
import { filesAskedFor, scriptedApp } from "../helpers/scripted-app";
import type { ScriptedChatRequest, ScriptedReply } from "../helpers/scripted-openai-server";

/** Creates the files a message asks for, one command after the other. */
function createFiles(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("bash")) return { text: "Thread title" };
  const asked = request.messages.map((message) => message.role).lastIndexOf("user");
  const files = filesAskedFor(request);
  const next = files[request.messages.slice(asked + 1).filter((m) => m.role === "tool").length];
  return next
    ? { tool: "bash", args: { command: `touch ${next}` } }
    : { text: `Done with ${files.join(" and ")}.` };
}

/** Holds back the model's reply that asks for one of the files, while a test sets the scene. */
function holdable() {
  let held: string | undefined;
  let gate: Promise<void> | undefined;
  return {
    reply: async (request: ScriptedChatRequest) => {
      const reply = createFiles(request);
      if (held && "tool" in reply && reply.args.command === `touch ${held}`) await gate;
      return reply;
    },
    hold: (file: string) => {
      let release = () => {};
      held = file;
      gate = new Promise((resolve) => (release = resolve));
      return () => release();
    },
  };
}

const levelMenu = (window: Page) => {
  const root = window.getByTestId("level-menu");
  return {
    root,
    button: window.getByTestId("level-button"),
    choices: root.getByRole("menuitemradio"),
    choice: (name: string) => root.getByRole("menuitemradio", { name, exact: true }),
    more: root.getByRole("menuitem", { name: "More levels…" }),
    toDrive: root.getByRole("dialog", { name: "Let the agent act on its own?" }),
    keep: (name: string) => root.getByRole("button", { name: `Keep ${name}`, exact: true }),
    confirm: root.getByRole("button", { name: "Turn on Drive" }),
  };
};

const levelNow = async (window: Page) => (await getDesktopState(window)).permissionLevel;

const setLevel = (window: Page, level: "talk" | "look" | "write" | "drive") =>
  window.evaluate((next) => globalThis.window.piApp!.setPermissionLevel(next), level);

/** Where the person is: the text and pictures in the box, the caret, the focus and the thread. */
async function place(window: Page) {
  const { activeView, selectedSessionId } = await getDesktopState(window);
  return {
    activeView,
    selectedSessionId,
    pictures: await window.locator(".composer-attachment").count(),
    ...(await window.evaluate(() => {
      const box = document.querySelector<HTMLTextAreaElement>("[data-testid='composer']")!;
      return {
        text: box.value,
        caret: [box.selectionStart, box.selectionEnd],
        focused: document.activeElement === box,
      };
    })),
  };
}

test("the level changes in place, and up to Drive only in a second step", async () => {
  const { workspace, server, launch, ask } = await scriptedApp("level-menu", createFiles);
  const harness = await launch();
  try {
    const window = await harness.firstWindow();
    const menu = levelMenu(window);
    const box = window.getByTestId("composer");
    const transcript = window.getByTestId("transcript");
    const dialog = window.getByTestId("extension-dialog");
    await createNamedThread(window, "In place");

    await box.fill("Half a sentence");
    await pasteTinyPng(window);
    await expect(window.locator(".composer-attachment")).toHaveCount(1);
    await box.focus();
    await window.keyboard.press("Home");
    for (let step = 0; step < 4; step++) await window.keyboard.press("ArrowRight");
    const before = await place(window);
    expect(before).toMatchObject({ caret: [4, 4], focused: true, pictures: 1 });

    await test.step("it shows the level now and a few everyday ones", async () => {
      await expect(menu.button).toHaveAccessibleName("Permission level, Drive: acts on its own");
      await expect(menu.button).toHaveAttribute("aria-expanded", "false");
      await menu.button.click();
      await expect(menu.button).toHaveAttribute("aria-expanded", "true");
      await expect(menu.choices).toHaveCount(3);
      await expect(menu.choice("Drive")).toBeChecked();
      await expect(menu.choice("Talk")).toHaveAccessibleDescription(/^Only chats/);
      await expect(menu.choice("Look")).toHaveAccessibleDescription(/asks before anything else/);
      await expect(menu.choice("Drive")).toHaveAccessibleDescription(
        /can miss some inside scripts/,
      );
      await expect(menu.root).toContainText("in every chat");
      expect(await place(window)).toEqual(before);
    });

    await test.step("going down is one press, and leaves everything else alone", async () => {
      await menu.choice("Look").click();
      await expect(menu.root).toHaveCount(0);
      await expect(menu.button).toHaveText("Look: asks before any change");
      expect(await levelNow(window)).toBe("look");
      expect(await place(window)).toEqual(before);
    });

    await test.step("the new level counts for the next step", async () => {
      await window.locator(".composer-attachment__remove").click();
      await ask(window, "one.txt");
      await expect(dialog).toContainText("needs the write level and you are at look");
      await dialog.getByTestId("extension-dialog-cancel").click();
      await expect(transcript).toContainText("Done with one.txt.");
      expect(existsSync(join(workspace, "one.txt"))).toBe(false);
    });

    await test.step("Drive says what it means first, and can be left as it was", async () => {
      await menu.button.click();
      await menu.choice("Drive").click();
      await expect(menu.toDrive).toHaveAccessibleDescription(
        /run commands, edit files and control the screen.*in every chat/s,
      );
      await expect(menu.choices).toHaveCount(0);
      expect(await levelNow(window)).toBe("look");
      await menu.keep("Look").click();
      await expect(menu.root).toHaveCount(0);
      expect(await levelNow(window)).toBe("look");
      await expect(box).toBeFocused();
    });

    await test.step("the second step gives Drive", async () => {
      await menu.button.click();
      await menu.choice("Drive").click();
      await menu.confirm.click();
      await expect(menu.button).toHaveText("Drive: acts on its own");
      await expect(menu.root).toHaveCount(0);
      await ask(window, "two.txt");
      await expect(transcript).toContainText("Done with two.txt.");
      expect(existsSync(join(workspace, "two.txt"))).toBe(true);
    });

    await test.step("“More levels…” has all six, and stays with them while one of those is on", async () => {
      await menu.button.click();
      await menu.more.click();
      await expect(menu.choices).toHaveCount(6);
      await expect(menu.more).toHaveCount(0);
      await menu.choice("Act").click();
      await expect(menu.button).toHaveText("Act: asks before it takes your mouse");
      await menu.button.click();
      await expect(menu.choices).toHaveCount(6);
      await expect(menu.choice("Act")).toBeChecked();
      await menu.choice("Drive").click();
      await expect(menu.keep("Act")).toBeVisible();
      await window.keyboard.press("Escape");
      await expect(menu.root).toHaveCount(0);
      expect(await levelNow(window)).toBe("act");
    });
  } finally {
    await harness.close();
    await server.close();
  }
});

test("no key or click meant for something else picks a level", async () => {
  const { server, launch } = await scriptedApp("level-menu-keys", createFiles);
  const harness = await launch();
  try {
    const window = await harness.firstWindow();
    const menu = levelMenu(window);
    const box = window.getByTestId("composer");
    await createNamedThread(window, "Keys");
    await setLevel(window, "look");
    await expect(menu.button).toHaveText("Look: asks before any change");

    await test.step("what is typed after a click on the button goes into the box", async () => {
      await menu.button.click();
      await expect(menu.root).toBeVisible();
      await window.keyboard.type("go on");
      await expect(menu.root).toHaveCount(0);
      await expect(box).toHaveValue("go on");
      expect(await levelNow(window)).toBe("look");
      await box.fill("");
    });

    await test.step("a double click is one choice, whatever its second half lands on", async () => {
      await menu.button.click();
      // Where “More levels…” was, Drive is now.
      await menu.more.dblclick();
      await expect(menu.choices).toHaveCount(6);
      await expect(menu.toDrive).toHaveCount(0);
      await menu.choice("Drive").dblclick();
      await expect(menu.toDrive).toBeVisible();
      await menu.confirm.dispatchEvent("click", { detail: 2 });
      await expect(menu.toDrive).toBeVisible();
      expect(await levelNow(window)).toBe("look");
      await window.getByTestId("transcript").click({ position: { x: 5, y: 5 } });
      await expect(menu.root).toHaveCount(0);
    });

    await test.step("a click made before the step before Drive was there does not answer it", async () => {
      // What a second click is while the window is busy: made first, delivered after the step is there.
      const early = await window.evaluateHandle(
        () => new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
      );
      await menu.button.click();
      await menu.choice("Drive").click();
      await expect(menu.toDrive).toBeVisible();
      await menu.confirm.evaluate((confirm, click) => confirm.dispatchEvent(click), early);
      await expect(menu.toDrive).toBeVisible();
      expect(await levelNow(window)).toBe("look");
      await window.keyboard.press("Escape");
      await expect(menu.root).toHaveCount(0);
    });

    await test.step("Enter at the step before Drive does not send what is in the box", async () => {
      await box.fill("Half a sentence");
      await menu.button.click();
      await menu.choice("Drive").click();
      await expect(menu.toDrive).toBeVisible();
      await window.keyboard.down("Enter");
      await window.keyboard.down("Enter");
      await window.keyboard.up("Enter");
      await expect(menu.toDrive).toBeVisible();
      await expect(box).toHaveValue("Half a sentence");
      expect(await levelNow(window)).toBe("look");
      await window.keyboard.type("!");
      await expect(menu.root).toHaveCount(0);
      await expect(box).toHaveValue("Half a sentence!");
      await box.fill("");
    });

    await test.step("opened with the keyboard it starts on the level now", async () => {
      await menu.button.focus();
      await window.keyboard.press("Enter");
      await expect(menu.choice("Look")).toBeFocused();
      // Letters do nothing, and Space and Enter only pick what is on already.
      await window.keyboard.type("yes do it\n");
      expect(await levelNow(window)).toBe("look");
      await expect(menu.toDrive).toHaveCount(0);
    });

    await test.step("a key held down does nothing more", async () => {
      if (await menu.root.isVisible()) await window.keyboard.press("Escape");
      await expect(menu.root).toHaveCount(0);
      await menu.button.focus();
      await window.keyboard.down("Enter");
      for (let held = 0; held < 5; held++) await window.keyboard.down("Enter");
      await window.keyboard.up("Enter");
      await expect(menu.choice("Look")).toBeFocused();
      await window.keyboard.press("ArrowDown");
      await expect(menu.choice("Drive")).toBeFocused();
      await window.keyboard.down("Enter");
      for (let held = 0; held < 5; held++) await window.keyboard.down("Enter");
      await window.keyboard.up("Enter");
      await expect(menu.keep("Look")).toBeFocused();
      expect(await levelNow(window)).toBe("look");
    });

    await test.step("Enter once more keeps the level, and the focus returns to the button", async () => {
      await window.keyboard.press("Enter");
      await expect(menu.root).toHaveCount(0);
      await expect(menu.button).toBeFocused();
      expect(await levelNow(window)).toBe("look");
    });

    await test.step("the arrows go round, Escape and Tab leave", async () => {
      await window.keyboard.press("Space");
      await expect(menu.choice("Look")).toBeFocused();
      await window.keyboard.press("ArrowDown");
      await window.keyboard.press("ArrowDown");
      await expect(menu.more).toBeFocused();
      await window.keyboard.press("ArrowDown");
      await expect(menu.choice("Talk")).toBeFocused();
      await window.keyboard.press("ArrowUp");
      await expect(menu.more).toBeFocused();
      await window.keyboard.press("Enter");
      await expect(menu.choices).toHaveCount(6);
      await expect(menu.choice("Look")).toBeFocused();
      await window.keyboard.press("End");
      await expect(menu.choice("Drive")).toBeFocused();
      await window.keyboard.press("Home");
      await expect(menu.choice("Talk")).toBeFocused();
      await window.keyboard.press("Escape");
      await expect(menu.root).toHaveCount(0);
      await expect(menu.button).toBeFocused();
      await window.keyboard.press("Enter");
      await expect(menu.choice("Look")).toBeFocused();
      await window.keyboard.press("Tab");
      await expect(menu.root).toHaveCount(0);
      await expect(menu.button).toBeFocused();
      expect(await levelNow(window)).toBe("look");
    });

    await test.step("Drive with the keyboard alone", async () => {
      await window.keyboard.press("Enter");
      await window.keyboard.press("End");
      await window.keyboard.press("ArrowUp");
      await expect(menu.choice("Drive")).toBeFocused();
      await window.keyboard.press("Enter");
      await expect(menu.keep("Look")).toBeFocused();
      await window.keyboard.press("Tab");
      await expect(menu.confirm).toBeFocused();
      await window.keyboard.press("Tab");
      await expect(menu.keep("Look")).toBeFocused();
      await window.keyboard.press("Shift+Tab");
      await expect(menu.confirm).toBeEnabled();
      await window.keyboard.press("Enter");
      await expect(menu.button).toHaveText("Drive: acts on its own");
      await expect(menu.root).toHaveCount(0);
      await expect(menu.button).toBeFocused();
    });
  } finally {
    await harness.close();
    await server.close();
  }
});

async function openSecondWindow(harness: DesktopHarness): Promise<Page> {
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
  const window = await opened;
  await expect(window.getByTestId("level-button")).toBeVisible({ timeout: 15_000 });
  return window;
}

test("a run that goes on, a question and another window", async () => {
  test.setTimeout(120_000);
  const model = holdable();
  const { workspace, server, launch, ask } = await scriptedApp("level-menu-run", model.reply);
  const harness = await launch();
  try {
    const window = await harness.firstWindow();
    const menu = levelMenu(window);
    const dialog = window.getByTestId("extension-dialog");
    const transcript = window.getByTestId("transcript");
    const stop = window.getByRole("button", { name: "Stop run" });
    await createNamedThread(window, "Running");

    await test.step("a lower level counts from the next step of a run that goes on", async () => {
      const release = model.hold("two.txt");
      await ask(window, "one.txt and two.txt");
      await expect.poll(() => existsSync(join(workspace, "one.txt"))).toBe(true);
      await expect(stop).toBeVisible();
      await menu.button.click();
      await menu.choice("Look").click();
      await expect(menu.button).toHaveText("Look: asks before any change");
      release();
      await expect(dialog).toContainText("The command below needs the write level");
      await expect(dialog.locator(".extension-dialog__step code")).toHaveText("touch two.txt");
      await dialog.getByTestId("extension-dialog-cancel").click();
      await expect(transcript).toContainText("Done with one.txt and two.txt.");
      expect(existsSync(join(workspace, "two.txt"))).toBe(false);
    });

    for (const how of ["mouse", "keyboard"] as const) {
      await test.step(`a question closes a menu opened with the ${how}`, async () => {
        const release = model.hold(`${how}.txt`);
        await ask(window, `${how}.txt`);
        await expect(stop).toBeVisible();
        if (how === "mouse") await menu.button.click();
        else await menu.button.press("Enter");
        await menu.choice("Drive").click();
        await expect(menu.toDrive).toBeVisible();
        release();
        await expect(dialog).toBeVisible();
        await expect(menu.root).toHaveCount(0);
        // Where in the question the keyboard starts is for the question to say.
        await expect
          .poll(() => dialog.evaluate((question) => question.contains(document.activeElement)))
          .toBe(true);
        expect(await levelNow(window)).toBe("look");
        await dialog.getByTestId("extension-dialog-cancel").click();
        await expect(transcript).toContainText(`Done with ${how}.txt.`);
      });
    }

    await test.step("Talk chosen in another window holds, whatever the open question is answered", async () => {
      const second = await openSecondWindow(harness);
      const there = levelMenu(second);
      // Leaving a thread takes back its question, so it leaves before there is one.
      await second.evaluate(() => globalThis.window.piApp!.setActiveView("new-thread"));
      await expect(second.getByTestId("new-thread-composer")).toBeVisible();
      const release = model.hold("three.txt");
      await ask(window, "three.txt");
      await expect(stop).toBeVisible();
      await menu.button.click();
      await expect(menu.root).toBeVisible();
      // A window in the background hears nothing of the focus moving to the question.
      await window.evaluate(() => {
        globalThis.window.addEventListener("focusin", (event) => event.stopPropagation(), true);
      });
      release();
      await expect(dialog).toContainText("The command below needs the write level");
      await expect(dialog.locator(".extension-dialog__step code")).toHaveText("touch three.txt");
      await expect(menu.root).toHaveCount(0);
      await there.button.click();
      await there.choice("Talk").click();
      await expect(there.button).toHaveText("Talk: only chats");
      await expect(menu.button).toHaveText("Talk: only chats");
      await dialog.getByTestId("extension-dialog-confirm").click();
      await expect(transcript).toContainText("Done with three.txt.");
      expect(existsSync(join(workspace, "three.txt"))).toBe(false);
    });

    await test.step("a level changed elsewhere closes the menu, so no click lands on a moved choice", async () => {
      await menu.button.click();
      await menu.choice("Drive").click();
      await expect(menu.keep("Talk")).toBeVisible();
      await setLevel(window, "write");
      await expect(menu.button).toHaveText("Write: asks before it clicks");
      await expect(menu.root).toHaveCount(0);
      await menu.button.press("Enter");
      await expect(menu.choice("Write")).toBeFocused();
      await setLevel(window, "look");
      await expect(menu.root).toHaveCount(0);
      await expect(menu.button).toBeFocused();
      // Back at the level it was opened at, it stays closed.
      await setLevel(window, "write");
      await expect(menu.button).toHaveText("Write: asks before it clicks");
      await expect(menu.root).toHaveCount(0);
    });
  } finally {
    await harness.close();
    await server.close();
  }
});

test("a level forced from outside can be seen and not changed", async () => {
  const { userDataDir, server, launch } = await scriptedApp("level-menu-forced", createFiles);
  const harness = await launch("look");
  try {
    const window = await harness.firstWindow();
    const menu = levelMenu(window);
    await createNamedThread(window, "Forced");
    const saved = await levelNow(window);
    await expect(menu.button).toHaveText("Look: asks before any change");
    for (const name of ["Talk", "Drive"]) {
      await menu.button.click();
      await expect(menu.root).toContainText("MAHORAGA_LEVEL sets this to Look.");
      for (const choice of await menu.choices.all()) await expect(choice).toBeDisabled();
      await expect(menu.choice("Look")).toBeChecked();
      await menu.choice(name).click({ force: true });
      await expect(menu.toDrive).toHaveCount(0);
      await expect(menu.root).toBeVisible();
      await window.keyboard.press("Escape");
    }
    expect(await levelNow(window)).toBe(saved);
    await expect(menu.button).toHaveText("Look: asks before any change");
    await harness.close();
    const state = JSON.parse(await readFile(join(userDataDir, "ui-state.json"), "utf8")) as {
      readonly permissionLevel?: string;
    };
    expect(state.permissionLevel).toBe(saved);
  } finally {
    await harness.close();
    await server.close();
  }
});

test("a lower level waits for nothing, and counts even when it cannot be saved", async () => {
  test.skip(process.platform === "win32", "holds git back with a shell hook");
  test.setTimeout(120_000);
  const { userDataDir, workspace, server, launch, ask } = await scriptedApp(
    "level-menu-now",
    createFiles,
    makeGitWorkspace,
  );
  const started = join(userDataDir, "worktree-started");
  const go = join(userDataDir, "worktree-may-go-on");
  const hook = join(workspace, ".git", "hooks", "post-checkout");
  await mkdir(join(workspace, ".git", "hooks"), { recursive: true });
  // Ends by itself after a minute, should the test not get there.
  await writeFile(
    hook,
    `#!/bin/sh\ntouch "${started}"\nn=0\nwhile [ ! -e "${go}" ] && [ $n -lt 300 ]; do sleep 0.2; n=$((n+1)); done\n`,
  );
  await chmod(hook, 0o755);
  const harness = await launch();
  try {
    const window = await harness.firstWindow();
    const menu = levelMenu(window);
    const dialog = window.getByTestId("extension-dialog");
    await createNamedThread(window, "Now");

    await test.step("while the app is busy with a worktree", async () => {
      await window.evaluate(async () => {
        const app = globalThis.window.piApp!;
        const { selectedWorkspaceId } = await app.getState();
        app.createWorktree({ workspaceId: selectedWorkspaceId }).catch(() => undefined);
      });
      await expect.poll(() => existsSync(started), { timeout: 15_000 }).toBe(true);
      await menu.button.click();
      await menu.choice("Look").click();
      await expect(menu.button).toHaveText("Look: asks before any change");
      expect(existsSync(go)).toBe(false);
      await writeFile(go, "");
      await expect
        .poll(async () => (await getDesktopState(window)).workspaces.length, { timeout: 15_000 })
        .toBe(2);
      expect(await levelNow(window)).toBe("look");
      await selectSession(window, "Now");
    });

    await test.step("while the disk takes nothing", async () => {
      const state = join(userDataDir, "ui-state.json");
      await rm(state);
      await mkdir(join(state, "in-the-way"), { recursive: true });
      await menu.button.click();
      await menu.choice("Talk").click();
      await expect(menu.button).toHaveText("Talk: only chats");
      await expect(window.getByTestId("composer-error-banner")).toContainText(
        "counts from now on, but it could not be saved",
      );
      await menu.button.click();
      await menu.choice("Look").click();
      await expect(menu.button).toHaveText("Look: asks before any change");
      // A message is not sent either until there is room again.
      await rm(state, { recursive: true });
      await menu.button.click();
      await menu.choice("Talk").click();
      await expect(menu.button).toHaveText("Talk: only chats");
      // Saved now, so nothing says any more that it was not.
      await expect(window.getByTestId("composer-error-banner")).toHaveCount(0);
      await setLevel(window, "look");
      await ask(window, "one.txt");
      await expect(dialog).toContainText("you are at look");
      await dialog.getByTestId("extension-dialog-cancel").click();
    });
  } finally {
    await writeFile(go, "");
    await harness.close();
    await server.close();
  }
});

/** Every choice can be reached and pressed, and nothing hangs over the edge of the window. */
async function expectFits(window: Page) {
  const menu = levelMenu(window);
  const fits = await menu.root.evaluate((root) => {
    const box = root.getBoundingClientRect();
    const bar = document.querySelector(".topbar")!.getBoundingClientRect();
    const opener = document.querySelector(".level-button")!;
    const right = (element: Element | null) => element!.getBoundingClientRect().right;
    const pressable = [...root.querySelectorAll<HTMLElement>("button")].filter((button) => {
      button.scrollIntoView({ block: "center" });
      const { left, top, width, height } = button.getBoundingClientRect();
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      return button.contains(hit);
    });
    root.scrollTop = 0;
    return {
      inside:
        box.left >= 0 &&
        box.top >= bar.bottom &&
        box.right <= document.documentElement.clientWidth &&
        box.bottom <= document.documentElement.clientHeight,
      openerInside:
        right(opener) <= right(opener.parentElement) + 1 &&
        right(opener.closest(".composer__surface")) <= document.documentElement.clientWidth,
      // Shown whole, or with room for at least a choice and a half.
      roomy: box.height > Math.min(root.scrollHeight, 120),
      sideways: root.scrollWidth > root.clientWidth,
      unreachable: root.querySelectorAll("button").length - pressable.length,
      page: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
  expect(fits).toEqual({
    inside: true,
    openerInside: true,
    roomy: true,
    sideways: false,
    unreachable: 0,
    page: false,
  });
}

test("the menu fits, in every size, theme and language", async () => {
  test.setTimeout(180_000);
  const { server, launch } = await scriptedApp("level-menu-looks", createFiles);
  const harness = await launch();
  const resize = (width: number, height: number, zoom: number) =>
    harness.electronApp.evaluate(
      ({ BrowserWindow }, size) => {
        const target = BrowserWindow.getAllWindows()[0]!;
        target.setSize(size.width, size.height);
        target.webContents.setZoomFactor(size.zoom);
      },
      { width, height, zoom },
    );
  try {
    const window = await harness.firstWindow();
    const menu = levelMenu(window);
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
    /** Looks at the first choices, at all six and at the step before Drive. */
    const walk = async (name: string, more = "More levels…", drive = "Drive") => {
      await menu.button.click();
      await expectFits(window);
      await picture(`${name}-menu`);
      const all = menu.root.getByRole("menuitem", { name: more });
      if (await all.isVisible()) {
        await all.click();
        await expectFits(window);
        await picture(`${name}-all`);
      }
      await menu.choice(drive).click();
      await expectFits(window);
      await picture(`${name}-drive`);
      await window.keyboard.press("Escape");
      await expect(menu.root).toHaveCount(0);
    };

    await createNamedThread(window, "محادثة طويلة الاسم من اليمين إلى اليسار");
    await setLevel(window, "look");
    // Open, it covers a narrow window.
    await window.evaluate(() => globalThis.window.piApp!.setSidebarCollapsed(true));
    for (const mode of ["light", "dark"] as const) {
      await theme(mode);
      await walk(`thread-${mode}`);
    }
    for (const [name, size] of [
      ["narrow", [560, 600, 1]],
      ["200", [1280, 900, 2]],
      ["narrow-200", [560, 600, 2]],
    ] as const) {
      await resize(...size);
      await walk(`thread-${name}`);
      // The longest words the button can have.
      await setLevel(window, "write");
      await expect(menu.button).toHaveText("Write: asks before it clicks");
      await window.evaluate(() => globalThis.window.piApp!.setPermissionLevel("act"));
      await expect(menu.button).toHaveText("Act: asks before it takes your mouse");
      await walk(`thread-${name}-act`);
      await setLevel(window, "look");
    }

    await test.step("with words twice as long, and from right to left", async () => {
      await resize(760, 700, 1);
      await menu.button.click();
      await menu.more.click();
      await menu.root.evaluate((root) => {
        const words = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (words.nextNode()) words.currentNode.nodeValue += ` ${words.currentNode.nodeValue}`;
      });
      await expectFits(window);
      await picture("long-words");
      await window.keyboard.press("Escape");
      await window.evaluate(() => (document.documentElement.dir = "rtl"));
      await walk("right-to-left");
      await window.evaluate(() => (document.documentElement.dir = "ltr"));
    });

    await test.step("with transparency, which changes what a fixed box hangs on", async () => {
      await window.evaluate(() => globalThis.window.piApp!.setEnableTransparency(true));
      await expect(window.locator(".enable-transparency")).toHaveCount(1);
      await walk("transparent");
      await window.evaluate(() => globalThis.window.piApp!.setEnableTransparency(false));
    });

    await test.step("on the New thread page", async () => {
      await resize(1280, 900, 1);
      await window.evaluate(() => globalThis.window.piApp!.setSidebarCollapsed(false));
      await openNewThread(window);
      const box = window.getByTestId("new-thread-composer");
      await box.fill("Half a plan");
      await walk("new-thread");
      await expect(box).toBeFocused();
      await expect(box).toHaveValue("Half a plan");
      await menu.button.click();
      await menu.choice("Talk").click();
      await expect(menu.button).toHaveText("Talk: only chats");
      await expect(box).toHaveValue("Half a plan");
      await expect(box).toBeFocused();
      await window.evaluate(() => globalThis.window.piApp!.setSidebarCollapsed(true));
      await resize(560, 600, 2);
      await walk("new-thread-narrow-200");
      await resize(1280, 900, 1);
    });

    await test.step("in Chinese", async () => {
      await window.evaluate(() => {
        localStorage.setItem("pi-gui:locale", "zh-CN");
        globalThis.window.dispatchEvent(new StorageEvent("storage", { key: "pi-gui:locale" }));
      });
      await expect(menu.button).toHaveText("Talk：只聊天");
      await walk("chinese", "更多级别…", "Drive（接管）");
    });
  } finally {
    await harness.close();
    await server.close();
  }
});
