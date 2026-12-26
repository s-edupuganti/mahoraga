import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

const FREEFALL_PYTHON = "/Applications/Freefall.app/Contents/Resources/brain/python/bin/python3";
const FREEFALL_OPEN =
  spawnSync("/usr/bin/pgrep", ["-f", "^/Applications/Freefall.app/Contents/MacOS/Freefall"])
    .status === 0;
const OBSERVE = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_observe`;
const SET_MODE = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_set_mode`;
const LOOK_ASK = "Look at the screen.";
const DRIVE_ASK = "Take over the mouse.";

function scriptAgent(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("bash")) return { text: "Thread title" };
  const last = request.messages[request.messages.length - 1];
  if (last?.role === "tool") {
    if (last.content.includes("said no")) return { text: "Left the mouse alone." };
    return { text: /"mode":/.test(last.content) ? "Saw the screen." : `Odd: ${last.content}` };
  }
  if (!request.toolNames.includes(OBSERVE)) return { text: "No screen tools yet." };
  const ask =
    [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "";
  if (ask.includes(LOOK_ASK)) return { tool: OBSERVE, args: {} };
  if (ask.includes(DRIVE_ASK)) return { tool: SET_MODE, args: { mode: "drive" } };
  return { text: "ok" };
}

test("with Freefall installed, looking passes at the look level and driving asks first", async () => {
  test.skip(!existsSync(FREEFALL_PYTHON), "Freefall is not installed in /Applications");
  test.skip(!FREEFALL_OPEN, "Freefall is not open, so it has no screen to show");
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-freefall");
  const server = await startScriptedOpenAiServer(scriptAgent);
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
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  await writeFile(
    join(agentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        [SCREEN_MCP_SERVER_NAME]: {
          command: FREEFALL_PYTHON,
          args: ["-m", "freefall", "mcp"],
          exposure: "direct",
        },
      },
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { MAHORAGA_LEVEL: "look" },
  });

  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Screen thread");
    const composer = window.getByTestId("composer");
    const transcript = window.getByTestId("transcript");
    const dialog = window.getByTestId("extension-dialog");

    await test.step("looking at the screen needs no question", async () => {
      await expect(async () => {
        await composer.fill(LOOK_ASK);
        await composer.press("Enter");
        await expect(transcript).toContainText("Saw the screen.", { timeout: 10_000 });
      }).toPass({ timeout: 60_000 });
      await expect(dialog).toHaveCount(0);
    });

    await test.step("switching to drive mode asks, and a no leaves the mode alone", async () => {
      await composer.fill(DRIVE_ASK);
      await composer.press("Enter");
      await expect(window.getByRole("dialog", { name: "Allow this screen step?" })).toBeVisible();
      await expect(dialog).toContainText(
        "“Switch the screen to drive mode” needs the drive level and you are at look.",
      );
      await dialog.getByTestId("extension-dialog-cancel").click();
      await expect(dialog).toHaveCount(0);
      await expect(transcript).toContainText("Left the mouse alone.");
    });
  } finally {
    await harness.close();
    await server.close();
  }
});
