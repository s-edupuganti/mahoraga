import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

const UNKNOWN =
  "No result was saved for this step, so it is not known whether it ran. Check before doing it again.";
const UNANSWERED = "No answer was saved for this message.";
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

/** What Force Quit does. */
async function forceQuit(harness: DesktopHarness) {
  const app = harness.electronApp.process();
  const gone = once(app, "exit");
  app.kill("SIGKILL");
  await gone;
}

test("a command that was running at a force quit is unclear, for the person and the model", async () => {
  test.skip(process.platform === "win32", "Uses a POSIX shell command");
  // It runs until the test lets it go, whether the app is still there or not.
  const wait = "for i in $(seq 300); do [ -e go.txt ] && break; sleep 0.1; done";
  const COMMAND = `truncate -s 0 old.txt; echo sent >> effect.txt; ${wait}`;
  const { server, workspace, agentDir, launch } = await setUp("lost-command", ({ messages }) => {
    const said = messages.at(-1)?.content;
    // Some models use an ID again.
    const id = "call_0";
    if (said === "Send it") return { tool: "bash", args: { command: COMMAND }, id };
    if (said === "Look") return { tool: "bash", args: { command: "echo looked" }, id };
    return { text: said?.trim() === "looked" ? "I have looked." : "I will check first." };
  });
  let harness = await launch();
  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, "Lost command");
    await window.getByTestId("composer").fill("Send it");
    await window.getByTestId("composer").press("Enter");
    const effect = join(workspace, "effect.txt");
    await expect.poll(() => existsSync(effect), { timeout: 20_000 }).toBe(true);
    await forceQuit(harness);
    await writeFile(join(workspace, "go.txt"), "");

    harness = await launch();
    window = await harness.firstWindow();
    const row = window.locator(".timeline-tool");
    await expect(row).toContainText("Run bash: truncate -s 0 old.txt");
    await expect(row).toContainText("bash · unclear");
    await expect(row).toContainText(UNKNOWN);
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
    expect(told.map(({ content }) => content)).toEqual([UNKNOWN]);
    expect(await readFile(effect, "utf8")).toBe("sent\n");

    await window.getByTestId("composer").fill("Look");
    await window.getByTestId("composer").press("Enter");
    await expect(window.getByTestId("transcript")).toContainText("I have looked.");
    const checkBoth = async () => {
      const rows = window.locator(".timeline-tool");
      await expect(rows).toHaveCount(2);
      await expect(rows.first()).toContainText("Run bash: truncate -s 0 old.txt");
      await expect(rows.first()).toContainText("bash · unclear");
      await expect(rows.last()).toContainText("Ran bash: echo looked");
      await expect(rows.last()).not.toContainText("unclear");
    };
    await checkBoth();

    // When its extensions start slowly, a message stands there for a while before its run begins.
    await harness.close();
    await mkdir(join(agentDir, "extensions"), { recursive: true });
    await writeFile(
      join(agentDir, "extensions", "slow.ts"),
      `export default (pi) => {
        pi.on("session_start", () => new Promise((go) => setTimeout(go, 6_000)));
      };`,
    );
    harness = await launch();
    window = await harness.firstWindow();
    await checkBoth();
    await window.getByTestId("composer").fill("And now?");
    await window.getByTestId("composer").press("Enter");
    const transcript = window.getByTestId("transcript");
    await expect(transcript).toContainText("And now?");
    for (let look = 0; look < 15; look += 1) {
      expect(await window.getByTestId("timeline-unanswered").count(), `look ${look}`).toBe(0);
      await window.waitForTimeout(200);
    }
  } finally {
    await harness.close();
    await server.close();
  }
});

test("after a force quit nothing is claimed of a screen step, a question and an answer", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(120_000);
  const home = await mkdtemp(join(tmpdir(), "ls-"));
  const freefall = await makeFreefall(home, { mcp: ["picked=drive", "record-tools"] });
  await freefall.allow();
  const steps = () => {
    const file = join(freefall.markerDir, "tools.txt");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  };
  const { server, workspace, launch } = await setUp(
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
      await expect(row).toContainText(UNKNOWN);
      await expect(row).toContainText("cannot be undone");
      await expect(row).not.toContainText("failed");
      await selectSession(window, "Asked step");
      await expect(row).toContainText(UNKNOWN);
      await expect(row).toContainText("Run bash: rm kept.txt");
      expect(existsSync(kept)).toBe(true);
      await selectSession(window, "Cut answer");
      const line = window.getByTestId("timeline-unanswered");
      await expect(line).toHaveText(UNANSWERED);
      await expect(line).toBeVisible();
      if (time === "first") await harness.close();
    }
    const asked = server.requests.length;
    await send("Go on");
    await expect(window.getByTestId("transcript")).toContainText("Heard: Go on");
    await expect(window.getByTestId("timeline-unanswered")).toHaveCount(0);
    expect(server.requests.length).toBe(asked + 1);
    const told = server.requests.at(-1)!.messages.slice(-2);
    expect(told.map(({ content }) => content)).toEqual(["Tell me", "Go on"]);
    expect(steps(), "no step is sent again").toEqual(["freefall_act"]);
  } finally {
    await rm(hold, { force: true });
    await harness.close();
    await server.close();
    await freefall.quit();
  }
});
