import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  pasteTinyPng,
} from "../helpers/electron-app";

const ADDED = {
  Try: "/skill:demo-skill ",
  "New skill": "Create a new skill for this workspace and explain which files you will add.",
};

for (const [button, added] of Object.entries(ADDED)) {
  test(`${button} on the Skills page keeps the message that waits in the box`, async () => {
    test.setTimeout(60_000);
    const userDataDir = await makeUserDataDir();
    const workspacePath = await makeWorkspace("try-keeps-draft");
    await mkdir(join(workspacePath, ".agents", "skills", "demo-skill"), { recursive: true });
    await writeFile(
      join(workspacePath, ".agents", "skills", "demo-skill", "SKILL.md"),
      "# Demo Skill\n\nUse this skill when the user wants a short demo workflow.\n",
    );
    const harness = await launchDesktop(userDataDir, {
      initialWorkspaces: [workspacePath],
      testMode: "background",
    });
    try {
      const window = await harness.firstWindow();
      await createNamedThread(window, "A thread with a draft");
      const composer = window.getByTestId("composer");
      await composer.fill("A long message that I have not sent yet, see docs/readme");
      await pasteTinyPng(window, "goes-with-it.png");
      await expect(window.locator(".composer-attachment--image")).toHaveCount(1);

      await window.getByRole("button", { name: "Skills", exact: true }).click();
      if (button === "Try") await window.getByRole("button", { name: /Demo Skill/i }).click();
      await window.getByRole("button", { name: button, exact: true }).click();

      // In front, because Pi only knows a skill at the start of a message.
      await expect(composer).toHaveValue(
        `${added}\n\nA long message that I have not sent yet, see docs/readme`,
      );
      await expect(composer).toBeFocused();
      await expect(window.locator(".composer-attachment--image")).toHaveCount(1);
    } finally {
      await harness.close();
    }
  });
}
