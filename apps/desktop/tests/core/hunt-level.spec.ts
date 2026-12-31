import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME, type PermissionLevel } from "../../contracts/mahoraga";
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
} from "./hunt-server";

/** Stands in for Freefall: the real one would show and control this Mac's screen. */
const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);
const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/hunt-level");
const ACT = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_act`;

function scriptAgent({ messages, toolNames }: ScriptedChatRequest): ScriptedReply {
  if (!toolNames.includes("bash")) return { text: "Thread title" };
  if (messages.at(-1)?.role === "tool") return { text: "Finished." };
  return {
    both: [
      { tool: "bash", args: { command: "echo changed > first.txt" } },
      { tool: "bash", args: { command: "rm old.txt" } },
    ],
  };
}

async function openApp(level: PermissionLevel, reply: typeof scriptAgent) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-levels");
  const server = await startScriptedOpenAiServer(reply);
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
          command: process.execPath,
          args: [MCP_FIXTURE, join(userDataDir, "markers"), "picked=drive"],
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
    envOverrides: {
      HOME: userDataDir,
      MAHORAGA_FREEFALL_APP: join(userDataDir, "Freefall.app"),
    },
  });
  return {
    harness,
    workspace,
    close: async () => {
      await harness.close();
      await server.close();
    },
  };
}

test("going down to Talk while a question is open keeps the other step of that reply from running", async () => {
  await mkdir(ARTIFACTS, { recursive: true });
  const { harness, workspace, close } = await openApp("drive", scriptAgent);
  try {
    await writeFile(join(workspace, "old.txt"), "old\n");
    const window = await harness.firstWindow();
    await createNamedThread(window, "Level thread");
    await window.getByTestId("composer").fill("Go on.");
    await window.getByTestId("composer").press("Enter");
    const dialog = window.getByTestId("extension-dialog");
    await expect(dialog).toContainText("rm old.txt");
    expect(existsSync(join(workspace, "first.txt"))).toBe(false);

    // As Settings in a second window does. Hidden test windows count as closed there, which would
    // answer the question with a no first.
    await window.evaluate(() =>
      (
        window as unknown as { piApp: { setPermissionLevel(level: string): Promise<unknown> } }
      ).piApp.setPermissionLevel("talk"),
    );
    await expect(window.getByRole("button", { name: /^Talk/ })).toBeVisible();
    await window.screenshot({ path: join(ARTIFACTS, "talk.png") });
    await expect(dialog).toContainText("rm old.txt");
    expect(existsSync(join(workspace, "first.txt"))).toBe(false);
    await dialog.getByTestId("extension-dialog-cancel").click();
    await expect(window.getByTestId("transcript")).toContainText("Finished.");
    await window.screenshot({ path: join(ARTIFACTS, "after.png") });
    console.log(await window.getByTestId("transcript").locator(".timeline-tool").allInnerTexts());
    expect(await readFile(join(workspace, "old.txt"), "utf8")).toBe("old\n");
    expect(existsSync(join(workspace, "first.txt"))).toBe(false);
  } finally {
    await close();
  }
});
