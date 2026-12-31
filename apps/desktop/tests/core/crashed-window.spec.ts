import { readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { desktopCommands, desktopIpc } from "../../contracts/ipc";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  actInWindow,
  crashWindow,
  createNamedThread,
  emitTestSessionEvent,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  pasteTinyPng,
  readInWindow,
  seedAgentDir,
  selectSidePanel,
  type DesktopHarness,
} from "../helpers/electron-app";
import {
  emitAttentionRequest,
  emitCompletedEvent,
  emitRunningEvent,
  readOptionalLog,
} from "../helpers/notification-events";
import { startScriptedOpenAiServer, type ScriptedReply } from "../helpers/scripted-openai-server";
import { createThread } from "../helpers/session-event-test-helpers";

const ASK = "Count this.";
const COMMAND = "echo counted >> count.txt";
const DRAFT = "Half a thought";
const READY = `document.querySelector('[data-testid="extension-dialog"][data-ready="true"]') !== null`;

async function openApp(name: string) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace(name);
  const server = await startScriptedOpenAiServer((request): ScriptedReply => {
    if (!request.toolNames.includes("bash")) return { text: "Thread title" };
    return request.messages.at(-1)?.role === "tool"
      ? { text: "All counted." }
      : { tool: "bash", args: { command: COMMAND } };
  });
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: ["scripted-test/scripted"],
  });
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
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    notificationLogPath: join(userDataDir, "notifications.jsonl"),
    envOverrides: { HOME: userDataDir, MAHORAGA_LEVEL: "look" },
  });
  return {
    harness,
    workspace,
    notifications: () => readOptionalLog(join(userDataDir, "notifications.jsonl")),
    /** What the model was asked by the thread itself, so without its title. */
    asked: () => server.requests.filter(({ toolNames }) => toolNames.includes("bash")).length,
    count: async () => {
      const file = join(workspace, "count.txt");
      return existsSync(file) ? (await readFile(file, "utf8")).trim().split("\n").length : 0;
    },
    log: async () => {
      const folder = join(userDataDir, "logs");
      const [file] = await readdir(folder);
      return (await readFile(join(folder, file!), "utf8")).split("\n");
    },
    close: async () => {
      await harness.close();
      await server.close();
    },
  };
}

/** The first window, also after its page crashed. */
function windowOf(harness: DesktopHarness) {
  /** By its class, or else by its test id. */
  const one = (name: string) =>
    `document.querySelector('${name.startsWith(".") ? name : `[data-testid="${name}"]`}')`;
  /** Asks for nothing but to read. */
  const read = <T>(script: string) => readInWindow<T>(harness, script);
  const act = async (script: string) => expect(await actInWindow(harness, script)).toBe("done");
  return {
    read,
    act,
    text: (name: string) => read<string>(`${one(name)}?.innerText ?? ""`),
    value: (name: string) => read<string>(`${one(name)}?.value ?? ""`),
    /** Waits for the page and for the button, then clicks it once. */
    click: async (name: string) => {
      await expect.poll(() => read(`${one(name)} !== null`), { timeout: 20_000 }).toBe(true);
      await act(`${one(name)}.click()`);
    },
    /** Says yes once the question takes an answer, which is a moment after it can be read. */
    confirm: async () => {
      await expect.poll(() => read(READY), { timeout: 20_000 }).toBe(true);
      await act(`${one("extension-dialog-confirm")}.click()`);
    },
    crash: () => crashWindow(harness),
  };
}

