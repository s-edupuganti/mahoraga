import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  createNamedThread,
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
const SCREENSHOT = resolve(__dirname, "../../../../.artifacts/mahoraga/inner-step-mode-kept.png");
const THREAD_TITLE = "Scripted screen thread";
const screen = (tool: string) => `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_${tool}`;
const SCRIPT = `
await tools.${screen("set_mode")}({ mode: "guide" });
await tools.${screen("act")}({ lines: ["point 10 20"] });
await tools.${screen("set_mode")}({ mode: "drive" });
await tools.${screen("act")}({ lines: ["click 10 20"] });
await tools.${screen("act")}({ lines: ["click 90 90"] });
await tools.bash({ command: "cp -f source.txt copy.txt # " + "x".repeat(9000) });
return "script finished";
`;
const ROWS = [
  { words: "Switched the screen to guide mode", ends: "done" },
  { words: "Pointed: point 10 20", ends: "done" },
  { words: "Switched the screen to drive mode", ends: "done" },
  { words: "Clicked: click 10 20", ends: "done", mark: "Acts in a live app" },
  { words: "Not done: click 90 90", ends: "stopped" },
];

function scriptAgent(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("codemode")) return { text: "Thread title" };
  if (!request.toolNames.includes(screen("act"))) return { text: "No screen tools yet." };
  return request.messages.some((message) => message.role === "tool")
    ? { text: "All steps ran." }
    : { tool: "codemode", args: { code: SCRIPT } };
}

async function expectRows(window: Page) {
  await expect(window.getByTestId("transcript")).toContainText("All steps ran.");
  const shell = window.getByTestId("transcript").locator('.timeline-tool[data-surface="shell"]');
  await expect(shell.locator(".timeline-tool__meta-inline")).toHaveText(/done$/);
  await expect(shell.locator("[data-undo-mark]")).toHaveAttribute(
    "data-undo-mark",
    "May overwrite files",
  );
  await expect(shell.locator("[data-undo-mark]")).toBeVisible();
  const rows = window.getByTestId("transcript").locator('.timeline-tool[data-surface="screen"]');
  await expect(rows).toHaveCount(ROWS.length);
  for (const [index, { words, ends, mark }] of ROWS.entries()) {
    const row = rows.nth(index);
    await expect(row.locator(".timeline-tool__label")).toHaveText(words);
    await expect(row.locator(".timeline-tool__meta-inline")).toHaveText(new RegExp(`${ends}$`));
    const undoMark = row.locator("[data-undo-mark]");
    if (mark === undefined) {
      await expect(undoMark).toHaveCount(0);
    } else {
      await expect(undoMark).toHaveAttribute("data-undo-mark", mark);
      await expect(undoMark).toBeVisible();
    }
  }
}

test("screen steps and a shell command over 8 KiB keep their marks after the app is quit and reopened", async () => {
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-inner-step-mode");
  await writeFile(join(workspace, "source.txt"), "fixture");
  const home = await mkdtemp(join(tmpdir(), "mi-"));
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
      defaultTools: ["+codemode"],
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
        MAHORAGA_LEVEL: "drive",
      },
    });

  try {
    const firstRun = await launch();
    try {
      const window = await firstRun.firstWindow();
      await createNamedThread(window, THREAD_TITLE);
      const composer = window.getByTestId("composer");
      await composer.fill("Show me, then do it, with a script.");
      await composer.press("Enter");
      await expectRows(window);
    } finally {
      await firstRun.close();
    }

    const secondRun = await launch();
    try {
      const window = await secondRun.firstWindow();
      await selectSession(window, THREAD_TITLE);
      await expectRows(window);
      await window.screenshot({ path: SCREENSHOT });
    } finally {
      await secondRun.close();
    }
  } finally {
    await server.close();
  }
});
