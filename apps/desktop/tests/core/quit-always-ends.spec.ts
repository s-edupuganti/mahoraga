import { once } from "node:events";
import { chmod, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  selectSidePanel,
  spawnDesktopProcess,
  writeProjectExtension,
  type DesktopHarness,
} from "../helpers/electron-app";
import { runs } from "../helpers/stand-in-screen-driver";

test.skip(process.platform === "win32", "The app is ended by a shell of macOS and Linux");
test.setTimeout(90_000);

/** Nothing of the app's own code runs any more after this. */
const STAND_STILL = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)";

/** A file that runs in the main process before the app's own code. */
async function beforeApp(userDataDir: string, code: string): Promise<string> {
  const file = join(userDataDir, "hold.cjs");
  await writeFile(file, `const { app } = require("electron");\n${code}`);
  return file;
}

async function logOf(userDataDir: string): Promise<string> {
  const folder = join(userDataDir, "logs");
  const names = (await readdir(folder)).filter((name) => !name.endsWith("-stands-still.log"));
  return (await Promise.all(names.sort().map((name) => readFile(join(folder, name), "utf8")))).join(
    "",
  );
}

/** In the way Cmd+Q does. Answers with the signal the app was ended with, if it was. */
async function quit({ electronApp }: DesktopHarness): Promise<NodeJS.Signals | null> {
  const app = electronApp.process();
  const gone = once(app, "exit");
  await electronApp.evaluate(({ app }) => app.quit()).catch(() => undefined);
  await gone;
  return app.signalCode;
}

/** Every window is gone. On a busy Mac, Chromium's own end can still take too long. */
const ended = (saved: boolean) =>
  String.raw`app\.quit\n([^\n]*app\.did-not-end saved=${saved}\n)?$`;
const ENDED = String.raw`app\.quit-saved [^]*${ended(true)}`;
/** The same when the app could not save these. */
const endedWithout = (steps: string) =>
  String.raw`app\.quit-incomplete ms=\d+ step=${steps}\n[^]*${ended(false)}`;

/** The app's disk, when the app is told to quit: each of these does the same from then on. */
const disk = (does: string) => `
  app.once("before-quit", () => {
    const files = require("node:fs/promises");
    for (const name of ["open", "writeFile", "rename", "rm", "unlink"]) files[name] = ${does};
    require("node:module").syncBuiltinESMExports();
  });`;
const NEVER_ANSWERS = disk("() => new Promise(() => {})");
const REFUSES = disk(`() => Promise.reject(new Error("refused: token=abc-secret-of-the-test"))`);
const LAST_STEP_NEVER_ENDS = `process.on("exit", () => ${STAND_STILL});`;

