import { once } from "node:events";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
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

type Moment = "loading" | "starting" | "disk";

/**
 * Opening the thread with "First" goes on while there is `hold.txt`: as its extensions load, or
 * right after, or as a file is read whose name fits what `hold.txt` says by then.
 */
const extension = (moment: Moment) => `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
const hold = join(process.env.TEST_FOLDER, "hold.txt");
const wait = async () => {
  if (!existsSync(hold)) return;
  appendFileSync(join(process.env.TEST_FOLDER, "opening.txt"), ".");
  while (existsSync(hold)) await new Promise((done) => setTimeout(done, 20));
};
function slowDisk() {
  if (globalThis.isDiskSlow) return;
  globalThis.isDiskSlow = true;
  const { promises } = process.getBuiltinModule("node:fs");
  for (const name of ["link", "open", "readFile"]) {
    const original = promises[name];
    promises[name] = async (...args) => {
      const held = existsSync(hold) && readFileSync(hold, "utf8");
      if (held && args.some((arg) => new RegExp(held).test(String(arg)))) await wait();
      return original(...args);
    };
  }
  syncBuiltinESMExports();
}
export default async function slow(pi) {
  ${
    {
      loading: "await wait();",
      starting:
        'pi.on("session_start", (_event, { sessionManager }) => JSON.stringify(sessionManager.getEntries()).includes("First") ? wait() : undefined);',
      disk: "slowDisk();",
    }[moment]
  }
}
`;

/** An app with two threads. One of them, with an answered message, is opened after a restart. */
async function setUp(moment: Moment) {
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
    const saved = JSON.parse(await readFile(path, "utf8")) as {
      providers?: Record<string, { models: { id: string }[] }>;
      enabledModels?: string[];
    };
    saved.providers?.["scripted-test"]?.models.push({ id: "other" });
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
    hold: (files = "") => writeFile(file("hold.txt"), files),
    /** Until so many wait for the end of the opening. */
    isOpening: (waiting = 1) =>
      expect
        .poll(() => readFile(file("opening.txt"), "utf8").catch(() => ""))
        .toHaveLength(waiting),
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

test("a picture that was sent while its thread opens is kept when another one is added", async () => {
  const thread = await setUp("disk");
  try {
    await pasteTinyPng(thread.window(), "sent.png", "composer");
    await expect(thread.pictures()).toHaveCount(1);
    await thread.quit();
    // Its file is taken for this app, which everything else of the opening waits for.
    await thread.hold(`${thread.target.sessionId}.*lease`);
    await thread.start();
    await thread.isOpening();
    await thread.send("Second");
    await expect(thread.rows().last().locator(".timeline-item__attachment")).toHaveCount(1);
    await pasteTinyPng(thread.window(), "later.png", "composer");
    await expect(thread.pictures()).toHaveCount(1);
    await thread.isSaved("later.png", "attachments");
    await thread.forceQuit();
    await thread.finish();
    await thread.start();
    await expect(thread.box()).toHaveValue("Second");
    await expect(thread.pictures()).toHaveCount(2);
    await expect(thread.rows()).toHaveText([/First$/]);
  } finally {
    await thread.close();
  }
});

for (const during of ["", ", also after a look at all threads"])
  test(`a turn, a name and a model from while a thread opens stay when that ends${during}`, async () => {
    const thread = await setUp("disk");
    let answer = () => {};
    try {
      await pasteTinyPng(thread.window(), "kept.png", "composer");
      await expect(thread.pictures()).toHaveCount(1);
      await thread.quit();
      // What is kept of its box is read last.
      await thread.hold(`attachments.*${thread.target.sessionId}`);
      await thread.start();
      await thread.isOpening();
      let looked = Promise.resolve();
      if (during) {
        // The end of a turn in another thread looks at all threads, and waits for the one in view.
        const other = await thread.session(OTHER);
        looked = thread.window().evaluate(async (target) => {
          await globalThis.window.piApp!.submitComposer(target, "Elsewhere");
        }, other.target);
        // Told below, and not when the app closes before.
        looked.catch(() => undefined);
        await thread.isOpening(2);
      }
      // Those go on waiting, and what is sent is saved as usual.
      await thread.hold();
      await thread.send(`/name ${NAMED}`);
      await expect(thread.window().locator(".chat-header__title")).toHaveText(NAMED);
      await thread.send("/model scripted-test:other");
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
      // The last step of the opening takes an error away.
      await thread.box().fill("/name");
      await thread.box().press("Enter");
      const banner = thread.window().getByTestId("composer-error-banner");
      await expect(banner).toBeVisible();
      await thread.finish();
      await expect(banner).toHaveCount(0);
      await looked;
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

const schedule = (window: Page, target: { workspaceId: string; sessionId: string }) =>
  window.evaluate(async (target) => {
    await globalThis.window.piApp!.createScheduledTask({
      title: "Task",
      instruction: "Scheduled",
      schedule: { kind: "interval", everyMs: 60 * 60_000 },
      target: { kind: "existing-thread", ...target },
    });
  }, target);

const inTwoHours = () => new Date(Date.now() + 2 * 60 * 60_000).toISOString();

test("a message waits behind one of a scheduled task before the app knows that the thread works", async () => {
  const thread = await setUp("disk");
  try {
    await schedule(thread.window(), thread.target);
    // All news of a thread waits for this.
    await thread.hold("catalogs.json");
    const delivered = fireDueScheduledTasks(thread.app(), inTwoHours());
    await expect(thread.rows()).toHaveText([/First$/, /Scheduled$/]);
    await expect(thread.window().getByTestId("stop")).toHaveCount(0);
    await thread.send("Second");
    await thread.finish();
    await delivered;
    await expect.poll(thread.asked).toBe(3);
    expect(thread.told()).toEqual(["First", "Scheduled", "Second"]);
    await expect(thread.box()).toHaveValue("");
    await expect(thread.window().getByTestId("composer-error-banner")).toHaveCount(0);
  } finally {
    await thread.close();
  }
});

for (const from of ["a scheduled task", "an agent"] as const)
  for (const first of ["person", "other"] as const)
    test(`a message of ${from} and one of a person are both sent when the ${first === "person" ? "person's" : "other"} is just starting`, async () => {
      const thread = await clicked(async ({ window, target }) => {
        if (from === "a scheduled task") await schedule(window(), target);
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
          return fireDueScheduledTasks(thread.app(), inTwoHours());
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