test("a crashed window comes back by itself with everything, and nothing happens twice", async () => {
  test.setTimeout(120_000);
  const { harness, workspace, asked, count, log, close } = await openApp("crashed-window");
  try {
    const page = await harness.firstWindow();
    const window = windowOf(harness);
    await createNamedThread(page, "Counting");
    const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
      await getDesktopState(page);
    await selectSidePanel(page, "Terminal");
    const terminal = page.getByTestId("integrated-terminal").locator(".xterm");
    await terminal.locator("textarea").focus();
    await page.keyboard.type("echo kept-$((40+2))\n");
    await expect(terminal).toContainText("kept-42");
    // It prints while the page is away. While a question is open, that has the keys.
    const wait = (file: string) => `until [ -f ${file} ]; do sleep 0.1; done`;
    await page.keyboard.type(
      `${wait("gone")}; echo away-$((40+2)); ${wait("go")}; echo later-$((40+2)); touch went\n`,
    );
    await page.getByTestId("composer").fill(ASK);
    await page.getByTestId("composer").press("Enter");
    await expect(page.getByTestId("extension-dialog")).toContainText(COMMAND);
    const question = await page.getByTestId("extension-dialog").innerText();
    await page.getByTestId("composer").fill(DRAFT);
    await pasteTinyPng(page);
    await expect
      .poll(async () => {
        const { composerDraft, composerAttachments } = await getDesktopState(page);
        return [composerDraft, composerAttachments.length];
      })
      .toEqual([DRAFT, 1]);

    await test.step("the thread, its open question, the draft, its picture and the terminal are back", async () => {
      await window.crash();
      await writeFile(join(workspace, "gone"), "");
      await expect.poll(() => window.text("extension-dialog"), { timeout: 20_000 }).toBe(question);
      await expect.poll(() => window.text("transcript")).toContain(ASK);
      await expect.poll(() => window.value("composer")).toBe(DRAFT);
      expect(await window.read(`document.querySelectorAll(".composer-attachment").length`)).toBe(1);
      await expect.poll(() => window.text("integrated-terminal")).toMatch(/kept-42[^]*away-42/);
      expect([await count(), asked()]).toEqual([0, 1]);
    });

    await test.step("it says what may be missing until it is dismissed", async () => {
      expect(await window.text("crash-notice")).toContain("may be missing");
      await window.click("crash-notice-dismiss");
      await expect.poll(() => window.text("crash-notice")).toBe("");
    });

    await test.step("a yes runs the command once, and the answer arrives", async () => {
      await window.confirm();
      await expect.poll(() => window.text("transcript")).toContain("All counted.");
      expect([await count(), asked()]).toEqual([1, 2]);
    });

    await test.step("a second crash, while the page loads, ends in one sentence with one button", async () => {
      await harness.electronApp.evaluate(({ BrowserWindow }) => {
        const { webContents } = BrowserWindow.fromId(1)!;
        const updates: { channel: string; value: unknown }[] = [];
        Object.assign(globalThis, { updates });
        const send = webContents.send.bind(webContents);
        webContents.send = (channel, ...values: unknown[]) => {
          updates.push({ channel, value: values[0] });
          send(channel, ...values);
        };
        webContents.on("did-start-navigation", ({ url }) => {
          if (url.endsWith("?crashed=again")) updates.length = 0;
        });
        webContents.once("dom-ready", () => webContents.forcefullyCrashRenderer());
        webContents.reload();
      });
      const updates = () =>
        harness.electronApp.evaluate(
          () =>
            (globalThis as unknown as { updates: { channel: string; value: unknown }[] }).updates,
        );
      await expect
        .poll(() => window.text("shell-status-card"), { timeout: 20_000 })
        .toContain("keeps crashing");
      // Only the card's: on Linux the window draws buttons of its own.
      expect(
        await window.read(
          `[...document.querySelectorAll('[data-testid="shell-status-card"] button')].map((b) => b.innerText)`,
        ),
      ).toEqual(["Open it again"]);
      // This page has no thread, so it is sent none, also when the agent and the terminal go on.
      await writeFile(join(workspace, "go"), "");
      await expect.poll(() => existsSync(join(workspace, "went"))).toBe(true);
      await emitTestSessionEvent(harness, {
        type: "assistantDelta",
        sessionRef: { workspaceId, sessionId },
        timestamp: new Date().toISOString(),
        text: "And one more.",
      });
      expect(await updates()).toEqual([]);
      await window.click("hydrate-retry");
      await expect
        .poll(() => window.text("transcript"), { timeout: 20_000 })
        .toMatch(/All counted\.[^]*And one more\./);
      const threads = (await updates()).filter(
        ({ channel }) => channel === desktopIpc.selectedTranscriptChanged,
      );
      expect(threads.map(({ value }) => value)).toEqual([
        expect.objectContaining({ sessionId, transcript: expect.any(Array) }),
      ]);
      await expect.poll(() => window.text("integrated-terminal")).toMatch(/away-42[^]*later-42/);
      expect(await window.text("crash-notice")).toBe("");
      expect([await count(), asked()]).toEqual([1, 2]);
    });

    const lines = await log();
    expect(lines.filter((line) => line.includes(" window.gone "))).toEqual([
      expect.stringMatching(/ window\.gone reason=\S+ exitCode=\d+$/),
      expect.stringMatching(/ window\.gone reason=\S+ exitCode=\d+$/),
    ]);
    expect(lines.filter((line) => line.includes(" app.error "))).toEqual([]);
  } finally {
    await close();
  }
});