/** What is held on purpose, for good, and what the app's log says about it then. */
const HOLDS: Readonly<Record<string, { readonly code: string; readonly log: RegExp }>> = {
  "nothing is held": { code: "", log: new RegExp(ENDED) },
  "its last step never ends, after everything is saved": {
    code: LAST_STEP_NEVER_ENDS,
    log: /app\.quit-saved .*app\.quit\n.*app\.did-not-end saved=true\n$/s,
  },
  "its own code stands still while it saves": {
    code: `app.once("before-quit", () => setImmediate(() => ${STAND_STILL}));`,
    log: /app\.quit-asked\n[^\n]*app\.did-not-end saved=false\n$/,
  },
  "an error that nothing catches comes up while it saves": {
    // Electron's box for it would stand on the person's screen, and holds the app in the same way.
    code: `require("electron").dialog.showErrorBox = () => ${STAND_STILL};
      app.once("before-quit", () =>
        setTimeout(() => { throw new Error("late error of the test"); }, 0));`,
    log: new RegExp(`origin=uncaughtException .*late error[^]*${ENDED}`),
  },
  "an error comes up before it begins to save": {
    code: `app.once("before-quit", () => {
      app.off = () => { throw new Error("early error of the test"); };
    });`,
    log: new RegExp(`from=quit step=helpers [^\\n]*early error[^]*${ENDED}`),
  },
  "a page refuses to go": {
    code: `app.on("browser-window-created", (_event, { webContents }) =>
      webContents.once("dom-ready", () => webContents.executeJavaScript(
        'addEventListener("beforeunload", (event) => event.preventDefault())', true)));`,
    log: new RegExp(ENDED),
  },
  "a page does not answer any more": {
    // It is told to quit only once the page stands still, or the page could still answer.
    code: `const quit = app.quit.bind(app);
      app.quit = () => {
        app.quit = quit;
        const [{ webContents }] = require("electron").BrowserWindow.getAllWindows();
        webContents.on("console-message", ({ message }) => message === "stands still" && quit());
        webContents.executeJavaScript('console.log("stands still"); for (;;);').catch(() => {});
      };`,
    // Its draft may be missing.
    log: new RegExp(endedWithout("drafts")),
  },
  "the disk does not answer": {
    code: NEVER_ANSWERS,
    log: new RegExp(`app\\.quit-late step=state[^]*${endedWithout("state")}`),
  },
  "the disk does not answer and its last step never ends": {
    code: NEVER_ANSWERS + LAST_STEP_NEVER_ENDS,
    log: /app\.quit-incomplete [^\n]*step=state\n[^]*app\.did-not-end saved=false\n$/,
  },
  "the disk refuses everything and its last step never ends": {
    code: REFUSES + LAST_STEP_NEVER_ENDS,
    log: /app\.quit-incomplete [^\n]*step=state\n[^]*app\.did-not-end saved=false\n$/,
  },
  "a program, a connection, a folder that is watched and a thread are still at work": {
    code: `const { spawn } = require("node:child_process");
      const net = require("node:net");
      const { Worker } = require("node:worker_threads");
      const deaf = spawn("/bin/sh", ["-c", "trap '' HUP INT TERM; while :; do sleep 1; done"]);
      require("node:fs").writeFileSync(process.env.QUIT_TEST_PID, String(deaf.pid));
      const server = net.createServer(() => {}).listen(0, "127.0.0.1", () =>
        net.connect(server.address().port, "127.0.0.1"));
      require("node:fs").watch(process.env.PI_APP_USER_DATA_DIR, () => {});
      setInterval(() => {}, 10);
      new Worker("for (;;);", { eval: true });`,
    log: new RegExp(ENDED),
  },
};

for (const [what, { code, log }] of Object.entries(HOLDS)) {
  test(`the app ends after it was told to quit when ${what}`, async () => {
    const userDataDir = await makeUserDataDir();
    const pidFile = join(userDataDir, "deaf-program");
    // Without Playwright's debugger, which has a say in how a page may go.
    const app = await spawnDesktopProcess(userDataDir, {
      initialWorkspaces: [await makeWorkspace("quit-ends")],
      testMode: "background",
      envOverrides: { QUIT_TEST_PID: pidFile },
      preload: await beforeApp(
        userDataDir,
        `${code}
        app.on("browser-window-created", (_event, window) =>
          window.webContents.once("did-finish-load", () => setTimeout(() => app.quit(), 500)));`,
      ),
    });
    try {
      if (app.exitCode === null && app.signalCode === null) await once(app, "exit");
      // The guard writes only after it has ended the app.
      await expect.poll(() => logOf(userDataDir)).toMatch(log);
    } finally {
      app.kill("SIGKILL");
      const deaf = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (deaf) process.kill(deaf, "SIGKILL");
    }
  });
}

test("the stacks of an app that stood still while it saved are kept next to its log", async () => {
  test.skip(process.platform !== "darwin", "Only macOS comes with what takes them");
  const userDataDir = await makeUserDataDir();
  const app = await spawnDesktopProcess(userDataDir, {
    testMode: "background",
    preload: await beforeApp(
      userDataDir,
      `
      app.once("before-quit", () => setImmediate(() => ${STAND_STILL}));
      app.on("browser-window-created", () => setTimeout(() => app.quit(), 500));`,
    ),
  });
  try {
    if (app.exitCode === null && app.signalCode === null) await once(app, "exit");
    const names = await readdir(join(userDataDir, "logs"));
    expect(names).toContainEqual(expect.stringMatching(/-stands-still\.log$/));
  } finally {
    app.kill("SIGKILL");
  }
});

