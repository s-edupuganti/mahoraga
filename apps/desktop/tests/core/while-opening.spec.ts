import { once } from "node:events";
import { existsSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  fireDueScheduledTasks,
  getDesktopState,
  pasteTinyPng,
  runOrchestrationRuntimeTool,
  selectSession,
  writeProjectExtension,
} from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";

const SLOW = "Opens slowly";
const OTHER = "Another thread";
const NAMED = "Named meanwhile";

interface Hooks {
  letGo?: () => void;
  /** How many reads are held, while they are. */
  reads?: number;
}

/**
 * Opening the thread with "First" goes on while there is `hold.txt`: as it loads, or right after.
 * A turn changes the name and the model of the thread while there is `change.txt`.
 */
const extension = (moment: "loading" | "starting") => `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const cwd = process.env.TEST_FOLDER;
const wait = async () => {
  if (!existsSync(join(cwd, "hold.txt"))) return;
  writeFileSync(join(cwd, "opening.txt"), "");
  while (existsSync(join(cwd, "hold.txt"))) await new Promise((done) => setTimeout(done, 20));
};
export default async function slow(pi) {
  pi.on("agent_start", async (_event, { modelRegistry }) => {
    if (!existsSync(join(cwd, "change.txt"))) return;
    pi.setSessionName("${NAMED}");
    await pi.setModel(modelRegistry.find("scripted-test", "other"));
  });
  ${moment === "loading" ? "await wait();" : 'pi.on("session_start", (_event, { sessionManager }) => JSON.stringify(sessionManager.getEntries()).includes("First") ? wait() : undefined);'}
}
`;

/** An app with two threads. One of them, with an answered message, is opened after a restart. */
async function setUp(moment: "loading" | "starting") {
  let answered = Promise.resolve();
  const asks = () => server.requests.filter(({ toolNames }) => toolNames.includes("bash"));
  const { launch, server, workspace, userDataDir } = await scriptedApp(
    "while-opening",
    async ({ toolNames }) => {
      if (!toolNames.includes("bash")) return { text: "Title" };
      const text = `Answer ${asks().length}.`;
      await answered;
      return { text };
    },
  );
  for (const name of ["models.json", "settings.json"]) {
    const path = join(userDataDir, "agent", name);
    const saved = JSON.parse(await readFile(path, "utf8"));
    saved.providers?.["scripted-test"].models.push({ id: "other" });
    saved.enabledModels?.push("scripted-test/other");
    await writeFile(path, JSON.stringify(saved));
  }
  const file = (name: string) => join(workspace, name);
  const start = () => launch(undefined, { TEST_FOLDER: workspace });
  await writeProjectExtension(workspace, "slow.ts", extension(moment));
  let app = await start();
  let window = await app.firstWindow();
  const box = () => window.getByTestId("composer");
  const send = async (text: string) => {
    await box().fill(text);
    await box().press("Enter");
    await expect(box()).toHaveValue("");
  };
  const session = async (title: string) => {
    const { workspaces } = await getDesktopState(window);
    const all = workspaces.flatMap(({ id, sessions }) =>
      sessions.map((each) => ({ ...each, target: { workspaceId: id, sessionId: each.id } })),
    );
    return all.find((each) => each.title === title)!;
  };
  await createNamedThread(window, OTHER);
  await createNamedThread(window, SLOW);
  await send("First");
  await expect(window.getByTestId("transcript")).toContainText("Answer 1.");
  await expect(window.getByTestId("stop")).toHaveCount(0);
  const { target } = await session(SLOW);
  return {
    target,
    box,
    send,
    session,
    app: () => app,
    window: () => window,
    asked: () => asks().length,
    /** What the model was told of the person's messages the last time. */
    told: () =>
      (asks().at(-1)?.messages ?? [])
        .filter(({ role }) => role === "user")
        .map(({ content }) => /First|Second|Third|Scheduled/.exec(content)?.[0]),
    rows: () => window.getByTestId("transcript").locator(".timeline-item--user"),
    pictures: () => window.locator(".composer-attachment"),
    /** The model works until the returned function is called. */
    work: () => {
      let answer = () => {};
      answered = new Promise((resolve) => (answer = resolve));
      return answer;
    },
    hold: () => writeFile(file("hold.txt"), ""),
    change: () => writeFile(file("change.txt"), ""),
    isOpening: () => expect.poll(() => existsSync(file("opening.txt"))).toBe(true),
    finish: () => rm(file("hold.txt"), { force: true }),
    isSaved: (text: string, where: "ui-state.json" | "attachments" = "ui-state.json") =>
      expect
        .poll(async () => {
          const at = join(userDataDir, where);
          const files =
            where === "attachments" ? (await readdir(at)).map((name) => join(at, name)) : [at];
          return (await Promise.all(files.map((file) => readFile(file, "utf8")))).join();
        })
        .toContain(text),
    quit: () => app.close(),
    forceQuit: async () => {
      const process = app.electronApp.process();
      const gone = once(process, "exit");
      process.kill("SIGKILL");
      await gone;
    },
    start: async () => {
      app = await start();
      window = await app.firstWindow();
      await expect(box()).toBeVisible();
    },
    close: async () => {
      await rm(file("hold.txt"), { force: true });
      await app.close();
      await server.close();
    },
  };
}

