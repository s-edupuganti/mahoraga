import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import {
  createNamedThread,
  fireDueScheduledTasks,
  getDesktopState,
  selectSession,
  TINY_PNG_BASE64,
  writeProjectExtension,
  type DesktopHarness,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { scriptedApp } from "../helpers/scripted-app";
import type { ScriptedReply } from "../helpers/scripted-openai-server";
import { openThread, THREAD as FULL_DISK_THREAD } from "../helpers/small-disk-thread";
import {
  endAll,
  runs,
  standInHelper,
  stepsDone,
  stillRunning,
} from "../helpers/stand-in-screen-driver";

const THREAD = "Working thread";
const HALF = "This is the first half of";
const MAY_HAVE_ACTED = /Nobody knows how far it got|May have acted/;

/** In the way Cmd+Q does, as often as it is pressed. Answers with what the app said meanwhile. */
async function quit({ electronApp }: DesktopHarness, presses = 1): Promise<string> {
  const app = electronApp.process();
  let said = "";
  app.stderr?.on("data", (part: Buffer) => (said += part.toString()));
  const gone = once(app, "exit");
  const from = performance.now();
  await electronApp
    .evaluate(({ app }, presses) => {
      for (let press = 0; press < presses; press += 1) app.quit();
    }, presses)
    .catch(() => undefined);
  await gone;
  test.info().annotations.push({
    type: "quit",
    description: `${Math.round(performance.now() - from)} ms`,
  });
  return said;
}

async function send(window: Page, words: string) {
  await window.getByTestId("composer").fill(words);
  await window.getByTestId("composer").press("Enter");
}

const transcriptOf = (window: Page) => window.getByTestId("transcript");

/** An app whose model gives these replies, and then none any more, however often it is asked. */
async function start(name: string, replies: readonly ScriptedReply[]) {
  let asked = 0;
  const made = await scriptedApp(name, ({ toolNames }) => {
    if (!toolNames.includes("bash")) return { text: THREAD };
    return replies[asked++] ?? new Promise<never>(() => {});
  });
  return { ...made, asked: () => asked };
}

interface Work {
  readonly replies: readonly ScriptedReply[];
  /** "drive" when omitted. */
  readonly level?: string;
  /** What the app needs for it, in a folder of its own. */
  readonly prepare?: (folder: string) => Promise<Readonly<Record<string, string>>>;
  readonly hasBegun: (window: Page, folder: string, workspace: string) => Promise<void>;
  /** Whether a process of it is still there, once the app is gone. */
  readonly goesOn?: (folder: string, workspace: string) => Promise<boolean>;
  /** What the thread says after the next start. */
  readonly says: readonly (string | RegExp)[];
}

/** The process of the command, once it has written that down. */
const processIn = async (workspace: string) =>
  Number(await readFile(join(workspace, "pid"), "utf8").catch(() => ""));

const WORK: Readonly<Record<string, Work>> = {
  "an answer is being written": {
    replies: [{ text: HALF, goesOn: true }],
    hasBegun: (window) => expect(transcriptOf(window)).toContainText(HALF),
    says: [HALF],
  },
  "a command runs": {
    replies: [{ tool: "bash", args: { command: "echo $$ > pid; echo begun; sleep 50" } }],
    hasBegun: async (window, _folder, workspace) => {
      await expect(transcriptOf(window)).toContainText("bash · running");
      await expect.poll(() => processIn(workspace)).toBeGreaterThan(0);
    },
    goesOn: async (_folder, workspace) => runs(await processIn(workspace)),
    says: ["begun", "Command aborted", "bash · failed"],
  },
  "a question waits for the person": {
    level: "look",
    replies: [{ tool: "bash", args: { command: "touch made.txt" } }],
    hasBegun: (window) => expect(window.getByRole("dialog")).toContainText("touch made.txt"),
    says: ["touch made.txt"],
  },
  "a step of the built-in screen driver works": {
    replies: [
      { tool: builtInScreenToolName("start_session"), args: {} },
      {
        tool: builtInScreenToolName("run_steps"),
        args: { pid: 7, window_id: 8, steps: [{ tool: "click", args: { x: 1, y: 2 } }] },
      },
    ],
    prepare: async (folder) => ({
      MAHORAGA_SCREEN_DRIVER: "builtin",
      MAHORAGA_SCREEN_HELPER_PATH: standInHelper(folder),
    }),
    hasBegun: async (_window, folder) => {
      await expect.poll(() => stepsDone(folder), { timeout: 30_000 }).toBeGreaterThan(0);
    },
    goesOn: async (folder) => stillRunning(folder).length > 0,
    says: [MAY_HAVE_ACTED],
  },
  "a step of Freefall works": {
    replies: [{ tool: "screen_do", args: { lines: ["click 10 20"] } }],
    prepare: async (folder) => {
      const freefall = await makeFreefall(folder, { needsToken: true });
      await freefall.allow();
      await mkdir(join(folder, "record"));
      const receiver = [join(__dirname, "lost-action-receiver.mjs"), join(folder, "record")];
      await writeFile(
        join(freefall.appPath, "Contents/Resources/brain/python/bin/python3"),
        `#!/bin/sh\nexec "${process.execPath}" "${receiver.join('" "')}" "${TINY_PNG_BASE64}"\n`,
      );
      return { HOME: folder, MAHORAGA_FREEFALL_APP: freefall.appPath };
    },
    hasBegun: async (_window, folder) => {
      const taken = () =>
        readFile(join(folder, "record", "record.jsonl"), "utf8").catch(() => "nothing");
      await expect.poll(taken, { timeout: 30_000 }).toContain("click 10 20");
    },
    says: ["click 10 20", MAY_HAVE_ACTED, "MCP request aborted"],
  },
};

for (const [what, { replies, level = "drive", prepare, hasBegun, goesOn, says }] of Object.entries(
  WORK,
)) {
  test(`quitting while ${what} stops it and keeps what is there`, async () => {
    test.skip(
      process.platform === "win32" && prepare !== undefined,
      "screen control is for macOS only",
    );
    test.setTimeout(120_000);
    const folder = await realpath(await mkdtemp(join(tmpdir(), "qw-")));
    const env = await prepare?.(folder);
    const { launch, server, asked, workspace } = await start("quit-while-working", replies);
    let app = await launch(level, env);
    try {
      let window = await app.firstWindow();
      await createNamedThread(window, THREAD);
      await send(window, "Do the work");
      await hasBegun(window, folder, workspace);

      await quit(app);
      // A run that is stopped asks for nothing more.
      expect(asked()).toBe(replies.length);
      expect(await goesOn?.(folder, workspace)).not.toBe(true);

      app = await launch(level, env);
      window = await app.firstWindow();
      await selectSession(window, THREAD);
      for (const words of says) await expect(transcriptOf(window)).toContainText(words);
      await expect(transcriptOf(window)).not.toContainText("No result was saved");
      // A step says so itself.
      await expect(window.getByTestId("timeline-stopped-answer")).toHaveCount(
        what === "an answer is being written" ? 1 : 0,
      );
      const { workspaces } = await getDesktopState(window);
      expect(workspaces.flatMap(({ sessions }) => sessions.map(({ status }) => status))).toEqual([
        "idle",
      ]);
    } finally {
      await app.close();
      await server.close();
      endAll(folder);
    }
  });
}

test("quitting stops all threads that work, and the run of a scheduled task is not shown as finished", async () => {
  test.setTimeout(120_000);
  const { launch, server, asked } = await start(
    "quit-two-threads",
    ["one", "two"].map((half) => ({ text: `${HALF} ${half}`, goesOn: true })),
  );
  let app = await launch();
  try {
    let window = await app.firstWindow();
    await createNamedThread(window, "First thread");
    await send(window, "Write one");
    await expect(transcriptOf(window)).toContainText(`${HALF} one`);
    await createNamedThread(window, "Second thread");
    const { selectedWorkspaceId, selectedSessionId } = await getDesktopState(window);
    const at = new Date(Date.now() + 3_600_000).toISOString();
    await window.evaluate((input) => globalThis.window.piApp!.createScheduledTask(input), {
      title: "Write two",
      instruction: "Write two",
      schedule: { kind: "once" as const, at },
      target: {
        kind: "existing-thread" as const,
        workspaceId: selectedWorkspaceId,
        sessionId: selectedSessionId,
      },
    });
    // It answers only once the run is over.
    fireDueScheduledTasks(app, at).catch(() => undefined);
    await expect(transcriptOf(window)).toContainText(`${HALF} two`);

    await quit(app);
    expect(asked()).toBe(2);

    app = await launch();
    window = await app.firstWindow();
    for (const [thread, half] of [
      ["First thread", "one"],
      ["Second thread", "two"],
    ] as const) {
      await selectSession(window, thread);
      await expect(transcriptOf(window)).toContainText(`${HALF} ${half}`);
    }
    await fireDueScheduledTasks(app);
    expect((await getDesktopState(window)).scheduledTasks).toMatchObject([
      { status: "paused", lastError: "Scheduled run did not finish." },
    ]);
  } finally {
    await app.close();
    await server.close();
  }
});

test("quitting does not wait for a step that does not stop, and still saves the rest", async () => {
  test.setTimeout(120_000);
  const { launch, server, workspace } = await start("quit-deaf-step", [
    { tool: "deaf", args: {} },
    { text: HALF, goesOn: true },
  ]);
  await writeProjectExtension(
    workspace,
    "deaf.ts",
    `export default (pi) => pi.registerTool({
      name: "deaf",
      label: "Deaf",
      description: "Never ends, whatever it is told.",
      parameters: { type: "object", properties: {} },
      execute: () => new Promise(() => {}),
    });`,
  );
  let app = await launch("drive");
  try {
    let window = await app.firstWindow();
    await createNamedThread(window, "Deaf thread");
    await send(window, "Use the deaf step");
    await expect(transcriptOf(window)).toContainText("deaf · running");
    await createNamedThread(window, THREAD);
    await send(window, "Do the work");
    await expect(transcriptOf(window)).toContainText(HALF);
    await window.getByTestId("composer").fill("Typed right before");

    // The time that is left is enough for everything else, also when Cmd+Q is pressed again.
    expect(await quit(app, 3)).not.toContain("timed out during quit");

    app = await launch("drive");
    window = await app.firstWindow();
    await selectSession(window, THREAD);
    await expect(window.getByTestId("composer")).toHaveValue("Typed right before");
    await expect(transcriptOf(window)).toContainText(HALF);
    await selectSession(window, "Deaf thread");
    await expect(transcriptOf(window)).toContainText("No result was saved for this step");
  } finally {
    await app.close();
    await server.close();
  }
});

test("quitting on a full disk ends while a model does not answer", async () => {
  test.skip(process.platform !== "darwin", "the small disk is made with macOS");
  test.setTimeout(180_000);
  const thread = await openThread();
  try {
    await thread.askFirst();
    const asked = new Promise<void>((resolve) => {
      thread.whenAsked(() => {
        resolve();
        return new Promise(() => {});
      });
    });
    await send(thread.window(), "Second");
    await asked;
    thread.disk.fill();
    await quit(thread.app());
    thread.disk.free();
    await thread.start();
    await expect(thread.window().locator(".chat-header__title")).toHaveText(FULL_DISK_THREAD);
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
  } finally {
    await thread.close();
  }
});

test("restarting Mahoraga from its own button keeps the half answer too", async () => {
  test.setTimeout(120_000);
  const { launch, server } = await start("quit-relaunch", [{ text: HALF, goesOn: true }]);
  let app = await launch();
  try {
    let window = await app.firstWindow();
    await createNamedThread(window, THREAD);
    await send(window, "Do the work");
    await expect(transcriptOf(window)).toContainText(HALF);
    // The test starts it again itself, so that no app is left behind.
    await app.electronApp.evaluate(({ app }) => {
      app.relaunch = () => undefined;
    });
    const gone = once(app.electronApp.process(), "exit");
    await window
      .evaluate(() => globalThis.window.piApp!.relaunchApplication())
      .catch(() => undefined);
    await gone;

    app = await launch();
    window = await app.firstWindow();
    await selectSession(window, THREAD);
    await expect(transcriptOf(window)).toContainText(HALF);
  } finally {
    await app.close();
    await server.close();
  }
});
