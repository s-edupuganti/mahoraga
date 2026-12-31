import { expect, test } from "@playwright/test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createNamedThread,
  getDesktopState,
  selectSession,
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

test("a restored selection offers its extension before the first new message", async () => {
  const workspace = await makeWorkspace("archive-commands");
  await writeProjectExtension(
    workspace,
    "resume.ts",
    `
    export default function (pi) {
      pi.registerCommand("resumemark", {
        description: "Mark this restored thread",
        handler: async (_, ctx) => ctx.ui.notify("Resumed", "info"),
      });
    }
  `,
  );
  const app = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  try {
    const page = await app.firstWindow();
    await createNamedThread(page, "Stay here");
    await createNamedThread(page, "Return here");
    const state = await getDesktopState(page);
    const key = state.selectedWorkspaceId + ":" + state.selectedSessionId;
    const hasCommand = async () =>
      (await getDesktopState(page)).sessionCommandsBySession[key]?.some(
        (command) => command.name === "resumemark",
      ) ?? false;
    await expect.poll(hasCommand).toBe(true);
    const row = page
      .locator(".session-list > .session-row")
      .filter({ hasText: "Return here" })
      .first();
    await row.hover();
    await row.getByLabel("Archive Return here").click();
    await expect(page.locator(".chat-header__title")).toHaveText("Stay here");
    await page.locator(".archived-thread-group__toggle").click();
    const archived = page
      .locator(".session-list--archived .session-row")
      .filter({ hasText: "Return here" });
    await archived.hover();
    await archived.getByLabel("Restore Return here").click();
    await expect(row).toBeVisible();
    await expect(page.locator(".chat-header__title")).toHaveText("Stay here");
    await expect.poll(hasCommand).toBe(false);
    await selectSession(page, "Return here");
    await expect.poll(hasCommand, { timeout: 10000 }).toBe(true);
    const composer = page.getByTestId("composer");
    await composer.fill("/resumem");
    await expect(page.getByTestId("slash-menu")).toContainText("resumemark");
  } finally {
    await app.close();
  }
});
