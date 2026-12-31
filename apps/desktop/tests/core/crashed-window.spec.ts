import { readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { desktopCommands, desktopIpc } from "../../contracts/ipc";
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
import { startScriptedOpenAiServer, type ScriptedReply } from "../helpers/scripted-openai-server";

const ASK = "Count this.";
const COMMAND = "echo counted >> count.txt";
const DRAFT = "Half a thought";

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
    envOverrides: { HOME: userDataDir, MAHORAGA_LEVEL: "look" },
  });
  return {
    harness,
    workspace,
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
    crash: () => crashWindow(harness),
  };
}

test("a crashed window comes back by itself with everything, and nothing happens twice", async () => {
  test.setTimeout(120_000);
  const { harness, asked, count, log, close } = await openApp("crashed-window");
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
    // The terminal prints while the page is away, and the side panel has the keys when it goes.
    await terminal.locator("textarea").focus();
    await page.keyboard.type("sleep 0.2; echo away-$((40+2))\n");
    await page.getByTestId("workbench").getByRole("tab", { name: "Terminal", exact: true }).focus();

    await test.step("the thread, its open question, the draft, its picture and the terminal are back", async () => {
      await window.crash();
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
      await window.click("extension-dialog-confirm");
      await expect.poll(() => window.text("transcript")).toContain("All counted.");
      expect([await count(), asked()]).toEqual([1, 2]);
    });

    await test.step("the side panel no longer has the keys, so Close is not sent to it", async () => {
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
    });

    await test.step("a second crash, while the page loads, ends in one sentence with one button", async () => {
      await harness.electronApp.evaluate(({ BrowserWindow }, channel) => {
        const { webContents } = BrowserWindow.fromId(1)!;
        const updates: unknown[] = [];
        Object.assign(globalThis, { updates });
        const send = webContents.send.bind(webContents);
        webContents.send = (to, ...values: unknown[]) => {
          if (to === channel) updates.push(values[0]);
          send(to, ...values);
        };
        webContents.on("did-start-navigation", ({ url }) => {
          if (url.endsWith("?crashed=again")) updates.length = 0;
        });
        webContents.once("dom-ready", () => webContents.forcefullyCrashRenderer());
        webContents.reload();
      }, desktopIpc.selectedTranscriptChanged);
      const updates = () =>
        harness.electronApp.evaluate(
          () => (globalThis as unknown as { updates: { transcript?: unknown[] }[] }).updates,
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
      // This page has no thread, so it is sent none, also when the agent goes on.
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
      expect(await updates()).toEqual([
        expect.objectContaining({ sessionId, transcript: expect.any(Array) }),
      ]);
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
      await window.click("extension-dialog-confirm");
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
    // Every page gets the button, also the one that comes back after the crash.
    await harness.electronApp.evaluate(async ({ BrowserWindow }) => {
      const { webContents } = BrowserWindow.fromId(1)!;
      const state = { clicks: 0, crashes: false };
      Object.assign(globalThis, { state });
      const addButton = () =>
        webContents.executeJavaScript(`(() => {
          const button = document.createElement("button");
          button.dataset.testid = "slow";
          button.onclick = () => {
            console.log("slow button clicked");
            for (const end = performance.now() + 3_000; performance.now() < end; );
          };
          document.body.append(button);
        })()`);
      webContents.on("console-message", ({ message }) => {
        if (message !== "slow button clicked") return;
        state.clicks += 1;
        if (state.crashes) webContents.forcefullyCrashRenderer();
      });
      webContents.on("did-finish-load", () => {
        addButton().catch(console.error);
      });
      await addButton();
    });
    const state = () =>
      harness.electronApp.evaluate(
        () => (globalThis as unknown as { state: { clicks: number; crashes: boolean } }).state,
      );

    await window.click("slow");
    expect((await state()).clicks).toBe(1);

    await harness.electronApp.evaluate(() => {
      (globalThis as unknown as { state: { crashes: boolean } }).state.crashes = true;
    });
    await expect(window.click("slow")).rejects.toThrow("uncertain");
    await expect
      .poll(() => window.text("crash-notice"), { timeout: 20_000 })
      .toContain("may be missing");
    await expect
      .poll(() => window.read(`document.querySelector('[data-testid="slow"]') !== null`))
      .toBe(true);
    expect((await state()).clicks).toBe(2);
  } finally {
    await close();
  }
});
