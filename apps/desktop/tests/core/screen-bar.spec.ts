import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { BrowserWindow, WebContents } from "electron";
import type { SessionStatus } from "@pi-gui/session-driver";
import { desktopIpc } from "../../contracts/ipc";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import { LOCALE_STORAGE_KEY } from "../../src/i18n/preference";
import {
  clickSession,
  createNamedThread,
  emitTestSessionEvents,
  fireDueScheduledTasks,
  getDesktopState,
  installIpcInvokeControl,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  readIpcInvokeControl,
  seedAgentDir,
  selectSession,
  writeProjectExtension,
  type DesktopHarness,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { startScriptedOpenAiServer, type ScriptedReply } from "../helpers/scripted-openai-server";

const picture = (name: string) => resolve(__dirname, `../../../../.artifacts/mahoraga/${name}.png`);
const FULL = { x: 60, y: 70, width: 1180, height: 760 };
const DONE = "The run is over.";
const screen = (tool: string) => `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_${tool}`;
const LOOK = { tool: screen("observe"), args: {} };
const LIVE = { tool: screen("set_mode"), args: { mode: "background" } };
const ACT = { tool: screen("act"), args: { lines: ["open Calculator"] } };
/** A command that runs until `finishCommand` is told its name, or for about 30 s. */
const commandUntil = (name: string) => ({
  tool: "bash",
  args: { command: `for i in $(seq 600); do [ -e ${name} ] && break; sleep 0.05; done` },
});

/** Of the window with this id, or of the app's one full window. */
const placeOf = ({ electronApp }: DesktopHarness, id?: number) =>
  electronApp.evaluate(({ BrowserWindow, screen: displays }, windowId) => {
    const window = BrowserWindow.getAllWindows().find((candidate) =>
      windowId === undefined
        ? !candidate.webContents.getURL().includes("screen-bar.html")
        : candidate.id === windowId,
    )!;
    const bounds = window.getBounds();
    const area = displays.getDisplayMatching(bounds).workArea;
    return {
      bounds,
      onTop: window.isAlwaysOnTop(),
      focused: window.isFocused(),
      inside:
        bounds.x >= area.x &&
        bounds.y >= area.y &&
        bounds.x + bounds.width <= area.x + area.width &&
        bounds.y + bounds.height <= area.y + area.height,
    };
  }, id);

/** The small windows of threads that no window shows. */
const ownBars = ({ electronApp }: DesktopHarness) =>
  electronApp.windows().filter((page) => page.url().includes("screen-bar.html"));

async function ownBar(harness: DesktopHarness, thread: string) {
  await expect.poll(() => ownBars(harness).length).toBe(1);
  const page = ownBars(harness)[0]!;
  await expect(page.getByTestId("screen-bar")).toContainText(thread);
  const id = await harness.electronApp.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((window) =>
        window.webContents.getURL().includes("screen-bar.html"),
      )!.id,
  );
  return { page, id };
}

/**
 * Presses the Stop of this thread in whichever window has it now, as a bar or in full. It asks the
 * windows themselves, as a page that ended stays a page for the test.
 */
const pressStopOf = ({ electronApp }: DesktopHarness, thread: string) =>
  electronApp.evaluate(async ({ BrowserWindow }, title) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue;
      const { webContents } = window;
      if (webContents.isCrashed() || webContents.isLoadingMainFrame()) continue;
      // A page can go away after that check. Give its script the same limit as the wait for it.
      const limit = 500;
      const press = `(() => {
        const bar = document.querySelector(".screen-bar");
        const [name, stop] = bar
          ? [bar.querySelector(".screen-bar__thread"), bar.querySelector(".screen-bar__stop")]
          : [document.querySelector(".chat-header__title"), document.querySelector("[data-testid=stop]")];
        if (!stop || name?.textContent !== ${JSON.stringify(title)}) return false;
        if (Date.now() >= ${Date.now() + limit}) return false;
        stop.click();
        return true;
      })()`;
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), limit);
      });
      try {
        if (await Promise.race([webContents.executeJavaScript(press), expired])) return true;
      } catch {
        // A closed page can also reject.
      } finally {
        clearTimeout(timer);
      }
    }
    return false;
  }, thread);

/** The page can disappear after pressing Stop but before reporting the press. */
async function stopAfterCrash(harness: DesktopHarness, thread: string) {
  const channels = [desktopIpc.stopScreenBar, desktopIpc.cancelCurrentRun];
  for (const channel of channels) {
    await installIpcInvokeControl(harness, channel, { mode: "passthrough" });
  }
  await expect
    .poll(
      async () => {
        for (const channel of channels) {
          if ((await readIpcInvokeControl(harness, channel)).invokeCount) return true;
        }
        return pressStopOf(harness, thread);
      },
      { timeout: 20_000 },
    )
    .toBe(true);
}

const statusOf = async (page: Page, thread: string) =>
  (await getDesktopState(page)).workspaces
    .flatMap(({ sessions }) => sessions)
    .find(({ title }) => title === thread)?.status;

async function openSecondWindow({ electronApp }: DesktopHarness) {
  const ids = () =>
    electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(({ id }) => id));
  const known = new Set(electronApp.windows());
  const [firstId = 0] = await ids();
  await electronApp.evaluate(({ BrowserWindow }, id) => {
    BrowserWindow.fromId(id)!.webContents.sendInputEvent({
      type: "keyDown",
      keyCode: "n",
      modifiers: [process.platform === "darwin" ? "meta" : "control", "shift"],
    });
  }, firstId);
  await expect.poll(() => electronApp.windows().length).toBe(2);
  const page = electronApp.windows().find((candidate) => !known.has(candidate))!;
  await expect(page.getByTestId("composer")).toBeVisible();
  const secondId = (await ids()).find((id) => id !== firstId)!;
  return { page, firstId, secondId };
}