test("what was typed and set right before is there again when the app had to be ended", async () => {
  const userDataDir = await makeUserDataDir();
  const options = {
    initialWorkspaces: [await makeWorkspace("quit-ends-saved")],
    testMode: "background",
  } as const;
  let app = await launchDesktop(userDataDir, {
    ...options,
    preload: await beforeApp(userDataDir, `process.on("exit", () => ${STAND_STILL});`),
  });
  try {
    let window = await app.firstWindow();
    await createNamedThread(window, "Saved thread");
    await window.getByTestId("composer").fill("Typed right before");
    // As the page does when its window closes, which is later than everything main saves.
    await window.evaluate(() =>
      addEventListener("pagehide", () => localStorage.setItem("quit-test", "set at the end")),
    );
    expect(await quit(app)).toBe("SIGKILL");

    app = await launchDesktop(userDataDir, options);
    window = await app.firstWindow();
    await expect(window.getByTestId("composer")).toHaveValue("Typed right before");
    expect(await window.evaluate(() => localStorage.getItem("quit-test"))).toBe("set at the end");
  } finally {
    await app.close();
  }
});

for (const [what, code] of [
  ["refuses", REFUSES],
  ["does not answer", NEVER_ANSWERS],
] as const)
  test(`a test fails when its app was ended and the disk ${what}, and shows no secret`, async () => {
    const userDataDir = await makeUserDataDir();
    const app = await launchDesktop(userDataDir, {
      initialWorkspaces: [await makeWorkspace("quit-ends-unsaved")],
      testMode: "background",
      preload: await beforeApp(
        userDataDir,
        `${code}${LAST_STEP_NEVER_ENDS}
        app.once("before-quit", () => console.error("said: token=abc-secret-of-the-test"));`,
      ),
    });
    await app.firstWindow();
    const problem = await app.close().then(
      () => "",
      (error: unknown) => String(error),
    );
    expect(problem).toContain("did not save everything");
    expect(problem).toContain("said: token=");
    expect(problem).not.toContain("abc-secret");
  });

test("a draft that its page could not give away does not pass as saved", async () => {
  const userDataDir = await makeUserDataDir();
  const app = await launchDesktop(userDataDir, {
    initialWorkspaces: [await makeWorkspace("quit-ends-draft")],
    testMode: "background",
  });
  try {
    const window = await app.firstWindow();
    await createNamedThread(window, "Draft thread");
    await app.electronApp.evaluate(({ ipcMain }) => {
      for (const name of ["persist-composer-draft", "update-composer-draft"])
        ipcMain.removeHandler(`pi-gui:${name}`);
    });
    await window.getByTestId("composer").fill("Nobody took this");
    await quit(app);
    await expect.poll(() => logOf(userDataDir)).toMatch(new RegExp(endedWithout("drafts")));
  } finally {
    await app.close();
  }
});

test("an app that could not read what was saved before does not say that it saved", async () => {
  const userDataDir = await makeUserDataDir();
  await writeFile(join(userDataDir, "ui-state.json"), "{ not what the app wrote");
  const app = await launchDesktop(userDataDir, {
    initialWorkspaces: [await makeWorkspace("quit-ends-unread")],
    testMode: "background",
  });
  try {
    await app.firstWindow();
    await quit(app);
    await expect.poll(() => logOf(userDataDir)).toMatch(new RegExp(endedWithout("state")));
  } finally {
    await app.close();
  }
});

test("a shell in the terminal that does not go when it is told to is ended", async () => {
  const userDataDir = await makeUserDataDir();
  const shell = join(userDataDir, "deaf-shell");
  const pidFile = join(userDataDir, "deaf-shell.pid");
  await writeFile(
    shell,
    `#!/bin/sh\ntrap '' HUP INT TERM\necho $$ > "${pidFile}"\nwhile :; do sleep 1; done\n`,
  );
  await chmod(shell, 0o755);
  const app = await launchDesktop(userDataDir, {
    initialWorkspaces: [await makeWorkspace("quit-deaf-shell")],
    testMode: "background",
    envOverrides: { SHELL: shell },
  });
  const pid = async () => Number(await readFile(pidFile, "utf8").catch(() => ""));
  try {
    const window = await app.firstWindow();
    await createNamedThread(window, "Terminal thread");
    await selectSidePanel(window, "Terminal");
    await expect.poll(pid).toBeGreaterThan(0);
    await quit(app);
    await expect.poll(() => logOf(userDataDir)).toMatch(new RegExp(ENDED));
    expect(runs(await pid())).toBe(false);
  } finally {
    await app.close();
    const left = await pid();
    if (left && runs(left)) process.kill(left, "SIGKILL");
  }
});

