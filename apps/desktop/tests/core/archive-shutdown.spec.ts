import { expect, test } from "@playwright/test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  writeProjectExtension,
} from "../helpers/electron-app";

test("a pending shutdown in the archive leaves the next thread usable", async () => {
  const userDataDir = await makeUserDataDir();
  const workspace = await makeWorkspace("archive-paused");
  const started = join(workspace, "shutdown-started");
  const finished = join(workspace, "shutdown-finished");
  const resume = join(workspace, "release");
  await writeProjectExtension(
    workspace,
    "paused.ts",
    `
    import { existsSync, watch, writeFileSync } from "node:fs";
    export default function (pi) {
      let hold = false;
      pi.registerCommand("mark", {
        description: "Mark this thread",
        handler: async (_, ctx) => {
          hold = true;
          ctx.ui.notify("Thread marked", "info");
        },
      });
      pi.on("session_shutdown", async () => {
        if (!hold) return;
        await new Promise((resolve) => {
          const check = () => {
            if (existsSync(${JSON.stringify(resume)})) {
              watcher.close();
              resolve();
            }
          };
          const watcher = watch(${JSON.stringify(workspace)}, check);
          writeFileSync(${JSON.stringify(started)}, "");
          check();
        });
        writeFileSync(${JSON.stringify(finished)}, "");
      });
    }
  `,
  );
  const app = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  try {
    const page = await app.firstWindow();
    await createNamedThread(page, "Keep working");
    await createNamedThread(page, "Retiring");
    const composer = page.getByTestId("composer");
    await composer.fill("/mark ");
    await composer.press("Enter");
    await expect(page.getByTestId("extension-notice")).toHaveText(["Thread marked"]);
    const row = page
      .locator(".session-list > .session-row")
      .filter({ hasText: "Retiring" })
      .first();
    await row.hover();
    await row.getByLabel("Archive Retiring").click();
    await expect.poll(() => existsSync(started)).toBe(true);
    await expect(page.locator(".chat-header__title")).toHaveText("Keep working");
    await createNamedThread(page, "Still available");
    await expect(page.locator(".chat-header__title")).toHaveText("Still available");
    expect(existsSync(finished)).toBe(false);
    await writeFile(resume, "");
    await expect.poll(() => existsSync(finished)).toBe(true);
  } finally {
    await writeFile(resume, "");
    await app.close();
  }
});
