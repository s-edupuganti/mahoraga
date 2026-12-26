import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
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

const FIRST_ASK = "Create the first marker file.";
const SECOND_ASK = "Create the second marker file.";

function scriptAgent(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("bash")) return { text: "Thread title" };
  const last = request.messages[request.messages.length - 1];
  if (last?.role === "tool") {
    return { text: last.content.includes("said no") ? "Left alone." : "Created." };
  }
  const ask =
    [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "";
  if (ask.includes(FIRST_ASK)) return { tool: "bash", args: { command: "touch first.txt" } };
  if (ask.includes(SECOND_ASK)) return { tool: "bash", args: { command: "touch second.txt" } };
  return { text: "ok" };
}

test("at the look level a shell write asks first, and the yes ends with the task", async () => {
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-levels");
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
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { MAHORAGA_LEVEL: "look" },
  });

  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Levels thread");
    const composer = window.getByTestId("composer");
    const transcript = window.getByTestId("transcript");
    const dialog = window.getByTestId("extension-dialog");
    const surfaceCounts = window.getByTestId("thread-surface-counts");

    await test.step("a yes lets the command run", async () => {
      await expect(surfaceCounts).toHaveCount(0);
      await composer.fill(FIRST_ASK);
      await composer.press("Enter");
      await expect(window.getByRole("dialog", { name: "Allow this shell step?" })).toBeVisible();
      await expect(dialog).toContainText(
        "“touch first.txt” needs the write level and you are at look.",
      );
      expect(existsSync(join(workspace, "first.txt"))).toBe(false);
      await dialog.getByTestId("extension-dialog-confirm").click();
      await expect(dialog).toHaveCount(0);
      await expect(transcript).toContainText("Created.");
      await expect(transcript.locator('.timeline-tool[data-surface="shell"]')).toContainText(
        "shell",
      );
      expect(existsSync(join(workspace, "first.txt"))).toBe(true);
      await expect(surfaceCounts).toHaveText("shell 1");
    });

    await test.step("the next task asks again, and a no leaves the file uncreated", async () => {
      await composer.fill(SECOND_ASK);
      await composer.press("Enter");
      await expect(window.getByRole("dialog", { name: "Allow this shell step?" })).toBeVisible();
      await expect(dialog).toContainText("touch second.txt");
      await dialog.getByTestId("extension-dialog-cancel").click();
      await expect(dialog).toHaveCount(0);
      await expect(transcript).toContainText("Left alone.");
      expect(existsSync(join(workspace, "second.txt"))).toBe(false);
    });
  } finally {
    await harness.close();
    await server.close();
  }
});
