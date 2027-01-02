import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  openNewThread,
  writeProjectExtension,
  type DesktopHarness,
} from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";

interface Hooks {
  isHeld?: boolean;
  letGo?: () => void;
  queues?: string[];
}

/** Right before Pi begins a run, and so before all that it tells of it. */
const holdsNews = `export default function (pi) {
  pi.on("before_agent_start", () => { if (globalThis.letGo) globalThis.isHeld = true; });
}`;

/** A model that works on its first message until `answer` is called. */
async function working() {
  let answer = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  const { launch, server, workspace, userDataDir } = await scriptedApp(
    "second-waits",
    async ({ toolNames }) => {
      if (!toolNames.includes("bash")) return { text: "Title" };
      await answered;
      return { text: "Hello." };
    },
  );
  await writeProjectExtension(workspace, "holds-news.ts", holdsNews);
  const app = await launch();
  const window = await app.firstWindow();
  const waiting = window.getByTestId("queued-composer-message");
  const box = window.getByTestId("composer");
  return {
    app,
    window,
    waiting,
    send: async (text: string) => {
      await box.fill(text);
      await box.press("Enter");
    },
    /** What the model was told of the person's messages the last time. */
    told: () =>
      (server.requests.filter(({ toolNames }) => toolNames.includes("bash")).at(-1)?.messages ?? [])
        .filter(({ role }) => role === "user")
        .map(({ content }) => content),
    /** What is kept beside the threads. */
    keeps: async () => {
      const sessions = join(userDataDir, "agent", "sessions");
      const files = await readdir(sessions, { recursive: true, withFileTypes: true });
      const kept = files.filter((file) => file.isFile() && !file.name.endsWith(".jsonl"));
      return (
        await Promise.all(
          kept.map(({ parentPath, name }) => readFile(join(parentPath, name), "utf8")),
        )
      ).join();
    },
    asked: () => server.requests.filter(({ toolNames }) => toolNames.includes("bash")).length,
    /** Changes one of two that wait and deletes the other, and both is done. */
    changeAndDelete: async () => {
      const button = (text: string, name: string) =>
        waiting.filter({ hasText: text }).getByRole("button", { name });
      await expect(waiting).toHaveText([/^Second/]);
      await box.fill("Third");
      await box.press("Enter");
      await expect(waiting).toHaveText([/^Second/, /^Third/]);
      await button("Third", "Delete").click();
      await expect(waiting).toHaveText([/^Second/]);
      await button("Second", "Edit").click();
      await expect(box).toHaveValue("Second");
      await box.fill("Second, changed");
      await box.press("Enter");
      await expect(waiting).toHaveText([/^Second, changed/]);
    },
    answer,
    close: async () => {
      answer();
      await app.close();
      await server.close();
    },
  };
}

/** Lets the list of threads be read only once `letGo` is called, which each news waits for. */
async function slowDisk({ electronApp }: DesktopHarness, isHeld: boolean) {
  await electronApp.evaluate((_, isHeld) => {
    const { promises } = process.getBuiltinModule("node:fs");
    const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
    const hooks = globalThis as Hooks;
    hooks.isHeld = isHeld;
    const released = new Promise<void>((resolve) => (hooks.letGo = resolve));
    const { readFile } = promises;
    promises.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (hooks.isHeld && String(args[0]).endsWith("catalogs.json")) await released;
      return readFile(...args);
    }) as typeof readFile;
    syncBuiltinESMExports();
  }, isHeld);
  return () => electronApp.evaluate(() => (globalThis as Hooks).letGo?.());
}

/** What the window was told to wait, from now on and without repeating itself. */
async function queues(window: Page) {
  await window.evaluate(() => {
    const queues: string[] = [];
    (globalThis as Hooks).queues = queues;
    globalThis.window.piApp!.onStateChanged(({ queuedComposerMessages }) => {
      const now = queuedComposerMessages.map(({ text }) => text).join();
      if (queues.at(-1) !== now) queues.push(now);
    });
  });
  return () => window.evaluate(() => (globalThis as Hooks).queues);
}

test("a message sent right after the first one of a new thread waits, and can be changed and deleted", async () => {
  const thread = await working();
  try {
    await openNewThread(thread.window);
    await thread.window.getByTestId("new-thread-composer").fill("First");
    await thread.window.getByTestId("new-thread-composer").press("Enter");
    await thread.send("Second");
    await thread.changeAndDelete();
    await expect(thread.window.getByTestId("composer-error-banner")).toHaveCount(0);
    thread.answer();
    await expect.poll(thread.asked).toBe(2);
    expect(thread.told()).toEqual(["First", "Second, changed"]);
  } finally {
    await thread.close();
  }
});

test("a message sent before the app knows that the thread works waits behind the first one", async () => {
  const thread = await working();
  try {
    await createNamedThread(thread.window, "Two at once");
    const letGo = await slowDisk(thread.app, true);
    await thread.send("First");
    await expect(thread.window.locator(".timeline-item--user")).toHaveText([/First/]);
    await expect(thread.window.getByTestId("stop")).toHaveCount(0);
    await thread.send("Second");
    await letGo();
    await thread.changeAndDelete();
    await expect(thread.window.locator(".timeline-item--user")).toHaveText([/First/]);
    thread.answer();
    await expect.poll(thread.asked).toBe(2);
    expect(thread.told()).toEqual(["First", "Second, changed"]);
  } finally {
    await thread.close();
  }
});

test("a waiting message stays in sight when the start of the run is told late", async () => {
  const thread = await working();
  try {
    await createNamedThread(thread.window, "Told late");
    const letGo = await slowDisk(thread.app, false);
    await thread.send("First");
    await expect.poll(thread.asked).toBe(1);
    await expect(thread.window.getByTestId("stop")).toBeVisible();
    const told = await queues(thread.window);
    await thread.send("Second");
    // It waits already, and the window was not told of that yet.
    await expect.poll(thread.keeps).toContain("Second");
    await letGo();
    await thread.changeAndDelete();
    thread.answer();
    await expect.poll(thread.asked).toBe(2);
    await expect(thread.window.getByTestId("stop")).toHaveCount(0);
    expect(thread.told()).toEqual(["First", "Second, changed"]);
    // Never away in between.
    const all = (await told())!;
    expect(all.slice(all.indexOf("Second"))).toEqual([
      "Second",
      "Second,Third",
      "Second",
      "Second, changed",
      "",
    ]);
  } finally {
    await thread.close();
  }
});
