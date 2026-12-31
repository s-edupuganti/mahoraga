import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, rmSync, statfsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  actInWindow,
  crashWindow,
  createNamedThread,
  emitTestSessionEvent,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  openNewThread,
  readInWindow,
  seedAgentDir,
  selectSession,
  type DesktopHarness,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const THREAD = "First thread";
/** Waits in this step of a turn while the file `hold` is there and `go` is not. */
const holds = (moment: "before_agent_start" | "agent_settled") => `
  const { existsSync, writeFileSync } = require("node:fs");
  module.exports = (pi) => {
    pi.on("${moment}", async (_event, { cwd }) => {
      while (existsSync(cwd + "/hold") && !existsSync(cwd + "/go")) {
        writeFileSync(cwd + "/held", "");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    });
  };
`;

/** A disk of its own that can really be full. It is not shown in Finder. */
async function smallDisk() {
  const folder = await mkdtemp(join(tmpdir(), "full-disk-"));
  const image = join(folder, "small.dmg");
  const at = join(folder, "disk");
  const hdiutil = (...args: readonly string[]) => execFileSync("/usr/bin/hdiutil", args);
  hdiutil("create", "-quiet", "-size", "80m", "-fs", "HFS+", "-volname", "small", image);
  hdiutil("attach", "-quiet", "-nobrowse", "-mountpoint", at, image);
  const filler = join(at, "filler");
  let filling: NodeJS.Timeout | undefined;
  const fill = () => {
    const { bavail, bsize } = statfsSync(at);
    for (let size = bavail * bsize; size > 0; size -= bsize) {
      try {
        return appendFileSync(filler, Buffer.alloc(size));
      } catch {
        // Not all of it can be used.
      }
    }
  };
  return {
    at,
    fill: () => {
      fill();
      filling = setInterval(fill, 10);
    },
    free: () => {
      clearInterval(filling);
      rmSync(filler, { force: true });
    },
    close: () => {
      hdiutil("detach", "-quiet", "-force", at);
      rmSync(image, { force: true });
    },
  };
}

async function openApp(
  name: string,
  extension?: string,
  {
    userDataDir,
    whenAsked = () => "",
  }: {
    readonly userDataDir?: string;
    /** What happens when the model gets this message, and what it adds to its answer. */
    readonly whenAsked?: (message: string) => string;
  } = {},
) {
  userDataDir ??= await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace(name);
  const answerTo = (message: string) => `Answer to ${message}.${whenAsked(message)}`;
  const server = await startScriptedOpenAiServer(({ toolNames, messages }) =>
    toolNames.includes("bash")
      ? { text: answerTo(messages.at(-1)?.content ?? "") }
      : { text: "Thread title" },
  );
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "scripted-test",
      defaultModel: "scripted",
      enabledModels: ["scripted-test/scripted"],
    }),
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
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
    });
  let harness: DesktopHarness = await launch();
  const sessions = join(agentDir, "sessions");
  const threads = async () =>
    (await readdir(sessions, { recursive: true }).catch(() => [])).map((file) =>
      join(sessions, file),
    );
  return {
    harness: () => harness,
    threads,
    inData: (...names: string[]) => join(userDataDir, ...names),
    hold: () => writeFile(join(workspace, "hold"), ""),
    /** The turn got there. */
    isHeld: () => expect.poll(() => existsSync(join(workspace, "held"))).toBe(true),
    goOn: () => writeFile(join(workspace, "go"), ""),
    /** What the model was told of the person's messages the last time, and how often it was asked. */
    told: () => {
      const asked = server.requests.filter(({ toolNames }) => toolNames.includes("bash"));
      const last = asked.at(-1)?.messages ?? [];
      return last.filter(({ role }) => role === "user").map(({ content }) => content);
    },
    asked: () => server.requests.filter(({ toolNames }) => toolNames.includes("bash")).length,
    /** Lets nobody add to the files of the threads, as a full disk does, or lets them again. */
    allowMessages: async (allowed: boolean) => {
      for (const file of (await threads()).filter((each) => each.endsWith(".jsonl")))
        await chmod(file, allowed ? 0o644 : 0o444);
    },
    /** The box once it is on the disk. */
    boxIsSaved: (text: string) =>
      expect
        .poll(() => readFile(join(userDataDir, "ui-state.json"), "utf8"))
        .toContain(JSON.stringify(text)),
    quit: () => harness.close(),
    restart: async () => {
      await harness.close();
      harness = await launch();
      return harness.firstWindow();
    },
    close: async () => {
      await harness.close();
      await server.close();
    },
  };
}

async function send(page: Page, message: string) {
  await page.getByTestId("composer").fill(message);
  await page.getByTestId("composer").press("Enter");
}

