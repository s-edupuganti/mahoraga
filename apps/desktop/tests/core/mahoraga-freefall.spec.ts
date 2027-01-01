import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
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

/** Stands in for Freefall: the real one would show and control this Mac's screen. */
const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);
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

for (const driver of ["freefall", "builtin"]) {
  test(`a server named freefall in the person's own mcp.json stays theirs with ${driver}: looking passes at the look level and driving asks first`, async () => {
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
    const mcpJson = join(agentDir, "mcp.json");
    await writeFile(
      mcpJson,
      JSON.stringify({
        mcpServers: {
          [SCREEN_MCP_SERVER_NAME]: {
            command: process.execPath,
            args: [MCP_FIXTURE, join(userDataDir, "markers")],
            exposure: "direct",
          },
        },
      }),
    );
    const written = await readFile(mcpJson, "utf8");
    const harness = await launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: { MAHORAGA_LEVEL: "look", MAHORAGA_SCREEN_DRIVER: driver },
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
          "The step below needs the drive level and you are at look.",
        );
        await expect(dialog.locator(".extension-dialog__step code")).toHaveText(
          "Switch the screen to drive mode",
        );
        await dialog.getByTestId("extension-dialog-cancel").click();
        await expect(dialog).toHaveCount(0);
        await expect(transcript).toContainText("Left the mouse alone.");
      });

      // Beside it, the driver inside Mahoraga is offered only when it is the one in use.
      const asked = server.requests.filter(({ toolNames }) => toolNames.includes("bash"));
      const offered = asked.at(-1)?.toolNames ?? [];
      expect(offered).toContain(OBSERVE);
      expect(offered.includes(builtInScreenToolName("start_session"))).toBe(driver === "builtin");
      expect(await readFile(mcpJson, "utf8")).toBe(written);
    } finally {
      await harness.close();
      await server.close();
    }
  });
}
