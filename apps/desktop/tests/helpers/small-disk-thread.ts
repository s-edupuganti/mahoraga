import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statfsSync,
} from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  stubNextOpenDialog,
  TINY_PNG_BASE64,
  writeTinyPng,
  type DesktopHarness,
} from "./electron-app";
import { startScriptedOpenAiServer } from "./scripted-openai-server";

export const THREAD = "Full disk";
/** Markdown shows nothing of it. */
const unseen = (bytes: number) => `\n\n[unseen]: https://example.com/${"a".repeat(bytes)}`;
/** More than is left in the last block of a file when the disk is full. */
export const LONG = 6_000;

/** A disk of its own that can really be full. It is not shown in Finder. */
async function smallDisk(size: string) {
  const folder = await mkdtemp(join(tmpdir(), "full-disk-"));
  const image = join(folder, "small.dmg");
  const at = join(folder, "disk");
  const hdiutil = (...args: readonly string[]) => execFileSync("/usr/bin/hdiutil", args);
  hdiutil("create", "-quiet", "-size", size, "-fs", "HFS+", "-volname", "small", image);
  hdiutil("attach", "-quiet", "-nobrowse", "-mountpoint", at, image);
  const filler = join(at, "filler");
  const taken = join(at, "taken");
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
  /** The app drops this file without a new one, and the room of it would be free. */
  const keepRoomOfWaiting = () => {
    const sessions = join(at, "app", "agent", "sessions");
    if (!existsSync(sessions)) return;
    const files = readdirSync(sessions, { recursive: true }).map(String);
    mkdirSync(taken, { recursive: true });
    for (const [index, file] of files.filter((name) => name.endsWith(".queue")).entries())
      linkSync(join(sessions, file), join(taken, String(index)));
  };
  const free = () => {
    clearInterval(filling);
    rmSync(filler, { force: true });
    rmSync(taken, { recursive: true, force: true });
  };
  return {
    at,
    /** It stays full: the app writes a new file before it drops the old one, which makes room. */
    fill: () => {
      keepRoomOfWaiting();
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
export async function openThread({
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
        .map(
          ({ content }) => /(?:First|Second|Third|Fourth|Draft)(?:, changed)?/.exec(content)?.[0],
        ),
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
    /**
     * From now on the app is told nothing of this kind by the page, until the returned function is
     * called.
     */
    holdBack: async (channel: string) => {
      await app.electronApp.evaluate(({ ipcMain }, channel) => {
        type Handler = (...args: unknown[]) => unknown;
        const handlers = (ipcMain as typeof ipcMain & { _invokeHandlers?: Map<string, Handler> })
          ._invokeHandlers;
        const original = handlers?.get(channel);
        if (!original) throw new Error(`Nobody handles ${channel}`);
        const hooks = globalThis as { __letThrough?: () => void };
        const released = new Promise<void>((resolve) => (hooks.__letThrough = resolve));
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, async (...args) => {
          await released;
          return original(...args);
        });
      }, channel);
      return () =>
        app.electronApp.evaluate(() => {
          (globalThis as { __letThrough?: () => void }).__letThrough?.();
        });
    },
    /** Another window with the same thread. */
    openOther: async () => {
      const opened = app.electronApp.waitForEvent("window");
      await app.electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.webContents.sendInputEvent({
          type: "keyDown",
          keyCode: "n",
          modifiers: [process.platform === "darwin" ? "meta" : "control", "shift"],
        }),
      );
      const other = await opened;
      await expect(other.getByTestId("composer")).toBeVisible();
      return other;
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
    /** `beforeOpening` runs once the app is there and has not opened this thread yet. */
    start: async (beforeOpening: () => Promise<void> = async () => undefined) => {
      app = await launch();
      window = await app.firstWindow();
      await beforeOpening();
      await selectSession(window, THREAD);
    },
    close: async () => {
      disk.free();
      try {
        await app.close();
        await server.close();
      } finally {
        // Also when the app does not end, so that no disk is left behind.
        disk.close();
      }
    },
  };
}

export async function idle(window: Page) {
  await expect
    .poll(async () => {
      const { workspaces, selectedSessionId } = await getDesktopState(window);
      return workspaces
        .flatMap(({ sessions }) => sessions)
        .find(({ id }) => id === selectedSessionId)?.status;
    })
    .toBe("idle");
}

/** An extension that forbids Pi to leave a message, and holds one moment until there is a file. */
export const holds = (moment: "before_agent_start" | "agent_settled") => `
  const { existsSync } = require("node:fs");
  module.exports = (pi) => {
    pi.on("session_before_tree", () => ({ cancel: true }));
    pi.on("${moment}", async (_event, { cwd }) => {
      while (existsSync(cwd + "/hold") && !existsSync(cwd + "/go"))
        await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
`;
