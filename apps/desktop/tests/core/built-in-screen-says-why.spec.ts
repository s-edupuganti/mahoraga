import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { NOTHING_KNOWN, type BuiltInPermissions } from "../../contracts/built-in-permissions";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import type { StandInPermissions } from "../../electron/application/built-in-screen-driver";
import { createNamedThread, selectSession, type DesktopHarness } from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { scriptedApp } from "../helpers/scripted-app";
import type { ScriptedReply } from "../helpers/scripted-openai-server";
import {
  driversStarted,
  endAll,
  standInHelper,
  stepsDone,
  stillRunning,
} from "../helpers/stand-in-screen-driver";
import {
  CALCULATOR,
  CALCULATOR_ADDED,
  CALCULATOR_CLEARED,
  CALCULATOR_READ,
} from "../unit/screen-driver-results";

test.skip(process.platform === "win32", "the screen driver is a macOS program");

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/built-in-screen-says-why");
const ALLOWED: BuiltInPermissions = { appControl: "all_apps", screenRecording: "on" };
const REASON = "the helper's own words for the log";
const tool = (name: string): ScriptedReply => ({ tool: builtInScreenToolName(name), args: {} });

interface App {
  readonly harness: DesktopHarness;
  readonly window: Page;
  readonly folder: string;
  readonly freefall: Awaited<ReturnType<typeof makeFreefall>>;
  /** Sends a message, which the model answers with these. */
  readonly ask: (...replies: readonly ScriptedReply[]) => Promise<void>;
  /** What the helper would say of macOS's permissions. Nothing here asks macOS. */
  readonly macSays: (answer: BuiltInPermissions) => Promise<void>;
}

/**
 * The app with a stand-in for the helper, beside a Freefall that is open, allowed and waiting. Gives
 * the app's log once it has quit.
 */
async function withApp(name: string, use: (app: App) => Promise<void>): Promise<string> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "built-in-why-")));
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  const next: ScriptedReply[] = [];
  const { launch, server, userDataDir } = await scriptedApp(name, (request) =>
    request.toolNames.includes("bash")
      ? (next.shift() ?? { text: "Done." })
      : { text: "Thread title" },
  );
  const harness = await launch("drive", {
    HOME: home,
    MAHORAGA_SETUP: "1",
    MAHORAGA_FREEFALL_APP: freefall.appPath,
    MAHORAGA_SCREEN_DRIVER: "builtin",
    MAHORAGA_SCREEN_HELPER_PATH: standInHelper(folder),
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Screen thread");
    let asked = 0;
    const ask: App["ask"] = async (...replies) => {
      next.splice(0, next.length, ...replies, { text: `Answer ${(asked += 1)}.` });
      const composer = window.getByTestId("composer");
      await composer.fill("Go on");
      await composer.press("Enter");
    };
    const macSays: App["macSays"] = (answer) =>
      harness.electronApp.evaluate((_electron, said) => {
        const { __PI_APP_TEST_HOOKS: hooks } = globalThis as unknown as {
          __PI_APP_TEST_HOOKS: { builtInPermissions: StandInPermissions };
        };
        hooks.builtInPermissions.answer = said;
      }, answer);
    await use({ harness, window, folder, freefall, ask, macSays });
  } finally {
    await harness.close();
    await server.close();
    await freefall.quit();
    endAll(folder);
  }
  expect(stillRunning(folder)).toEqual([]);
  for (const made of [folder, home]) await rm(made, { recursive: true });
  const logs = join(userDataDir, "logs");
  const [log = ""] = await readdir(logs);
  return readFile(join(logs, log), "utf8");
}

test("with the built-in driver Freefall is left alone, and quitting ends the driver", async () => {
  test.setTimeout(120_000);
  const log = await withApp("built-in-alone", async ({ window, folder, freefall, ask }) => {
    await ask(tool("start_session"), tool("list_windows"));
    await expect(window.getByTestId("transcript")).toContainText("Answer 1.");
    expect(stillRunning(folder)).toHaveLength(2);
    // It is open and allowed, so Mahoraga would have connected by now.
    expect(freefall.probes).toEqual([]);
    expect(await freefall.toolPorts()).toEqual([]);
    expect(existsSync(freefall.opened)).toBe(false);
  });
  // By itself, before the end of Mahoraga would take it along.
  expect(log).toMatch(/ screen-driver\.state status=stopped\n[^]* app\.quit\n$/);
});

