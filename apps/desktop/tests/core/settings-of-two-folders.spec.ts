import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";

test("a default model chosen while one folder is open is the one another folder shows", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const folders = [await makeWorkspace("defaults-a"), await makeWorkspace("defaults-b")];
  await seedAgentDir(agentDir);
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: folders,
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    for (const [index, title] of ["Thread A", "Thread B"].entries()) {
      const { name } = await waitForWorkspaceByPath(window, folders[index] ?? "");
      await createNamedThread(window, title, { workspaceName: name });
    }
    const openModels = async () => {
      await window.keyboard.press(desktopShortcut(","));
      await window.getByRole("button", { name: "Models", exact: true }).click();
    };
    const defaultModel = window.getByLabel("Default model", { exact: true });
    const reasoning = window.getByLabel("Reasoning", { exact: true });

    await selectSession(window, "Thread A");
    await openModels();
    await expect(defaultModel).toHaveValue("openai:gpt-5.4");
    await defaultModel.selectOption("openai:gpt-4o");
    await expect(defaultModel).toHaveValue("openai:gpt-4o");
    await window.getByRole("button", { name: "Back to app", exact: true }).click();

    await selectSession(window, "Thread B");
    await openModels();
    await reasoning.selectOption("high");
    await expect(reasoning).toHaveValue("high");
    await expect(defaultModel).toHaveValue("openai:gpt-4o");
  } finally {
    await harness.close();
  }
});