/** `held` is the number of a model reply that waits for `letReply`. */
async function start(
  level: string,
  steps: readonly ScriptedReply[],
  held?: number,
  extension?: string,
) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("screen-bar");
  if (extension) await writeProjectExtension(workspace, "test.ts", extension);
  const home = await mkdtemp(join(tmpdir(), "sb-"));
  const freefall = await makeFreefall(home, { mcp: ["record-tools"] });
  await freefall.allow();
  await mkdir(freefall.markerDir, { recursive: true });
  const hold = join(freefall.markerDir, "hold");
  await writeFile(hold, "");
  let replyWaits = false;
  let letReply = () => {};
  const replyLet = new Promise<void>((resolve) => {
    letReply = resolve;
  });
  const server = await startScriptedOpenAiServer(async (request) => {
    if (!request.toolNames.includes(screen("act"))) return { text: "Thread title" };
    const asked = request.messages.map(({ role }) => role).lastIndexOf("user");
    const done = request.messages.slice(asked).filter((message) => message.role === "tool");
    if (done.length === held) {
      replyWaits = true;
      await replyLet;
    }
    return steps[done.length] ?? { text: DONE };
  });
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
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
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: {
        HOME: home,
        MAHORAGA_FREEFALL_APP: freefall.appPath,
        MAHORAGA_LEVEL: level,
      },
    });
  const harness = await launch();
  const page = await harness.firstWindow();
  await page.evaluate(() => globalThis.window.piApp?.setThemeMode("dark"));
  await createNamedThread(page, "Screen thread");
  await harness.electronApp.evaluate(({ BrowserWindow }, bounds) => {
    const window = BrowserWindow.getAllWindows()[0]!;
    window.setBounds(bounds);
    const seen: { width: number; onTop: boolean }[] = [];
    window.on("resize", () =>
      seen.push({ width: window.getBounds().width, onTop: window.isAlwaysOnTop() }),
    );
    Object.assign(globalThis, { __screenBarSizes: seen });
  }, FULL);
  const before = await placeOf(harness);
  expect(before.onTop).toBe(false);
  return {
    harness,
    page,
    before,
    freefall,
    bar: page.getByTestId("screen-bar"),
    send: async (message: string) => {
      const composer = page.getByTestId("composer");
      await composer.fill(message);
      await composer.press("Enter");
    },
    launch,
    letReply,
    log: async () => {
      const logs = join(userDataDir, "logs");
      const names = await readdir(logs);
      return (await Promise.all(names.map((name) => readFile(join(logs, name), "utf8")))).join("");
    },
    /** The run got as far as the held reply. */
    replyHeld: () => expect.poll(() => replyWaits).toBe(true),
    finishCommand: (name: string) => writeFile(join(workspace, name), ""),
    sizes: () =>
      harness.electronApp.evaluate(
        () =>
          (globalThis as { __screenBarSizes?: { width: number; onTop: boolean }[] })
            .__screenBarSizes ?? [],
      ),
    /** Freefall got an action, which waits there while it is held. */
    actionArrived: () =>
      expect
        .poll(() => readFile(join(freefall.markerDir, "tools.txt"), "utf8").catch(() => ""))
        .toContain("freefall_act"),
    hold: () => writeFile(hold, ""),
    release: () => rm(hold),
    actions: async () =>
      (await readFile(join(freefall.markerDir, "tools.txt"), "utf8"))
        .split("\n")
        .filter((tool) => tool === "freefall_act").length,
    expectBar: async () => {
      await expect
        .poll(() => placeOf(harness))
        .toMatchObject({ bounds: { width: 420, height: 64 }, onTop: true, inside: true });
      expect((await placeOf(harness)).focused).toBe(before.focused);
    },
    expectBack: async () => {
      await expect.poll(() => placeOf(harness)).toEqual(before);
      await expect(page.getByTestId("screen-bar")).toHaveCount(0);
      await expect(page.getByTestId("composer")).toBeVisible();
    },
    close: async () => {
      await harness.close();
      await server.close();
      await freefall.quit();
    },
  };
}

type ActingApp = Awaited<ReturnType<typeof start>>;

test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");

test("the window makes room while the agent acts and comes back after the run", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [LOOK, LIVE, ACT]);
  try {
    await app.send("Open Calculator.");
    await app.expectBar();
    await expect(app.bar).toContainText("Screen step: open Calculator");
    await expect(app.bar.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    await expect(app.bar.locator("svg.loading-wheel")).toBeVisible();
    await expect(app.page.getByTestId("composer")).toBeHidden();
    await app.page.screenshot({ path: picture("screen-bar") });
    await app.release();
    await app.expectBack();
    await expect(app.page.getByTestId("transcript")).toContainText(DONE);
    await expect(app.page.getByTestId("composer")).toBeFocused();

    await app.hold();
    await app.send("Do it again.");
    await app.expectBar();
    await app.release();
    await app.expectBack();
  } finally {
    await app.close();
  }
});

test("Stop on the bar stops the run that is acting", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [LOOK, LIVE, ACT]);
  try {
    await app.send("Open Calculator.");
    await app.expectBar();
    await app.bar.getByRole("button", { name: "Stop", exact: true }).click();
    await app.expectBack();
    await expect(app.page.getByTestId("stop")).toHaveCount(0);
    await expect(app.page.getByTestId("transcript")).toContainText("Open Calculator.");
    await expect(app.page.getByTestId("transcript")).not.toContainText(DONE);
  } finally {
    await app.close();
  }
});

test("a run that only looks never shrinks the window", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [LOOK, LOOK]);
  try {
    await app.send("What is on the screen?");
    await expect(app.page.getByTestId("transcript")).toContainText(DONE);
    await app.expectBack();
    const sizes = await app.sizes();
    expect(sizes.filter(({ width, onTop }) => width < 560 || onTop)).toEqual([]);
  } finally {
    await app.close();
  }
});

test("terminal work gives the window back while the run goes on, and the next screen step shrinks it", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [
    ...[LOOK, LIVE, ACT, commandUntil("first-done")],
    ...[ACT, LOOK, commandUntil("second-done")],
  ]);
  const expectStillRunning = async () => {
    await expect(app.page.getByTestId("stop")).toBeVisible();
    await expect(app.page.getByTestId("transcript")).not.toContainText(DONE);
  };
  try {
    await app.send("Open Calculator, then run a command.");
    await app.expectBar();
    await app.release();
    await app.expectBack();
    await expectStillRunning();

    // The command ends only now, so the next action always finds the hold.
    await app.hold();
    await app.finishCommand("first-done");
    await app.expectBar();
    await app.release();
    await app.expectBack();
    await expectStillRunning();
    await app.finishCommand("second-done");
    await expect(app.page.getByTestId("transcript")).toContainText(DONE);
  } finally {
    await app.close();
  }
});

