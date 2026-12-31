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
/** Everything step 3 says and offers, as `shown` notes it. */
const step3 = (label: string, status: string, ...modes: string[]) =>
  [label, status, "Open Microphone settings", ...modes].join(" | ");
const DRIVE = step3("Step 3, done", READY, "Drive is on", "Use Background");
const BACKGROUND = step3("Step 3, done", READY, "Background is on", "Turn on Drive");
const GUIDE = step3("Step 3, done", READY, "Guide is on", "Turn on Drive", "Use Background");
const PRACTICE = step3(
  "Step 3",
  "Freefall is in practice mode: it shows what it would do, but never clicks or types. To let it act, pick a mode below.",
  "Turn on Drive",
  "Use Background",
);
const NOT_KNOWN = step3(
  "Step 3",
  "Freefall is connected, but has not said which mode it is in, so your chats may not be able to use the screen. If this stays, pick a mode below.",
  "Turn on Drive",
  "Use Background",
);
/** Mahoraga asks an open Freefall for its mode every 15 seconds. */
const NEXT_LOOK = { timeout: 25_000 };
/** Two seconds less, as a busy Mac can deliver one look later than the next. */
const SHORTEST_GAP_MS = 13_000;

/** Opens setup with a connected Freefall that says it is in Drive. */
async function openInDrive() {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  await freefall.quit();
  // The normal stand-in does not count looks, so this answers in its place.
  let answer: object = { value: { mode: "drive" } };
  const asked = new Set<string>();
  const looks: number[] = [];
  const brain = createServer((socket) => {
    socket.once("data", (data: Buffer) => {
      const { op } = JSON.parse(data.toString()) as { op: string };
      asked.add(op);
      if (op === "observe") looks.push(performance.now());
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
  // Every change is noted, so a state that is gone again before a test looks counts too.
  const noted = await setup.evaluateHandle((dialog) => {
    const states: string[] = [];
    const note = () => {
      const step = dialog.querySelectorAll(".setup__step")[2];
      const parts = step?.querySelectorAll("[role=img], [role=status], [role=alert], button") ?? [];
      const words = [...parts].map((part) => part.getAttribute("aria-label") ?? part.textContent);
      const state = words.filter(Boolean).join(" | ");
      if (state !== states.at(-1)) states.push(state);
    };
    note();
    new MutationObserver(note).observe(dialog, {
      attributes: true,
      childList: true,
      subtree: true,
      characterData: true,
    });
    return states;
  });
  /** What step 3 has shown since it first said Drive. */
  const shown = async () => {
    const states = await noted.jsonValue();
    return states.slice(states.indexOf(DRIVE));
  };
  return {
    shown,
    use: (name: string) => setup.getByTestId("setup-drive").getByRole("button", { name }),
    confirmDrive: () => expect.poll(shown, { timeout: 20_000 }).toEqual([DRIVE]),
    /** Answers every look with this from now on. Setup must show the first, and do no more. */
    answerNextLook: async (next: object) => {
      answer = next;
      const before = looks.length;
      await expect.poll(() => looks.length, NEXT_LOOK).toBeGreaterThan(before);
      // Setup reads again only after it showed the read before.
      const read = await reads();
      await expect.poll(reads).toBeGreaterThanOrEqual(read + 2);
      // Nobody clicked, so nothing was opened, restarted, saved, asked for or done on the screen.
      expect(existsSync(freefall.opened)).toBe(false);
      expect(await freefall.settings()).toEqual({});
      expect(await main.evaluate((seen) => seen.links)).toEqual([]);
      expect(await freefall.toolPorts()).toEqual([]);
      expect([...asked].sort()).toEqual(["observe", "tasks"]);
      // Freefall takes a picture for each look, so a lost mode must bring no more and no earlier ones.
      expect(looks).toHaveLength(before + 1);
      const gaps = looks.slice(1).map((at, index) => at - looks[index]!);
      expect(Math.min(...gaps)).toBeGreaterThan(SHORTEST_GAP_MS);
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
    // Whether setup keeps saying Drive or says it does not know is open (#382). All else is made up.
    const madeUp = async () =>
      (await app.shown()).filter((state) => state !== DRIVE && state !== NOT_KNOWN);
    try {
      await app.confirmDrive();
      await app.answerNextLook(lost);
      expect(await madeUp()).toEqual([]);
      await expect(app.use("Use Background")).toBeEnabled();

      // Another mode than before, so these words can only come from the new look.
      await app.answerNextLook({ value: { mode: "background" } });
      expect(await madeUp()).toEqual([BACKGROUND]);
      expect((await app.shown()).at(-1)).toBe(BACKGROUND);
      await expect(app.use("Turn on Drive")).toBeEnabled();
    } finally {
      await app.close();
    }
  });
}

test("setup follows a Freefall that leaves Drive for practice, and then for Guide", async () => {
  test.skip(process.platform !== "darwin", "Uses a temporary macOS bundle and preferences");
  const app = await openInDrive();
  try {
    await app.confirmDrive();
    await app.answerNextLook({ value: { mode: "dry-run" } });
    expect(await app.shown()).toEqual([DRIVE, PRACTICE]);
    await expect(app.use("Turn on Drive")).toBeEnabled();
    await expect(app.use("Use Background")).toBeEnabled();

    await app.answerNextLook({ value: { mode: "guide" } });
    expect(await app.shown()).toEqual([DRIVE, PRACTICE, GUIDE]);
    await expect(app.use("Turn on Drive")).toBeEnabled();
    await expect(app.use("Use Background")).toBeEnabled();
  } finally {
    await app.close();
  }
});
