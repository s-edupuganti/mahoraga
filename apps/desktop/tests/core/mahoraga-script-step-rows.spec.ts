import { existsSync } from "node:fs";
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
const THREAD_TITLE = "Script thread";
const ACT = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_act`;
const SCRIPT = `
await tools.bash({ command: "touch from-script.txt" });
await tools.${ACT}({ lines: ["click 10 20"] });
try { await tools.bash({ command: "cat missing.txt" }); } catch {}
return "script finished";
`;
const ROWS = [
  { surface: "chat", text: "codemode · done" },
  { surface: "shell", text: "bash · done" },
  { surface: "screen", text: "Screen step: click 10 20" },
  { surface: "shell", text: "bash · failed" },
];

function scriptAgent(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("codemode")) return { text: "Thread title" };
  if (!request.toolNames.includes(ACT)) return { text: "No screen tools yet." };
  return request.messages.some((message) => message.role === "tool")
    ? { text: "All steps ran." }
    : { tool: "codemode", args: { code: SCRIPT } };
}

async function expectRows(window: Page) {
  await expect(window.getByTestId("transcript")).toContainText("All steps ran.");
  const rows = window.getByTestId("transcript").locator(".timeline-tool");
  await expect(rows).toHaveCount(ROWS.length);
  for (const [index, { surface, text }] of ROWS.entries()) {
    const row = rows.nth(index);
    await expect(row).toHaveAttribute("data-surface", surface);
    await expect(row.locator(".timeline-tool__surface")).toHaveText(surface);
    await expect(row).toContainText(text);
  }
  await expect(rows.nth(1)).toContainText("touch from-script.txt");
  await expect(rows.nth(2).locator(".timeline-tool__meta-inline")).toHaveText(/done$/);
  await expect(window.getByTestId("thread-surface-counts")).toHaveText(/^shell 2\W*screen 1$/);
}

test("the steps a script runs are rows of their own, live and after reopening the thread", async () => {
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-script-step-rows");
  const home = await mkdtemp(join(tmpdir(), "ms-"));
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
      await composer.fill("Do it with a script.");
      await composer.press("Enter");
      await expectRows(window);
      expect(existsSync(join(workspace, "from-script.txt"))).toBe(true);
    } finally {
      await firstRun.close();
    }

    const secondRun = await launch();
    try {
      const window = await secondRun.firstWindow();
      await selectSession(window, THREAD_TITLE);
      await expectRows(window);
      await window.screenshot({ path: test.info().outputPath("script-step-rows.png") });
    } finally {
      await secondRun.close();
    }
  } finally {
    await server.close();
  }
});
