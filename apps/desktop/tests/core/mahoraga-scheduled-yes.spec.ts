import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import {
  fireDueScheduledTasks,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import { readOptionalLog } from "../helpers/notification-events";
import { createThread, selectSessionByTitle } from "../helpers/session-event-test-helpers";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/mahoraga-scheduled-yes");
const TASK = "Nightly notes";
const SCHEDULED_ASK = "Write tonight's notes.";
const PERSON_ASK = "I am here now, write them.";
const SCRIPT: Readonly<Record<string, readonly ScriptedReply[]>> = {
  [SCHEDULED_ASK]: [
    { tool: "write", args: { path: "tonight.txt", content: "notes\n" } },
    { tool: "bash", args: { command: "touch second.txt" } },
    { tool: "bash", args: { command: "ls" } },
    { text: "That is all I could do." },
  ],
  [PERSON_ASK]: [
    { tool: "write", args: { path: "tonight.txt", content: "notes\n" } },
    { text: "Written with your yes." },
  ],
};

function scriptAgent({ messages, toolNames }: ScriptedChatRequest): ScriptedReply {
  if (!toolNames.includes("bash")) return { text: "Thread title" };
  const asked = messages.map(({ role }) => role).lastIndexOf("user");
  const done = messages.slice(asked).filter(({ role }) => role === "tool").length;
  return SCRIPT[messages[asked]?.content ?? ""]?.[done] ?? { text: "Unscripted ask." };
}

async function openApp(answerLimitMs?: number) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-scheduled-yes");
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
  const notificationLogPath = join(userDataDir, "notifications.jsonl");
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    notificationLogPath,
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: userDataDir,
      MAHORAGA_FREEFALL_APP: join(userDataDir, "Freefall.app"),
      MAHORAGA_LEVEL: "look",
      ...(answerLimitMs === undefined
        ? {}
        : { PI_APP_TEST_SCHEDULED_ANSWER_MS: String(answerLimitMs) }),
    },
  });
  return {
    harness,
    workspace,
    /** The words of each notification about a waiting question. */
    waiting: async () =>
      (await readOptionalLog(notificationLogPath))
        .split("\n")
        .filter((line) => line.includes("Allow this"))
        .map((line) => (JSON.parse(line) as { body: string }).body),
    /** Makes the task and lets its time come; the run goes on after this returns. */
    runTask: async (threadId?: string) => {
      const window = await harness.firstWindow();
      const { selectedWorkspaceId: workspaceId } = await getDesktopState(window);
      await window.evaluate(
        async ({ title, instruction, workspaceId, threadId }) => {
          await globalThis.window.piApp?.createScheduledTask({
            title,
            instruction,
            schedule: { kind: "interval", everyMs: 60_000 },
            target: threadId
              ? { kind: "existing-thread", workspaceId, sessionId: threadId }
              : { kind: "new-thread", workspaceId },
          });
        },
        { title: TASK, instruction: SCHEDULED_ASK, workspaceId, threadId },
      );
      fireDueScheduledTasks(harness, new Date(Date.now() + 120_000).toISOString()).catch(
        () => undefined,
      );
    },
    close: async () => {
      await harness.close();
      await server.close();
    },
  };
}

const WAITING = `Scheduled task “${TASK}” is waiting for your answer: Allow this shell step?`;

test("a scheduled step nobody answers is skipped with the reason, and the run ends", async () => {
  test.setTimeout(120_000);
  const limitMs = 1_500;
  const { harness, workspace, waiting, runTask, close } = await openApp(limitMs);

  try {
    const window = await harness.firstWindow();
    await createThread(window, "Reading");
    const transcript = window.getByTestId("transcript");
    const dialog = window.getByTestId("extension-dialog");
    const composer = window.getByTestId("composer");
    const rows = transcript.locator(".timeline-tool");

    await test.step("the run ends on its own, after one question", async () => {
      await runTask();
      await expect
        .poll(async () => (await getDesktopState(window)).scheduledTasks[0]?.runs[0]?.outcome, {
          timeout: 20_000,
        })
        .toBe("started");
      expect(await waiting()).toEqual([WAITING]);
    });

    await test.step("both writes say that nobody answered, and no question is left", async () => {
      await selectSessionByTitle(window, TASK);
      await expect(transcript).toContainText("That is all I could do.");
      await expect(dialog).toHaveCount(0);
      await expect(rows).toHaveCount(3);
      for (const index of [0, 1]) {
        await expect(rows.nth(index)).toContainText("Nobody answered");
        await expect(rows.nth(index)).toHaveClass(/timeline-tool--held/);
        await expect(rows.nth(index)).not.toContainText("Do not try another way");
      }
      await expect(rows.nth(2)).toContainText("done");
      expect(existsSync(join(workspace, "tonight.txt"))).toBe(false);
      expect(existsSync(join(workspace, "second.txt"))).toBe(false);
      await window.screenshot({ path: join(ARTIFACTS, "nobody-answered.png") });
    });

    await test.step("a message from the person starts an ordinary run, which waits", async () => {
      await composer.fill(PERSON_ASK);
      await composer.press("Enter");
      await expect(window.getByRole("dialog", { name: "Allow this shell step?" })).toBeVisible();
      await window.waitForTimeout(limitMs * 2);
      await expect(dialog).toBeVisible();
      await dialog.getByTestId("extension-dialog-confirm").click();
      await expect(transcript).toContainText("Written with your yes.");
      expect(existsSync(join(workspace, "tonight.txt"))).toBe(true);
    });
  } finally {
    await close();
  }
});

test("a yes in time lets a scheduled step run, and the notification names the task", async () => {
  test.setTimeout(120_000);
  const { harness, workspace, waiting, runTask, close } = await openApp();

  try {
    const window = await harness.firstWindow();
    const { sessionRef } = await createThread(window, "Project notes");
    await createThread(window, "Reading");
    const dialog = window.getByTestId("extension-dialog");

    await runTask(sessionRef.sessionId);
    await expect.poll(waiting, { timeout: 20_000 }).toEqual([WAITING]);
    await selectSessionByTitle(window, "Project notes");
    await expect(dialog).toContainText(
      "Create “tonight.txt” with the text below. This needs the write level",
    );
    await expect(dialog.locator(".extension-dialog__step code")).toHaveText("notes");
    expect(existsSync(join(workspace, "tonight.txt"))).toBe(false);
    await dialog.getByTestId("extension-dialog-confirm").click();

    await expect(window.getByTestId("transcript")).toContainText("That is all I could do.");
    expect(existsSync(join(workspace, "tonight.txt"))).toBe(true);
    expect(existsSync(join(workspace, "second.txt"))).toBe(true);
    expect(await waiting()).toEqual([WAITING]);
  } finally {
    await close();
  }
});
