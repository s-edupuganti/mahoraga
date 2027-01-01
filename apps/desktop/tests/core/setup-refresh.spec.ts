import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { desktopIpc } from "../../contracts/ipc";
import type { ScreenSetup } from "../../contracts/setup";
import { createFreefallChoices } from "../../electron/freefall/choices";
import {
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  seedAgentDir,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";

const ready = "Ready. Your chats can use the screen.";
const unavailable = "We couldn’t check screen access. Close setup and try again.";
const starting = "Starting Freefall…";
const unconfirmed = /^Freefall is connected, but has not said which mode it is in/;

async function launch(home: string, appPath?: string) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  return launchDesktop(userDataDir, {
    agentDir,
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: home,
      MAHORAGA_FREEFALL_APP: appPath,
      MAHORAGA_SCREEN_DRIVER: "freefall",
      MAHORAGA_SETUP: "1",
      MAHORAGA_LEVEL: undefined,
    },
  });
}

test("setup renders the confirmed mode after launch, Reopen and a mode switch", async () => {
  test.skip(process.platform !== "darwin", "Uses a temporary macOS bundle and preferences");
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  await freefall.quit();
  await createFreefallChoices(home).save("background");
  // Count pictures separately from readiness checks. The normal stand-in doesn't expose them.
  let mode: string | undefined;
  const calls: string[] = [];
  const brain = createServer((socket) => {
    socket.once("data", (data: Buffer) => {
      if (!mode) return socket.destroy();
      const { op } = JSON.parse(data.toString()) as { op: string };
      calls.push(op);
      socket.end(JSON.stringify({ value: op === "observe" ? { mode } : [] }) + "\n");
    });
  });
  await new Promise<void>((done) => brain.listen(join(home, ".freefall/control-8765.sock"), done));
  const harness = await launch(home, freefall.appPath);
  try {
    const page = await harness.firstWindow();
    const setup = page.getByTestId("setup");
    // Pass through every real setup request. No product endpoint exposes read counts.
    const reads = await harness.electronApp.evaluateHandle(({ ipcMain }, channel) => {
      type Handler = (...args: unknown[]) => unknown;
      const original = (
        ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, Handler> }
      )._invokeHandlers.get(channel);
      if (!original) throw new Error("missing setup handler");
      const times: number[] = [];
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (...args) => {
        times.push(Date.now());
        return original(...args);
      });
      return times;
    }, desktopIpc.getScreenSetup);
    const connect = async (action: string, opens: number, next: "drive" | "background") => {
      await expect
        .poll(async () =>
          existsSync(freefall.opened)
            ? (await readFile(freefall.opened, "utf8")).trim().split("\n").length
            : 0,
        )
        .toBe(opens);
      const label = next === "drive" ? "Drive is on" : "Background is on";
      // Timestamp the renderer's visible text, not the next Playwright retry or the main log.
      const rendered = await setup.evaluateHandle(
        (dialog, expected) => {
          const result = { at: 0 };
          const observer = new MutationObserver(() => {
            const badge = dialog.querySelector(".setup__badge");
            const status = dialog.querySelector(".setup__status");
            if (
              badge?.textContent === expected.label &&
              badge.getClientRects().length &&
              status?.textContent === expected.ready &&
              status.getClientRects().length
            ) {
              result.at = Date.now();
              observer.disconnect();
            }
          });
          observer.observe(dialog, { childList: true, subtree: true, characterData: true });
          return result;
        },
        { label, ready },
      );
      calls.length = 0;
      const healthy = Date.now();
      mode = next;
      await expect(setup.getByTestId("setup-drive").getByRole("status")).toHaveText(label);
      await expect(setup.getByText(ready)).toBeVisible();
      const visible = await rendered.evaluate((result) => result.at);
      const polls = await reads.evaluate(
        (times, range) => times.filter((t) => t >= range.healthy && t <= range.visible),
        { healthy, visible },
      );
      console.log(
        "Setup Electron",
        JSON.stringify({ action, ms: visible - healthy, reads: polls.length, calls }),
      );
      expect(visible).toBeGreaterThanOrEqual(healthy);
      expect(calls.filter((op) => op === "observe")).toHaveLength(1);
    };
    await expect(setup.getByText(starting)).toBeVisible();
    await connect("launch", 1, "background");
    mode = undefined;
    await setup.getByRole("button", { name: "Open Freefall" }).click();
    await connect("reopen", 2, "background");
    mode = undefined;
    await setup.getByRole("button", { name: "Turn on Drive" }).click();
    await connect("switch", 3, "drive");
    const n = await reads.evaluate((times) => times.length);
    await expect.poll(() => reads.evaluate((times) => times.length)).toBeGreaterThanOrEqual(n + 2);
    console.log(
      "Setup idle",
      await reads.evaluate((times) => times.at(-1)! - times.at(-2)!),
      calls,
    );
    expect(calls.filter((op) => op === "observe")).toHaveLength(1);
  } finally {
    await harness.close();
    brain.close();
  }
});