async function ask(page: Page, message: string) {
  await send(page, message);
  await expect(page.getByTestId("transcript")).toContainText(`Answer to ${message}.`);
  await expect.poll(() => statusOfOpenThread(page)).toBe("idle");
}

async function openSecondWindow({ electronApp }: DesktopHarness): Promise<Page> {
  const opened = electronApp.waitForEvent("window");
  await electronApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.fromId(1)!.webContents.sendInputEvent({
      type: "keyDown",
      keyCode: "n",
      modifiers: [process.platform === "darwin" ? "meta" : "control", "shift"],
    }),
  );
  return opened;
}

async function statusOfOpenThread(page: Page) {
  const { workspaces, selectedSessionId } = await getDesktopState(page);
  return workspaces.flatMap(({ sessions }) => sessions).find(({ id }) => id === selectedSessionId)
    ?.status;
}

/** The first window, also after its page crashed. */
function windowOf(harness: DesktopHarness) {
  const one = (name: string) => `document.querySelector('[data-testid="${name}"]')`;
  const read = <T>(script: string) => readInWindow<T>(harness, script);
  return {
    text: (name: string) => read<string>(`${one(name)}?.innerText ?? ""`),
    value: (name: string) => read<string>(`${one(name)}?.value ?? ""`),
    type: async (name: string, text: string) => {
      const script = `(() => {
        const box = ${one(name)};
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
        box.dispatchEvent(new Event("input", { bubbles: true }));
      })()`;
      expect(await actInWindow(harness, script)).toBe("done");
    },
    click: async (name: string) =>
      expect(await actInWindow(harness, `${one(name)}.click()`)).toBe("done"),
    crash: () => crashWindow(harness),
    /** The app is there again, and says so. */
    isBack: () =>
      expect
        .poll(() => read(`${one("crash-notice")} !== null && ${one("composer")} !== null`), {
          timeout: 20_000,
        })
        .toBe(true),
  };
}

for (const later of ["", "Later"]) {
  test(`a message that was not sent is in the box of a window that crashed meanwhile${later && ", before what was typed since"}`, async () => {
    test.setTimeout(90_000);
    const app = await openApp("crash-and-return", holds("before_agent_start"));
    try {
      const page = await app.harness().firstWindow();
      const window = windowOf(app.harness());
      await createNamedThread(page, THREAD);
      await ask(page, "First");
      await app.allowMessages(false);
      await app.hold();
      await send(page, "Second");
      await expect(page.getByTestId("composer")).toHaveValue("");
      await window.crash();
      await window.isBack();
      expect(await window.value("composer")).toBe("");
      if (later) {
        await window.type("composer", later);
        await app.boxIsSaved(later);
      }
      await app.goOn();
      await expect.poll(() => window.text("composer-error-banner")).toContain("not saved yet");
      const both = later ? `Second\n\n${later}` : "Second";
      await expect.poll(() => window.value("composer")).toBe(both);
      expect(app.asked()).toBe(1);

      await app.allowMessages(true);
      await window.click("send");
      await expect.poll(() => window.text("transcript")).toContain("Answer to Second");
      expect(app.told()).toEqual(["First", both]);
      expect(await window.value("composer")).toBe("");
    } finally {
      await app.close();
    }
  });
}

test("a message that was not sent is in the other window of its thread when its own was closed", async () => {
  test.setTimeout(90_000);
  const app = await openApp("close-and-return", holds("before_agent_start"));
  try {
    const page = await app.harness().firstWindow();
    await createNamedThread(page, THREAD);
    await ask(page, "First");
    const other = await openSecondWindow(app.harness());
    await expect(other.getByTestId("composer")).toBeVisible();
    await app.allowMessages(false);
    await app.hold();
    await send(page, "Second");
    await expect(page.getByTestId("composer")).toHaveValue("");
    const closed = page.waitForEvent("close");
    await app
      .harness()
      .electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.fromId(1)!.close());
    await closed;
    await app.goOn();
    await expect(other.getByTestId("composer")).toHaveValue("Second");
    await app.allowMessages(true);
    await other.getByTestId("composer").press("Enter");
    await expect(other.getByTestId("transcript")).toContainText("Answer to Second");
    expect(app.told()).toEqual(["First", "Second"]);
  } finally {
    await app.close();
  }
});