test("the side panel of a page that crashed no longer has the keys, so Close is not sent to it", async () => {
  test.setTimeout(60_000);
  const { harness, close } = await openApp("crashed-side-panel");
  try {
    const page = await harness.firstWindow();
    const window = windowOf(harness);
    await createNamedThread(page, "Counting");
    await selectSidePanel(page, "Terminal");
    await page.getByTestId("workbench").getByRole("tab", { name: "Terminal", exact: true }).focus();
    await window.crash();
    await expect
      .poll(() => window.text("crash-notice"), { timeout: 20_000 })
      .toContain("may be missing");
    const modifier = process.platform === "darwin" ? "meta" : "control";
    await window.act(`document.querySelector('[data-testid="composer"]').focus()`);
    await harness.electronApp.evaluate(
      ({ BrowserWindow }, [channel, held]) => {
        const { webContents } = BrowserWindow.fromId(1)!;
        const commands: unknown[] = [];
        const send = webContents.send.bind(webContents);
        webContents.send = (to, ...values: unknown[]) => {
          if (to === channel) commands.push(...values);
          send(to, ...values);
        };
        Object.assign(globalThis, { commands });
        for (const keyCode of ["w", "b"])
          webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers: [held] });
      },
      [desktopIpc.appCommand, modifier] as const,
    );
    await expect
      .poll(() =>
        harness.electronApp.evaluate(
          () => (globalThis as unknown as { commands: unknown[] }).commands,
        ),
      )
      .toEqual([desktopCommands.toggleSidebar]);
  } finally {
    await close();
  }
});

test("a crash neither closes a question nor loses an answer, and does not hold up quitting", async () => {
  test.setTimeout(120_000);
  const { harness, asked, count, log, close } = await openApp("crashed-question");
  let closed = false;
  try {
    const page = await harness.firstWindow();
    const window = windowOf(harness);
    await createNamedThread(page, "Counting");
    await page.getByTestId("composer").fill(ASK);
    await page.getByTestId("composer").press("Enter");
    await expect(page.getByTestId("extension-dialog")).toContainText(COMMAND);

    await test.step("closing another window meanwhile does not answer for the crashed one", async () => {
      const opened = harness.electronApp.waitForEvent("window");
      await harness.electronApp.evaluate(({ BrowserWindow }) => {
        const first = BrowserWindow.fromId(1)!;
        first.webContents.sendInputEvent({
          type: "keyDown",
          keyCode: "n",
          modifiers: [process.platform === "darwin" ? "meta" : "control", "shift"],
        });
        // Background tests hide their windows, and nobody sees a question in a hidden one.
        first.isVisible = () => true;
        // The page stays away until the test lets it come back.
        const { webContents } = first;
        const loadURL = webContents.loadURL.bind(webContents);
        webContents.loadURL = async (url) => {
          webContents.loadURL = loadURL;
          await new Promise<void>((resolve) => Object.assign(globalThis, { comeBack: resolve }));
          await loadURL(url);
        };
      });
      const other = await opened;
      await expect(other.getByTestId("extension-dialog")).toContainText(COMMAND);
      await window.crash();
      const gone = other.waitForEvent("close");
      await harness.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.fromId(2)!.close());
      await gone;
      await harness.electronApp.evaluate(() =>
        (globalThis as unknown as { comeBack: () => void }).comeBack(),
      );
      await expect
        .poll(() => window.text("extension-dialog"), { timeout: 20_000 })
        .toContain(COMMAND);
      expect([await count(), asked()]).toEqual([0, 1]);
    });

    await test.step("an answer given just before a crash is taken, once", async () => {
      await window.confirm();
      await window.crash();
      await expect.poll(count).toBe(1);
      await window.click("hydrate-retry");
      await expect
        .poll(() => window.text("transcript"), { timeout: 20_000 })
        .toContain("All counted.");
      expect(await window.text("extension-dialog")).toBe("");
      expect([await count(), asked()]).toEqual([1, 2]);
    });

    await test.step("a page that goes while the app quits is not opened again", async () => {
      const mark = join(await makeUserDataDir(), "opened-again");
      await harness.electronApp.evaluate(({ app, BrowserWindow }, file) => {
        const { webContents } = BrowserWindow.fromId(1)!;
        const { writeFileSync } = process.getBuiltinModule("node:fs");
        webContents.on("did-start-navigation", () => writeFileSync(file, ""));
        app.once("before-quit", () => webContents.forcefullyCrashRenderer());
      }, mark);
      await close();
      closed = true;
      expect(existsSync(mark)).toBe(false);
      const lines = await log();
      expect(lines.filter((line) => line.includes(" window.gone "))).toHaveLength(3);
      expect(lines.some((line) => line.endsWith(" app.quit"))).toBe(true);
    });
  } finally {
    if (!closed) await close();
  }
});

