import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, rmSync, statfsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  COMPOSER_IMAGE_MAX_BYTES_TOTAL,
  totalComposerImageBytes,
} from "../../contracts/composer-attachments";
import { desktopIpc } from "../../contracts/ipc";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeWorkspace,
  seedAgentDir,
  runOrchestrationRuntimeTool,
  selectSession,
  stubNextOpenDialog,
  TINY_PNG_BASE64,
  writeTinyPng,
  type DesktopHarness,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const THREAD = "Full disk";
/** Markdown shows nothing of it. */
const unseen = (bytes: number) => `\n\n[unseen]: https://example.com/${"a".repeat(bytes)}`;
/** More than is left in the last block of a file when the disk is full. */
const LONG = 6_000;

/** A disk of its own that can really be full. It is not shown in Finder. */
async function smallDisk(size: string) {
  const folder = await mkdtemp(join(tmpdir(), "full-disk-"));
  const image = join(folder, "small.dmg");
  const at = join(folder, "disk");
  const hdiutil = (...args: readonly string[]) => execFileSync("/usr/bin/hdiutil", args);
  hdiutil("create", "-quiet", "-size", size, "-fs", "HFS+", "-volname", "small", image);
  hdiutil("attach", "-quiet", "-nobrowse", "-mountpoint", at, image);
  const filler = join(at, "filler");
  let filling: NodeJS.Timeout | undefined;
  const fill = () => {
    const { bavail, bsize } = statfsSync(at);
    for (let size = bavail * bsize; size > 0; size -= bsize) {
      try {
        appendFileSync(filler, Buffer.alloc(size));
        return;
      } catch {
        // Not all of it can be used.
      }
    }
  };
  const free = () => {
    clearInterval(filling);
    rmSync(filler, { force: true });
  };
  return {
    at,
    /** It stays full: the app writes a new file before it drops the old one, which makes room. */
    fill: () => {
      fill();
      filling = setInterval(fill, 10);
    },
    free,
    close: () => {
      free();
      hdiutil("detach", "-quiet", "-force", at);
      rmSync(image, { force: true });
    },
  };
}