test("a stopped Freefall gives the window back with its Reopen button, while the run goes on", async () => {
  test.setTimeout(120_000);
  // The model says nothing after the refused step until the window has been checked.
  const app = await start("drive", [LOOK, LIVE, ACT], 3);
  try {
    await app.send("Open Calculator.");
    await app.expectBar();
    await app.freefall.stop();
    await app.release();
    await app.expectBack();
    await expect(
      app.page.getByRole("button", { name: "Reopen Freefall to continue" }),
    ).toBeVisible();
    await expect(app.page.getByTestId("transcript")).not.toContainText(DONE);
    app.letReply();
    await expect(app.page.getByTestId("transcript")).toContainText(DONE);
  } finally {
    app.letReply();
    await app.close();
  }
});

test("only the window that shows the thread is a bar, and the bar follows the thread", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [LOOK, LIVE, ACT]);
  try {
    const other = await getDesktopState(app.page);
    await createNamedThread(app.page, "Acting thread");
    const { page, firstId, secondId } = await openSecondWindow(app.harness);
    const isBar = (id: number) =>
      expect
        .poll(() => placeOf(app.harness, id))
        .toMatchObject({ bounds: { width: 420, height: 64 }, onTop: true });
    const isFull = (id: number, { bounds }: typeof app.before) =>
      expect.poll(() => placeOf(app.harness, id)).toMatchObject({ bounds, onTop: false });
    // The second window opened last, so it is the active one. It shows another thread.
    await selectSession(page, "Screen thread");
    const secondBefore = await placeOf(app.harness, secondId);

    await app.send("Open Calculator.");
    await isBar(firstId);
    await isFull(secondId, secondBefore);
    await expect(page.getByTestId("screen-bar")).toHaveCount(0);

    // The bar covers the sidebar, so no click can reach a thread there. A notification can still
    // open one, and this makes the same call.
    await app.page.evaluate((target) => globalThis.window.piApp?.selectSession(target), {
      workspaceId: other.selectedWorkspaceId,
      sessionId: other.selectedSessionId,
    });
    await isFull(firstId, app.before);
    await isFull(secondId, secondBefore);
    await expect(app.bar).toHaveCount(0);
    await ownBar(app.harness, "Acting thread");

    await clickSession(page, "Acting thread");
    await isBar(secondId);
    await expect.poll(() => ownBars(app.harness).length).toBe(0);
    await isFull(firstId, app.before);
    await app.release();
    await isFull(secondId, secondBefore);
    await expect(page.getByTestId("transcript")).toContainText(DONE);
  } finally {
    await app.close();
  }
});

test("a run whose thread is not open never shrinks the window", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [LOOK, LIVE, ACT], 2);
  try {
    await createNamedThread(app.page, "Acting thread");
    const acting = (await getDesktopState(app.page)).selectedSessionId;
    await app.send("Open Calculator.");
    await app.replyHeld();
    await selectSession(app.page, "Screen thread");
    app.letReply();
    await app.actionArrived();
    await app.release();
    await expect
      .poll(async () => {
        const { workspaces } = await getDesktopState(app.page);
        return workspaces.flatMap(({ sessions }) => sessions).find(({ id }) => id === acting)
          ?.status;
      })
      .toBe("idle");
    expect((await app.sizes()).filter(({ width, onTop }) => width < 560 || onTop)).toEqual([]);
    await selectSession(app.page, "Acting thread");
    await expect(app.page.getByTestId("transcript")).toContainText(DONE);
  } finally {
    app.letReply();
    await app.close();
  }
});

/** A run whose thread no window shows: the one window went to "Screen thread" before it acted. */
async function startHidden(steps: readonly ScriptedReply[]) {
  const app = await start("drive", steps, 2);
  await createNamedThread(app.page, "Hidden thread");
  await app.send("Open Calculator.");
  await app.replyHeld();
  await selectSession(app.page, "Screen thread");
  app.letReply();
  await app.actionArrived();
  return app;
}

test("a thread that no window shows has a small bar of its own, and no other thread acts meanwhile", async () => {
  test.setTimeout(120_000);
  const app = await startHidden([LOOK, LIVE, ACT, ACT]);
  try {
    const own = await ownBar(app.harness, "Hidden thread");
    await expect(own.page.getByTestId("screen-bar")).toContainText("Screen step: open Calculator");
    const ownPlace = await placeOf(app.harness, own.id);
    expect(ownPlace).toMatchObject({
      bounds: { width: 420, height: 64 },
      ...{ onTop: true, inside: true, focused: false },
    });
    await own.page.screenshot({ path: picture("screen-bar-own") });
    expect(await placeOf(app.harness)).toEqual(app.before);
    await expect(app.bar).toHaveCount(0);

    // A second thread tries to act, in the window. The screen is the hidden thread's, so nothing of it
    // is sent: its window stays as it is, and its run says so and ends.
    await app.send("Open Calculator.");
    await expect(app.page.getByTestId("transcript")).toContainText(DONE);
    await app.page.screenshot({ path: picture("screen-used-by-another-thread") });
    await expect(app.bar).toHaveCount(0);
    expect(await placeOf(app.harness)).toEqual(app.before);
    expect(await placeOf(app.harness, own.id)).toEqual(ownPlace);
    expect(await statusOf(app.page, "Hidden thread")).toBe("running");
    expect(await app.actions()).toBe(1);

    // Pressed twice, Stop on the bar stops its thread, and the screen is free for the other one.
    await own.page
      .getByRole("button", { name: "Stop", exact: true })
      .evaluate((button: HTMLElement) => {
        button.click();
        button.click();
      });
    await expect.poll(() => statusOf(app.page, "Hidden thread")).toBe("idle");
    await expect.poll(() => ownBars(app.harness).length).toBe(0);
    await app.send("Open Calculator.");
    await app.expectBar();
    await expect(app.bar).toContainText("Screen thread");
    await app.release();
    await app.expectBack();
    // One of the stopped hidden thread and two of the run that had the screen to itself.
    await expect.poll(() => app.actions()).toBe(3);
    await selectSession(app.page, "Hidden thread");
    await expect(app.page.getByTestId("transcript")).not.toContainText(DONE);
  } finally {
    app.letReply();
    await app.close();
  }
});

