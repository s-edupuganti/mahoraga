import { expect, test, type Page } from "@playwright/test";
import { createNamedThread, getDesktopState, type DesktopHarness } from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";

const THREAD = "Slow disk";

const statusIn = ({ workspaces }: Awaited<ReturnType<typeof getDesktopState>>) =>
  workspaces.flatMap(({ sessions }) => sessions).find(({ title }) => title === THREAD)?.status;

type Held = Record<"list" | "settings", { isReached: boolean; release(): void }>;

/**
 * From now on nothing of the list of threads is saved, and no settings are read for it, until the
 * test lets them go. That list is saved before each step of a run is told.
 */
async function slowDisk({ electronApp }: DesktopHarness) {
  await electronApp.evaluate(() => {
    const { promises } = process.getBuiltinModule("node:fs");
    const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
    const hold = (name: keyof Held) => {
      let release = () => {};
      const released = new Promise<void>((resolve) => (release = resolve));
      const held = { isReached: false, release };
      Object.assign(globalThis, {
        held: { ...(globalThis as { held?: Held }).held, [name]: held },
      });
      return () => {
        held.isReached = true;
        return released;
      };
    };
    const { open, readFile } = promises;
    const [list, settings] = [hold("list"), hold("settings")];
    promises.open = async (path, ...how) => {
      if (String(path).includes("catalogs.json")) await list();
      return open(path, ...how);
    };
    promises.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (String(args[0]).endsWith("settings.json")) await settings();
      return readFile(...args);
    }) as typeof readFile;
    syncBuiltinESMExports();
  });
}

const release = ({ electronApp }: DesktopHarness, name: keyof Held) =>
  electronApp.evaluate(
    (_, name) => (globalThis as unknown as { held: Held }).held[name].release(),
    name,
  );
const isReached = ({ electronApp }: DesktopHarness, name: keyof Held) =>
  electronApp.evaluate((_, name) => (globalThis as { held?: Held }).held?.[name].isReached, name);

/** Everything a window is told of the thread from now on, and what the app knew after the send. */
async function ask(window: Page) {
  await window.evaluate((thread) => {
    const told: (string | undefined)[] = [];
    Object.assign(globalThis, { told });
    globalThis.window.piApp!.onStateChanged((state) => {
      const sessions = state.workspaces.flatMap(({ sessions }) => sessions);
      const status = sessions.find(({ title }) => title === thread)?.status;
      if (told.at(-1) !== status) told.push(status);
    });
  }, THREAD);
  return {
    afterSend: window.evaluate(async () => {
      const app = globalThis.window.piApp!;
      const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
        await app.getState();
      return app.submitComposer({ workspaceId, sessionId }, "Say hello");
    }),
    told: () => window.evaluate(() => (globalThis as unknown as { told: readonly string[] }).told),
  };
}

async function start() {
  const { launch, server } = await scriptedApp("run-end-order", async ({ toolNames }) => {
    if (!toolNames.includes("bash")) return { text: THREAD };
    await slowDisk(app);
    return { text: "Hello there." };
  });
  const app = await launch();
  const window = await app.firstWindow();
  await createNamedThread(window, THREAD);
  return {
    app,
    window,
    close: async () => {
      await app.close();
      await server.close();
    },
  };
}

test("a thread goes on until the last steps of its run were told, though the app reads of its end first", async () => {
  const { app, window, close } = await start();
  try {
    const { afterSend, told } = await ask(window);
    // The run is over by now, and the app has read all threads again.
    expect(statusIn(await afterSend)).toBe("running");
    await expect(window.getByTestId("send")).toHaveAttribute("aria-label", "Stop run");
    await expect(window.getByTestId("transcript")).not.toContainText("Hello there.");

    await release(app, "list");
    await expect(window.getByTestId("transcript")).toContainText("Hello there.");
    await expect(window.getByTestId("send")).toHaveAttribute("aria-label", "Send message");
    expect(await told()).toEqual(["running", "idle"]);
  } finally {
    await close();
  }
});

test("a run that ends while the app reads all threads again is over, and does not begin anew", async () => {
  const { app, window, close } = await start();
  try {
    // With settings of its own for each folder, the app reads those after the list of threads.
    await window.evaluate(() => globalThis.window.piApp!.setModelSettingsScopeMode("per-repo"));
    const { afterSend, told } = await ask(window);
    await expect.poll(() => isReached(app, "settings")).toBe(true);
    await release(app, "list");
    await expect(window.getByTestId("send")).toHaveAttribute("aria-label", "Send message");

    await release(app, "settings");
    expect(statusIn(await afterSend)).toBe("idle");
    expect(await told()).toEqual(["running", "idle"]);
  } finally {
    await close();
  }
});