/** A thread in which one message was answered, with everything the app saves on a small disk. */
async function openThread({
  extension,
  otherProject,
  diskSize = "80m",
}: {
  readonly extension?: string;
  readonly otherProject?: string;
  readonly diskSize?: string;
} = {}) {
  const disk = await smallDisk(diskSize);
  const userDataDir = join(disk.at, "app");
  const agentDir = join(userDataDir, "agent");
  await mkdir(userDataDir);
  const workspace = await makeWorkspace("sent-once-full-disk");
  const workspaces = [workspace, ...(otherProject ? [await makeWorkspace(otherProject)] : [])];
  let whenAsked = async (): Promise<number> => LONG;
  const server = await startScriptedOpenAiServer(async ({ toolNames }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    return { text: `Answer ${asked().length}.${unseen(await whenAsked())}` };
  });
  const asked = () => server.requests.filter(({ toolNames }) => toolNames.includes("bash"));
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "scripted-test", defaultModel: "scripted" }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "scripted-test": {
          baseUrl: server.baseUrl,
          api: "openai-completions",
          apiKey: "unused",
          models: [{ id: "scripted", input: ["text", "image"] }],
        },
      },
    }),
  );
  if (extension) {
    await mkdir(join(agentDir, "extensions"), { recursive: true });
    await writeFile(join(agentDir, "extensions", "test.js"), extension);
  }
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: workspaces,
      scrubProviderEnv: true,
      testMode: "background",
    });
  let app: DesktopHarness = await launch();
  let window: Page = await app.firstWindow();
  const box = () => window.getByTestId("composer");
  const sentRows = () => window.getByTestId("transcript").locator(".timeline-item--user");
  return {
    disk,
    rows: sentRows,
    app: () => app,
    window: () => window,
    box,
    /** For the extension of `holds`. */
    hold: () => writeFile(join(workspace, "hold"), ""),
    goOn: () => writeFile(join(workspace, "go"), ""),
    /** How often the model was asked, and what it was told of the person's messages the last time. */
    asked: () => asked().length,
    told: () =>
      (asked().at(-1)?.messages ?? [])
        .filter(({ role }) => role === "user")
        .map(({ content }) => /(?:First|Second|Third)/.exec(content)?.[0]),
    /** What happens while the model works on an answer, and how long that answer is. */
    whenAsked: (then: () => Promise<number>) => {
      whenAsked = then;
    },
    askFirst: async () => {
      await createNamedThread(window, THREAD);
      await box().fill("First");
      await box().press("Enter");
      await expect(window.getByTestId("transcript")).toContainText("Answer 1.");
      await idle(window);
    },
    attach: async () => {
      const files = [join(workspace, "dot.png"), join(workspace, "note.txt")];
      await writeTinyPng(files[0]!);
      await writeFile(files[1]!, "note");
      await stubNextOpenDialog(app, files);
      await window.getByRole("button", { name: "Attach files" }).click();
      await expect(window.locator(".composer-attachment")).toHaveCount(2);
    },
    /** Real pictures, each of nine megabytes. */
    attachPictures: async (...names: readonly string[]) => {
      const files = names.map((name) => join(workspace, name));
      const picture = Buffer.alloc(9 * 1024 * 1024);
      Buffer.from(TINY_PNG_BASE64, "base64").copy(picture);
      for (const file of files) await writeFile(file, picture);
      await stubNextOpenDialog(app, files);
      await window.getByRole("button", { name: "Attach files" }).click();
    },
    /** From now on the app is told of no change in the box, until the returned function is called. */
    holdDrafts: async () => {
      await app.electronApp.evaluate(({ ipcMain }, channel) => {
        type Handler = (...args: unknown[]) => unknown;
        const handlers = (ipcMain as typeof ipcMain & { _invokeHandlers?: Map<string, Handler> })
          ._invokeHandlers;
        const original = handlers?.get(channel);
        if (!original) throw new Error(`Nobody handles ${channel}`);
        const hooks = globalThis as { __letDraftsThrough?: () => void };
        const released = new Promise<void>((resolve) => (hooks.__letDraftsThrough = resolve));
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, async (...args) => {
          await released;
          return original(...args);
        });
      }, desktopIpc.updateComposerDraft);
      return () =>
        app.electronApp.evaluate(() => {
          (globalThis as { __letDraftsThrough?: () => void }).__letDraftsThrough?.();
        });
    },
    /** The box once it is on the disk, so that a full one does not lose what was typed. */
    boxIsSaved: async (text: string) => {
      await expect
        .poll(() => readFile(join(userDataDir, "ui-state.json"), "utf8"))
        .toContain(JSON.stringify(text));
    },
    /** The last row has the picture and the file, and the box has nothing left. */
    expectSent: async (rows: readonly string[]) => {
      await expect(sentRows()).toHaveText(rows.map((row) => new RegExp(`${row}$`)));
      await expect(sentRows().last().locator(".timeline-item__attachment")).toHaveCount(2);
      await expect(box()).toHaveValue("");
      await expect(window.locator(".composer-attachment")).toHaveCount(0);
    },
    expectInBox: async (text: string, rows: readonly string[]) => {
      await expect(box()).toHaveValue(text);
      await expect(window.locator(".composer-attachment")).toHaveCount(2);
      await expect(sentRows()).toHaveText(rows.map((row) => new RegExp(`${row}$`)));
    },
    /** Lets nobody add to the files of the threads, or lets them again. */
    allowMessages: async (allowed: boolean) => {
      const sessions = join(agentDir, "sessions");
      const files = await readdir(sessions, { recursive: true });
      for (const file of files.filter((name) => name.endsWith(".jsonl")))
        await chmod(join(sessions, file), allowed ? 0o644 : 0o444);
    },
    forceQuit: async () => {
      const process = app.electronApp.process();
      const gone = once(process, "exit");
      process.kill("SIGKILL");
      await gone;
    },
    quit: () => app.close(),
    start: async () => {
      app = await launch();
      window = await app.firstWindow();
      await selectSession(window, THREAD);
    },
    close: async () => {
      disk.free();
      await app.close();
      await server.close();
      disk.close();
    },
  };
}

async function idle(window: Page) {
  await expect
    .poll(async () => {
      const { workspaces, selectedSessionId } = await getDesktopState(window);
      return workspaces
        .flatMap(({ sessions }) => sessions)
        .find(({ id }) => id === selectedSessionId)?.status;
    })
    .toBe("idle");
}

