import { expect, test } from "@playwright/test";
import type { ScreenCompanionState } from "../../contracts/mahoraga";
import { FreefallCompanion } from "../../electron/freefall/companion";
import type { BrainReply } from "../../electron/freefall/host";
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
        // The real one may report the old Freefall as closed, but only before it opens the new one.
        becomes({ status: "stopped" });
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
  for (const ending of [
    { status: "failed", message: "Freefall is open but not connected." },
    { status: "stopped" },
    { status: "not-installed" },
  ] as const) {
    const { screen, restarts, becomes } = setUp("drive");
    screen.found("c1");
    const click = screen.reopen();
    await expect.poll(() => restarts).toHaveLength(1);
    becomes(ending);
    const waited = new Promise((resolve) => setTimeout(resolve, 1_000, "still waiting"));
    expect(await Promise.race([click, waited]), ending.status).toBe(false);
  }
});

/** The real companion, over a Freefall that is only pretended. */
function pretendFreefall(
  host: Partial<ConstructorParameters<typeof FreefallCompanion>[0]>,
  save: (mode: string) => void = () => undefined,
) {
  return new FreefallCompanion({
    findApp: () => "/Applications/Freefall.app",
    version: () => undefined,
    readReadiness: () => undefined,
    isRunning: () => Promise.resolve(true),
    launch: () => Promise.resolve(),
    quit: () => Promise.resolve(),
    choices: {
      made: () => Promise.resolve(true),
      save: (next) => Promise.resolve(save(next)),
      runsTasks: () => Promise.resolve(true),
    },
    ask: () => Promise.resolve({ kind: "value", port: 8765, mode: "drive" }),
    now: () => 0,
    ...host,
  });
}

test("closing for the restart does not end the wait, and closing after it does", async () => {
  let running = true;
  let answers = true;
  let checkWhileClosed: () => Promise<void> = () => Promise.resolve();
  const seen: string[] = [];
  const companion = pretendFreefall({
    isRunning: () => Promise.resolve(running),
    quit: async () => {
      running = false;
      answers = false;
      await checkWhileClosed();
    },
    ask: () =>
      Promise.resolve(
        answers ? { kind: "value", port: 8765, mode: "drive" } : { kind: "no-brain" },
      ),
  });
  checkWhileClosed = () => companion.check();
  const screen = new StoppedScreen(companion, () => undefined);
  await companion.check();
  companion.subscribe(({ status }) => seen.push(status));
  screen.found("c1");
  let back: boolean | undefined;
  const click = screen.reopen().then((is) => (back = is));
  await expect.poll(() => seen).toEqual(["starting"]);

  // `open` has returned, and its process does not show yet.
  await companion.check();
  running = true;
  await companion.check();
  expect(seen).toEqual(["starting"]);
  expect(back).toBeUndefined();

  running = false;
  await companion.check();
  expect(await click).toBe(false);
  expect(seen).toEqual(["starting", "stopped"]);
});

test("a safer mode picked just after the last look is the one Freefall reopens in", async () => {
  let mode = "drive";
  const saved: string[] = [];
  const companion = pretendFreefall(
    { ask: () => Promise.resolve({ kind: "value", port: 8765, mode }) },
    (next) => saved.push(next),
  );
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

for (const [name, reply] of [
  ["an error", { kind: "error", message: "busy" }],
  ["offline", { kind: "offline" }],
  ["no mode", { kind: "value", port: 8765 }],
  ["another Freefall's mode", { kind: "value", port: 8766, mode: "drive" }],
] as const satisfies readonly (readonly [string, BrainReply])[]) {
  test(`a click does not restart Freefall when its last look gave ${name}`, async () => {
    let observe: BrainReply = { kind: "value", port: 8765, mode: "drive" };
    const did: string[] = [];
    const companion = pretendFreefall(
      {
        ask: (request) =>
          Promise.resolve(request === "tasks" ? { kind: "value", port: 8765 } : observe),
        quit: () => Promise.resolve(void did.push("quit")),
        launch: () => Promise.resolve(void did.push("open")),
      },
      (mode) => did.push(`save ${mode}`),
    );
    const screen = new StoppedScreen(companion, () => undefined);
    await companion.check();
    await companion.refreshMode();
    expect(companion.mode()).toBe("drive");

    observe = reply;
    screen.found("c1");
    const waited = new Promise((resolve) => setTimeout(resolve, 1_000, "still waiting"));
    expect(await Promise.race([screen.reopen(), waited])).toBe(false);
    expect(did).toEqual([]);
    expect(screen.callId()).toBe("c1");
  });
}