test("a first message that its thread could not save is in the box of that thread, and only there", async () => {
  test.setTimeout(90_000);
  const app = await openApp(
    "first-not-saved",
    `const { chmodSync } = require("node:fs");
    module.exports = (pi) => pi.on("message_end", ({ message }, { sessionManager }) => {
      if (message.role === "user" && JSON.stringify(message.content).includes("Not sent"))
        chmodSync(sessionManager.getSessionFile(), 0o400);
    });`,
  );
  const rows = (page: Page) => page.locator(".timeline-item--user");
  const drafts = async () =>
    (await readdir(app.inData("new-thread-drafts")).catch(() => [])).length;
  try {
    let page = await app.harness().firstWindow();
    await openNewThread(page);
    await page.getByTestId("new-thread-composer").fill("Not sent");
    await page.getByRole("button", { name: "Start thread" }).click();
    await expect(page.getByTestId("composer")).toHaveValue("Not sent");
    // It is not among what was said, since the model knows nothing of it.
    await expect(rows(page)).toHaveCount(0);
    await expect(page.getByTestId("transcript")).toContainText("SEND_FAILED");
    expect(app.asked()).toBe(0);
    await expect.poll(drafts).toBe(0);

    page = await app.restart();
    await expect(page.getByTestId("composer")).toHaveValue("Not sent");
    await openNewThread(page);
    await expect(page.getByTestId("new-thread-composer")).toHaveValue("");
    await page.locator(".session-row__select").click();
    await app.allowMessages(true);
    await ask(page, "Sent later");
    await expect(rows(page)).toHaveText([/Sent later$/]);
    expect(app.told()).toEqual(["Sent later"]);
  } finally {
    await app.close();
  }
});

test("what is typed while a first message is on its way stays beside it when it comes back", async () => {
  test.setTimeout(90_000);
  const app = await openApp("typed-beside-first", holds("before_agent_start"));
  try {
    const page = await app.harness().firstWindow();
    await app.hold();
    await openNewThread(page);
    await page.getByTestId("new-thread-composer").fill("Not sent");
    await page.getByRole("button", { name: "Start thread" }).click();
    await expect(page.locator(".timeline-item--user")).toHaveText([/Not sent$/]);
    await app.isHeld();
    await app.allowMessages(false);
    // The timer that saves what is typed stands still, so only the page has it.
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 1_000);
    await page.getByTestId("composer").pressSequentially("Later");
    expect((await getDesktopState(page)).composerDraft).toBe("");
    await app.goOn();
    await expect(page.getByTestId("composer")).toHaveValue("Not sent\n\nLater");
    expect(app.asked()).toBe(0);
  } finally {
    await app.close();
  }
});

test("a first message that is not sent yet is back after its window crashed, once", async () => {
  test.setTimeout(90_000);
  const app = await openApp("new-thread-crash");
  try {
    const page = await app.harness().firstWindow();
    const window = windowOf(app.harness());
    await createNamedThread(page, THREAD);
    await openNewThread(page);
    await page.getByTestId("new-thread-composer").fill("Not started yet");
    await expect
      .poll(async () =>
        (await readdir(app.inData("new-thread-drafts"), { recursive: true }).catch(() => [])).some(
          (name) => name.endsWith("draft.json"),
        ),
      )
      .toBe(true);
    await window.crash();
    await expect
      .poll(() => window.value("new-thread-composer"), { timeout: 20_000 })
      .toBe("Not started yet");
  } finally {
    await app.close();
  }
});

test("a question that ends while its window is away is over in the page that comes back", async () => {
  test.setTimeout(90_000);
  const app = await openApp("question-and-crash");
  try {
    const page = await app.harness().firstWindow();
    const window = windowOf(app.harness());
    await createNamedThread(page, THREAD);
    const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
      await getDesktopState(page);
    const event = { sessionRef: { workspaceId, sessionId }, timestamp: new Date().toISOString() };
    const ask = (requestId: string, title: string) =>
      emitTestSessionEvent(app.harness(), {
        ...event,
        type: "hostUiRequest",
        request: { kind: "confirm", requestId, title, message: "Go on?", timeoutMs: 60_000 },
      });
    await ask("one", "The first question");
    await expect(page.getByTestId("extension-dialog")).toContainText("The first question");
    // The page stays away until the test lets it come back.
    await app.harness().electronApp.evaluate(({ BrowserWindow }) => {
      const { webContents } = BrowserWindow.fromId(1)!;
      const loadURL = webContents.loadURL.bind(webContents);
      webContents.loadURL = async (url) => {
        webContents.loadURL = loadURL;
        await new Promise<void>((resolve) => Object.assign(globalThis, { comeBack: resolve }));
        await loadURL(url);
      };
    });
    await window.crash();
    await emitTestSessionEvent(app.harness(), {
      ...event,
      type: "hostUiRequest",
      request: { kind: "dismiss", requestId: "one", timedOut: true },
    });
    await ask("two", "The second question");
    await app
      .harness()
      .electronApp.evaluate(() => (globalThis as unknown as { comeBack: () => void }).comeBack());
    await window.isBack();
    await expect.poll(() => window.text("extension-dialog")).toContain("The second question");
    await emitTestSessionEvent(app.harness(), {
      ...event,
      type: "hostUiRequest",
      request: { kind: "dismiss", requestId: "two" },
    });
    await expect.poll(() => window.text("extension-dialog")).toBe("");
  } finally {
    await app.close();
  }
});