/** After a restart with the other thread in view, this one is clicked, and is still opening. */
async function clicked(beforeQuit?: (thread: Awaited<ReturnType<typeof setUp>>) => Promise<void>) {
  const thread = await setUp("loading");
  await beforeQuit?.(thread);
  await selectSession(thread.window(), OTHER);
  await thread.quit();
  await thread.start();
  await thread.hold();
  await selectSession(thread.window(), SLOW);
  await thread.isOpening();
  await expect(thread.rows()).toHaveText([/First$/]);
  return thread;
}

for (const end of ["quit", "forceQuit"] as const)
  test(`messages that were sent while their thread opens are back in the box after a ${end === "quit" ? "quit" : "force quit"}`, async () => {
    const thread = await clicked(({ window }) => pasteTinyPng(window(), "sent.png", "composer"));
    try {
      await thread.send("Second");
      await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
      if (end === "forceQuit") await thread.isSaved("Second");
      // It waits until the one before has started.
      await thread.send("Third");
      if (end === "forceQuit") await thread.isSaved("Third");
      await thread[end]();
      await thread.finish();
      await thread.start();
      await selectSession(thread.window(), SLOW);
      await expect(thread.box()).toHaveValue("Second\n\nThird");
      await expect(thread.pictures()).toHaveCount(1);
      await expect(thread.rows()).toHaveText([/First$/]);
      expect(thread.asked()).toBe(1);
    } finally {
      await thread.close();
    }
  });

test("a picture that was sent while its thread opens is kept when another window adds one", async () => {
  const thread = await clicked(({ window }) => pasteTinyPng(window(), "sent.png", "composer"));
  try {
    await thread.send("Second");
    await expect(thread.rows().last().locator(".timeline-item__attachment")).toHaveCount(1);
    const { electronApp } = thread.app();
    const opened = electronApp.waitForEvent("window");
    await electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.sendInputEvent({
        type: "keyDown",
        keyCode: "n",
        modifiers: [process.platform === "darwin" ? "meta" : "control", "shift"],
      }),
    );
    const other = await opened;
    await expect(other.getByTestId("composer")).toBeVisible();
    await pasteTinyPng(other, "later.png", "composer");
    await thread.isSaved("later.png", "attachments");
    await thread.forceQuit();
    await thread.finish();
    await thread.start();
    await selectSession(thread.window(), SLOW);
    await expect(thread.box()).toHaveValue("Second");
    await expect(thread.pictures()).toHaveCount(2);
    await expect(thread.rows()).toHaveText([/First$/]);
  } finally {
    await thread.close();
  }
});

