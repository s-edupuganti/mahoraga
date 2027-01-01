import { existsSync } from "node:fs";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { screenGuide } from "../../electron/mahoraga/screen-guide";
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

const TOUCH_ASK = "Create the marker file.";
const DELETE_ASK = "Delete the old notes.";
const CLICK_ASK = "Press a button in Calculator.";
/** A stand-in in the workspace: the real osascript is never started. */
const CLICK_COMMAND = `./osascript <<'EOF'
tell application "System Events" to tell process "Calculator" to click button 1
EOF`;

function scriptAgent(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("bash")) return { text: "Thread title" };
  const last = request.messages[request.messages.length - 1];
  if (last?.role === "tool") {
    return { text: last.content.includes("said no") ? "Left alone." : "Finished." };
  }
  const ask =
    [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "";
  if (ask.includes(TOUCH_ASK)) return { tool: "bash", args: { command: "touch marker.txt" } };
  if (ask.includes(DELETE_ASK)) return { tool: "bash", args: { command: "rm old-notes.txt" } };
  if (ask.includes(CLICK_ASK)) return { tool: "bash", args: { command: CLICK_COMMAND } };
  return { text: "ok" };
}

async function openThread(level: PermissionLevel) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-undo-mark");
  await writeFile(join(workspace, "old-notes.txt"), "old\n");
  await writeFile(join(workspace, "osascript"), "#!/bin/sh\ncat > clicked.txt\n");
  await chmod(join(workspace, "osascript"), 0o755);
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
    // Without an app to start, so there is no screen.
    envOverrides: { MAHORAGA_LEVEL: level, MAHORAGA_SCREEN_DRIVER: "freefall" },
  });
  return {
    harness,
    workspace,
    requests: server.requests,
    close: async () => {
      await harness.close();
      await server.close();
    },
  };
}

test("a deleting command is marked as one that cannot be undone, and a harmless one is not", async () => {
  test.setTimeout(120_000);
  const { harness, workspace, close } = await openThread("write");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Undo mark thread");
    const composer = window.getByTestId("composer");
    const rows = window.getByTestId("transcript").locator(".timeline-tool");

    await composer.fill(TOUCH_ASK);
    await composer.press("Enter");
    await expect(rows).toHaveCount(1);
    await expect(rows.nth(0)).toContainText("done");
    expect(existsSync(join(workspace, "marker.txt"))).toBe(true);
    await expect(rows.nth(0).locator("[data-undo-mark]")).toHaveCount(0);

    await composer.fill(DELETE_ASK);
    await composer.press("Enter");
    await window.getByTestId("extension-dialog-confirm").click();
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(1).locator(".timeline-tool__meta-inline")).toHaveText(/ done$/);
    expect(existsSync(join(workspace, "old-notes.txt"))).toBe(false);
    const mark = rows.nth(1).locator('[data-undo-mark="Deletes files"]');
    await expect(mark).toBeVisible();
    await expect(mark).toContainText("cannot be undone");
    await expect(mark).toHaveAttribute("title", "Deletes files");
    await expect(rows.nth(1).getByRole("button")).toHaveAccessibleName(
      /cannot be undone \(Deletes files\)/,
    );
    await expect(rows.nth(0).locator("[data-undo-mark]")).toHaveCount(0);
  } finally {
    await close();
  }
});

test("a deleting command the user said no to is not marked", async () => {
  test.setTimeout(120_000);
  const { harness, workspace, close } = await openThread("look");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Undo mark thread");
    const composer = window.getByTestId("composer");
    const transcript = window.getByTestId("transcript");
    const row = transcript.locator(".timeline-tool");

    await composer.fill(DELETE_ASK);
    await composer.press("Enter");
    await window.getByTestId("extension-dialog").getByTestId("extension-dialog-cancel").click();
    await expect(transcript).toContainText("Left alone.");
    await expect(row).toContainText("failed");
    expect(existsSync(join(workspace, "old-notes.txt"))).toBe(true);
    await expect(row.locator("[data-undo-mark]")).toHaveCount(0);
  } finally {
    await close();
  }
});

test("without the screen, the agent is told so, and a script that clicks asks for the drive level", async () => {
  test.setTimeout(120_000);
  const { harness, workspace, requests, close } = await openThread("write");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "No screen thread");
    const composer = window.getByTestId("composer");
    const dialog = window.getByTestId("extension-dialog");
    const row = window.getByTestId("transcript").locator(".timeline-tool");

    await composer.fill(CLICK_ASK);
    await composer.press("Enter");
    await expect(window.getByRole("dialog", { name: "Allow this shell step?" })).toBeVisible();
    await expect(dialog).toContainText("needs the drive level and you are at write.");
    expect(existsSync(join(workspace, "clicked.txt"))).toBe(false);
    const asked = requests.find(({ toolNames }) => toolNames.includes("bash"));
    expect(asked?.messages.map(({ content }) => content).join("\n")).toContain(
      screenGuide("write", ["bash"]),
    );

    await dialog.getByTestId("extension-dialog-confirm").click();
    await expect(row.locator(".timeline-tool__meta-inline")).toHaveText(/ done$/);
    expect(existsSync(join(workspace, "clicked.txt"))).toBe(true);
    await expect(row).toHaveAttribute("data-surface", "shell");
    await expect(row.locator('[data-undo-mark="Acts in a live app"]')).toBeVisible();
    await expect(window.getByTestId("thread-surface-counts")).toHaveText("shell 1");
  } finally {
    await close();
  }
});