for (const kind of ["exception", "rejection"] as const) {
  test(`an extension ${kind} on load leaves the thread and Settings usable`, async () => {
    const userDataDir = await makeUserDataDir();
    const workspace = await makeWorkspace("broken-extension");
    await writeProjectExtension(
      workspace,
      "broken.ts",
      `
      export default function broken() {
        setTimeout(function extensionTimer() {
          const error = new Error("extension ${kind} token=abc-secret-of-the-test");
          if (${kind === "exception"}) throw error;
          Promise.reject(error);
        }, 0);
      }`,
    );
    const app = await launchDesktop(userDataDir, {
      initialWorkspaces: [workspace],
      testMode: "background",
      scrubProviderEnv: true,
      preload: await beforeApp(
        userDataDir,
        `
        const { dialog } = require("electron");
        dialog.showErrorBox = dialog.showMessageBox = () => {
          require("node:fs").writeFileSync(${JSON.stringify(join(userDataDir, "unexpected-dialog"))}, "shown");
        };`,
      ),
    });
    try {
      const window = await app.firstWindow();
      await createNamedThread(window, "Still usable");
      const origin = kind === "exception" ? "uncaughtException" : "promise";
      await expect
        .poll(() => logOf(userDataDir))
        .toContain(`origin=${origin} error="Error: extension ${kind} token=[removed]`);
      await window.getByTestId("composer").fill("Still writing");
      await expect(window.getByTestId("composer")).toHaveValue("Still writing");
      await window.keyboard.press(desktopShortcut(","));
      await expect(window.getByTestId("settings-surface")).toBeVisible();
      expect(await readdir(userDataDir)).not.toContain("unexpected-dialog");
      const log = await logOf(userDataDir);
      expect(log).not.toContain("abc-secret");
      expect(log).not.toContain("app.quit-asked");
    } finally {
      await app.close();
    }
  });
}