test("when the driver cannot work, the thread and setup say why in the same words", async () => {
  test.setTimeout(180_000);
  await withApp("built-in-why", async ({ harness, window, folder, ask, macSays }) => {
    const transcript = window.getByTestId("transcript");
    const row = transcript.locator(".timeline-tool__detail").last();
    const lastStep = transcript.locator(".timeline-tool").last();
    const inAStep = () =>
      expect.poll(() => stepsDone(folder), { timeout: 30_000 }).toBeGreaterThan(0);
    const refused =
      "The screen driver did not start: it cannot confirm that Mahoraga is unchanged. Quit and reopen Mahoraga. If that does not help, install it again.";

    await test.step("a helper that refuses, in the thread", async () => {
      await macSays({ ...NOTHING_KNOWN, refused: REASON });
      await ask(tool("start_session"));
      await expect(transcript).toContainText("Answer 1.");
      await expect(row).toContainText(refused);
      await expect(lastStep).toHaveClass(/timeline-tool--error/);
      await expect(transcript).not.toContainText(REASON);
      await window.screenshot({ path: join(ARTIFACTS, "refused-thread.png") });
      expect(driversStarted(folder)).toEqual([]);
    });

    await test.step("and in setup, which reads it again", async () => {
      await window.getByRole("button", { name: "Settings", exact: true }).click();
      const settings = window.getByTestId("settings-surface");
      await settings.getByRole("button", { name: "General", exact: true }).click();
      await settings.getByRole("button", { name: "Open setup" }).click();
      const setup = window.getByTestId("setup");
      await expect(setup.getByRole("alert")).toHaveText(refused);
      await expect(setup).not.toContainText(REASON);
      await setup.getByRole("alert").scrollIntoViewIfNeeded();
      await window.screenshot({ path: join(ARTIFACTS, "refused-setup.png") });
      await macSays(ALLOWED);
      await harness.electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]!.emit("focus");
      });
      await expect(setup.getByRole("alert")).toHaveCount(0);
      await setup.getByRole("button", { name: "Start chatting" }).click();
      await selectSession(window, "Screen thread");
    });

    await test.step("a permission that is missing", async () => {
      await macSays({ appControl: "none", screenRecording: "off" });
      await ask(tool("start_session"));
      await expect(transcript).toContainText("Answer 2.");
      await expect(row).toContainText(
        "Mahoraga cannot use the screen: macOS has not allowed “Screen Recording” and “App control”. Allow it in setup: Settings, General, “Open setup”.",
      );
      await window.screenshot({ path: join(ARTIFACTS, "permission-thread.png") });
      expect(driversStarted(folder)).toEqual([]);
    });

    await test.step("a driver that crashes in the middle of a step", async () => {
      await macSays(ALLOWED);
      await ask(tool("start_session"), tool("run_steps"));
      await inAStep();
      process.kill(driversStarted(folder)[0]![0]!, "SIGKILL");
      await expect(transcript).toContainText("Answer 3.");
      await expect(row).toContainText(
        "The screen driver stopped in the middle of this step, and it may have acted.",
      );
      await expect(lastStep).toHaveClass(/timeline-tool--unclear/);
      await expect(lastStep).not.toHaveClass(/timeline-tool--error/);
      await window.screenshot({ path: join(ARTIFACTS, "crashed-thread.png") });
    });

    await test.step("a button that may still be down after Stop", async () => {
      await rm(join(folder, "steps"));
      await ask(tool("run_steps"));
      await inAStep();
      await macSays({ appControl: "none", screenRecording: "on" });
      const bar = window.getByTestId("screen-bar");
      await bar.getByRole("button", { name: "Stop", exact: true }).click();
      await expect(transcript).toContainText(
        "A mouse button or a key may still be held down, because macOS no longer lets Mahoraga control apps.",
      );
      await window.screenshot({ path: join(ARTIFACTS, "held-thread.png") });
    });
  });
});

test("a row says which buttons were clicked, also where the driver gives them no name", async () => {
  test.setTimeout(120_000);
  await withApp("built-in-named-rows", async ({ window, folder, ask }) => {
    const batches = [CALCULATOR_CLEARED, CALCULATOR_ADDED];
    await writeFile(
      join(folder, "replies"),
      JSON.stringify([[CALCULATOR_READ], ...batches.map(({ reply }) => reply)]),
    );
    await ask(
      tool("start_session"),
      { tool: builtInScreenToolName("get_window_state"), args: CALCULATOR },
      ...batches.map(({ steps }) => ({
        tool: builtInScreenToolName("run_steps"),
        args: { ...CALCULATOR, steps, observe: {} },
      })),
    );
    const transcript = window.getByTestId("transcript");
    await expect(transcript).toContainText("Answer 1.");
    const named = async () => {
      await expect(transcript).toContainText("Clicked the button “All Clear”");
      await expect(transcript).toContainText(
        "Clicked the button “1”; clicked the button “0”; clicked the button “Add”; clicked the button “2”",
      );
      await expect(transcript).not.toContainText("licked a button");
    };
    await named();
    await window.screenshot({ path: join(ARTIFACTS, "named-rows.png") });
    await createNamedThread(window, "Another thread");
    await selectSession(window, "Screen thread");
    await named();
  });
});