test("Stop from a page that still shows an earlier bar stops no other thread, and says so", async () => {
  test.setTimeout(120_000);
  const app = await startHidden([LOOK, LIVE, ACT, commandUntil("go")]);
  const { electronApp } = app.harness;
  try {
    await ownBar(app.harness, "Hidden thread");
    // The thread in the window may not act meanwhile, and goes on with work in the terminal.
    await app.send("Open Calculator.");
    await expect.poll(() => statusOf(app.page, "Screen thread")).toBe("running");
    const threads = (await getDesktopState(app.page)).workspaces.flatMap(({ id, sessions }) =>
      sessions.map((session) => ({ workspaceId: id, sessionId: session.id, title: session.title })),
    );
    const open = (title: string) =>
      app.page.evaluate(
        (target) => globalThis.window.piApp?.selectSession(target),
        threads.find((thread) => thread.title === title)!,
      );
    await open("Hidden thread");
    await app.expectBar();
    await expect(app.bar).toContainText("Hidden thread");
    await expect.poll(() => ownBars(app.harness).length).toBe(0);
    // The window goes back to the other thread, and its page hears only later that it is no bar.
    const windowId = await electronApp.evaluate(({ BrowserWindow }, channel) => {
      const window = BrowserWindow.getAllWindows().find(
        ({ webContents }) => !webContents.getURL().includes("screen-bar.html"),
      )!;
      const { webContents } = window;
      const send = webContents.send.bind(webContents);
      const late: [string, ...unknown[]][] = [];
      webContents.send = (...message) => {
        if (message[0] === channel) late.push(message as [string, ...unknown[]]);
        else send(...message);
      };
      Object.assign(globalThis, {
        __sendLateBars: () => {
          webContents.send = send;
          for (const message of late) send(...message);
        },
      });
      return window.id;
    }, desktopIpc.screenBarChanged);
    await open("Screen thread");
    // Now the hidden thread has a bar of its own again, and the window's page still shows its old one.
    const own = await ownBar(app.harness, "Hidden thread");
    await expect(app.bar).toContainText("Hidden thread");

    await app.bar.getByRole("button", { name: "Stop", exact: true }).click();
    const missed = own.page.getByRole("alert");
    await expect(missed).toHaveText("Not stopped. Press Stop again.");
    expect(await statusOf(app.page, "Hidden thread")).toBe("running");
    expect(await statusOf(app.page, "Screen thread")).toBe("running");
    await own.page.screenshot({ path: picture("screen-bar-not-stopped") });

    // Nor does a press that began on the old bar and ends when it is gone.
    await app.bar.getByRole("button", { name: "Stop", exact: true }).hover();
    await app.page.mouse.down();
    await electronApp.evaluate(() =>
      (globalThis as unknown as { __sendLateBars: () => void }).__sendLateBars(),
    );
    await expect(app.bar).toHaveCount(0);
    await app.page.mouse.up();
    expect(await placeOf(app.harness, windowId)).toMatchObject({ onTop: false });
    expect(await statusOf(app.page, "Hidden thread")).toBe("running");
    expect(await statusOf(app.page, "Screen thread")).toBe("running");

    // The Stop on the bar it belongs to works at once, and stops that thread only.
    await own.page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => statusOf(app.page, "Hidden thread")).toBe("idle");
    expect(await statusOf(app.page, "Screen thread")).toBe("running");
    await app.finishCommand("go");
    await expect(app.page.getByTestId("transcript")).toContainText(DONE);
  } finally {
    app.letReply();
    await app.close();
  }
});

/** Makes the pages that open from now on fail, and counts the small windows that were tried. */
async function breakPages(
  { electronApp }: DesktopHarness,
  broken: {
    readonly how: "crash" | "do not load" | "break off halfway";
    readonly pages: "bars" | "all";
  },
) {
  await electronApp.evaluate(({ app }, { how, pages }) => {
    const tried = { bars: 0 };
    Object.assign(globalThis, { __triedPages: tried });
    app.on("web-contents-created", (_event, contents) => {
      contents.on("did-start-navigation", ({ url, isMainFrame, isSameDocument }) => {
        if (!isMainFrame || isSameDocument) return;
        const isBar = url.includes("screen-bar.html");
        if (isBar) tried.bars += 1;
        if (!isBar && pages === "bars") return;
        if (how === "crash") contents.once("dom-ready", () => contents.forcefullyCrashRenderer());
        // The page has come, but it is empty: none of its scripts ran.
        else if (how === "break off halfway") contents.once("did-navigate", () => contents.stop());
        else setImmediate(() => contents.stop());
      });
    });
  }, broken);
  return () =>
    electronApp.evaluate(
      () => (globalThis as unknown as { __triedPages: { bars: number } }).__triedPages.bars,
    );
}

test("a bar of its own comes back after one crash, and its Stop works", async () => {
  test.setTimeout(120_000);
  const app = await startHidden([LOOK, LIVE, ACT]);
  try {
    const { id } = await ownBar(app.harness, "Hidden thread");
    await app.harness.electronApp.evaluate(
      ({ BrowserWindow }, window) =>
        BrowserWindow.fromId(window)!.webContents.forcefullyCrashRenderer(),
      id,
    );
    await expect
      .poll(() =>
        app.harness.electronApp.evaluate(({ BrowserWindow }, old) => {
          return BrowserWindow.getAllWindows().some((window) => window.id === old);
        }, id),
      )
      .toBe(false);
    const { page } = await ownBar(app.harness, "Hidden thread");
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => statusOf(app.page, "Hidden thread")).toBe("idle");
    await expect.poll(() => ownBars(app.harness).length).toBe(0);
  } finally {
    app.letReply();
    await app.close();
  }
});

