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
  let looks = 0;
  const brain = createServer((socket) => {
    socket.once("data", (data: Buffer) => {
      const { op } = JSON.parse(data.toString()) as { op: string };
      asked.add(op);
      if (op === "observe") looks += 1;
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
    const seen = { reads: 0, links: [] as string[], now: Date.now() };
    // The app's clock stands still, so a test decides when the next look is due.
    Date.now = () => seen.now;
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (...args) => {
      seen.reads++;
      return original(...args);
    });
    shell.openExternal = async (url: string) => void seen.links.push(url);
    return seen;
  }, desktopIpc.getScreenSetup);
  const reads = () => main.evaluate((seen) => seen.reads);
  const forward = (ms: number) => main.evaluate((seen, ms) => void (seen.now += ms), ms);
  /** Setup reads again only after it showed the read before. */
  const settle = async () => {
    const read = await reads();
    await expect.poll(reads).toBeGreaterThanOrEqual(read + 2);
  };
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
    confirmDrive: async () => {
      await expect.poll(shown, { timeout: 20_000 }).toEqual([DRIVE]);
      // The first look can be from before the clock stood still. The next ones count from this one.
      const before = looks;
      await forward(15_000);
      await expect.poll(() => looks).toBe(before + 1);
    },
    /** Answers every look with this from now on. Setup must show the first, and do no more. */
    answerNextLook: async (next: object) => {
      answer = next;
      const before = looks;
      // Freefall takes a picture for each look, so a lost mode must bring no more and no earlier ones.
      await forward(14_999);
      await settle();
      expect(looks).toBe(before);
      await forward(1);
      await expect.poll(() => looks).toBeGreaterThan(before);
      await settle();
      expect(looks).toBe(before + 1);
      // Nobody clicked, so nothing was opened, restarted, saved, asked for or done on the screen.
      expect(existsSync(freefall.opened)).toBe(false);
      expect(await freefall.settings()).toEqual({});
      expect(await main.evaluate((seen) => seen.links)).toEqual([]);
      expect(await freefall.toolPorts()).toEqual([]);
      expect([...asked].sort()).toEqual(["observe", "tasks"]);
    },
    close: async () => {
      await harness.close();
      brain.close();
    },
  };
}

for (const [what, lost] of [
  ["refuses looks", { error: "held" }],
  ["no longer says its mode", { value: {} }],
] as const) {
  test(`when a Freefall in Drive ${what}, setup lets one pass, then says the mode is not known`, async () => {
    test.skip(process.platform !== "darwin", "Uses a temporary macOS bundle and preferences");
    const app = await openInDrive();
    try {
      await app.confirmDrive();
      // Freefall can be busy for one look, also more than once.
      for (const answer of [lost, { value: { mode: "drive" } }, lost]) {
        await app.answerNextLook(answer);
        expect(await app.shown()).toEqual([DRIVE]);
      }
      // Twice, as not knowing the mode must not bring more looks either.
      for (let i = 0; i < 2; i++) {
        await app.answerNextLook(lost);
        expect(await app.shown()).toEqual([DRIVE, NOT_KNOWN]);
      }
      await expect(app.use("Turn on Drive")).toBeEnabled();
      await expect(app.use("Use Background")).toBeEnabled();

      // Another mode than before, so these words can only come from the new look.
      await app.answerNextLook({ value: { mode: "background" } });
      expect(await app.shown()).toEqual([DRIVE, NOT_KNOWN, BACKGROUND]);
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
