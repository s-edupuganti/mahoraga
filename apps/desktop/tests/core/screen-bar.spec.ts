import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

const placeOf = ({ electronApp }: DesktopHarness) =>
  electronApp.evaluate(({ BrowserWindow, screen: displays }) => {
    const window = BrowserWindow.getAllWindows()[0]!;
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
  });

async function start(level: string, steps: readonly ScriptedReply[]) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("screen-bar");
  const home = await mkdtemp(join(tmpdir(), "sb-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  await mkdir(freefall.markerDir, { recursive: true });
  const hold = join(freefall.markerDir, "hold");
  await writeFile(hold, "");
  const server = await startScriptedOpenAiServer((request) => {
    if (!request.toolNames.includes(screen("act"))) return { text: "Thread title" };
    const asked = request.messages.map(({ role }) => role).lastIndexOf("user");
    const done = request.messages.slice(asked).filter((message) => message.role === "tool");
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
    bar: page.getByTestId("screen-bar"),
    send: async (message: string) => {
      const composer = page.getByTestId("composer");
      await composer.fill(message);
      await composer.press("Enter");
    },
    launch,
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

test("Stop on the bar stops the run that is acting, whichever thread is open", async () => {
  test.setTimeout(120_000);
  const app = await start("drive", [LOOK, LIVE, ACT]);
  try {
    const other = await getDesktopState(app.page);
    await createNamedThread(app.page, "Acting thread");
    const acting = await getDesktopState(app.page);
    await app.send("Open Calculator.");
    await app.expectBar();
    await app.page.evaluate((target) => globalThis.window.piApp?.selectSession(target), {
      workspaceId: other.selectedWorkspaceId,
      sessionId: other.selectedSessionId,
    });
    await app.bar.getByRole("button", { name: "Stop", exact: true }).click();
    await app.expectBack();
    await app.page.locator(`.session-row[data-session-id="${acting.selectedSessionId}"]`).click();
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
    const sizes = await app.harness.electronApp.evaluate(
      () =>
        (globalThis as { __screenBarSizes?: { width: number; onTop: boolean }[] }).__screenBarSizes,
    );
    expect(sizes?.filter(({ width, onTop }) => width < 560 || onTop)).toEqual([]);
  } finally {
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
