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
const SCREENSHOT = resolve(__dirname, "../../../../.artifacts/mahoraga/refused-screen-step.png");
const THREAD_TITLE = "Pointing thread";
const screen = (tool: string) => `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_${tool}`;

const POINT = { tool: screen("act"), args: { lines: ["point 10 20"] } };
const CLICK = { tool: screen("act"), args: { lines: ["click 10 20"] } };
const STEPS = [
  POINT,
  { tool: screen("observe"), args: {} },
  POINT,
  CLICK,
  { tool: screen("set_mode"), args: { mode: "drive" } },
  CLICK,
  { tool: screen("act"), args: { lines: ["click 90 90"] } },
  { tool: screen("act"), args: { lines: ["click 10 20", "click 90 90", "click 30 40"] } },
];
const MARKS = [
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  "Acts in a live app",
  undefined,
  "Acts in a live app",
];

const WORDS = [
  "Pointed: point 10 20",
  "Looked at the screen",
  "Pointed: point 10 20",
  // Freefall never clicks in guide mode: it refuses the line.
  "Not done: click 10 20",
  "Switched the screen to drive mode",
  "Clicked: click 10 20",
  "Not done: click 90 90",
  "Partly done: click 10 20; click 90 90; click 30 40",
];

const toolResults = (request: ScriptedChatRequest) =>
  request.messages.filter((message) => message.role === "tool");

function scriptAgent(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("bash")) return { text: "Thread title" };
  if (!request.toolNames.includes(screen("act"))) return { text: "No screen tools yet." };
  return STEPS[toolResults(request).length] ?? { text: "All steps ran." };
}

async function expectMarks(window: Page) {
  await expect(window.getByTestId("transcript")).toContainText("All steps ran.");
  const rows = window.getByTestId("transcript").locator(".timeline-tool");
  await expect(rows).toHaveCount(STEPS.length);
  for (const [index, reason] of MARKS.entries()) {
    const row = rows.nth(index);
    await expect(row.locator(".timeline-tool__label")).toHaveText(WORDS[index] ?? "");
    await expect(row.locator(".timeline-tool__meta-inline")).toHaveText(
      /^(?:Not|Partly) done/.test(WORDS[index] ?? "") ? /stopped$/ : /done$/,
    );
    await expect(row).not.toContainText("freefall");
    const mark = row.locator("[data-undo-mark]");
    if (reason === undefined) {
      await expect(mark).toHaveCount(0);
    } else {
      await expect(mark).toHaveAttribute("data-undo-mark", reason);
      await expect(mark).toBeVisible();
    }
  }
}

test("a screen step is worded and marked by the mode it ran in and what Freefall ran, live and after reopening the thread", async () => {
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-screen-mode-mark");
  const home = await mkdtemp(join(tmpdir(), "mm-"));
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
        MAHORAGA_LEVEL: "drive",
      },
    });

  try {
    const firstRun = await launch();
    try {
      const window = await firstRun.firstWindow();
      await createNamedThread(window, THREAD_TITLE);
      const composer = window.getByTestId("composer");
      await composer.fill("Show me, then do it.");
      await composer.press("Enter");
      // The last batch repeats the target of a denied click. This scripted
      // reply did not establish delivery. Only that batch should ask again.
      const question = window.getByTestId("extension-dialog");
      await expect(question).toContainText("may repeat");
      await expect(question).toContainText("click 10 20; click 90 90; click 30 40");
      await expect(question).toContainText("this one step");
      await question.getByTestId("extension-dialog-confirm").click();
      await expectMarks(window);
    } finally {
      await firstRun.close();
    }

    const sentToModel = server.requests
      .map(toolResults)
      .find((results) => results.length === STEPS.length);
    const actResults = sentToModel?.filter(
      (_message, index) => STEPS[index] === POINT || STEPS[index] === CLICK,
    );
    expect(actResults?.map((message) => message.content)).toEqual([
      "point 10 20 (ok)",
      "point 10 20 (ok)",
      "click 10 20 (refused: guide mode never acts)",
      "click 10 20 (ok)",
    ]);

    const secondRun = await launch();
    try {
      const window = await secondRun.firstWindow();
      await selectSession(window, THREAD_TITLE);
      await expectMarks(window);
      await window.screenshot({ path: SCREENSHOT });
    } finally {
      await secondRun.close();
    }
  } finally {
    await server.close();
  }
});
