import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { expect } from "@playwright/test";
import {
  buildDesktopLaunchEnv,
  MACOS_IS_NOT_ASKED,
  makeUserDataDir,
  makeWorkspace,
  resolveAppBundleExecutable,
  resolvePackagedAppBundle,
  seedAgentDir,
} from "./electron-app";
import { startScriptedOpenAiServer } from "./scripted-openai-server";

/** The package in PI_APP_TEST_RELEASE_DIR, or an installed one, as verify-linux-release.sh names. */
export async function packagedExecutable(): Promise<string> {
  return (
    process.env.PI_APP_TEST_PACKAGED_EXECUTABLE?.trim() ||
    resolveAppBundleExecutable(await resolvePackagedAppBundle())
  );
}

export interface FinishedPackageRun {
  readonly app: ChildProcess;
  /** What it wrote to its error output, a line each. */
  readonly output: readonly string[];
}

let started: ChildProcess[] = [];

/** Starts the package itself. Playwright cannot: the package refuses its way in. */
export function startPackage(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): FinishedPackageRun {
  // As for the other tests: a window that is never shown hardly draws under X11.
  const linux = process.platform === "linux" ? ["--disable-gpu", "--disable-frame-rate-limit"] : [];
  const app = spawn(executable, [...args, ...linux], {
    env,
    // It leads a process group, so that nothing it started outlives the test.
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  started.push(app);
  const output: string[] = [];
  createInterface({ input: app.stderr! }).on("line", (line) => output.push(line));
  return { app, output };
}

/** For `afterEach`, so that the app also ends when the test runs out of time. */
export async function endPackages(): Promise<void> {
  const apps = started;
  started = [];
  for (const app of apps) {
    if (!app.pid) continue;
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
  }
}

/** A data folder, a workspace, and a model that runs one command and then tells what it gave. */
export async function preparePackageRun(name: string) {
  const server = await startScriptedOpenAiServer(({ messages, toolNames }) => {
    const result = messages.filter(({ role }) => role === "tool").at(-1);
    if (result) return { text: `Pi read ${result.content.trim()}` };
    if (!toolNames.includes("bash")) return { text: "As shipped" };
    return { tool: "bash", args: { command: "echo pi-$((40 + 2))" } };
  });
  const userDataDir = await makeUserDataDir(`pi-gui-${name}-`);
  const workspacePath = await makeWorkspace(name);
  // Beside the data folder and not in it, so that a test can see whether the app wrote anything.
  const agentDir = join(await makeUserDataDir(`pi-gui-${name}-agent-`), "agent");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const model = { id: "scripted", input: ["text"] };
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "stand-in",
      defaultModel: model.id,
      enabledModels: [`stand-in/${model.id}`],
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
          models: [model],
        },
      },
    }),
  );
  const env = buildDesktopLaunchEnv(userDataDir, agentDir, {
    initialWorkspaces: [workspacePath],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: MACOS_IS_NOT_ASKED,
  });
  return { server, userDataDir, workspacePath, env };
}

/** What can be seen of a package from outside: it starts, runs Pi, and runs no script as itself. */
export async function assertPackageWorksUntouched(executable: string): Promise<void> {
  const { server, userDataDir, workspacePath, env } = await preparePackageRun("as-shipped");
  const script = join(userDataDir, "borrow.js");
  const borrowed = join(userDataDir, "borrowed");
  await writeFile(script, `require("node:fs").writeFileSync(${JSON.stringify(borrowed)}, "");\n`);
  // Nobody can type into this window, so a task that is due starts the thread.
  const due = new Date().toISOString();
  await writeFile(
    join(userDataDir, "scheduled-tasks.json"),
    JSON.stringify({
      version: 1,
      tasks: [
        {
          id: "due",
          title: "As shipped",
          instruction: "What is it?",
          status: "active",
          schedule: { kind: "once", at: due },
          target: { kind: "new-thread", workspaceId: workspacePath },
          createdAt: due,
          updatedAt: due,
          nextRunAt: due,
          runs: [],
        },
      ],
    }),
  );
  // Both must do nothing.
  const { app, output } = startPackage(executable, [script, "--inspect=0"], {
    ...env,
    ELECTRON_RUN_AS_NODE: "1",
    MAHORAGA_LEVEL: "drive",
  });
  try {
    await expect
      .poll(
        () => {
          if (app.exitCode !== null) throw new Error(`The app ended:\n${output.join("\n")}`);
          return server.requests.flatMap(({ messages }) =>
            messages.filter(({ role }) => role === "tool").map(({ content }) => content.trim()),
          );
        },
        { timeout: 60_000 },
      )
      .toContain("pi-42");
    expect(existsSync(borrowed), "the app ran a script as itself").toBe(false);
    expect(
      output.filter((line) => /^(Debugger|DevTools) listening/.test(line)),
      "it can be worked from outside",
    ).toEqual([]);
  } finally {
    await server.close();
  }
}
