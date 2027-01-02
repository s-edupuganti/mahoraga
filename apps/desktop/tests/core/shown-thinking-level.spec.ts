import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  seedForkSessionFixture,
  selectSession,
} from "../helpers/electron-app";

/** The last thinking level in the thread's file, which is what Pi goes on with. */
async function savedLevel(agentDir: string): Promise<unknown> {
  const sessions = join(agentDir, "sessions");
  const files = await readdir(sessions, { recursive: true });
  const file = files.find((name) => name.endsWith(".jsonl")) ?? "";
  return (await readFile(join(sessions, file), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string; thinkingLevel?: string })
    .reverse()
    .find(({ type }) => type === "thinking_level_change")?.thinkingLevel;
}

test("a thread that does not think says so, and not the default for new threads", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace("shown-thinking");
  await seedAgentDir(agentDir);
  const { title } = await seedForkSessionFixture(agentDir, workspacePath);
  const options = { agentDir, initialWorkspaces: [workspacePath], testMode: "background" } as const;
  const badges = (window: Page) => window.locator(".composer__bar .model-selector__badge");

  let harness = await launchDesktop(userDataDir, options);
  try {
    const window = await harness.firstWindow();
    await selectSession(window, title);
    await expect(badges(window)).toHaveText(["OpenAI · GPT-5.4", "high"]);
    // This model cannot think.
    await badges(window).first().click();
    await window.getByRole("button", { name: "GPT-4o" }).click();
    await expect.poll(() => savedLevel(agentDir)).toBe("off");
    await expect(badges(window)).toHaveText(["OpenAI · GPT-4o", "off"]);
  } finally {
    await harness.close();
  }

  harness = await launchDesktop(userDataDir, options);
  try {
    const window = await harness.firstWindow();
    await selectSession(window, title);
    await expect(badges(window)).toHaveText(["OpenAI · GPT-4o", "off"]);
    expect(await savedLevel(agentDir)).toBe("off");
  } finally {
    await harness.close();
  }
});