for (const how of ["crash", "do not load"] as const) {
  test(`when bars of its own ${how}, a thread gets a full window with its Stop`, async () => {
    test.setTimeout(120_000);
    const app = await start("drive", [LOOK, LIVE, ACT], 2);
    const { electronApp } = app.harness;
    try {
      const tried = await breakPages(app.harness, { how, pages: "bars" });
      await createNamedThread(app.page, "Hidden thread");
      await app.send("Open Calculator.");
      await app.replyHeld();
      await selectSession(app.page, "Screen thread");
      app.letReply();
      await app.actionArrived();

      const others = () =>
        electronApp
          .windows()
          .filter((page) => page !== app.page && page.url().includes("index.html"));
      await expect.poll(() => others().length, { timeout: 20_000 }).toBe(1);
      const full = others()[0]!;
      await expect(full.locator(".chat-header__title")).toHaveText("Hidden thread");
      expect(await tried()).toBe(3);
      // The window someone reads in is left alone.
      await expect(app.page.locator(".chat-header__title")).toHaveText("Screen thread");
      await full.getByTestId("stop").click();
      await expect.poll(() => statusOf(app.page, "Hidden thread")).toBe("idle");
      expect(await tried()).toBe(3);
      expect(others()).toHaveLength(1);
    } finally {
      app.letReply();
      await app.close();
    }
  });
}

for (const how of ["crash", "do not load", "break off halfway"] as const) {
  test(`when all pages ${how}, a thread whose Stop cannot be shown is stopped, and says why`, async () => {
    test.setTimeout(120_000);
    const app = await start("drive", [LOOK, LIVE, ACT], 2);
    try {
      const tried = await breakPages(app.harness, { how, pages: "all" });
      await createNamedThread(app.page, "Hidden thread");
      await app.send("Open Calculator.");
      await app.replyHeld();
      await selectSession(app.page, "Screen thread");
      app.letReply();
      await app.actionArrived();
      await expect
        .poll(() => statusOf(app.page, "Hidden thread"), { timeout: 60_000 })
        .toBe("idle");
      expect(await tried()).toBe(3);
      await expect.poll(() => app.harness.electronApp.windows()).toEqual([app.page]);
      // One line for each window that failed, with the reason, and one for the stop. None was only
      // waited for until its time was up.
      const log = await app.log();
      const failures = (what: string) =>
        log.match(
          new RegExp(
            ` app\\.error from=screen-bar error="A ${what} .*its page (ended|did not load)`,
            "g",
          ),
        );
      expect(failures("bar")).toHaveLength(3);
      expect(failures("full window")).toHaveLength(2);
      expect(log.match(/ app\.error from=screen-bar .*the thread is stopped/g)).toHaveLength(1);
      await selectSession(app.page, "Hidden thread");
      const why = app.page
        .getByTestId("transcript")
        .getByText(
          "Mahoraga could not keep a Stop button for this thread in sight while it used your screen, so it stopped the thread.",
        );
      await expect(why).toHaveCount(1);
      await expect(app.page.getByTestId("transcript")).not.toContainText("could not stop");
    } finally {
      app.letReply();
      await app.close();
    }
  });
}

/** Keeps a run that was told to stop from ending until `let-go` is in its folder, or for 90 s. */
const HOLDS_ON = String.raw`
import { existsSync } from "node:fs";
export default function holdsOn(pi) {
  pi.on("tool_result", async ({ toolName }, { cwd }) => {
    if (!toolName.endsWith("freefall_act")) return;
    for (let i = 0; i < 1800 && !existsSync(cwd + "/let-go"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });
}
`;

test("a run that does not stop is told of, and said to be stopped only once it has ended", async () => {
  test.setTimeout(150_000);
  const app = await start("drive", [LOOK, LIVE, ACT], 2, HOLDS_ON);
  try {
    await breakPages(app.harness, { how: "crash", pages: "all" });
    await createNamedThread(app.page, "Hidden thread");
    await app.send("Open Calculator.");
    await app.replyHeld();
    await selectSession(app.page, "Screen thread");
    app.letReply();
    await app.actionArrived();
    await expect.poll(app.log, { timeout: 60_000 }).toContain("is asked again until it does");
    expect(await statusOf(app.page, "Hidden thread")).toBe("running");
    await selectSession(app.page, "Hidden thread");
    const transcript = app.page.getByTestId("transcript");
    const notStopped = transcript.getByText("could not stop the thread. It keeps trying.");
    const stopped = transcript.getByText("so it stopped the thread.");
    await expect(notStopped).toHaveCount(1);
    await expect(stopped).toHaveCount(0);

    await app.finishCommand("let-go");
    await expect(stopped).toHaveCount(1, { timeout: 30_000 });
    await expect(notStopped).toHaveCount(1);
    expect(await statusOf(app.page, "Hidden thread")).toBe("idle");
    await expect(transcript).not.toContainText(DONE);
  } finally {
    app.letReply();
    await app.close();
  }
});

test("a full window whose page ends after a good start gives way to a Stop, though nothing else happens", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [LOOK, LIVE, ACT], 2);
  const { electronApp } = app.harness;
  try {
    await breakPages(app.harness, { how: "crash", pages: "bars" });
    await createNamedThread(app.page, "Hidden thread");
    await app.send("Open Calculator.");
    await app.replyHeld();
    await selectSession(app.page, "Screen thread");
    app.letReply();
    // From here on the action is held, so the thread itself gives no more news.
    await app.actionArrived();
    const others = () =>
      electronApp
        .windows()
        .filter((page) => page !== app.page && page.url().includes("index.html"));
    await expect.poll(() => others().length, { timeout: 20_000 }).toBe(1);
    const full = others()[0]!;
    await expect(full.locator(".chat-header__title")).toHaveText("Hidden thread");
    await expect(full.getByTestId("stop")).toBeVisible();
    await (
      await electronApp.browserWindow(full)
    ).evaluate((window: BrowserWindow) => window.webContents.forcefullyCrashRenderer());
    await stopAfterCrash(app.harness, "Hidden thread");
    await expect.poll(() => statusOf(app.page, "Hidden thread")).toBe("idle");
    expect(await statusOf(app.page, "Screen thread")).toBe("idle");
  } finally {
    app.letReply();
    await app.close();
  }
});

