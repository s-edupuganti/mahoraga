import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  pasteTinyPng,
  seedAgentDir,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

test("a thread in a folder with a long Chinese name sends messages and keeps a picture", async () => {
  test.setTimeout(90_000);
  const server = await startScriptedOpenAiServer(async () => ({ text: "Answer." }));
  const userDataDir = await makeUserDataDir();
  const agentDir = await mkdtemp(join(userDataDir, "agent-"));
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "scripted-test", defaultModel: "scripted" }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "scripted-test": {
          baseUrl: server.baseUrl,
          api: "openai-completions",
          apiKey: "unused",
          models: [{ id: "scripted", input: ["text", "image"] }],
        },
      },
    }),
  );
  const workspace = join(await makeWorkspace("long-names"), "客户项目", "产品设计与开发");
  await mkdir(workspace, { recursive: true });
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
    });
  let app = await launch();
  try {
    let window = await app.firstWindow();
    await createNamedThread(window, "Long names");
    const box = window.getByTestId("composer");
    await box.fill("Hello");
    await box.press("Enter");
    await expect(window.getByTestId("transcript")).toContainText("Answer.");
    await expect(window.getByTestId("composer-error-banner")).toHaveCount(0);

    await pasteTinyPng(window);
    await expect(window.locator(".composer-attachment")).toHaveCount(1);
    await app.close();

    app = await launch();
    window = await app.firstWindow();
    await expect(window.locator(".composer-attachment")).toHaveCount(1);
  } finally {
    await app.close();
    await server.close();
  }
});
