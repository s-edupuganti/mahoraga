import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  createNamedThread,
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
} from "../helpers/electron-app";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);
const SCREENSHOT = resolve(__dirname, "../../../../.artifacts/mahoraga/mvp-walkthrough.png");
const THREAD_TITLE = "MVP walkthrough";
const screen = (tool: string) => `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_${tool}`;
const POINT = { tool: screen("act"), args: { lines: ["point 10 20"] } };
const CLICK = { tool: screen("act"), args: { lines: ["click 10 20"] } };

interface Task {
  readonly ask: string;
  readonly calls: readonly Extract<ScriptedReply, { readonly tool: string }>[];
  readonly answer: string;
}

const QUESTION: Task = {
  ask: "What can you do in this app?",
  calls: [],
  answer: "I can chat, run terminal commands and work with your screen.",
};
const COMMAND: Task = {
  ask: "Create a notes file.",
  calls: [{ tool: "bash", args: { command: "touch notes.txt" } }],
  answer: "Created notes.txt.",
};
const GUIDE: Task = {
  ask: "Show me where to click.",
  calls: [{ tool: screen("observe"), args: {} }, POINT],
  answer: "I pointed at the button.",
};
const TAKE_OVER: Task = {
  ask: "Take over the mouse.",
  calls: [{ tool: screen("set_mode"), args: { mode: "drive" } }],
  answer: "I am in drive mode.",
};
const DRIVE: Task = {
  ask: "Now click it for me.",
  calls: [CLICK],
  answer: "I clicked the button.",
};
const TASKS = [QUESTION, COMMAND, GUIDE, TAKE_OVER, DRIVE];

const ROWS = [
  { words: "Ran bash: touch notes.txt", tail: "bash · done", surface: "shell", mark: null },
  { words: "Looked at the screen", tail: "done", surface: "screen", mark: null },
  { words: "Pointed: point 10 20", tail: "done", surface: "screen", mark: null },
  { words: "Switched the screen to drive mode", tail: "done", surface: "screen", mark: null },
  { words: "Clicked: click 10 20", tail: "done", surface: "screen", mark: "Acts in a live app" },
] as const;
const COUNTS = "shell 1 · screen 4";

function scriptAgent(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("bash")) return { text: "Thread title" };
  if (!request.toolNames.includes(screen("act"))) return { text: "No screen tools yet." };
  let done = 0;
  let ask = "";
  for (const message of request.messages) {
    if (message.role === "user") {
      ask = message.content;
      done = 0;
    } else if (message.role === "tool") {
      done += 1;
    }
  }
  const task = TASKS.find((candidate) => ask.includes(candidate.ask));
  if (!task) return { text: "Unscripted ask." };
  return task.calls[done] ?? { text: task.answer };
}

async function send(window: Page, task: Task) {
  const composer = window.getByTestId("composer");
  await composer.fill(task.ask);
  await composer.press("Enter");
}

const toolRows = (window: Page) => window.getByTestId("transcript").locator(".timeline-tool");

const rowSnapshot = (window: Page) =>
  toolRows(window).evaluateAll((rows) =>
    rows.map((row) => ({
      surface: row.getAttribute("data-surface"),
      text: row.textContent,
      mark: row.querySelector("[data-undo-mark]")?.getAttribute("data-undo-mark") ?? null,
    })),
  );

async function expectFinishedThread(window: Page) {
  const transcript = window.getByTestId("transcript");
  for (const task of TASKS) {
    await expect(transcript).toContainText(task.ask);
    await expect(transcript).toContainText(task.answer);
  }
  const rows = toolRows(window);
  await expect(rows).toHaveCount(ROWS.length);
  for (const [index, expected] of ROWS.entries()) {
    const row = rows.nth(index);
    await expect(row.locator(".timeline-tool__label")).toHaveText(expected.words);
    await expect(row.locator(".timeline-tool__meta-inline")).toHaveText(
      `${expected.surface}${expected.mark ? `cannot be undone(${expected.mark})` : ""}${expected.tail}`,
    );
    await expect(row).toHaveAttribute("data-surface", expected.surface);
    const mark = row.locator("[data-undo-mark]");
    if (expected.mark === null) {
      await expect(mark).toHaveCount(0);
    } else {
      await expect(mark).toHaveAttribute("data-undo-mark", expected.mark);
      await expect(mark).toBeVisible();
    }
  }
  await expect(window.getByTestId("thread-surface-counts")).toHaveText(COUNTS);
}

async function openLevels(window: Page) {
  await window.keyboard.press(desktopShortcut(","));
  const surface = window.getByTestId("settings-surface");
  await surface.getByRole("button", { name: "General", exact: true }).click();
  return surface.getByRole("radiogroup", { name: "Permission level" });
}

async function closeSettings(window: Page) {
  await window.keyboard.press("Escape");
  await expect(window.getByTestId("settings-surface")).toHaveCount(0);
}

