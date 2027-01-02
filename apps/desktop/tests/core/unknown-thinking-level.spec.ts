import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";

test("a draft is saved although Pi's settings have a thinking level that the app does not know", async () => {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const settings = JSON.stringify({ defaultThinkingLevel: "ultra" });
  await writeFile(join(agentDir, "settings.json"), settings);
  const workspace = await makeWorkspace("unknown-level");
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
    await createNamedThread(window, "Unknown level");
    await expect(window.getByTestId("startup-diagnostics")).toHaveCount(0);
    await window.getByTestId("composer").fill("Still here later");
    await expect
      .poll(() => readFile(join(userDataDir, "ui-state.json"), "utf8").catch(() => ""))
      .toContain("Still here later");
    await app.close();

    app = await launch();
    window = await app.firstWindow();
    await expect(window.getByTestId("composer")).toHaveValue("Still here later");
    expect(await readFile(join(agentDir, "settings.json"), "utf8")).toContain('"ultra"');
  } finally {
    await app.close();
  }
});
