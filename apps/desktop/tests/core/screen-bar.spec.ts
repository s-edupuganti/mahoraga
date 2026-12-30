import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  type DesktopHarness,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { startScriptedOpenAiServer, type ScriptedReply } from "../helpers/scripted-openai-server";

const SCREENSHOT = resolve(__dirname, "../../../../.artifacts/mahoraga/screen-bar.png");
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

const placeOf = ({ electronApp }: DesktopHarness, id?: number) =>
  electronApp.evaluate(({ BrowserWindow, screen: displays }, windowId) => {
    const window =
      windowId === undefined ? BrowserWindow.getAllWindows()[0]! : BrowserWindow.fromId(windowId)!;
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
async function start(level: string, steps: readonly ScriptedReply[], held?: number) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("screen-bar");
  const home = await mkdtemp(join(tmpdir(), "sb-"));
  const freefall = await makeFreefall(home, { mcp: ["record-tools"] });
  await freefall.allow();
  await mkdir(freefall.markerDir, { recursive: true });
  const hold = join(freefall.markerDir, "hold");
  await writeFile(hold, "");
  let letReply = () => {};
  const replyLet = new Promise<void>((resolve) => {
    letReply = resolve;
  });
  const server = await startScriptedOpenAiServer(async (request) => {
    if (!request.toolNames.includes(screen("act"))) return { text: "Thread title" };
    const asked = request.messages.map(({ role }) => role).lastIndexOf("user");
    const done = request.messages.slice(asked).filter((message) => message.role === "tool");
    if (done.length === held) await replyLet;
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
    await app.page.screenshot({ path: SCREENSHOT });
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
    await expect(app.page.getByTestId("send")).toHaveAttribute("aria-label", "Send message");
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
    await expect(app.page.getByTestId("send")).not.toHaveAttribute("aria-label", "Send message");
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
    const threadOf = async (page: typeof app.page) => {
      const { selectedWorkspaceId, selectedSessionId } = await getDesktopState(page);
      return { workspaceId: selectedWorkspaceId, sessionId: selectedSessionId };
    };
    const show = (page: typeof app.page, thread: Awaited<ReturnType<typeof threadOf>>) =>
      page.evaluate((target) => globalThis.window.piApp?.selectSession(target), thread);
    const other = await threadOf(app.page);
    await createNamedThread(app.page, "Acting thread");
    const acting = await threadOf(app.page);
    const { page, firstId, secondId } = await openSecondWindow(app.harness);
    const isBar = (id: number) =>
      expect
        .poll(() => placeOf(app.harness, id))
        .toMatchObject({ bounds: { width: 420, height: 64 }, onTop: true });
    const isFull = (id: number, { bounds }: typeof app.before) =>
      expect.poll(() => placeOf(app.harness, id)).toMatchObject({ bounds, onTop: false });
    // The second window opened last, so it is the active one. It shows another thread.
    await show(page, other);
    const secondBefore = await placeOf(app.harness, secondId);

    await app.send("Open Calculator.");
    await isBar(firstId);
    await isFull(secondId, secondBefore);
    await expect(page.getByTestId("screen-bar")).toHaveCount(0);

    await show(app.page, other);
    await isFull(firstId, app.before);
    await isFull(secondId, secondBefore);
    await expect(app.bar).toHaveCount(0);

    await show(page, acting);
    await isBar(secondId);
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
    const { selectedWorkspaceId, selectedSessionId } = await getDesktopState(app.page);
    await createNamedThread(app.page, "Acting thread");
    const acting = (await getDesktopState(app.page)).selectedSessionId;
    await app.send("Open Calculator.");
    await app.page.evaluate((target) => globalThis.window.piApp?.selectSession(target), {
      workspaceId: selectedWorkspaceId,
      sessionId: selectedSessionId,
    });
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
    await app.page.locator(`.session-row[data-session-id="${acting}"]`).click();
    await expect(app.page.getByTestId("transcript")).toContainText(DONE);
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