test("one thread chats, runs a command, uses the screen, and keeps it all after a restart", async () => {
  test.setTimeout(180_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-mvp-walkthrough");
  const home = await mkdtemp(join(tmpdir(), "mw-"));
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
          command: process.execPath,
          args: [MCP_FIXTURE, join(home, "markers")],
          exposure: "direct",
        },
      },
    }),
  );
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: {
        HOME: home,
        MAHORAGA_FREEFALL_APP: join(home, "Freefall.app"),
        MAHORAGA_LEVEL: undefined,
      },
    });

  try {
    let beforeQuit: Awaited<ReturnType<typeof rowSnapshot>> = [];
    const firstRun = await launch();
    try {
      const window = await firstRun.firstWindow();
      await createNamedThread(window, THREAD_TITLE);
      const transcript = window.getByTestId("transcript");
      const dialog = window.getByTestId("extension-dialog");
      const counts = window.getByTestId("thread-surface-counts");
      const rows = toolRows(window);

      await test.step("0. they choose the point level in Settings", async () => {
        const levels = await openLevels(window);
        await expect(levels.getByRole("radio", { name: "Drive" })).toBeChecked();
        await levels.getByRole("radio", { name: "Point" }).click();
        await expect(levels.getByRole("radio", { name: "Point" })).toBeChecked();
        await closeSettings(window);
      });

      await test.step("1. a plain question is answered", async () => {
        await send(window, QUESTION);
        await expect(transcript).toContainText(QUESTION.answer);
        await expect(dialog).toHaveCount(0);
        await expect(rows).toHaveCount(0);
        await expect(counts).toHaveCount(0);
      });

      await test.step("2. a command above the level is asked about, and runs after a yes", async () => {
        await send(window, COMMAND);
        await expect(window.getByRole("dialog", { name: "Allow this shell step?" })).toBeVisible();
        await expect(dialog).toContainText(
          "The command below needs the write level and you are at point.",
        );
        await expect(dialog.locator(".extension-dialog__step code")).toHaveText("touch notes.txt");
        expect(existsSync(join(workspace, "notes.txt"))).toBe(false);
        await dialog.getByTestId("extension-dialog-confirm").click();
        await expect(transcript).toContainText(COMMAND.answer);
        expect(existsSync(join(workspace, "notes.txt"))).toBe(true);
      });

      await test.step("3. a screen step in guide mode runs unasked and unmarked", async () => {
        await send(window, GUIDE);
        await expect(transcript).toContainText(GUIDE.answer);
        await expect(dialog).toHaveCount(0);
        await expect(rows).toHaveCount(3);
        await expect(rows.nth(2)).toContainText("done");
        await expect(rows.nth(2).locator("[data-undo-mark]")).toHaveCount(0);
      });

      await test.step("4. a screen step in drive mode is asked about and marked", async () => {
        const question = window.getByRole("dialog", { name: "Allow this screen step?" });
        await send(window, TAKE_OVER);
        await expect(question).toBeVisible();
        await expect(dialog).toContainText(
          "The step below needs the drive level and you are at point.",
        );
        await expect(dialog.locator(".extension-dialog__step code")).toHaveText(
          "Switch the screen to drive mode",
        );
        await dialog.getByTestId("extension-dialog-confirm").click();
        await expect(transcript).toContainText(TAKE_OVER.answer);

        await send(window, DRIVE);
        await expect(question).toBeVisible();
        await expect(dialog).toContainText(
          "The step below needs the drive level and you are at point.",
        );
        await expect(dialog.locator(".extension-dialog__step code")).toHaveText("click 10 20");
        await expect(transcript).not.toContainText(DRIVE.answer);
        await dialog.getByTestId("extension-dialog-confirm").click();
        await expect(transcript).toContainText(DRIVE.answer);
        await expect(rows.nth(4).locator('[data-undo-mark="Acts in a live app"]')).toContainText(
          "cannot be undone",
        );
      });

      await test.step("5. the header counts the shell and screen steps", async () => {
        await expect(counts).toHaveText(COUNTS);
        await expectFinishedThread(window);
        beforeQuit = await rowSnapshot(window);
      });
    } finally {
      await firstRun.close();
    }

    await test.step("6. after quitting and reopening, the thread is the same", async () => {
      const secondRun = await launch();
      try {
        const window = await secondRun.firstWindow();
        await selectSession(window, THREAD_TITLE);
        await expectFinishedThread(window);
        expect(await rowSnapshot(window)).toEqual(beforeQuit);
        const levels = await openLevels(window);
        await expect(levels.getByRole("radio", { name: "Point" })).toBeChecked();
        await closeSettings(window);
        await window.setViewportSize({ width: 1280, height: 1400 });
        await expect(window.getByText(QUESTION.answer)).toBeInViewport();
        await window.screenshot({ path: SCREENSHOT });
      } finally {
        await secondRun.close();
      }
    });
  } finally {
    await server.close();
  }
});