for (const [what, length, end] of [
  // A force quit leaves on the disk what was saved before it was full.
  ["its answer cannot be saved", LONG, "forceQuit"],
  ["nothing but its answer can be saved", 0, "quit"],
] as const)
  test(`a message is sent once when ${what}`, async () => {
    test.skip(process.platform !== "darwin", "Uses a small disk image");
    const thread = await openThread();
    try {
      await thread.askFirst();
      await thread.attach();
      thread.whenAsked(async () => {
        thread.disk.fill();
        return length;
      });
      await thread.box().fill("Second");
      await thread.box().press("Enter");
      await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
      await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
      await thread.expectSent(["First", "Second"]);

      if (end === "quit") thread.disk.free();
      await thread[end]();
      thread.disk.free();
      thread.whenAsked(async () => LONG);
      await thread.start();
      await thread.expectSent(["First", "Second"]);
      expect(thread.asked()).toBe(2);
      await thread.box().fill("Third");
      await thread.box().press("Enter");
      await expect.poll(thread.asked).toBe(3);
      expect(thread.told()).toEqual(["First", "Second", "Third"]);
    } finally {
      await thread.close();
    }
  });

test("the first message of a thread is sent once, and is there later, when its answer cannot be saved", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread();
  try {
    await createNamedThread(thread.window(), THREAD);
    await thread.attach();
    thread.whenAsked(async () => {
      thread.disk.fill();
      return LONG;
    });
    await thread.box().fill("First");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 1.");
    await thread.expectSent(["First"]);

    thread.disk.free();
    thread.whenAsked(async () => LONG);
    await thread.quit();
    await thread.start();
    await thread.expectSent(["First"]);
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    expect(thread.asked()).toBe(2);
    expect(thread.told()).toEqual(["First", "Second"]);
  } finally {
    await thread.close();
  }
});

for (const [what, restarts] of [
  ["nothing can be saved", true],
  ["only the message cannot be saved", true],
  ["only the message cannot be saved", false],
] as const)
  test(`a message stays in the box when ${what}, and is sent once ${restarts ? "after a restart" : "later"}`, async () => {
    test.skip(process.platform !== "darwin", "Uses a small disk image");
    const thread = await openThread();
    try {
      await thread.askFirst();
      await thread.attach();
      await thread.box().fill("Second");
      await thread.boxIsSaved("Second");
      if (what === "nothing can be saved") thread.disk.fill();
      else await thread.allowMessages(false);
      await thread.box().press("Enter");
      await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
      // The thread keeps the error, so it is not only in this window.
      expect((await getDesktopState(thread.window())).lastError).toBeTruthy();
      await thread.expectInBox("Second", ["First"]);

      thread.disk.free();
      await thread.allowMessages(true);
      if (restarts) {
        await thread.quit();
        await thread.start();
        await thread.expectInBox("Second", ["First"]);
      }
      expect(thread.asked()).toBe(1);
      await thread.box().press("Enter");
      await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
      await thread.expectSent(["First", "Second"]);
      expect(thread.asked()).toBe(2);
      expect(thread.told()).toEqual(["First", "Second"]);
    } finally {
      await thread.close();
    }
  });

test("a message that waits in the queue is sent once when the queue cannot be saved", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread();
  try {
    await thread.askFirst();
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    thread.whenAsked(async () => {
      await answered;
      return LONG;
    });
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect.poll(thread.asked).toBe(2);
    await thread.attach();
    await thread.box().fill("Third");
    await thread.boxIsSaved("Third");
    thread.disk.fill();
    await thread.box().press("Enter");
    const waiting = thread.window().getByTestId("queued-composer-message");
    await expect(waiting).toContainText("Third");
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expect(thread.box()).toHaveValue("");

    thread.disk.free();
    answer();
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 3.");
    await expect(waiting).toHaveCount(0);
    await thread.expectSent(["First", "Second", "Third"]);
    await idle(thread.window());
    await thread.quit();
    await thread.start();
    await thread.expectSent(["First", "Second", "Third"]);
    expect(thread.asked()).toBe(3);
    expect(thread.told()).toEqual(["First", "Second", "Third"]);
  } finally {
    await thread.close();
  }
});

