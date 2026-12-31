import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  clickSession,
  createNamedThread,
  createSessionViaIpc,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  type DesktopHarness,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

const LOST =
  "Mahoraga closed before this step reported back. It may have run in full, in part or not at all, or still be running. Check before doing it again.";
const NOT_RUN = "This requested step was not run, because it had not begun when Mahoraga closed.";
const CUT = "Mahoraga closed before this answer was finished. Nothing was sent again.";
const ACT = "mcp__freefall__freefall_act";

async function setUp(
  name: string,
  reply: (request: ScriptedChatRequest) => ScriptedReply | Promise<ScriptedReply>,
  env: Readonly<Record<string, string>> = {},
) {
  const server = await startScriptedOpenAiServer((request) =>
    request.toolNames.length > 0 ? reply(request) : { text: "Thread title" },
  );
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace(name);
  const model = "scripted-test/scripted";
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "scripted-test",
      defaultModel: "scripted",
      enabledModels: [model],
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
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  return {
    server,
    workspace,
    agentDir,
    launch: () =>
      launchDesktop(userDataDir, {
        agentDir,
        initialWorkspaces: [workspace],
        scrubProviderEnv: true,
        testMode: "background",
        envOverrides: { MAHORAGA_LEVEL: "drive", ...env },
      }),
  };
}

/** What the driver keeps beside the threads that run now. */
async function marksIn(agentDir: string) {
  const folder = join(agentDir, "sessions");
  const files = await readdir(folder, { recursive: true });
  const marks = files.filter((file) => file.endsWith(".run"));
  return (await Promise.all(marks.map((file) => readFile(join(folder, file), "utf8")))).join();
}

/** What Force Quit does. */
async function forceQuit(harness: DesktopHarness) {
  const app = harness.electronApp.process();
  const gone = once(app, "exit");
  app.kill("SIGKILL");
  await gone;
}

test("a command that was running at a normal quit is unclear, for the person and the model", async () => {
  test.skip(process.platform === "win32", "Uses a POSIX shell command");
  // It runs until the test lets it go, whether the app is still there or not.
  const wait = "for i in $(seq 300); do [ -e go.txt ] && break; sleep 0.1; done";
  const COMMAND = `truncate -s 0 old.txt; echo sent >> effect.txt; ${wait}`;
  const { server, workspace, launch } = await setUp("lost-command", ({ messages }) =>
    messages.at(-1)?.content === "Send it"
      ? { tool: "bash", args: { command: COMMAND } }
      : { text: "I will check first." },
  );
  let harness = await launch();
  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, "Lost command");
    await window.getByTestId("composer").fill("Send it");
    await window.getByTestId("composer").press("Enter");
    const effect = join(workspace, "effect.txt");
    await expect.poll(() => existsSync(effect), { timeout: 20_000 }).toBe(true);
    await harness.close();
    await writeFile(join(workspace, "go.txt"), "");

    harness = await launch();
    window = await harness.firstWindow();
    const row = window.locator(".timeline-tool");
    await expect(row).toContainText("Run bash: truncate -s 0 old.txt");
    await expect(row).toContainText("bash · unclear");
    await expect(row).toContainText(LOST);
    await expect(row).toContainText("cannot be undone");
    await expect(row).not.toContainText("failed");
    await expect(row.locator(".timeline-tool__status-pip")).toHaveCount(0);

    const asked = server.requests.length;
    await expect(window.getByTestId("composer")).toBeEnabled();
    await window.getByTestId("composer").fill("Go on");
    expect(server.requests.length, "nothing is sent by itself").toBe(asked);
    await window.getByTestId("composer").press("Enter");
    await expect(window.getByTestId("transcript")).toContainText("I will check first.");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("bash · unclear");
    const told = server.requests.at(-1)!.messages.filter(({ role }) => role === "tool");
    expect(told.map(({ content }) => content)).toEqual([LOST]);
    expect(await readFile(effect, "utf8")).toBe("sent\n");
  } finally {
    await harness.close();
    await server.close();
  }
});

