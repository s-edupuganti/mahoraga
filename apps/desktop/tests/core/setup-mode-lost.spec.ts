import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { desktopIpc } from "../../contracts/ipc";
import { launchDesktop, makeUserDataDir, seedAgentDir } from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";

const READY = "Ready. Your chats can use the screen.";
/** Mahoraga asks an open Freefall for its mode every 15 seconds. */
const NEXT_LOOK = { timeout: 25_000 };

/** Opens setup with a Freefall that has said it is in Drive. */
async function openInDrive() {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  await freefall.quit();
  // The normal stand-in does not count looks, so this answers in its place.
  let answer: object = { value: { mode: "drive" } };
  const asked: string[] = [];
  const looks = () => asked.filter((op) => op === "observe").length;
  const brain = createServer((socket) => {
    socket.once("data", (data: Buffer) => {
      const { op } = JSON.parse(data.toString()) as { op: string };
      asked.push(op);
      socket.end(`${JSON.stringify(op === "observe" ? answer : { value: [] })}\n`);
    });
  });
  await new Promise<void>((done) => brain.listen(join(home, ".freefall/control-8765.sock"), done));
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { HOME: home, MAHORAGA_FREEFALL_APP: freefall.appPath, MAHORAGA_SETUP: "1" },
  });
  const setup = (await harness.firstWindow()).getByTestId("setup");
  // Every setup request still reaches the app. A link is only noted, so no System Settings opens.
  const main = await harness.electronApp.evaluateHandle(({ ipcMain, shell }, channel) => {
    type Handler = (...args: unknown[]) => unknown;
    const original = (
      ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, Handler> }
    )._invokeHandlers.get(channel);
    if (!original) throw new Error("missing setup handler");
    const seen = { reads: 0, links: [] as string[] };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (...args) => {
      seen.reads++;
      return original(...args);
    });
    shell.openExternal = async (url: string) => void seen.links.push(url);
    return seen;
  }, desktopIpc.getScreenSetup);
  const reads = () => main.evaluate((seen) => seen.reads);
  const mode = setup.getByTestId("setup-drive");
  const step = (label: string) => setup.getByRole("img", { name: label, exact: true });
  await expect(mode.getByRole("status")).toHaveText("Drive is on", { timeout: 20_000 });
  await expect(setup.getByText(READY)).toBeVisible();
  await expect(step("Step 3, done")).toBeVisible();
  return {
    setup,
    badge: mode.getByRole("status"),
    step,
    use: (name: string) => mode.getByRole("button", { name }),
    /** Answers each look from now on with this, until setup has shown what came of the next one. */
    answerNextLook: async (next: object) => {
      answer = next;
      const before = looks();
      await expect.poll(looks, NEXT_LOOK).toBeGreaterThan(before);
      // Setup reads again only after it showed the read before.
      const read = await reads();
      await expect.poll(reads).toBeGreaterThanOrEqual(read + 2);
      // Freefall takes a picture for each look, so a lost mode must not bring more of them.
      expect(looks()).toBe(before + 1);
    },
    /** Nobody clicked, so nothing was opened, restarted, saved, asked for or done on the screen. */
    expectUntouched: async () => {
      expect(existsSync(freefall.opened)).toBe(false);
      expect(await freefall.settings()).toEqual({});
      expect(await main.evaluate((seen) => seen.links)).toEqual([]);
      expect(await freefall.toolPorts()).toEqual([]);
      expect([...new Set(asked)].sort()).toEqual(["observe", "tasks"]);
    },
    close: async () => {
      await harness.close();
      brain.close();
    },
  };
}

for (const [what, lost] of [
  ["refuses a look", { error: "held" }],
  ["no longer says its mode", { value: {} }],
] as const) {
  test(`when a Freefall in Drive ${what}, setup guesses nothing and shows the next mode it says`, async () => {
    test.skip(process.platform !== "darwin", "Uses a temporary macOS bundle and preferences");
    const app = await openInDrive();
    const { setup, badge, step, use } = app;
    try {
      await app.answerNextLook(lost);
      // Whether setup may still say Drive and Ready here is open (#382), so this claims neither.
      await expect(setup.getByText(/^(Background|Guide) is on$/)).toHaveCount(0);
      await expect(setup.getByText(/^Freefall is (closed|waiting for permission)/)).toHaveCount(0);
      await expect(use("Use Background")).toBeEnabled();

      // Another mode than before, so these words can only come from the new look.
      await app.answerNextLook({ value: { mode: "background" } });
      await expect(badge).toHaveText("Background is on");
      await expect(setup.getByText(READY)).toBeVisible();
      await expect(step("Step 3, done")).toBeVisible();
      await expect(use("Turn on Drive")).toBeEnabled();
      await app.expectUntouched();
    } finally {
      await app.close();
    }
  });
}

test("setup follows a Freefall that leaves Drive for practice, and then for Guide", async () => {
  test.skip(process.platform !== "darwin", "Uses a temporary macOS bundle and preferences");
  const app = await openInDrive();
  const { setup, badge, step, use } = app;
  try {
    await app.answerNextLook({ value: { mode: "dry-run" } });
    await expect(setup.getByText(/^Freefall is in practice mode/)).toBeVisible();
    await expect(badge).toHaveText("");
    await expect(setup.getByText(READY)).toHaveCount(0);
    await expect(step("Step 3")).toBeVisible();
    await expect(use("Turn on Drive")).toBeEnabled();
    await expect(use("Use Background")).toBeEnabled();

    await app.answerNextLook({ value: { mode: "guide" } });
    await expect(badge).toHaveText("Guide is on");
    await expect(setup.getByText(READY)).toBeVisible();
    await expect(step("Step 3, done")).toBeVisible();
    await expect(use("Turn on Drive")).toBeEnabled();
    await expect(use("Use Background")).toBeEnabled();
    await app.expectUntouched();
  } finally {
    await app.close();
  }
});