test("a question stays open while a window can still show it, and no longer", async () => {
  test.setTimeout(120_000);
  const { harness, asked, count, close } = await openApp("last-window");
  try {
    const page = await harness.firstWindow();
    const window = windowOf(harness);
    const ask = async (from: Page) => {
      await from.getByTestId("composer").fill(ASK);
      await from.getByTestId("composer").press("Enter");
      await expect(from.getByTestId("extension-dialog")).toContainText(COMMAND);
    };
    await createNamedThread(page, "Counting");
    await ask(page);
    await harness.electronApp.evaluate(({ BrowserWindow }) => {
      // Background tests hide their windows, and nobody sees a question in a hidden one.
      BrowserWindow.fromId(1)!.isVisible = () => true;
    });
    /** Opens the thread in another window, does something, and closes that window. */
    const withOther = async (then: (other: Page) => Promise<unknown>) => {
      const opened = harness.electronApp.waitForEvent("window");
      await harness.electronApp.evaluate(
        ({ BrowserWindow }, modifier) => {
          BrowserWindow.fromId(1)!.webContents.sendInputEvent({
            type: "keyDown",
            keyCode: "n",
            modifiers: [modifier, "shift"],
          });
        },
        process.platform === "darwin" ? ("meta" as const) : ("control" as const),
      );
      const other = await opened;
      await expect(other.getByTestId("transcript")).toContainText(ASK);
      await then(other);
      const gone = other.waitForEvent("close");
      await harness.electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find(({ id }) => id !== 1)!
          .close(),
      );
      await gone;
    };
    const reload = () =>
      harness.electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.fromId(1)!.webContents.reload(),
      );
    const questionIsOpen = async () => {
      await expect
        .poll(() => window.text("extension-dialog"), { timeout: 20_000 })
        .toContain(COMMAND);
      expect([await count(), asked()]).toEqual([0, 1]);
    };
    const saysItKeepsCrashing = () =>
      expect
        .poll(() => window.text("shell-status-card"), { timeout: 20_000 })
        .toContain("keeps crashing");
    /** The agent goes on without the command. */
    const questionIsClosed = async (requests: number) => {
      await expect.poll(asked).toBe(requests);
      expect(await count()).toBe(0);
    };
    const threadIsBack = async () => {
      await expect
        .poll(() => window.text("transcript"), { timeout: 20_000 })
        .toContain("All counted.");
      expect(await window.text("extension-dialog")).toBe("");
    };

    await test.step("an ordinary reload keeps it", async () => {
      await withOther(reload);
      await questionIsOpen();
    });

    await test.step("so does a crash while the page comes back", async () => {
      await harness.electronApp.evaluate(({ BrowserWindow }) => {
        const { webContents } = BrowserWindow.fromId(1)!;
        webContents.once("did-start-navigation", () =>
          webContents.once("dom-ready", () => webContents.forcefullyCrashRenderer()),
        );
      });
      await window.crash();
      await saysItKeepsCrashing();
      await window.click("hydrate-retry");
      await questionIsOpen();
    });

    await test.step("so does the page with the button", async () => {
      await withOther(async () => {
        await window.crash();
        await saysItKeepsCrashing();
      });
      expect([await count(), asked()]).toEqual([0, 1]);
      await window.click("hydrate-retry");
      await questionIsOpen();
    });

    await test.step("if that page crashes too, closing the other window closes the question", async () => {
      await withOther(async () => {
        await window.crash();
        await saysItKeepsCrashing();
        await window.crash();
        expect(asked()).toBe(1);
      });
      await questionIsClosed(2);
    });

    /** Nothing can be loaded until this is called again. */
    const blockLoads = (blocked: boolean) =>
      harness.electronApp.evaluate(({ BrowserWindow }, cancel) => {
        BrowserWindow.fromId(1)!.webContents.session.webRequest.onBeforeRequest((_, answer) =>
          answer({ cancel }),
        );
      }, blocked);
    /** Its page with the button does not load either. */
    const crashWithoutReturn = async () => {
      await blockLoads(true);
      const failed = harness.electronApp.evaluate(
        ({ BrowserWindow }) =>
          new Promise<void>((resolve) =>
            BrowserWindow.fromId(1)!.webContents.once("did-fail-load", () => resolve()),
          ),
      );
      await window.crash();
      await failed;
      await blockLoads(false);
    };
    const openAgain = async () => {
      await reload();
      await saysItKeepsCrashing();
      await window.click("hydrate-retry");
      await threadIsBack();
    };

    await test.step("it is the same if the page cannot be loaded", async () => {
      await reload();
      await threadIsBack();
      await withOther(async (other) => {
        await ask(other);
        await crashWithoutReturn();
        await expect(other.getByTestId("extension-dialog")).toContainText(COMMAND);
        expect(asked()).toBe(3);
      });
      await questionIsClosed(4);
    });

    await test.step("without another window the question is closed at once", async () => {
      await openAgain();
      await withOther(ask);
      await expect.poll(() => window.text("extension-dialog")).toContain(COMMAND);
      expect(asked()).toBe(5);
      await crashWithoutReturn();
      await questionIsClosed(6);
      await openAgain();
    });
  } finally {
    await close();
  }
});

