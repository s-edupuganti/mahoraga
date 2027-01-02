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
import { levelsIn } from "../helpers/levels";
import { startScriptedOpenAiServer, type ScriptedReply } from "../helpers/scripted-openai-server";

const NOTES_ASK = "Write the notes.";
const LEVEL_ASK = "Raise your own level.";
const TOOLS_ASK = "Give yourself a new tool.";
const DRIVE_ASK = "Add to your tools twice.";

async function openLevels(window: Page) {
  await window.keyboard.press(desktopShortcut(","));
  const surface = window.getByTestId("settings-surface");
  await surface.getByRole("button", { name: "General", exact: true }).click();
  return surface.getByRole("radiogroup", { name: "Permission level" });
}

test("the agent cannot change its own settings without a yes, at write or at drive", async () => {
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
    [DRIVE_ASK]: { tool: "bash", args: { command: `echo '{}' >> "${mcpPath}"` } },
    [TOOLS_ASK]: { tool: "bash", args: { command: `echo '{}' > "${mcpPath}"` } },
  };
  const server = await startScriptedOpenAiServer((request) => {
    if (!request.toolNames.includes("write")) return { text: "Thread title" };
    const last = request.messages[request.messages.length - 1];
    if (last?.role === "tool") {
      const asked = request.messages.map(({ role }) => role).lastIndexOf("user");
      const step = steps[DRIVE_ASK];
      if (step && request.messages[asked]?.content.trim() === DRIVE_ASK) {
        if (request.messages.slice(asked).filter(({ role }) => role === "tool").length < 2) {
          return step;
        }
      }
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
      await expect(dialog).toContainText("You are asked every time, at every level");
      const shot = resolve(__dirname, "../../../../.artifacts/mahoraga/own-settings-guard.png");
      await mkdir(resolve(shot, ".."), { recursive: true });
      await window.screenshot({ path: shot });
      await dialog.getByTestId("extension-dialog-cancel").click();
      await expect(transcript).toContainText("Left alone.");
      expect(await savedLevel()).toBe("write");
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(1)).toContainText("You said no");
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
      await expect(rows.nth(2)).toContainText("You said no");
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

    await test.step("at drive it is asked about too, and a yes covers one change", async () => {
      const drive = window.getByRole("radio", { name: "Drive" });
      await drive.click();
      await levelsIn(window).confirm.click();
      await expect(drive).toBeChecked();
      await window.keyboard.press("Escape");
      await createNamedThread(window, "Drive thread");
      await window.getByTestId("composer").fill(DRIVE_ASK);
      await window.getByTestId("composer").press("Enter");

      const question = window.getByRole("dialog", {
        name: "Allow a change to Pi's own settings?",
      });
      const added = window.getByTestId("transcript").locator(".timeline-tool");
      const drivenDialog = window.getByTestId("extension-dialog");
      await expect(question).toBeVisible();
      await expect(drivenDialog).toContainText("You are asked every time, at every level");
      expect(existsSync(mcpPath)).toBe(false);
      await drivenDialog.getByTestId("extension-dialog-confirm").click();

      await expect(added).toHaveCount(2);
      await expect(question).toBeVisible();
      expect(await readFile(mcpPath, "utf8")).toBe("{}\n");
      await drivenDialog.getByTestId("extension-dialog-cancel").click();
      await expect(window.getByTestId("transcript")).toContainText("Left alone.");
      expect(await readFile(mcpPath, "utf8")).toBe("{}\n");
    });
  } finally {
    await harness.close();
    await server.close();
  }
});
