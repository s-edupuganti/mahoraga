import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
} from "../helpers/electron-app";

test("threads are there although the saved attachments of a deleted one are damaged", async () => {
  const userDataDir = await makeUserDataDir();
  const workspace = await makeWorkspace("damaged-attachments");
  const launch = () =>
    launchDesktop(userDataDir, { initialWorkspaces: [workspace], testMode: "background" });
  let app = await launch();
  try {
    let window = await app.firstWindow();
    await createNamedThread(window, "Still there");
    const { selectedWorkspaceId } = await getDesktopState(window);
    await app.close();

    const attachments = join(userDataDir, "attachments");
    await mkdir(attachments, { recursive: true });
    const gone = `${encodeURIComponent(`${selectedWorkspaceId}:deleted`)}.json`;
    await writeFile(join(attachments, gone), '[{"id":"pic');
    await writeFile(join(attachments, `${gone}.bak`), "[]");

    app = await launch();
    window = await app.firstWindow();
    await expect(window.getByRole("button", { name: /Still there/ }).first()).toBeVisible();
    await expect(window.getByTestId("startup-diagnostics")).toHaveCount(0);
    expect(await readdir(attachments)).toEqual([
      expect.stringContaining(`${gone}.corrupt.`),
    ]);
  } finally {
    await app.close();
  }
});