test("a removed folder leaves no lock, and its thread has all it said when it is back", async () => {
  test.setTimeout(90_000);
  let file = "";
  const app = await openApp("removed-with-an-end", undefined, {
    whenAsked: (message) => {
      if (message === "Second") chmodSync(file, 0o444);
      return "";
    },
  });
  try {
    const page = await app.harness().firstWindow();
    await createNamedThread(page, THREAD);
    await ask(page, "First");
    file = (await app.threads()).find((each) => each.endsWith(".jsonl"))!;
    const leases = async () =>
      (await app.threads()).filter((each) => each !== file && each.startsWith(file));
    expect(await leases()).toHaveLength(1);
    await send(page, "Second");
    await expect(page.getByTestId("composer-error-banner")).toContainText("not saved yet");
    expect(await readFile(file, "utf8")).not.toContain("Answer to Second");
    await app.allowMessages(true);
    await page.getByTestId("composer").fill("Typed and never sent");
    const { selectedWorkspaceId } = await getDesktopState(page);
    await page.evaluate((id) => globalThis.window.piApp?.removeWorkspace(id), selectedWorkspaceId);
    await expect.poll(async () => (await getDesktopState(page)).workspaces.length).toBe(0);
    await expect.poll(leases).toEqual([]);
    expect(await readFile(file, "utf8")).toContain("Answer to Second");
    // What was typed has no thread to be saved in any more, and that is no error.
    await page.waitForTimeout(1_200);
    expect((await getDesktopState(page)).lastError).toBeUndefined();
  } finally {
    await app.close();
  }
});

for (const isFree of [true, false]) {
  test(`quitting while everything waits to be saved ends in time, ${isFree ? "with all of it once there is room" : "and spoils nothing on a full disk"}`, async () => {
    test.skip(process.platform !== "darwin", "Uses a small disk image");
    test.setTimeout(120_000);
    const disk = await smallDisk();
    const userDataDir = join(disk.at, "app");
    await mkdir(userDataDir);
    const app = await openApp("all-waits", undefined, {
      userDataDir,
      whenAsked: (message) => {
        if (message !== "Second") return "";
        disk.fill();
        return `\n\n[unseen]: https://example.com/${"a".repeat(6_000)}`;
      },
    });
    try {
      let page = await app.harness().firstWindow();
      const said: string[] = [];
      app
        .harness()
        .electronApp.process()
        .stderr?.on("data", (text: Buffer) => said.push(String(text)));
      await createNamedThread(page, THREAD);
      await ask(page, "First");
      await page.getByTestId("composer").fill("Saved before");
      await app.boxIsSaved("Saved before");
      // A thread that is not started, in a window of its own.
      const other = await openSecondWindow(app.harness());
      await openNewThread(other);
      await other.getByTestId("new-thread-composer").fill("Not started, saved before");
      await expect
        .poll(async () => (await readdir(app.inData("new-thread-drafts")).catch(() => [])).length)
        .toBe(1);
      // Its answer is the end of the thread, which waits.
      await send(page, "Second");
      await expect(page.getByTestId("composer-error-banner")).toContainText("no room left");
      await expect(page.getByTestId("composer")).toHaveValue("");
      await other.getByTestId("new-thread-composer").fill("Not started, newer");
      await expect(other.locator(".new-thread")).toContainText("could not be saved on this Mac");
      await page.getByTestId("composer").fill("Typed at last");
      if (isFree) disk.free();
      const started = Date.now();
      await app.quit();
      test.info().annotations.push({ type: "took", description: `${Date.now() - started} ms` });
      // The limit for hanging saves was not needed.
      expect(said.join("")).not.toContain("timed out during quit");
      disk.free();

      page = await app.restart();
      await selectSession(page, THREAD);
      const rows = page
        .getByTestId("transcript")
        .locator(".timeline-item--user, .timeline-item--assistant");
      if (isFree) {
        await expect(rows).toHaveText([
          /^First/,
          /^Answer to First/,
          /^Second/,
          /^Answer to Second/,
        ]);
        await expect(page.getByTestId("composer")).toHaveValue("Typed at last");
      } else {
        await expect(rows).toHaveText([/^First/, /^Answer to First/, /^Second/]);
      }
      await openNewThread(page);
      await expect(page.getByTestId("new-thread-composer")).toHaveValue(
        isFree ? "Not started, newer" : "Not started, saved before",
      );
      await selectSession(page, THREAD);
      await ask(page, "Third");
    } finally {
      disk.free();
      await app.close();
      disk.close();
    }
  });
}
