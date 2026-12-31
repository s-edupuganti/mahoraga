import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const THREAD = "Full disk";
const NOT_SAVED = "Something here could not be saved";
/** More than the room left in a full disk's last block. Markdown shows nothing of it. */
const UNSEEN = `\n\n[unseen]: https://example.com/${"a".repeat(6_000)}`;

/** A disk of its own that can really be full. It is not shown in Finder. */
async function smallDisk() {
  const folder = await mkdtemp(join(tmpdir(), "full-disk-"));
  const image = join(folder, "small.dmg");
  const at = join(folder, "disk");
  const hdiutil = (...args: readonly string[]) => execFileSync("/usr/bin/hdiutil", args);
  hdiutil("create", "-quiet", "-size", "80m", "-fs", "HFS+", "-volname", "small", image);
  hdiutil("attach", "-quiet", "-nobrowse", "-mountpoint", at, image);
  const filler = join(at, "filler");
  return {
    at,
    fill: () => {
      const { bavail, bsize } = statfsSync(at);
      for (let size = bavail * bsize; size > 0; size -= bsize) {
        try {
          return writeFileSync(filler, Buffer.alloc(size));
        } catch {
          rmSync(filler, { force: true });
        }
      }
    },
    free: () => rmSync(filler, { force: true }),
    close: () => {
      hdiutil("detach", "-quiet", "-force", at);
      rmSync(image, { force: true });
    },
  };
}

async function setUp(userDataDir: string, onAsked: (message: string) => void = () => undefined) {
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("history-after-full-disk");
  const server = await startScriptedOpenAiServer(({ toolNames, messages }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    const message = messages.at(-1)?.content ?? "";
    onAsked(message);
    return { text: `Answer to ${message}.${message === "Third" ? UNSEEN : ""}` };
  });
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
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  return {
    server,
    launch: () =>
      launchDesktop(userDataDir, {
        agentDir,
        initialWorkspaces: [workspace],
        scrubProviderEnv: true,
        testMode: "background",
      }),
    /** The one thread's file. */
    file: async () => {
      const sessions = join(agentDir, "sessions");
      const names = await readdir(sessions, { recursive: true });
      return join(sessions, names.find((name) => name.endsWith(".jsonl")) ?? "");
    },
    /** What the model was last told, without the prompt. */
    told: () =>
      (server.requests.filter(({ toolNames }) => toolNames.includes("bash")).at(-1)?.messages ?? [])
        .filter(({ role }) => role === "user" || role === "assistant")
        .map(({ content }) => content.replace(UNSEEN, "")),
  };
}

async function send(window: Page, message: string) {
  await window.getByTestId("composer").fill(message);
  await window.getByTestId("composer").press("Enter");
}

async function ask(window: Page, message: string) {
  await send(window, message);
  await expect(window.getByTestId("transcript")).toContainText(`Answer to ${message}.`);
  await expect.poll(() => status(window)).toBe("idle");
}

async function status(window: Page) {
  const { workspaces, selectedSessionId } = await getDesktopState(window);
  return workspaces.flatMap(({ sessions }) => sessions).find(({ id }) => id === selectedSessionId)
    ?.status;
}

const items = (window: Page) =>
  window
    .getByTestId("transcript")
    .locator(".timeline-item--user, .timeline-item--assistant, .timeline-item--custom");

test("a thread that lost a message to a full disk opens with all the rest, and says so", async () => {
  test.setTimeout(120_000);
  const app = await setUp(await makeUserDataDir());
  try {
    const first = await app.launch();
    try {
      const window = await first.firstWindow();
      await createNamedThread(window, THREAD);
      for (const message of ["First", "Second", "Third"]) await ask(window, message);
    } finally {
      await first.close();
    }
    // As a full disk leaves it: half of an answer, and the next message right behind it.
    const file = await app.file();
    const damaged = readFileSync(file, "utf8").replace(
      /(\{"type":"message"[^\n]*"message":\{"role":"assistant",)[^\n]*Answer to Second[^\n]*\n/,
      "$1",
    );
    writeFileSync(file, damaged);

    const second = await app.launch();
    try {
      const window = await second.firstWindow();
      await selectSession(window, THREAD);
      const before = [/^First/, /^Answer to First/, /^Second/];
      const after = [/^Third/, /^Answer to Third/];
      await expect(items(window)).toHaveText([...before, new RegExp(NOT_SAVED), ...after]);
      await window.screenshot({ path: test.info().outputPath("one-line.png") });
      expect(readFileSync(file, "utf8")).toBe(damaged);
      await ask(window, "Fourth");
      expect(app.told()).toEqual([
        ...["First", "Answer to First.", "Second"],
        expect.stringContaining(NOT_SAVED),
        ...["Third", "Answer to Third.", "Fourth"],
      ]);
      expect(readFileSync(file, "utf8").startsWith(damaged)).toBe(true);
    } finally {
      await second.close();
    }
  } finally {
    await app.server.close();
  }
});

test("a disk that is full for a moment costs nothing", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  test.setTimeout(120_000);
  const disk = await smallDisk();
  const userDataDir = join(disk.at, "app");
  await mkdir(userDataDir);
  const app = await setUp(userDataDir, (message) => {
    if (message === "Third") disk.fill();
  });
  const messages = ["First", "Second", "Third", "Fourth"];
  try {
    const first = await app.launch();
    try {
      const window = await first.firstWindow();
      await createNamedThread(window, THREAD);
      for (const message of ["First", "Second"]) await ask(window, message);

      await test.step("while it is full, plain words say so and the message stays", async () => {
        await send(window, "Third");
        const error = window.getByTestId("composer-error-banner");
        await expect(error).toContainText("There is no room left on the disk");
        await expect(error).toContainText("saved yet");
        await expect(error).not.toContainText(/\/|ENOSPC/);
        await expect(window.getByTestId("composer")).toHaveValue("Third");
        await expect.poll(() => status(window)).toBe("failed");
        await window.screenshot({ path: test.info().outputPath("full.png") });
      });

      await test.step("trying again meanwhile asks and adds nothing", async () => {
        const asked = app.server.requests.length;
        await send(window, "Third");
        await expect(window.getByTestId("composer")).toHaveValue("Third");
        await expect.poll(() => status(window)).toBe("failed");
        expect(app.server.requests).toHaveLength(asked);
      });

      disk.free();
      await ask(window, "Fourth");
      await expect(window.getByTestId("composer-error-banner")).toHaveCount(0);
    } finally {
      await first.close();
    }

    const second = await app.launch();
    try {
      const window = await second.firstWindow();
      await selectSession(window, THREAD);
      await expect(items(window)).toHaveText(
        messages.flatMap((message) => [
          new RegExp(`^${message}`),
          new RegExp(`^Answer to ${message}`),
        ]),
      );
      await ask(window, "Fifth");
      expect(app.told()).toEqual([
        ...messages.flatMap((message) => [message, `Answer to ${message}.`]),
        "Fifth",
      ]);
    } finally {
      await second.close();
    }
  } finally {
    disk.free();
    await app.server.close();
    disk.close();
  }
});
