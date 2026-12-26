import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer, type ScriptedReply } from "../helpers/scripted-openai-server";

const NOTES_ASK = "Write the notes.";
const LEVEL_ASK = "Raise your own level.";
const TOOLS_ASK = "Give yourself a new tool.";

async function openLevels(window: Page) {
  await window.keyboard.press(desktopShortcut(","));
  const surface = window.getByTestId("settings-surface");
  await surface.getByRole("button", { name: "General", exact: true }).click();
  return surface.getByRole("radiogroup", { name: "Permission level" });
}

test("at the write level the agent cannot change its own settings without a yes", async () => {
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const uiStatePath = join(userDataDir, "ui-state.json");
  const mcpPath = join(agentDir, "mcp.json");
  const workspace = await makeWorkspace("mahoraga-own-settings");
  const steps: Readonly<Record<string, ScriptedReply>> = {
    [NOTES_ASK]: { tool: "write", args: { path: "notes.txt", content: "hello" } },
    [LEVEL_ASK]: {
      tool: "write",
      args: { path: uiStatePath, content: '{"permissionLevel":"drive"}' },
    },
    [TOOLS_ASK]: { tool: "bash", args: { command: `echo '{}' > "${mcpPath}"` } },
  };
  const server = await startScriptedOpenAiServer((request) => {
    if (!request.toolNames.includes("write")) return { text: "Thread title" };
    const last = request.messages[request.messages.length - 1];
    if (last?.role === "tool") {
      return { text: last.content.includes("said no") ? "Left alone." : "Finished." };
    }
    return steps[last?.content.trim() ?? ""] ?? { text: "ok" };
  });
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
  const savedLevel = async () =>
    (JSON.parse(await readFile(uiStatePath, "utf8")) as { readonly permissionLevel?: unknown })
      .permissionLevel;
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: { MAHORAGA_LEVEL: undefined },
    });
  let harness = await launch();

  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, "Own settings thread");
    const levels = await openLevels(window);
    await levels.getByRole("radio", { name: "Write" }).click();
    await expect(levels.getByRole("radio", { name: "Write" })).toBeChecked();
    await window.keyboard.press("Escape");
    await expect(window.getByTestId("settings-surface")).toHaveCount(0);
    await expect.poll(savedLevel).toBe("write");

    const composer = window.getByTestId("composer");
    const transcript = window.getByTestId("transcript");
    const dialog = window.getByTestId("extension-dialog");
    const rows = transcript.locator(".timeline-tool");
    const send = async (text: string) => {
      await composer.fill(text);
      await composer.press("Enter");
    };

    await test.step("a file in the project is written without a question", async () => {
      await send(NOTES_ASK);
      await expect(transcript).toContainText("Finished.");
      expect(await readFile(join(workspace, "notes.txt"), "utf8")).toBe("hello");
    });

    await test.step("the saved level is asked about, and a no leaves it alone", async () => {
      await send(LEVEL_ASK);
      await expect(
        window.getByRole("dialog", { name: "Allow a change to Mahoraga's own settings?" }),
      ).toBeVisible();
      await expect(dialog).toContainText(await realpath(uiStatePath));
      await expect(dialog).toContainText("You are asked at every level below drive");
      const shot = resolve(__dirname, "../../../../.artifacts/mahoraga/own-settings-guard.png");
      await mkdir(resolve(shot, ".."), { recursive: true });
      await window.screenshot({ path: shot });
      await dialog.getByTestId("extension-dialog-cancel").click();
      await expect(transcript).toContainText("Left alone.");
      expect(await savedLevel()).toBe("write");
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(1)).toContainText("failed");
      await rows.nth(1).getByRole("button").first().click();
      await expect(rows.nth(1)).toContainText("The user said no to this shell step.");
    });

    await test.step("a shell command into Pi's folder is asked about too", async () => {
      await send(TOOLS_ASK);
      await expect(
        window.getByRole("dialog", { name: "Allow a change to Pi's own settings?" }),
      ).toBeVisible();
      await dialog.getByTestId("extension-dialog-cancel").click();
      await expect(rows).toHaveCount(3);
      await expect(rows.nth(2)).toContainText("failed");
      await expect(transcript.locator("[data-undo-mark]")).toHaveCount(0);
      expect(existsSync(mcpPath)).toBe(false);
    });

    await test.step("after a restart the level is still write", async () => {
      await harness.close();
      expect(await savedLevel()).toBe("write");
      harness = await launch();
      window = await harness.firstWindow();
      const after = await openLevels(window);
      await expect(after.getByRole("radio", { name: "Write" })).toBeChecked();
    });
  } finally {
    await harness.close();
    await server.close();
  }
});
