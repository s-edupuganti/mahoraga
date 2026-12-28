import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { PermissionLevel } from "../../contracts/mahoraga";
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
  return { text: "ok" };
}

async function openThread(level: PermissionLevel) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-undo-mark");
  await writeFile(join(workspace, "old-notes.txt"), "old\n");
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
    envOverrides: { MAHORAGA_LEVEL: level },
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
