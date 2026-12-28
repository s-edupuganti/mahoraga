import { expect, test } from "@playwright/test";
import type { ScreenCompanionState } from "../../contracts/mahoraga";
import { FreefallCompanion } from "../../electron/freefall/companion";
import { StoppedScreen } from "../../electron/mahoraga/stopped-screen";

const READY = { status: "ready", mcp: { command: "", args: [] } } as const;

/** A stopped-able Freefall in `mode`, as the companion tells of it. */
function setUp(mode: string | undefined) {
  const listeners = new Set<(state: ScreenCompanionState) => void>();
  let state: ScreenCompanionState = READY;
  const restarts: string[] = [];
  const shown: (string | null)[] = [];
  const becomes = (next: ScreenCompanionState) => {
    state = next;
    for (const listener of [...listeners]) listener(next);
  };
  const screen = new StoppedScreen(
    {
      state: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      mode: () => mode,
      refreshMode: () => Promise.resolve(),
      use: (next) => {
        restarts.push(next);
        becomes({ status: "starting" });
        return Promise.resolve();
      },
    },
    (callId) => shown.push(callId),
  );
  return { screen, restarts, shown, becomes };
}

test("a stop is never lifted without the person's click", () => {
  const { screen, restarts, shown } = setUp("drive");
  screen.found("c1");
  screen.found("c2");
  screen.working();
  screen.found("c3");
  expect(shown).toEqual(["c1", "c2", null, "c3"]);
  expect(screen.callId()).toBe("c3");
  expect(restarts).toEqual([]);
});

test("a click opens Freefall again in the mode it is in, once", async () => {
  for (const mode of ["drive", "background"]) {
    const { screen, restarts, becomes } = setUp(mode);
    screen.found("c1");
    const clicks = [screen.reopen(), screen.reopen()];
    await expect.poll(() => restarts).toEqual([mode]);
    expect(screen.callId()).toBeNull();
    becomes({ status: "stopped" });
    becomes(READY);
    expect(await Promise.all(clicks)).toEqual([true, true]);
    expect(restarts).toEqual([mode]);
  }
});

test("a click after Freefall is already going again does not restart it", async () => {
  const { screen, restarts } = setUp("drive");
  expect(await screen.reopen()).toBe(true);
  expect(restarts).toEqual([]);
});

test("a mode setup cannot choose is not changed by a click", async () => {
  for (const mode of ["guide", "dry-run", undefined]) {
    const { screen, restarts } = setUp(mode);
    screen.found("c1");
    expect(await screen.reopen(), mode).toBe(false);
    expect(restarts).toEqual([]);
    expect(screen.callId()).toBe("c1");
  }
});

test("a click says so when Freefall does not come back", async () => {
  const { screen, restarts, becomes } = setUp("drive");
  screen.found("c1");
  const click = screen.reopen();
  await expect.poll(() => restarts).toHaveLength(1);
  becomes({ status: "failed", message: "Freefall is open but not connected." });
  expect(await click).toBe(false);
});

test("a safer mode picked just after the last look is the one Freefall reopens in", async () => {
  let mode = "drive";
  const saved: string[] = [];
  const companion = new FreefallCompanion({
    findApp: () => "/Applications/Freefall.app",
    version: () => undefined,
    readReadiness: () => undefined,
    isRunning: () => Promise.resolve(true),
    launch: () => Promise.resolve(),
    quit: () => Promise.resolve(),
    choices: {
      made: () => Promise.resolve(true),
      save: (next) => Promise.resolve(void saved.push(next)),
      runsTasks: () => Promise.resolve(true),
    },
    ask: () => Promise.resolve({ kind: "value", port: 8765, mode }),
    now: () => 0,
  });
  const screen = new StoppedScreen(companion, () => undefined);
  await companion.check();
  await companion.refreshMode();
  expect(companion.mode()).toBe("drive");

  mode = "background";
  screen.found("c1");
  const click = screen.reopen();
  await expect.poll(() => saved).toEqual(["background"]);
  await companion.check();
  expect(await click).toBe(true);
});
