import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "@playwright/test";
import { chromium } from "playwright";
import {
  buildDesktopLaunchEnv,
  createNamedThread,
  desktopShortcut,
  makeUserDataDir,
  makeWorkspace,
  resolveAppBundleExecutable,
  resolvePackagedAppBundle,
  seedAgentDir,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

// The finished package, not the copy that the other packaged tests drive: it refuses Playwright's
// way in, so this one sees only the window, through Chromium's own debugging port.
//
// Run `pnpm --filter @pi-gui/desktop run package:dir` first, or name an installed app in
// PI_APP_TEST_PACKAGED_EXECUTABLE, as verify-linux-release.sh does.

async function shippedExecutable(): Promise<string> {
  const installed = process.env.PI_APP_TEST_PACKAGED_EXECUTABLE?.trim();
  if (installed) return installed;
  const releaseDir = process.env.PI_APP_TEST_RELEASE_DIR?.trim() || "release";
  return resolveAppBundleExecutable(
    await resolvePackagedAppBundle(join(__dirname, "../..", releaseDir)),
  );
}

let app: ChildProcess | undefined;

// Not at the end of the test, so that the app also ends when the test runs out of time.
test.afterEach(async () => {
  if (!app?.pid) return;
  if (app.exitCode === null && app.signalCode === null) {
    const ended = once(app, "exit");
    app.kill();
    await Promise.race([ended, sleep(15_000, undefined, { ref: false })]);
  }
  try {
    process.kill(-app.pid, "SIGKILL");
  } catch {
    // Nothing is left of its process group.
  }
});

/** Where the window can be reached. Fails if the process ends without opening one. */
function debuggingAddress(app: ChildProcess, output: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    app.once("error", reject);
    app.once("exit", (code, signal) =>
      reject(new Error(`The app ended (${code ?? signal}):\n${output.join("\n")}`)),
    );
    createInterface({ input: app.stderr! }).on("line", (line) => {
      output.push(line);
      const address = /^DevTools listening on (ws:\S+)$/.exec(line)?.[1];
      if (address) resolve(address);
    });
  });
}

test("the package runs no script as itself, and its thread, Pi and terminal work", async () => {
  test.skip(process.platform === "win32", "Windows packages keep the switch that node-pty needs");
  test.setTimeout(120_000);

  const server = await startScriptedOpenAiServer(({ messages, toolNames }) => {
    const result = messages.filter(({ role }) => role === "tool").at(-1);
    if (result) return { text: `Pi read ${result.content.trim()}` };
    if (!toolNames.includes("bash")) return { text: "As shipped" };
    return { tool: "bash", args: { command: "echo pi-$((40 + 2))" } };
  });
  const userDataDir = await makeUserDataDir("pi-gui-as-shipped-");
  const workspacePath = await makeWorkspace("packaged-as-shipped");
  const agentDir = join(userDataDir, "agent");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "stand-in",
      defaultModel: "scripted",
      enabledModels: ["stand-in/scripted"],
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "stand-in": {
          baseUrl: server.baseUrl,
          api: "openai-completions",
          apiKey: "unused",
          models: [{ id: "scripted", input: ["text"] }],
        },
      },
    }),
  );
  const script = join(userDataDir, "borrow.js");
  const borrowed = join(userDataDir, "borrowed");
  await writeFile(script, `require("node:fs").writeFileSync(${JSON.stringify(borrowed)}, "");\n`);

  const executable = await shippedExecutable();
  const { assertFuses } = (await import("../../scripts/electron-fuses.mjs")) as {
    readonly assertFuses: (app: string, platform: string) => Promise<void>;
  };
  await assertFuses(executable, process.platform);

  const output: string[] = [];
  app = spawn(
    executable,
    // The first two must do nothing. Chromium takes the others.
    [
      script,
      "--inspect=0",
      "--remote-debugging-port=0",
      // As for the other tests: a window that is never shown hardly draws under X11.
      ...(process.platform === "linux" ? ["--disable-gpu", "--disable-frame-rate-limit"] : []),
    ],
    {
      env: {
        ...buildDesktopLaunchEnv(userDataDir, agentDir, {
          initialWorkspaces: [workspacePath],
          scrubProviderEnv: true,
          testMode: "background",
        }),
        ELECTRON_RUN_AS_NODE: "1",
      },
      // It leads a process group, so that nothing it started outlives the test.
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  try {
    const address = debuggingAddress(app, output);
    await address.catch(() => undefined);
    expect(existsSync(borrowed), "the app ran a script as itself").toBe(false);
    const browser = await chromium.connectOverCDP(await address);
    const [context] = browser.contexts();
    const window = context!.pages()[0] ?? (await context!.waitForEvent("page"));
    await window.waitForFunction(() => Boolean(globalThis.window.piApp));
    await waitForWorkspaceByPath(window, workspacePath);
    expect(output.filter((line) => line.startsWith("Debugger listening"))).toEqual([]);

    await createNamedThread(window, "As shipped");
    const composer = window.getByTestId("composer");
    await composer.fill("What is it?");
    await composer.press("Enter");
    await expect(window.getByTestId("transcript")).toContainText("Pi read pi-42");

    await window.keyboard.press(desktopShortcut("J"));
    const terminal = window.getByTestId("integrated-terminal");
    await terminal.locator(".xterm").click();
    await window.keyboard.type("echo shell-$((40 + 2))");
    await window.keyboard.press("Enter");
    await expect(terminal.locator(".xterm-rows")).toContainText("shell-42", { timeout: 15_000 });

    await browser.close();
  } finally {
    await server.close();
  }
});