test("a message that the model has is not back in the box after a force quit", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread();
  try {
    await thread.askFirst();
    await thread.attach();
    await thread.box().fill("Second");
    await thread.boxIsSaved("Second");
    const quit = new Promise<void>((resolve, reject) => {
      thread.whenAsked(async () => {
        thread.forceQuit().then(resolve, reject);
        return LONG;
      });
    });
    await thread.box().press("Enter");
    await quit;

    await thread.start();
    await thread.expectSent(["First", "Second"]);
    expect(thread.asked()).toBe(2);
  } finally {
    await thread.close();
  }
});

test("of two messages with the same words at once, one is sent and the other stays in the box", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread();
  try {
    await thread.askFirst();
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    thread.whenAsked(async () => {
      await answered;
      return LONG;
    });
    await thread.window().evaluate(() => {
      const { piApp } = window as unknown as {
        piApp: { submitComposer(text: string): Promise<unknown> };
      };
      for (const text of ["Second", "Second"]) piApp.submitComposer(text).catch(console.error);
    });
    await expect
      .poll(async () => (await getDesktopState(thread.window())).composerDraft)
      .toBe("Second");
    await expect.poll(thread.asked).toBe(2);
    answer();
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    await idle(thread.window());
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
    expect((await getDesktopState(thread.window())).composerDraft).toBe("Second");

    await thread.quit();
    await thread.start();
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
    await expect(thread.box()).toHaveValue("Second");
    expect(thread.asked()).toBe(2);
    expect(thread.told()).toEqual(["First", "Second"]);
  } finally {
    await thread.close();
  }
});

/** An extension that forbids Pi to leave a message, and holds one moment until there is a file. */
const holds = (moment: "before_agent_start" | "agent_settled") => `
  const { existsSync } = require("node:fs");
  module.exports = (pi) => {
    pi.on("session_before_tree", () => ({ cancel: true }));
    pi.on("${moment}", async (_event, { cwd }) => {
      while (existsSync(cwd + "/hold") && !existsSync(cwd + "/go"))
        await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
`;

test("a message that was not sent comes back beside what was typed since", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread({ extension: holds("before_agent_start") });
  try {
    const attached = () => thread.window().locator(".composer-attachment");
    await thread.askFirst();
    await thread.attach();
    await thread.box().fill("Second");
    await thread.allowMessages(false);
    await thread.hold();
    await thread.box().press("Enter");
    await expect(thread.box()).toHaveValue("");
    await expect(attached()).toHaveCount(0);
    await thread.attach();
    await thread.box().fill("Later");
    await thread.boxIsSaved("Later");
    await thread.goOn();
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expect(thread.box()).toHaveValue("Second\n\nLater");
    await expect(attached()).toHaveCount(4);
    await expect(thread.rows()).toHaveText([/First$/]);
    await thread.boxIsSaved("Second\n\nLater");

    await thread.allowMessages(true);
    await thread.quit();
    await thread.start();
    await expect(thread.box()).toHaveValue("Second\n\nLater");
    await expect(attached()).toHaveCount(4);
    await expect(thread.window().locator(".composer-attachment")).toHaveCount(4);
    await expect(thread.rows()).toHaveText([/First$/]);
    expect(thread.asked()).toBe(1);
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    expect(thread.asked()).toBe(2);
    expect(thread.told()).toEqual(["First", "Second"]);
  } finally {
    await thread.close();
  }
});

test("a waiting message that could not be saved is shown only where it waits, until it is sent", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread({ extension: holds("agent_settled") });
  const waiting = () => thread.window().getByTestId("queued-composer-message");
  try {
    await thread.askFirst();
    // The app shows the turn as running until the extension is done with its end.
    await thread.hold();
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    await thread.box().fill("Third");
    await thread.box().press("Enter");
    await expect(waiting()).toContainText("Third");
    await thread.allowMessages(false);
    await thread.goOn();
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expect(waiting()).toContainText("Third");
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
    expect(thread.asked()).toBe(2);
    // Also when it should go before the others: there is no turn for it to steer.
    await waiting().getByRole("button", { name: "Steer" }).click();
    await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Third$/]);
    await expect(waiting()).toContainText("Third");
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
    expect(thread.asked()).toBe(2);

    await thread.allowMessages(true);
    await thread.box().fill("Next");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 4.");
    await expect(waiting()).toHaveCount(0);
    await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Next$/, /Third$/]);
    await idle(thread.window());
    await thread.quit();
    await thread.start();
    await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Next$/, /Third$/]);
    expect(thread.asked()).toBe(4);
  } finally {
    await thread.close();
  }
});