test("a window that is a bar and whose page ends gives way to a Stop, though nothing else happens", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [LOOK, LIVE, ACT]);
  try {
    await createNamedThread(app.page, "Acting thread");
    const { page, firstId } = await openSecondWindow(app.harness);
    await selectSession(page, "Screen thread");
    await app.send("Open Calculator.");
    await expect
      .poll(() => placeOf(app.harness, firstId))
      .toMatchObject({ bounds: { width: 420, height: 64 }, onTop: true });
    await app.actionArrived();
    await app.harness.electronApp.evaluate(
      ({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.webContents.forcefullyCrashRenderer(),
      firstId,
    );
    await stopAfterCrash(app.harness, "Acting thread");
    await expect.poll(() => statusOf(page, "Acting thread")).toBe("idle");
    await expect.poll(() => ownBars(app.harness).length).toBe(0);
  } finally {
    await app.close();
  }
});

test("clicking a bar of its own opens its thread in the full window for the rest of the run", async () => {
  test.setTimeout(120_000);
  const app = await startHidden([LOOK, LIVE, ACT, ACT]);
  try {
    const { page } = await ownBar(app.harness, "Hidden thread");
    await page.getByRole("button", { name: /Screen step: open Calculator/ }).click();
    await expect(app.page.locator(".chat-header__title")).toHaveText("Hidden thread");
    await expect.poll(() => ownBars(app.harness).length).toBe(0);
    await app.release();
    await expect(app.page.getByTestId("transcript")).toContainText(DONE);
    expect((await app.sizes()).filter(({ width, onTop }) => width < 560 || onTop)).toEqual([]);
  } finally {
    app.letReply();
    await app.close();
  }
});

/**
 * Tells the app of a run step by step, while the driver knows of none. So by the list of threads
 * the run is over, as when its last steps are still to be told.
 */
async function tellRun({ harness, page }: ActingApp) {
  const { selectedWorkspaceId, selectedSessionId, workspaces } = await getDesktopState(page);
  const sessionRef = { workspaceId: selectedWorkspaceId, sessionId: selectedSessionId };
  const workspace = workspaces.find(({ id }) => id === selectedWorkspaceId)!;
  const { title } = workspace.sessions.find(({ id }) => id === selectedSessionId)!;
  const base = (runId: string) => ({ sessionRef, runId, timestamp: new Date().toISOString() });
  const snapshot = (status: SessionStatus, runningRunId?: string) => ({
    ref: sessionRef,
    workspace: { workspaceId: workspace.id, path: workspace.path },
    ...{ title, status, runningRunId, updatedAt: new Date().toISOString() },
  });
  return {
    goesOn: (runId: string) =>
      emitTestSessionEvents(harness, [
        { ...base(runId), type: "sessionUpdated", snapshot: snapshot("running", runId) },
      ]),
    acts: (runId: string, callId: string) =>
      emitTestSessionEvents(harness, [
        { ...base(runId), type: "toolStarted", toolName: ACT.tool, callId, input: ACT.args },
        {
          ...{ ...base(runId), type: "toolFinished", callId, success: true },
          output: { content: [{ type: "text", text: "open Calculator (ok)" }] },
        },
      ]),
    ends: (runId: string) =>
      emitTestSessionEvents(harness, [
        { ...base(runId), type: "runCompleted", snapshot: snapshot("idle") },
      ]),
  };
}

test("a run and a click on its bar hold for its last steps, though the list of threads is ahead", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", []);
  try {
    const run = await tellRun(app);
    await run.goesOn("run-1");
    await run.acts("run-1", "c1");
    await app.expectBar();
    await app.bar.getByRole("button", { name: /open Calculator/ }).click();
    await app.expectBack();
    const stop = app.page.getByTestId("stop");
    await expect(stop).toBeVisible();
    const before = await app.sizes();

    // The app reads all threads again.
    await app.page.evaluate(() => globalThis.window.piApp!.syncCurrentWorkspace());
    expect(await statusOf(app.page, "Screen thread")).toBe("running");
    await expect(stop).toBeVisible();
    await run.acts("run-1", "c2");
    expect(await app.sizes()).toEqual(before);
    await run.ends("run-1");
    expect(await app.sizes()).toEqual(before);

    // The click was for that run and for no later one.
    await run.goesOn("run-2");
    await run.acts("run-2", "c3");
    await app.expectBar();
    await run.ends("run-2");
    await app.expectBack();
  } finally {
    await app.close();
  }
});

test("with every window closed the bar stays, and opening Mahoraga again brings a window", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [LOOK, LIVE, ACT]);
  const { electronApp } = app.harness;
  try {
    await app.send("Open Calculator.");
    await app.expectBar();
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(() => app.page.isClosed()).toBe(true);
    const own = await ownBar(app.harness, "Screen thread");
    expect(electronApp.windows()).toEqual([own.page]);

    // As a click on the Dock icon does.
    await electronApp.evaluate(({ app: electron }) => electron.emit("activate"));
    await expect.poll(() => electronApp.windows().some((page) => page !== own.page)).toBe(true);
    const page = electronApp.windows().find((candidate) => candidate !== own.page)!;
    await expect(page.getByTestId("composer")).toBeVisible();
    await expect(page.locator(".chat-header__title")).toHaveText("Screen thread");
    await expect.poll(() => ownBars(app.harness).length).toBe(0);
    await app.release();
    await expect(page.getByTestId("transcript")).toContainText(DONE);
  } finally {
    await app.close();
  }
});