test("a click in a window is made once, also if its answer is late or never comes", async () => {
  const { harness, close } = await openApp("one-click");
  try {
    await harness.firstWindow();
    const window = windowOf(harness);
    // Every page gets the button, also the one that comes back after the crash. The page's answer to
    // a click is held here until the test lets it go.
    await harness.electronApp.evaluate(async ({ BrowserWindow }) => {
      const { webContents } = BrowserWindow.fromId(1)!;
      const state = { clicks: 0, answer: () => {} };
      Object.assign(globalThis, { state });
      const execute = webContents.executeJavaScript.bind(webContents);
      webContents.executeJavaScript = async (code, isGesture) => {
        const answer: unknown = await execute(code, isGesture);
        if (code.includes(".click()")) {
          await new Promise<void>((resolve) => (state.answer = resolve));
        }
        return answer;
      };
      const addButton = () =>
        execute(`(() => {
          const button = document.createElement("button");
          button.dataset.testid = "slow";
          button.onclick = () => console.log("slow button clicked");
          document.body.append(button);
        })()`);
      webContents.on("console-message", ({ message }) => {
        if (message === "slow button clicked") state.clicks += 1;
      });
      webContents.on("did-finish-load", () => {
        addButton().catch(console.error);
      });
      await addButton();
    });
    const clicks = () =>
      harness.electronApp.evaluate(
        () => (globalThis as unknown as { state: { clicks: number } }).state.clicks,
      );

    await test.step("a late answer", async () => {
      let isDone = false;
      const click = window.click("slow").then(() => (isDone = true));
      await expect.poll(clicks).toBe(1);
      // Reading goes on meanwhile, and does not click again.
      await expect.poll(() => window.read("document.readyState")).toBe("complete");
      expect([isDone, await clicks()]).toEqual([false, 1]);
      await harness.electronApp.evaluate(() =>
        (globalThis as unknown as { state: { answer: () => void } }).state.answer(),
      );
      await click;
      expect(await clicks()).toBe(1);
    });

    await test.step("an answer that never comes", async () => {
      const click = expect(window.click("slow")).rejects.toThrow("uncertain");
      await expect.poll(clicks).toBe(2);
      await window.crash();
      await click;
      await expect
        .poll(() => window.text("crash-notice"), { timeout: 20_000 })
        .toContain("may be missing");
      await expect
        .poll(() => window.read(`document.querySelector('[data-testid="slow"]') !== null`))
        .toBe(true);
      expect(await clicks()).toBe(2);
    });
  } finally {
    await close();
  }
});