test("a message that was not sent comes back to its own thread when another one is open", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread({ extension: holds("before_agent_start") });
  const attached = () => thread.window().locator(".composer-attachment");
  const expectBoth = async () => {
    await expect(thread.box()).toHaveValue("Other");
    await expect(attached()).toHaveCount(0);
    await selectSession(thread.window(), THREAD);
    await expect(thread.box()).toHaveValue("Second\n\nLater");
    await expect(attached()).toHaveCount(4);
    await expect(thread.rows()).toHaveText([/First$/]);
  };
  try {
    await thread.askFirst();
    await createNamedThread(thread.window(), "Other thread");
    await thread.box().fill("Other");
    await thread.boxIsSaved("Other");
    await selectSession(thread.window(), THREAD);
    await thread.attach();
    await thread.box().fill("Second");
    await thread.allowMessages(false);
    await thread.hold();
    await thread.box().press("Enter");
    await expect(thread.box()).toHaveValue("");
    await thread.attach();
    await thread.box().fill("Later");
    await selectSession(thread.window(), "Other thread");
    await thread.goOn();
    await thread.boxIsSaved("Second\n\nLater");
    await expectBoth();
    await expect(thread.window().getByTestId("transcript")).toContainText("SEND_FAILED");

    await thread.allowMessages(true);
    await selectSession(thread.window(), "Other thread");
    await thread.quit();
    await thread.start();
    await selectSession(thread.window(), "Other thread");
    await expectBoth();
    expect(thread.asked()).toBe(1);
  } finally {
    await thread.close();
  }
});

test("a thread shows what went wrong after it got a message from another project", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread({ otherProject: "other-project" });
  try {
    await createNamedThread(thread.window(), "Sender", { workspaceName: "other-project" });
    const from = await getDesktopState(thread.window());
    await createNamedThread(thread.window(), THREAD, { workspaceName: "sent-once-full-disk" });
    const to = await getDesktopState(thread.window());
    await thread.box().fill("First");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 1.");
    await idle(thread.window());
    thread.whenAsked(async () => {
      thread.disk.fill();
      return LONG;
    });
    const result = await runOrchestrationRuntimeTool(thread.app(), {
      toolName: "send_message_to_thread",
      sessionRef: { workspaceId: from.selectedWorkspaceId, sessionId: from.selectedSessionId },
      params: { thread_id: `${to.selectedWorkspaceId}:${to.selectedSessionId}`, message: "Second" },
    });
    // The other agent must not send it again.
    expect(result.details?.error).toBeUndefined();
    expect(thread.asked()).toBe(2);
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    await expect(thread.rows()).toHaveCount(2);
    // Opening a thread takes the banner away, and what went wrong is still there to read.
    await selectSession(thread.window(), "Sender");
    await selectSession(thread.window(), THREAD);
    await expect(thread.window().getByTestId("transcript")).toContainText("SEND_FAILED");
  } finally {
    await thread.close();
  }
});

test("a waiting message whose thread could not be saved is sent once, as it was changed since", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread({ extension: holds("agent_settled") });
  const waiting = () => thread.window().getByTestId("queued-composer-message");
  try {
    await thread.askFirst();
    await thread.hold();
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    thread.disk.fill();
    await thread.box().fill("Third");
    await thread.box().press("Enter");
    await expect(waiting()).toContainText("Third");
    await thread.goOn();
    await expect(thread.window().getByTestId("transcript")).toContainText("SEND_FAILED");
    await expect(waiting()).toContainText("Third");
    await expect(thread.window().getByRole("button", { name: "Stop" })).toHaveCount(0);
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);

    thread.disk.free();
    await waiting().getByRole("button", { name: "Edit" }).click();
    await expect(thread.box()).toHaveValue("Third");
    await thread.box().fill("Third, changed");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 3.");
    await expect(waiting()).toHaveCount(0);
    // Time for what must not happen: the message as it was before.
    await thread.window().waitForTimeout(500);
    await idle(thread.window());
    await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Third, changed$/]);
    await thread.quit();
    await thread.start();
    await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Third, changed$/]);
    await expect(thread.box()).toHaveValue("");
    expect(thread.asked()).toBe(3);
  } finally {
    await thread.close();
  }
});