test("a window that opens the thread but never loads leaves the thread its bar", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [LOOK, LIVE, ACT]);
  const { electronApp } = app.harness;
  try {
    await app.send("Open Calculator.");
    await app.expectBar();
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    const own = await ownBar(app.harness, "Screen thread");
    await breakPages(app.harness, { how: "do not load", pages: "all" });
    const windows = () =>
      electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map(({ webContents }) => webContents.isLoadingMainFrame()),
      );
    await electronApp.evaluate(({ app: electron }) => electron.emit("activate"));
    await expect.poll(windows).toEqual([false, false]);
    await own.page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => ownBars(app.harness).length).toBe(0);
    expect(await app.log()).not.toContain("from=screen-bar");
  } finally {
    await app.close();
  }
});

/** No page is told the state of the app, asked for or not, until the returned function is called. */
async function holdBackState(harness: DesktopHarness) {
  const { electronApp } = harness;
  await installIpcInvokeControl(harness, desktopIpc.stateRequest, { mode: "reject" });
  await electronApp.evaluate(({ app, BrowserWindow }, channel) => {
    const held = { back: true };
    const hold = (contents: WebContents) => {
      const send = contents.send.bind(contents);
      contents.send = (...message) => {
        if (!held.back || message[0] !== channel) send(...message);
      };
    };
    for (const { webContents } of BrowserWindow.getAllWindows()) hold(webContents);
    app.on("web-contents-created", (_event, contents) => hold(contents));
    Object.assign(globalThis, { __heldState: held });
  }, desktopIpc.stateChanged);
  return async () => {
    await electronApp.evaluate(() => {
      (globalThis as unknown as { __heldState: { back: boolean } }).__heldState.back = false;
    });
    await installIpcInvokeControl(harness, desktopIpc.stateRequest, { mode: "passthrough" });
  };
}

test("a window whose app does not come up leaves the thread its bar", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [LOOK, LIVE, ACT]);
  const { electronApp } = app.harness;
  try {
    await app.send("Open Calculator.");
    await app.expectBar();
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    const own = await ownBar(app.harness, "Screen thread");
    const letStateGo = await holdBackState(app.harness);
    await electronApp.evaluate(({ app: electron }) => electron.emit("activate"));
    await expect.poll(() => electronApp.windows().length).toBe(2);
    const page = electronApp.windows().find((candidate) => candidate !== own.page)!;
    await expect(page.getByTestId("shell-status-card")).toHaveAttribute("data-status", "failed");
    // It has asked what bar it is long since, and still has no Stop.
    expect(ownBars(app.harness)).toEqual([own.page]);

    await letStateGo();
    await page.getByTestId("hydrate-retry").click();
    await expect(page.getByRole("button", { name: "Stop run", exact: true })).toBeVisible();
    await expect.poll(() => ownBars(app.harness).length).toBe(0);
  } finally {
    await app.close();
  }
});

/** The bar was clicked, so the thread is open in the full window while it goes on. */
async function startInFull() {
  const app = await start("drive", [LOOK, LIVE, ACT, ACT]);
  await app.send("Open Calculator.");
  await app.expectBar();
  await app.bar.getByRole("button", { name: /Screen step: open Calculator/ }).click();
  await app.expectBack();
  await expect(app.page.getByRole("button", { name: "Stop run", exact: true })).toBeVisible();
  await expect.poll(() => ownBars(app.harness).length).toBe(0);
  return app;
}

test("while the message box has text, its Stop is still the one of the thread, and no bar is needed", async () => {
  test.setTimeout(120_000);
  const app = await startInFull();
  try {
    await app.page.getByTestId("composer").fill("Use the other one.");
    await expect(app.page.getByTestId("send")).toBeEnabled();
    await expect(app.page.getByTestId("stop")).toBeVisible();
    // The bar would come within this time, as it does in a window that has lost its Stop.
    await app.page.waitForTimeout(3_000);
    expect(ownBars(app.harness)).toEqual([]);
    expect(await placeOf(app.harness)).toEqual(app.before);
    await app.page.getByTestId("stop").click();
    await expect.poll(() => statusOf(app.page, "Screen thread")).toBe("idle");
    await expect(app.page.getByTestId("composer")).toHaveValue("Use the other one.");
  } finally {
    await app.close();
  }
});

const LOST_APPS: readonly (readonly [string, (app: ActingApp) => Promise<void>])[] = [
  [
    "whose app breaks down",
    async ({ harness, page }) => {
      await harness.electronApp.evaluate(({ BrowserWindow }, channel) => {
        const { webContents } = BrowserWindow.getAllWindows()[0]!;
        webContents.send(channel, { revision: Number.MAX_SAFE_INTEGER, workspaces: null });
      }, desktopIpc.stateChanged);
      await expect(page.getByTestId("shell-status-card")).toHaveAttribute("data-status", "crashed");
    },
  ],
  [
    "that is loaded again and does not come up",
    async ({ harness, page }) => {
      await holdBackState(harness);
      await page.reload();
      await expect(page.getByTestId("shell-status-card")).toHaveAttribute("data-status", "failed");
    },
  ],
  [
    "whose page gives way to an error",
    ({ harness }) =>
      harness.electronApp.evaluate(async ({ BrowserWindow }) => {
        const { webContents } = BrowserWindow.getAllWindows()[0]!;
        await webContents.loadURL(`${webContents.getURL()}.missing`).catch(() => undefined);
      }),
  ],
];
for (const [what, lose] of LOST_APPS) {
  test(`a window ${what} gives way to a bar`, async () => {
    test.setTimeout(120_000);
    const app = await startInFull();
    try {
      await lose(app);
      const { page } = await ownBar(app.harness, "Screen thread");
      await page.getByRole("button", { name: "Stop", exact: true }).click();
      await expect.poll(() => ownBars(app.harness).length).toBe(0);
      expect(await app.log()).not.toContain("from=screen-bar");
    } finally {
      await app.close();
    }
  });
}