for (const during of ["", ", also after a look at all threads"])
  test(`a turn, a name and a model from while a thread opens stay when that ends${during}`, async () => {
    const thread = await setUp("loading");
    let answer = () => {};
    try {
      await selectSession(thread.window(), OTHER);
      await thread.quit();
      await thread.start();
      await thread.change();
      // What is kept of its box is read while the thread opens, here from a slow disk.
      await thread.app().electronApp.evaluate(() => {
        const { promises } = process.getBuiltinModule("node:fs");
        const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
        const hooks = globalThis as Hooks;
        const released = new Promise<void>((resolve) => (hooks.letGo = resolve));
        const { readFile } = promises;
        hooks.reads = 0;
        promises.readFile = (async (...args: Parameters<typeof readFile>) => {
          if (hooks.reads !== undefined && String(args[0]).includes("attachments")) {
            hooks.reads += 1;
            await released;
          }
          return readFile(...args);
        }) as typeof readFile;
        syncBuiltinESMExports();
      });
      const reads = () => thread.app().electronApp.evaluate(() => (globalThis as Hooks).reads);
      const inPage = (what: "selectSession" | "submitComposer", target: typeof thread.target) => {
        const done = thread.window().evaluate(
          async ([what, target]) => {
            await globalThis.window.piApp![what](target, "Elsewhere");
          },
          [what, target] as const,
        );
        // Told below, and not when the app closes before.
        done.catch(() => undefined);
        return done;
      };
      const other = await thread.session(OTHER);
      const ends = [inPage("selectSession", thread.target)];
      await expect(thread.rows()).toHaveText([/First$/]);
      await expect.poll(reads).toBe(1);
      if (during) {
        // So does the end of a turn in another thread.
        ends.push(inPage("submitComposer", other.target));
        await expect.poll(reads).toBe(2);
      }
      // What is sent is saved as usual.
      await thread.app().electronApp.evaluate(() => void delete (globalThis as Hooks).reads);
      answer = thread.work();
      await thread.send("Second");
      const now = async () => {
        const { title, config, status } = (await getDesktopState(thread.window())).workspaces
          .flatMap(({ sessions }) => sessions)
          .find(({ id }) => id === thread.target.sessionId)!;
        return { title, model: config?.modelId, status };
      };
      const changed = { title: NAMED, model: "other", status: "running" };
      await expect.poll(now).toEqual(changed);
      await expect(thread.window().getByTestId("stop")).toBeVisible();
      await thread.app().electronApp.evaluate(() => (globalThis as Hooks).letGo?.());
      await Promise.all(ends);
      expect(await now()).toEqual(changed);
      await expect(thread.window().getByTestId("stop")).toBeVisible();
    } finally {
      answer();
      await thread.close();
    }
  });

test("a turn, a name and a model stay when the extensions of a thread have started late", async () => {
  const thread = await setUp("starting");
  let answer = () => {};
  try {
    await thread.quit();
    await thread.hold();
    await thread.start();
    await thread.isOpening();
    await thread.send(`/name ${NAMED}`);
    await expect(thread.window().locator(".chat-header__title")).toHaveText(NAMED);
    await thread.send("/model scripted-test:other");
    const now = async () => {
      const { config, status } = await thread.session(NAMED);
      return { model: config?.modelId, status };
    };
    await expect.poll(now).toEqual({ model: "other", status: "idle" });
    answer = thread.work();
    await thread.send("Second");
    await expect(thread.window().getByTestId("stop")).toBeVisible();
    await thread.finish();
    // Waits for the same opening.
    await selectSession(thread.window(), OTHER);
    await selectSession(thread.window(), NAMED);
    await expect(thread.window().getByTestId("stop")).toBeVisible();
    expect(await now()).toEqual({ model: "other", status: "running" });
  } finally {
    answer();
    await thread.close();
  }
});

for (const from of ["a scheduled task", "an agent"] as const)
  for (const first of ["person", "other"] as const)
    test(`a message of ${from} and one of a person are both sent when the ${first === "person" ? "person's" : "other"} is just starting`, async () => {
      const thread = await clicked(async ({ window, target }) => {
        if (from === "a scheduled task")
          await window().evaluate(
            async (target) =>
              void (await globalThis.window.piApp!.createScheduledTask({
                title: "Task",
                instruction: "Scheduled",
                schedule: { kind: "interval", everyMs: 60 * 60_000 },
                target: { kind: "existing-thread", ...target },
              })),
            target,
          );
      });
      try {
        const { target } = thread;
        const other = await thread.session(OTHER);
        const sendOther = async () => {
          if (from === "an agent")
            return runOrchestrationRuntimeTool(thread.app(), {
              toolName: "send_message_to_thread",
              sessionRef: other.target,
              params: {
                thread_id: `${target.workspaceId}:${target.sessionId}`,
                message: "Scheduled",
              },
            });
          return fireDueScheduledTasks(
            thread.app(),
            new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
          );
        };
        if (first === "person") await thread.send("Second");
        const delivered = sendOther();
        if (first === "other") await thread.send("Second");
        await thread.finish();
        await delivered;
        await expect.poll(thread.asked).toBe(3);
        expect([...thread.told()].sort()).toEqual(["First", "Scheduled", "Second"]);
        await expect(thread.window().getByTestId("stop")).toHaveCount(0);
        await expect(thread.rows()).toHaveCount(3);
        await expect(thread.box()).toHaveValue("");
        await expect(thread.window().getByTestId("composer-error-banner")).toHaveCount(0);
      } finally {
        await thread.close();
      }
    });