test("what was cleared since does not come back with a message that was not sent", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread({ extension: holds("before_agent_start") });
  try {
    await thread.askFirst();
    await thread.box().fill("Second");
    await thread.allowMessages(false);
    await thread.hold();
    await thread.box().press("Enter");
    await expect(thread.box()).toHaveValue("");
    await thread.box().fill("Later");
    await thread.boxIsSaved("Later");
    const letDraftsThrough = await thread.holdDrafts();
    await thread.box().fill("");
    await thread.goOn();
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expect(thread.box()).toHaveValue("Second");
    await letDraftsThrough();
    await thread.boxIsSaved("Second");
    // Saving the box takes the banner away, and the thread still says what went wrong.
    await expect(thread.window().getByTestId("transcript")).toContainText("SEND_FAILED");

    await thread.allowMessages(true);
    await thread.quit();
    await thread.start();
    await expect(thread.box()).toHaveValue("Second");
    await expect(thread.rows()).toHaveText([/First$/]);
  } finally {
    await thread.close();
  }
});

test("what was cleared while the model worked does not come back with the answer", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread();
  try {
    await thread.askFirst();
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    thread.whenAsked(async () => {
      await answered;
      return LONG;
    });
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect.poll(thread.asked).toBe(2);
    await thread.box().fill("Later");
    await thread.boxIsSaved("Later");
    const letDraftsThrough = await thread.holdDrafts();
    await thread.box().fill("");
    answer();
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    await idle(thread.window());
    // Time for what must not happen.
    await thread.window().waitForTimeout(300);
    await expect(thread.box()).toHaveValue("");
    await letDraftsThrough();
    await thread.quit();
    await thread.start();
    await expect(thread.box()).toHaveValue("");
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
  } finally {
    await thread.close();
  }
});

test("pictures that do not all fit in one message are kept, named, and join when there is room", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  test.setTimeout(120_000);
  const thread = await openThread({
    extension: holds("before_agent_start"),
    diskSize: "600m",
  });
  const inBox = () => thread.window().locator(".composer-attachment__preview");
  const waiting = () => thread.window().getByTestId("waiting-attachments");
  const names = (...expected: readonly string[]) =>
    expect
      .poll(() => inBox().evaluateAll((all) => all.map((each) => each.getAttribute("title"))))
      .toEqual(expected);
  const expectOneToWait = async () => {
    await expect(thread.box()).toHaveValue("Second\n\nLater");
    await names("a.png", "b.png", "c.png");
    await expect(waiting()).toContainText("d.png");
    const { composerAttachments } = await getDesktopState(thread.window());
    expect(totalComposerImageBytes(composerAttachments)).toBeLessThanOrEqual(
      COMPOSER_IMAGE_MAX_BYTES_TOTAL,
    );
  };
  try {
    await thread.askFirst();
    await thread.attachPictures("a.png", "b.png");
    await names("a.png", "b.png");
    await thread.box().fill("Second");
    await thread.allowMessages(false);
    await thread.hold();
    await thread.box().press("Enter");
    await names();
    await thread.attachPictures("c.png", "d.png");
    await names("c.png", "d.png");
    await thread.box().fill("Later");
    await thread.boxIsSaved("Later");
    await thread.goOn();
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expectOneToWait();

    await thread.allowMessages(true);
    await thread.quit();
    await thread.start();
    await expectOneToWait();
    await expect(thread.window().getByTestId("startup-diagnostics")).toHaveCount(0);

    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    await expect(thread.rows().last().locator(".timeline-item__attachment")).toHaveCount(3);
    await names("d.png");
    await expect(waiting()).toHaveCount(0);
    expect(thread.asked()).toBe(2);
    await idle(thread.window());
    await thread.quit();
    await thread.start();
    await names("d.png");
  } finally {
    await thread.close();
  }
});
