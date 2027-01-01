import { once } from "node:events";
import { chmod, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  selectSidePanel,
  spawnDesktopProcess,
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

/** All is saved and every window is gone. On a busy Mac, Chromium's own end can still take too long. */
const ENDED = String.raw`app\.quit\n([^\n]*app\.did-not-end saved=true\n)?$`;

/** What is held on purpose, for good, and what the app's log says about it then. */
const HOLDS: Readonly<Record<string, { readonly code: string; readonly log: RegExp }>> = {
  "nothing is held": { code: "", log: new RegExp(ENDED) },
  "its last step never ends, after everything is saved": {
    code: `process.on("exit", () => ${STAND_STILL});`,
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
    log: new RegExp(`origin=uncaughtException .*late error[^]*app\\.quit-saved[^]*${ENDED}`),
  },
  "a page refuses to go": {
    code: `app.on("browser-window-created", (_event, { webContents }) =>
      webContents.once("dom-ready", () => webContents.executeJavaScript(
        'addEventListener("beforeunload", (event) => event.preventDefault())', true)));`,
    log: new RegExp(ENDED),
  },
  "a page does not answer any more": {
    code: `app.on("browser-window-created", (_event, { webContents }) =>
      app.once("before-quit", () => webContents.executeJavaScript("for (;;);").catch(() => {})));`,
    log: new RegExp(ENDED),
  },
  "the disk does not answer": {
    code: `const never = () => new Promise(() => {});
      app.once("before-quit", () => {
        const files = require("node:fs/promises");
        for (const name of ["open", "writeFile", "rename", "rm", "unlink"]) files[name] = never;
        require("node:module").syncBuiltinESMExports();
      });`,
    log: new RegExp(`app\\.quit-late step=state[^]*${ENDED}`),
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
      expect(await logOf(userDataDir)).toMatch(log);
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
    expect(await logOf(userDataDir)).toMatch(new RegExp(ENDED));
    expect(runs(await pid())).toBe(false);
  } finally {
    await app.close();
    const left = await pid();
    if (left && runs(left)) process.kill(left, "SIGKILL");
  }
});
