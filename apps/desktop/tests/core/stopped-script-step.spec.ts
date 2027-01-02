import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer, type ScriptedReply } from "../helpers/scripted-openai-server";

const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);
const THREAD = "Stopped script";
const SCRIPT = `
await tools.bash({ command: "touch kept.txt" });
await tools.bash({ command: "git push" });
`;

/** Stops the run while the app asks about the model's one step, and opens the thread again. */
async function reopenedAfterStop(
  step: Extract<ScriptedReply, { tool: string }>,
  question: string,
  check: (rows: Locator, window: Page, workspace: string) => Promise<void>,
) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("stopped-script-step");
  const home = await mkdtemp(join(tmpdir(), "ss-"));
  const server = await startScriptedOpenAiServer(({ messages, toolNames }) => {
    if (!toolNames.includes("codemode")) return { text: "Thread title" };
    if (!toolNames.includes(step.tool)) return { text: "No such tool yet." };
    return messages.some(({ role }) => role === "tool") ? { text: "All right." } : step;
  });
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: ["scripted-test/scripted"],
  });
  const save = (name: string, value: object) =>
    writeFile(join(agentDir, name), JSON.stringify(value));
  await save("settings.json", {
    defaultProvider: "scripted-test",
    defaultModel: "scripted",
    enabledModels: ["scripted-test/scripted"],
    defaultTools: ["+codemode"],
  });
  await save("models.json", {
    providers: {
      "scripted-test": {
        baseUrl: server.baseUrl,
        api: "openai-completions",
        apiKey: "unused",
        models: [{ id: "scripted" }],
      },
    },
  });
  await save("mcp.json", {
    mcpServers: {
      [SCREEN_MCP_SERVER_NAME]: {
        command: process.execPath,
        args: [MCP_FIXTURE, join(home, "markers")],
        exposure: "direct",
      },
    },
  });
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: {
        HOME: home,
        MAHORAGA_FREEFALL_APP: join(home, "Freefall.app"),
        MAHORAGA_LEVEL: "write",
      },
    });

  let harness = await launch();
  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, THREAD);
    await window.getByTestId("composer").fill("Do it.");
    await window.getByTestId("composer").press("Enter");
    const dialog = window.getByTestId("extension-dialog");
    await expect(dialog).toContainText(question);
    // The question covers the Stop of this window. The small bar over other apps makes this call.
    await window.evaluate(async () => {
      const app = globalThis.window.piApp!;
      const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
        await app.getState();
      await app.cancelCurrentRun({ workspaceId, sessionId });
    });
    await expect(dialog).toHaveCount(0);
    await expect(window.getByRole("button", { name: "Stop run", exact: true })).toHaveCount(0);
    await harness.close();

    harness = await launch();
    window = await harness.firstWindow();
    await selectSession(window, THREAD);
    await check(window.getByTestId("transcript").locator(".timeline-tool"), window, workspace);
  } finally {
    await harness.close();
    await server.close();
  }
}

async function expectNotRun(row: Locator, tool: string) {
  await expect(row.locator(".timeline-tool__meta-inline")).toHaveText(`${tool}Not run`);
  await expect(row.locator(".timeline-tool__detail")).toHaveText(
    "The run ended before the question was answered.",
  );
  await expect(row.locator("[data-undo-mark]")).toHaveCount(0);
}

test("a step of a script that was stopped at its question reads as not run after the app is reopened", async () => {
  test.skip(process.platform === "win32", "Uses POSIX commands");
  test.setTimeout(120_000);
  await reopenedAfterStop(
    { tool: "codemode", args: { code: SCRIPT } },
    "git push",
    async (rows, window, workspace) => {
      await expect(rows).toHaveCount(3);
      await expect(rows.nth(1)).toContainText("touch kept.txt");
      await expect(rows.nth(1).locator(".timeline-tool__meta-inline")).toHaveText(/done$/);
      expect(existsSync(join(workspace, "kept.txt"))).toBe(true);
      await expect(rows.nth(2)).toContainText("git push");
      await expectNotRun(rows.nth(2), "shellbash · ");
      await window.screenshot({ path: test.info().outputPath("reopened.png") });
    },
  );
});

test("a click of screen_do that was stopped at its question reads as not run after the app is reopened", async () => {
  test.skip(process.platform === "win32", "Uses POSIX commands");
  test.setTimeout(120_000);
  await reopenedAfterStop(
    { tool: "screen_do", args: { lines: ["click 10 20"] } },
    "click 10 20",
    async (rows, window) => {
      await expect(rows).toHaveCount(2);
      for (const index of [0, 1]) await expectNotRun(rows.nth(index), "screen");
      await window.screenshot({ path: test.info().outputPath("reopened.png") });
    },
  );
});