test("after a force quit a screen step, a question and an answer say what became of them, once", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(120_000);
  const home = await mkdtemp(join(tmpdir(), "ls-"));
  const freefall = await makeFreefall(home, { mcp: ["picked=drive", "record-tools"] });
  await freefall.allow();
  const steps = () => {
    const file = join(freefall.markerDir, "tools.txt");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  };
  const { server, workspace, agentDir, launch } = await setUp(
    "lost-screen-step",
    ({ messages, toolNames }) => {
      const said = messages.at(-1)?.content;
      if (said === "Tell me") return new Promise(() => {});
      if (said === "Delete it") return { tool: "bash", args: { command: "rm kept.txt" } };
      if (said !== "Click it") return { text: `Heard: ${said}` };
      return toolNames.includes(ACT)
        ? { tool: ACT, args: { lines: ["click 10 10"] } }
        : { text: "No screen." };
    },
    { HOME: home, MAHORAGA_FREEFALL_APP: freefall.appPath, MAHORAGA_SETUP: "1" },
  );
  const hold = join(freefall.markerDir, "hold");
  let harness = await launch();
  try {
    let window = await harness.firstWindow();
    const send = async (words: string) => {
      await window.getByTestId("composer").fill(words);
      await window.getByTestId("composer").press("Enter");
    };
    await createNamedThread(window, "Cut answer");
    await send("Tell me");
    await expect.poll(() => server.requests.at(-1)?.messages.at(-1)?.content).toBe("Tell me");
    const kept = join(workspace, "kept.txt");
    await writeFile(kept, "");
    await createNamedThread(window, "Asked step");
    await send("Delete it");
    await expect(window.getByTestId("extension-dialog")).toContainText("rm kept.txt");
    await expect.poll(() => marksIn(agentDir)).toContain("waiting");
    await window.evaluate(() => globalThis.window.piApp?.setActiveView("threads"));
    await createSessionViaIpc(window, workspace, "Lost screen step");
    await clickSession(window, "Lost screen step");
    // Its tools reach a thread that is already open once Freefall was found.
    await expect
      .poll(() => window.evaluate(() => globalThis.window.piApp?.getScreenSetup()))
      .toMatchObject({ status: "ready" });
    await writeFile(hold, "");
    await send("Click it");
    await expect.poll(steps, { timeout: 20_000 }).toEqual(["freefall_act"]);
    await forceQuit(harness);
    await rm(hold);

    for (const time of ["first", "second"]) {
      harness = await launch();
      window = await harness.firstWindow();
      await selectSession(window, "Lost screen step");
      const row = window.locator(".timeline-tool");
      await expect(row, time).toContainText("unclear");
      await expect(row).toContainText(LOST);
      await expect(row).toContainText("cannot be undone");
      await expect(row).not.toContainText("failed");
      await selectSession(window, "Asked step");
      await expect(row).toContainText(NOT_RUN);
      await expect(row).toContainText("Run bash: rm kept.txt");
      await expect(row).not.toContainText("cannot be undone");
      expect(existsSync(kept)).toBe(true);
      await selectSession(window, "Cut answer");
      const line = window.getByTestId("timeline-custom-message");
      await expect(line).toHaveText(`Mahoraga${CUT}`);
      if (time === "first") await harness.close();
    }
    const asked = server.requests.length;
    await send("Go on");
    await expect(window.getByTestId("transcript")).toContainText("Heard: Go on");
    expect(server.requests.length).toBe(asked + 1);
    expect(
      server.requests
        .at(-1)!
        .messages.map(({ content }) => content)
        .slice(-3),
    ).toEqual(["Tell me", CUT, "Go on"]);
    expect(steps(), "no step is sent again").toEqual(["freefall_act"]);
  } finally {
    await rm(hold, { force: true });
    await harness.close();
    await server.close();
    await freefall.quit();
  }
});