for (const choice of ["keep", "close", "fail"] as const) {
  test(`a main exception saves before the person's choice (${choice}) and asks only once`, async () => {
    const userDataDir = await makeUserDataDir();
    const options = {
      initialWorkspaces: [await makeWorkspace("main-error")],
      testMode: "background",
    } as const;
    const notices = join(userDataDir, "notices");
    let app = await launchDesktop(userDataDir, {
      ...options,
      preload: await beforeApp(
        userDataDir,
        `
        const { dialog } = require("electron");
        const record = value => require("node:fs").appendFileSync(${JSON.stringify(notices)}, value + "\\n");
        dialog.showErrorBox = () => record("technical dialog");
        dialog.showMessageBox = (parent, options) => {
          record([options.message, ...options.buttons].join("|"));
          if (${choice === "fail"}) throw new Error("sheet failed");
          return new Promise(resolve => app.once("answer-sheet", () => resolve({ response: ${choice === "close" ? 0 : 1} })));
        };`,
      ),
    });
    try {
      const window = await app.firstWindow();
      await createNamedThread(window, "Interrupted thread");
      // Only an explicit request from main can save this edit.
      await window.clock.install();
      await window.clock.pauseAt(Date.now() + 1_000);
      await window.getByTestId("composer").fill("Keep this draft");
      expect((await getDesktopState(window)).composerDraft).toBe("");
      const child = app.electronApp.process();
      let output = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      const fail = (message: string) =>
        app.electronApp.evaluate(({ BrowserWindow }, text) => {
          // Both dialog methods are stubbed. The window itself stays hidden.
          const [parent] = BrowserWindow.getAllWindows();
          if (!parent) throw new Error("Missing test window");
          parent.isVisible = () => true;
          setImmediate(function failInMain() {
            throw new Error(text);
          });
        }, message);
      await fail("test failure token=abc-secret-of-the-test");
      const expected =
        "Mahoraga ran into a problem and may need to close.|Close Mahoraga|Keep it open\n";
      await expect.poll(() => readFile(notices, "utf8").catch(() => "")).toBe(expected);
      await expect
        .poll(async () => (await getDesktopState(window)).composerDraft)
        .toBe("Keep this draft");
      await expect
        .poll(() => readFile(join(userDataDir, "ui-state.json"), "utf8").catch(() => ""))
        .toContain("Keep this draft");
      await fail("while waiting");
      await expect.poll(() => logOf(userDataDir)).toContain("while waiting");
      if (choice === "fail") {
        expect(await logOf(userDataDir)).toContain("sheet failed");
      } else {
        await app.electronApp.evaluate(({ app }) => {
          app.emit("answer-sheet");
        });
      }
      if (choice === "close") {
        await expect
          .poll(() => child.exitCode ?? child.signalCode, { timeout: 15000 })
          .not.toBeNull();
        const log = await logOf(userDataDir);
        expect(log.match(/app\.quit-asked/g)).toHaveLength(1);
        expect(log).toMatch(new RegExp(ENDED));
        app = await launchDesktop(userDataDir, options);
        await expect((await app.firstWindow()).getByTestId("composer")).toHaveValue(
          "Keep this draft",
        );
      } else {
        await fail("after the choice");
        await expect.poll(() => logOf(userDataDir)).toContain("after the choice");
        expect(await logOf(userDataDir)).not.toContain("app.quit-asked");
        await window.getByTestId("composer").fill("Kept working");
        await expect(window.getByTestId("composer")).toHaveValue("Kept working");
      }
      const log = await logOf(userDataDir);
      expect(log).toContain("failInMain");
      expect(output).toContain("test failure token=[removed]");
      expect(output).not.toContain("abc-secret");
      expect(log).not.toContain("abc-secret");
      expect(await readFile(notices, "utf8")).toBe(expected);
    } finally {
      await app.close();
    }
  });
}

test("a main process diagnostic pipe can close without interrupting the thread", async () => {
  const userDataDir = await makeUserDataDir();
  const app = await launchDesktop(userDataDir, {
    initialWorkspaces: [await makeWorkspace("closed-pipe")],
    testMode: "background",
    preload: await beforeApp(userDataDir, 'require("electron").dialog.showErrorBox = () => {};'),
  });
  try {
    const window = await app.firstWindow();
    await app.electronApp.evaluate(() => {
      process.stderr.emit("error", Object.assign(new Error("closed output"), { code: "EPIPE" }));
    });
    expect(await logOf(userDataDir)).toContain("from=main origin=stderr");
    await createNamedThread(window, "Still here");
    await window.getByTestId("composer").fill("Still writing");
    await expect(window.getByTestId("composer")).toHaveValue("Still writing");
  } finally {
    await app.close();
  }
});

test("a main exception before readiness ends a hidden launch without a dialog", async () => {
  const userDataDir = await makeUserDataDir();
  const app = await spawnDesktopProcess(userDataDir, {
    testMode: "background",
    preload: await beforeApp(
      userDataDir,
      `
      const { dialog } = require("electron");
      dialog.showErrorBox = () => require("node:fs").writeFileSync(${JSON.stringify(join(userDataDir, "unexpected-dialog"))}, "shown");
      const ready = app.whenReady.bind(app);
      app.whenReady = () => {
        if (process.listenerCount("uncaughtException") > 1 && !app.isReady()) {
          process.emit("uncaughtException", new Error("early test failure"), "uncaughtException");
        }
        return ready();
      };`,
    ),
  });
  try {
    await expect.poll(() => app.exitCode ?? app.signalCode).toBe(1);
    expect(await logOf(userDataDir)).toContain("early test failure");
    expect(await readdir(userDataDir)).not.toContain("unexpected-dialog");
  } finally {
    app.kill("SIGKILL");
  }
});