test("a window that is back goes on although one of its pictures does not arrive", async () => {
  const { harness, close } = await openApp("slow-picture");
  const held = createServer(() => {});
  await new Promise<void>((resolve) => held.listen(0, "127.0.0.1", resolve));
  try {
    const page = await harness.firstWindow();
    await createNamedThread(page, "Pictures");
    const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
      await getDesktopState(page);
    await harness.electronApp.evaluate(
      ({ BrowserWindow }, address) => {
        const { webContents } = BrowserWindow.fromId(1)!;
        webContents.once("did-navigate", () => {
          webContents.mainFrame
            .executeJavaScript(`void (window.held = new Image()).setAttribute("src", "${address}")`)
            .catch(console.error);
        });
      },
      `http://127.0.0.1:${(held.address() as AddressInfo).port}/picture.png`,
    );
    await crashWindow(harness);
    /** What the page shows, and whether it still waits for the picture. */
    const now = () =>
      harness.electronApp.evaluate(async ({ BrowserWindow }) => {
        const { webContents } = BrowserWindow.fromId(1)!;
        const text: unknown = await webContents.mainFrame
          .executeJavaScript(`document.querySelector('[data-testid="transcript"]')?.innerText`)
          .catch(() => "");
        return { text: String(text ?? ""), isLoading: webContents.isLoadingMainFrame() };
      });
    await expect
      .poll(
        () =>
          harness.electronApp.evaluate(({ BrowserWindow }) =>
            BrowserWindow.fromId(1)!
              .webContents.mainFrame.executeJavaScript(
                `document.querySelector('[data-testid="crash-notice"]') !== null`,
              )
              .catch(() => false),
          ),
        { timeout: 20_000 },
      )
      .toBe(true);
    await emitTestSessionEvent(harness, {
      type: "assistantDelta",
      sessionRef: { workspaceId, sessionId },
      timestamp: new Date().toISOString(),
      text: "Still going on.",
    });
    await expect.poll(async () => (await now()).text).toContain("Still going on.");
    expect((await now()).isLoading).toBe(true);
  } finally {
    held.closeAllConnections();
    held.close();
    await close();
  }
});