test("transitions take bounded early looks, discard stale answers and stop when closed", async () => {
  const harness = await launch(await mkdtemp(join(tmpdir(), "ff-")));
  try {
    const page = await harness.firstWindow();
    const setup = page.getByTestId("setup");
    const badge = setup.getByTestId("setup-drive").getByRole("status");
    const done = setup.getByRole("img", { name: "Step 3, done", exact: true });
    const apart = setup.getByText(/^Freefall’s mode above is how it clicks/);
    const close = setup.getByRole("button", { name: "Skip for now" });
    await close.click();
    await page.keyboard.press(desktopShortcut(","));
    const settings = page.getByTestId("settings-surface");
    await settings.getByRole("button", { name: "General", exact: true }).click();

    // A real controller cannot delay a particular IPC reply independently of the next restart.
    // Hold that boundary in the test process and advance only the renderer's timers.
    const fixture = await harness.electronApp.evaluateHandle(
      ({ ipcMain }, ipc) => {
        const state = {
          next: {
            status: "starting",
            needsChoice: false,
            allowed: { "screen-recording": true, accessibility: true, microphone: false },
          } as ScreenSetup,
          reads: 0,
          changes: 0,
          opens: 0,
          hold: false,
          drop: false,
          release: () => {},
          finishChange: () => {},
        };
        ipcMain.removeHandler(ipc.read);
        ipcMain.handle(ipc.read, async () => {
          state.reads++;
          const answer = state.next;
          if (state.hold)
            await new Promise<void>((resolve) => {
              state.release = resolve;
            });
          if (state.drop) throw new Error("setup disconnected");
          return answer;
        });
        const refuseLate = (message: string) =>
          new Promise<never>((_, reject) => {
            state.finishChange = () => reject(new Error(message));
          });
        ipcMain.removeHandler(ipc.mode);
        ipcMain.handle(ipc.mode, () => {
          state.changes++;
          if (state.changes > 1) return refuseLate("mode change refused");
        });
        ipcMain.removeHandler(ipc.open);
        ipcMain.handle(ipc.open, () => {
          state.opens++;
          return refuseLate("restart refused");
        });
        return state;
      },
      {
        read: desktopIpc.getScreenSetup,
        mode: desktopIpc.useScreenMode,
        open: desktopIpc.openScreenApp,
      },
    );
    const reads = () => fixture.evaluate((state) => state.reads);
    const answer = (next: Pick<ScreenSetup, "status" | "mode" | "message">) =>
      fixture.evaluate((state, reply) => {
        state.next = { allowed: state.next.allowed, needsChoice: false, ...reply };
      }, next);
    const advance = async (ms: number) => {
      await page.clock.fastForward(ms);
      // Round-trip to main so a synchronous setup reply can arm the next renderer timer.
      await page.evaluate(async () => {
        await window.piApp?.getState();
      });
    };

    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 1_000);
    await settings.getByRole("button", { name: "Open setup" }).click();
    await expect(setup.getByText(starting)).toBeVisible();
    await answer({ status: "ready" });
    await advance(200);
    await expect.poll(reads).toBe(2);
    await expect(setup.getByText(ready)).toHaveCount(0);
    await answer({ status: "ready", mode: "background" });
    await advance(200);
    await expect(badge).toHaveText("Background is on");
    const idle = await reads();
    await advance(999);
    expect(await reads()).toBe(idle);

    // This Drive answer was captured before a new choice, and arrives after that choice.
    await answer({ status: "ready", mode: "drive" });
    await fixture.evaluate((state) => {
      state.hold = true;
    });
    await advance(1);
    await expect.poll(reads).toBe(idle + 1);
    await setup.getByRole("button", { name: "Turn on Drive" }).click();
    await expect.poll(() => fixture.evaluate((state) => state.changes)).toBe(1);
    await advance(2_000);
    expect(await reads()).toBe(idle + 1);
    await expect(badge).toHaveCount(0);
    await answer({ status: "ready", mode: "guide" });
    await fixture.evaluate((state) => {
      state.hold = false;
      state.release();
    });
    await expect(badge).toHaveText("Guide is on");
    await expect(setup.getByText("Drive is on")).toHaveCount(0);

    // Hiding a previous mode must not discard the error from a refused switch.
    await answer({ status: "starting" });
    await setup.getByRole("button", { name: "Turn on Drive" }).click();
    await expect.poll(() => fixture.evaluate((state) => state.changes)).toBe(2);
    await advance(10_000); // Freefall can take this long just to quit.
    await expect(setup.getByText(starting)).toBeVisible();
    await fixture.evaluate((state) => state.finishChange());
    await expect(setup.getByRole("alert")).toContainText("mode change refused");
    await expect(setup.getByText(starting)).toBeVisible();

    // A controller without a mode must not leave setup polling rapidly or stuck on Starting.
    await answer({ status: "ready" });
    await advance(200);
    await expect(setup.getByText(starting)).toBeVisible();
    const waiting = await reads();
    for (let i = 0; i < 5; i++) await advance(250);
    await expect(setup.getByText(unconfirmed)).toBeVisible();
    await expect(setup.getByText(ready)).toHaveCount(0);
    expect((await reads()) - waiting).toBeLessThanOrEqual(4);
    await expect(badge).toHaveText("");
    // From here it reads once a second, as it does for a known mode.
    const slow = await reads();
    for (let i = 1; i <= 3; i++) {
      await advance(1_000);
      await expect.poll(reads).toBe(slow + i);
      await expect(setup.getByText(unconfirmed)).toBeVisible();
    }
    await advance(900);
    expect(await reads()).toBe(slow + 3);

    // A mode in a word Mahoraga does not know is no mode either, also after a known one.
    for (const mode of ["", "unknown"]) {
      await answer({ status: "ready", mode: "guide" });
      await advance(1_000);
      await expect(badge).toHaveText("Guide is on");
      await expect(setup.getByText(ready)).toBeVisible();
      await expect(done).toBeVisible();
      await expect(apart).toBeVisible();
      await answer({ status: "ready", mode });
      await advance(1_000);
      for (let i = 0; i < 5; i++) await advance(250);
      await expect(setup.getByText(unconfirmed)).toBeVisible();
      await expect(setup.getByText(ready)).toHaveCount(0);
      await expect(done).toHaveCount(0);
      await expect(apart).toHaveCount(0);
      await expect(badge).toHaveText("");
      await expect(setup.getByRole("button", { name: "Turn on Drive" })).toBeEnabled();
      await expect(setup.getByRole("button", { name: "Use Background" })).toBeEnabled();
    }
    await answer({ status: "needs-permission" });
    await advance(1_000);
    await expect(setup.getByText("Freefall is waiting for permission.")).toBeVisible();
    await answer({ status: "failed", message: "Not connected" });
    await advance(1_000);
    await expect(setup.getByText("Not connected", { exact: true })).toBeVisible();

    // A failed or stopped controller has no mode. Its restart must still show at once, and
    // stay on screen for as long as Freefall takes to quit, without asking it anything.
    const restartRefused = setup.getByText("restart refused", { exact: true });
    const restarts = async (button: string, before: string, opens: number) => {
      await setup.getByRole("button", { name: button }).click();
      await expect(setup.getByText(starting)).toBeVisible();
      await expect.poll(() => fixture.evaluate((state) => state.opens)).toBe(opens);
      const asked = await reads();
      await advance(10_000);
      await expect(setup.getByText(starting)).toBeVisible();
      await expect(setup.getByText(before, { exact: true })).toHaveCount(0);
      await expect(restartRefused).toHaveCount(0);
      await expect(
        setup.getByRole("button", { name: /Restart Freefall|Open Freefall|Turn on Drive/ }),
      ).toHaveCount(0);
      await expect(badge).toHaveCount(0);
      expect(await reads()).toBe(asked);
      expect(await fixture.evaluate((state) => state.opens)).toBe(opens);
    };
    await restarts("Restart Freefall", "Not connected", 1);
    // The refusal stays, even when the next read says Freefall is starting.
    await answer({ status: "starting" });
    await fixture.evaluate((state) => state.finishChange());
    await expect(restartRefused).toBeVisible();
    await expect(setup.getByText(starting)).toBeVisible();
    await answer({ status: "failed", message: "Not connected" });
    await advance(1_000);
    await expect(setup.getByText("Not connected", { exact: true })).toBeVisible();
    await expect(restartRefused).toBeVisible();

    // Choosing a mode is a new attempt, so the old refusal goes.
    await setup.getByRole("button", { name: "Turn on Drive" }).click();
    await expect.poll(() => fixture.evaluate((state) => state.changes)).toBe(3);
    await expect(setup.getByText(starting)).toBeVisible();
    await expect(restartRefused).toHaveCount(0);
    await answer({ status: "stopped" });
    await fixture.evaluate((state) => state.finishChange());
    await expect(setup.getByRole("alert")).toContainText("mode change refused");
    await expect(setup.getByText("Freefall is closed.")).toBeVisible();

    await restarts("Open Freefall", "Freefall is closed.", 2);
    await fixture.evaluate((state) => state.finishChange());
    await expect(restartRefused).toBeVisible();
    await expect(setup.getByText("Freefall is closed.")).toBeVisible();
    await expect(setup.getByRole("button", { name: "Open Freefall" })).toBeEnabled();

    // Past the deadline setup says it cannot tell. The refusal can still arrive after that,
    // and must be shown once setup reads again, until the next attempt.
    const modeRefused = setup.getByText("mode change refused", { exact: true });
    const requests = () => fixture.evaluate((state) => state.opens + state.changes);
    const outlasts = async (button: string, refusal: typeof modeRefused) => {
      const [asked, sent] = [await reads(), await requests()];
      await setup.getByRole("button", { name: button }).click();
      await expect.poll(requests).toBe(sent + 1);
      await expect(setup.getByText(starting)).toBeVisible();
      await expect(restartRefused.or(modeRefused)).toHaveCount(0);
      await advance(20_100);
      await expect(setup.getByText(unavailable)).toBeVisible();
      await expect(
        setup.getByRole("button", { name: /Restart Freefall|Open Freefall|Turn on Drive/ }),
      ).toHaveCount(0);
      expect(await reads()).toBe(asked);
      expect(await requests()).toBe(sent + 1);
      await answer({ status: "starting" });
      await fixture.evaluate((state) => state.finishChange());
      await expect(setup.getByText(starting)).toBeVisible();
      await expect(refusal).toBeVisible();
      await answer({ status: "failed", message: "Not connected" });
      await advance(1_000);
      await expect(setup.getByText("Not connected", { exact: true })).toBeVisible();
      await expect(refusal).toBeVisible();
    };
    await outlasts("Open Freefall", restartRefused);
    await outlasts("Turn on Drive", modeRefused);
    await outlasts("Restart Freefall", restartRefused);
    // It also stays beside a failed read, and closing setup dismisses it.
    await fixture.evaluate((state) => {
      state.drop = true;
    });
    await advance(1_000);
    await expect(setup.getByText(unavailable)).toBeVisible();
    await expect(restartRefused).toBeVisible();
    await fixture.evaluate((state) => {
      state.drop = false;
    });
    await close.click();
    await settings.getByRole("button", { name: "Open setup" }).click();
    await expect(setup.getByText("Not connected", { exact: true })).toBeVisible();
    await expect(restartRefused).toHaveCount(0);

    await fixture.evaluate((state) => {
      state.drop = true;
    });
    const prior = await reads();
    await advance(1_000);
    await expect.poll(reads).toBe(prior + 1);
    await expect(setup.getByText(unavailable)).toBeVisible();
    await fixture.evaluate((state) => {
      state.drop = false;
    });
    await answer({ status: "stopped" });
    await advance(1_000);
    await expect(setup.getByText("Freefall is closed.")).toBeVisible();
    await expect(badge).toHaveCount(0);

    // Expire a hung read without starting another one. A late answer must not restore Drive.
    await answer({ status: "ready", mode: "drive" });
    await advance(1_000);
    await expect(badge).toHaveText("Drive is on");
    await fixture.evaluate((state) => {
      state.hold = true;
    });
    await advance(1_000);
    await advance(5_000);
    await expect(setup.getByText(unavailable)).toBeVisible();
    await expect(setup.getByText(ready)).toHaveCount(0);
    await expect(badge).toHaveCount(0);
    await expect(setup.getByRole("button", { name: /Turn on Drive|Restart Freefall/ })).toHaveCount(
      0,
    );
    const hung = await reads();
    await advance(10_000);
    expect(await reads()).toBe(hung);
    await answer({ status: "stopped" });
    await fixture.evaluate((state) => {
      state.hold = false;
      state.release();
    });
    await expect(setup.getByText("Freefall is closed.")).toBeVisible();
    await expect(badge).toHaveCount(0);
    await close.click();
    const closed = await reads();
    await advance(5_000);
    expect(await reads()).toBe(closed);

    // A fresh setup with no reply at all can still be closed without a retry loop.
    await fixture.evaluate((state) => {
      state.hold = true;
    });
    await settings.getByRole("button", { name: "Open setup" }).click();
    await expect.poll(reads).toBe(closed + 1);
    await advance(5_000);
    await expect(setup.getByText(unavailable)).toBeVisible();
    await expect(setup.getByRole("button", { name: "Open full settings" })).toBeEnabled();
    await close.click();
    await advance(5_000);
    expect(await reads()).toBe(closed + 1);
    await page.clock.resume();
  } finally {
    await harness.close();
  }
});
