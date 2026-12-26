import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/freefall-practice-mode");
const screen = (tool: string) => `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_${tool}`;

test("setup and the thread say when Freefall can only practise", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("freefall-practice-mode");
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  freefall.setMode("dry-run");
  const server = await startScriptedOpenAiServer((request) => {
    if (!request.toolNames.includes(screen("act"))) return { text: "Thread title" };
    const steps = request.messages.filter((message) => message.role === "tool").length;
    if (steps === 0) return { tool: screen("set_mode"), args: { mode: "dry-run" } };
    if (steps < 3) return { tool: screen("act"), args: { lines: ["click 10 20"] } };
    return { text: "Tried it twice." };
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
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: home,
      MAHORAGA_FREEFALL_APP: freefall.appPath,
      MAHORAGA_LEVEL: "drive",
      MAHORAGA_SETUP: "1",
    },
  });

  try {
    const window = await harness.firstWindow();
    const setup = window.getByTestId("setup");
    const practising = setup.getByText(/^Freefall is in practice mode/);
    const ready = setup.getByText("Ready. Your chats can use the screen.");

    await test.step("setup says it, and what to do, until Freefall can act", async () => {
      await window.getByRole("button", { name: "Settings", exact: true }).click();
      const settings = window.getByTestId("settings-surface");
      await settings.getByRole("button", { name: "General", exact: true }).click();
      await settings.getByRole("button", { name: "Open setup" }).click();
      await expect(practising).toBeVisible({ timeout: 20_000 });
      await expect(practising).toContainText("choose a real model");
      await expect(ready).toHaveCount(0);
      await expect(setup.getByRole("button", { name: "Open Freefall" })).toBeVisible();
      await practising.scrollIntoViewIfNeeded();
      await window.screenshot({ path: join(ARTIFACTS, "setup.png") });
      freefall.setMode("background");
      await expect(ready).toBeVisible({ timeout: 20_000 });
      await expect(practising).toHaveCount(0);
      await setup.getByRole("button", { name: "Start chatting" }).click();
    });

    await test.step("the thread says it once", async () => {
      await createNamedThread(window, "Practice thread");
      const composer = window.getByTestId("composer");
      await composer.fill("Click it.");
      await composer.press("Enter");
      const notice = window.getByTestId("extension-notice");
      await expect(notice).toContainText("practice mode");
      await window.screenshot({ path: join(ARTIFACTS, "thread.png") });
      await expect(window.getByTestId("transcript")).toContainText("Tried it twice.");
      await expect(notice).toHaveCount(1);
    });
  } finally {
    await harness.close();
    await server.close();
    await freefall.quit();
  }
});
