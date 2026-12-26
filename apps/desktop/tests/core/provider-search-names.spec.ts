import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";

test("provider search finds a company by the names of its models", async ({}, testInfo) => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace("provider-search-names-workspace");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });

  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    scrubProviderEnv: true,
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await window.keyboard.press(desktopShortcut(","));
    await expect(window.getByTestId("settings-surface")).toBeVisible();
    await window.getByRole("button", { name: "Providers", exact: true }).click();

    const search = window.getByLabel("Search providers");
    const available = window.getByTestId("settings-available-providers");
    const titles = available.locator(".settings-row__title");

    for (const [query, title] of [
      ["Gemini", "Google"],
      ["ChatGPT", "OpenAI"],
      ["Claude", "Anthropic"],
    ] as const) {
      await search.fill(query);
      await expect(titles).toHaveText([title]);
    }
    await window.screenshot({ path: testInfo.outputPath("provider-search-names.png") });

    await search.fill("nothing-by-this-name");
    await expect(titles).toHaveCount(0);
    await expect(available).toContainText("No providers match “nothing-by-this-name”.");
  } finally {
    await harness.close();
  }
});