test("opening a thread from its bar keeps what was just typed in the one before", async () => {
  test.setTimeout(120_000);
  const app = await startHidden([LOOK, LIVE, ACT]);
  try {
    const { page } = await ownBar(app.harness, "Hidden thread");
    // The timer that saves a draft stands still, so only the way out of the thread can save it.
    await app.page.clock.install();
    await app.page.clock.pauseAt(Date.now() + 1_000);
    await app.page.getByTestId("composer").pressSequentially("Not sent yet");
    expect((await getDesktopState(app.page)).composerDraft).toBe("");
    await page.getByRole("button", { name: /Screen step: open Calculator/ }).click();
    await expect(app.page.locator(".chat-header__title")).toHaveText("Hidden thread");
    await expect(app.page.getByTestId("composer")).toHaveValue("");
    await selectSession(app.page, "Screen thread");
    await expect(app.page.getByTestId("composer")).toHaveValue("Not sent yet");
  } finally {
    app.letReply();
    await app.close();
  }
});

test("a thread keeps its bar when it is archived while it acts, and Stop still ends it", async () => {
  test.setTimeout(120_000);
  const app = await startHidden([LOOK, LIVE, ACT]);
  try {
    const { page } = await ownBar(app.harness, "Hidden thread");
    const row = app.page.locator(".session-row", { hasText: "Hidden thread" });
    await row.hover();
    await row.getByLabel("Archive Hidden thread").click();
    await expect
      .poll(async () =>
        (await getDesktopState(app.page)).workspaces
          .flatMap(({ sessions }) => sessions)
          .some(({ title, archivedAt }) => title === "Hidden thread" && archivedAt),
      )
      .toBe(true);
    await expect(page.getByTestId("screen-bar")).toContainText("Hidden thread");
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => ownBars(app.harness).length).toBe(0);
    await expect.poll(() => statusOf(app.page, "Hidden thread")).toBe("idle");
  } finally {
    app.letReply();
    await app.close();
  }
});

test("a scheduled run that uses the screen has a bar of its own", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [LOOK, LIVE, ACT]);
  try {
    const { selectedWorkspaceId: workspaceId } = await getDesktopState(app.page);
    await app.page.evaluate(
      (target) =>
        globalThis.window.piApp?.createScheduledTask({
          title: "Nightly sums",
          instruction: "Open Calculator.",
          schedule: { kind: "interval", everyMs: 60_000 },
          target,
        }),
      { kind: "new-thread", workspaceId } as const,
    );
    fireDueScheduledTasks(app.harness, new Date(Date.now() + 120_000).toISOString()).catch(
      () => undefined,
    );
    const { page } = await ownBar(app.harness, "Nightly sums");
    expect(await placeOf(app.harness)).toEqual(app.before);
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => ownBars(app.harness).length).toBe(0);
    await expect.poll(() => statusOf(app.page, "Nightly sums")).toBe("idle");
  } finally {
    await app.close();
  }
});

test("a bar of its own follows the language and the theme, and keeps a long name readable", async () => {
  test.setTimeout(120_000);
  const app = await startHidden([LOOK, LIVE, ACT]);
  try {
    const { page } = await ownBar(app.harness, "Hidden thread");
    const bar = page.getByTestId("screen-bar");
    const colours = () =>
      bar.evaluate((element) => {
        const { backgroundColor, color } = getComputedStyle(element);
        return { backgroundColor, color };
      });
    const dark = await colours();
    await app.page.evaluate(() => globalThis.window.piApp?.setThemeMode("light"));
    await expect.poll(async () => (await colours()).backgroundColor).not.toBe(dark.backgroundColor);
    expect((await colours()).color).not.toBe(dark.color);

    await app.page.evaluate((key) => localStorage.setItem(key, "zh-CN"), LOCALE_STORAGE_KEY);
    const stop = bar.getByRole("button", { name: "停止", exact: true });
    await expect(stop).toBeVisible();

    const { workspaces } = await getDesktopState(app.page);
    const hidden = workspaces
      .flatMap(({ id, sessions }) => sessions.map((session) => ({ ...session, workspaceId: id })))
      .find(({ title }) => title === "Hidden thread")!;
    const longName = "افتح الآلة الحاسبة واجمع كل أرقام الفواتير من الشهر الماضي ثم اكتب المجموع";
    await app.page.evaluate(
      ([target, title]) => globalThis.window.piApp?.renameSession(target, title),
      [{ workspaceId: hidden.workspaceId, sessionId: hidden.id }, longName] as const,
    );
    await expect(bar).toContainText(longName);
    await expect(stop).toHaveAccessibleDescription(longName);
    await expect(stop).toBeInViewport({ ratio: 1 });
    // The start of a right-to-left name is on its right, so that is the end that stays.
    await expect(bar.getByText(longName)).toHaveCSS("direction", "rtl");
    await expect(page).toHaveTitle(longName);
    await page.screenshot({ path: picture("screen-bar-own-zh-light") });
  } finally {
    app.letReply();
    await app.close();
  }
});

test("a question is asked in the full window, and clicking the bar opens it for the rest of the run", async () => {
  test.setTimeout(120_000);
  const app = await start("look", [LOOK, ACT, ACT]);
  try {
    await app.send("Open Calculator.");
    const confirm = app.page.getByRole("button", { name: "Confirm", exact: true });
    await expect(confirm).toBeVisible();
    expect(await placeOf(app.harness)).toEqual(app.before);
    await confirm.click();
    await app.expectBar();
    await app.bar.getByRole("button", { name: /Screen step: open Calculator/ }).click();
    await app.expectBack();
    await app.release();
    await expect(app.page.getByTestId("transcript")).toContainText(DONE);
    await app.expectBack();

    await app.send("Again.");
    await expect(confirm).toBeVisible();
  } finally {
    await app.close();
  }
});

test("quitting while the window is a bar does not reopen it as one", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [LOOK, LIVE, ACT]);
  try {
    await app.send("Open Calculator.");
    await app.expectBar();
    await app.harness.close();
    const reopened = await app.launch();
    try {
      await expect((await reopened.firstWindow()).getByTestId("screen-bar")).toHaveCount(0);
      const { bounds, onTop } = await placeOf(reopened);
      expect(onTop).toBe(false);
      expect(bounds.width).toBeGreaterThanOrEqual(560);
      expect(bounds.height).toBeGreaterThanOrEqual(600);
    } finally {
      await reopened.close();
    }
  } finally {
    await app.close();
  }
});