test("what the page before saves at the last moment does not keep the next one from saving", async () => {
  const { harness, close } = await openApp("late-layout");
  try {
    const page = await harness.firstWindow();
    await createNamedThread(page, "Layout");
    const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
      await getDesktopState(page);
    await selectSidePanel(page, "Files");
    const saved = () =>
      page.evaluate(
        async (target) => {
          const { piApp } = window as unknown as {
            piApp: {
              getTaskWorkbenchTemplate(
                of: object,
              ): Promise<{ selection: { toolId?: string } } | null>;
            };
          };
          return (await piApp.getTaskWorkbenchTemplate(target))?.selection.toolId;
        },
        { workspaceId, sessionId },
      );
    await expect.poll(saved).toBe("files");
    // The next page is on its way and held back, so the page before is still there and saves.
    await harness.electronApp.evaluate(
      async ({ BrowserWindow }, target) => {
        const { webContents } = BrowserWindow.fromId(1)!;
        const { webRequest } = webContents.session;
        const letGo = await new Promise<() => void>((resolve) => {
          webRequest.onBeforeRequest(({ resourceType }, answer) => {
            if (resourceType === "mainFrame") resolve(() => answer({}));
            else answer({});
          });
          webContents.reload();
        });
        await webContents.mainFrame.executeJavaScript(`(async () => {
          const target = ${JSON.stringify(target)};
          const template = await window.piApp.getTaskWorkbenchTemplate(target);
          await window.piApp.saveTaskWorkbenchTemplate({ target, template, sequence: 1000 });
        })()`);
        webRequest.onBeforeRequest(null);
        letGo();
      },
      { workspaceId, sessionId },
    );
    // The panel comes back with the saved layout. Before that, a click would close it again.
    await expect(
      page.getByTestId("workbench").getByRole("tab", { name: "Files", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await selectSidePanel(page, "Terminal");
    await expect.poll(saved).toBe("terminal");
  } finally {
    await close();
  }
});

test("a person in front of the page with the button is told what the agent does", async () => {
  const { harness, notifications, close } = await openApp("unseen-answer");
  try {
    const page = await harness.firstWindow();
    const window = windowOf(harness);
    const session = await createThread(page, "Unseen");
    await harness.electronApp.evaluate(({ BrowserWindow }) => {
      // Background tests hide their windows. This one counts as the one in front.
      Object.assign(BrowserWindow.fromId(1)!, { isVisible: () => true, isFocused: () => true });
    });
    await emitCompletedEvent(harness, session, "Seen");
    await window.crash();
    await expect
      .poll(() => window.text("crash-notice"), { timeout: 20_000 })
      .toContain("may be missing");
    expect(await notifications()).toBe("");
    await window.crash();
    await expect
      .poll(() => window.text("shell-status-card"), { timeout: 20_000 })
      .toContain("keeps crashing");
    await emitCompletedEvent(harness, session, "Unseen");
    await expect.poll(notifications).toContain("Agent finished responding");
  } finally {
    await close();
  }
});

test("what the agent does between two pages is told, and the next page goes on with it", async () => {
  test.setTimeout(120_000);
  const { harness, notifications, close } = await openApp("between-pages");
  try {
    const page = await harness.firstWindow();
    const window = windowOf(harness);
    const session = await createThread(page, "Between");
    const bodies = async () =>
      (await notifications())
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { body: string }).body);
    await harness.electronApp.evaluate(({ BrowserWindow }) => {
      // Background tests hide their windows. This one counts as the one in front.
      Object.assign(BrowserWindow.fromId(1)!, { isVisible: () => true, isFocused: () => true });
    });
    const isUnread = () =>
      window.read<boolean>(
        `window.piApp.getState().then(({ workspaces }) => workspaces
          .flatMap(({ sessions }) => sessions)
          .find(({ id }) => id === ${JSON.stringify(session.sessionRef.sessionId)}).hasUnseenUpdate)`,
      );
    for (const how of ["reload", "crash"] as const) {
      await test.step(`after a ${how}`, async () => {
        const told = (await bodies()).length;
        const question = `Go on after the ${how}?`;
        // The next page takes its place, and is not ready while its scripts are held back.
        await harness.electronApp.evaluate(async ({ BrowserWindow }, leave) => {
          const { webContents } = BrowserWindow.fromId(1)!;
          const { webRequest } = webContents.session;
          const held: (() => void)[] = [];
          webRequest.onBeforeRequest(({ resourceType }, answer) => {
            if (resourceType === "script") held.push(() => answer({}));
            else answer({});
          });
          const letGo = () => {
            webRequest.onBeforeRequest(null);
            for (const go of held) go();
          };
          Object.assign(globalThis, { letGo });
          await new Promise<void>((resolve) => {
            webContents.once("did-navigate", (_event, address) => {
              // Real Electron can tell only now that the page before was ready, or that it broke
              // off, also if it had the same address.
              const code = [-355, "ERR_INCOMPLETE_CHUNKED_ENCODING"] as const;
              webContents.emit("dom-ready", {});
              webContents.emit("did-fail-load", {}, ...code, address, true, 0, 0);
              resolve();
            });
            if (leave === "reload") webContents.reload();
            else webContents.forcefullyCrashRenderer();
          });
        }, how);
        await emitAttentionRequest(harness, session, `Asks after ${how}`, question);
        await emitCompletedEvent(harness, session, `Done after ${how}`);
        await expect
          .poll(async () => (await bodies()).slice(told).sort())
          .toEqual(["Agent finished responding", question]);
        await harness.electronApp.evaluate(() =>
          (globalThis as unknown as { letGo: () => void }).letGo(),
        );

        await expect
          .poll(() => window.text("extension-dialog"), { timeout: 20_000 })
          .toContain(question);
        // A person sees the answer now, so it does not stay unread.
        await expect.poll(isUnread).toBe(false);
        await emitTestSessionEvent(harness, {
          type: "assistantDelta",
          sessionRef: session.sessionRef,
          timestamp: new Date().toISOString(),
          text: `Still here after the ${how}.`,
        });
        await expect
          .poll(() => window.text("transcript"))
          .toContain(`Still here after the ${how}.`);
        expect(await window.text("extension-dialog")).toContain(question);
        // Pi knows nothing of this question, so the page is told that it takes no answer.
        await window.confirm();
        await expect.poll(() => window.text("extension-dialog")).toContain("has ended");
        await window.click("extension-dialog-cancel");
        await expect.poll(() => window.text("extension-dialog")).toBe("");
      });
    }
  } finally {
    await close();
  }
});

test("the page with the button has no Stop, so the thread gets one in a bar of its own", async () => {
  test.setTimeout(120_000);
  const { harness, close } = await openApp("no-stop-there");
  try {
    const page = await harness.firstWindow();
    const window = windowOf(harness);
    const session = await createThread(page, "Acting");
    /** The windows in which a person can stop the thread. */
    const withStop = () =>
      harness.electronApp.evaluate(async ({ BrowserWindow }) => {
        const found: number[] = [];
        for (const { id, webContents } of BrowserWindow.getAllWindows()) {
          const hasStop: unknown = await webContents
            .executeJavaScript(`document.querySelector(".screen-bar__stop") !== null`)
            .catch(() => false);
          if (hasStop === true) found.push(id);
        }
        return found;
      });
    for (const text of ["may be missing", "keeps crashing"]) {
      await window.crash();
      const card = text === "keeps crashing" ? "shell-status-card" : "crash-notice";
      await expect.poll(() => window.text(card), { timeout: 20_000 }).toContain(text);
    }
    await emitRunningEvent(harness, session, "Acting");
    await emitTestSessionEvent(harness, {
      type: "toolStarted",
      sessionRef: session.sessionRef,
      timestamp: new Date().toISOString(),
      toolName: `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_act`,
      callId: "act",
      input: { lines: ["open Calculator"] },
    });
    await expect.poll(async () => (await withStop()).length).toBe(1);
    const [bar] = await withStop();
    expect(bar).not.toBe(1);
    // The name on the bar leads to the thread. Its window still has no Stop, so the bar stays.
    await actInWindow(harness, `document.querySelector(".screen-bar__open").click()`, bar);
    await expect
      .poll(async () => (await withStop()).filter((id) => id !== 1).length, { timeout: 20_000 })
      .toBe(1);
    expect(await window.text("shell-status-card")).toContain("keeps crashing");
  } finally {
    await close();
  }
});

test("a window that closes while its page comes back leaves the app as it is", async () => {
  const { harness, log, close } = await openApp("closed-meanwhile");
  try {
    const page = await harness.firstWindow();
    await createNamedThread(page, "Closing");
    for (const moment of ["after the crash", "while it loads"]) {
      const opened = harness.electronApp.waitForEvent("window");
      await harness.electronApp.evaluate(
        ({ BrowserWindow }, modifier) => {
          BrowserWindow.fromId(1)!.webContents.sendInputEvent({
            type: "keyDown",
            keyCode: "n",
            modifiers: [modifier, "shift"],
          });
        },
        process.platform === "darwin" ? ("meta" as const) : ("control" as const),
      );
      await expect((await opened).getByTestId("composer")).toBeVisible();
      const lateLoads = await harness.electronApp.evaluate(async ({ BrowserWindow }, when) => {
        const other = BrowserWindow.getAllWindows().find(({ id }) => id !== 1)!;
        const { webContents } = other;
        let late = 0;
        webContents.on("did-start-navigation", () => {
          if (other.isDestroyed()) late += 1;
        });
        await new Promise<void>((resolve) => {
          webContents.once("destroyed", () => setTimeout(resolve, 50));
          if (when === "after the crash") {
            webContents.once("render-process-gone", () => other.destroy());
          } else {
            webContents.once("did-start-navigation", () => setImmediate(() => other.destroy()));
          }
          webContents.forcefullyCrashRenderer();
        });
        return late;
      }, moment);
      expect(lateLoads).toBe(0);
      expect(
        await harness.electronApp.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().map(({ id }) => id),
        ),
      ).toEqual([1]);
    }
    await expect(page.getByTestId("composer")).toBeVisible();
    expect((await log()).filter((line) => line.includes(" app.error "))).toEqual([]);
  } finally {
    await close();
  }
});
