import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createSessionViaIpc,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";

test("the running app calls itself Mahoraga", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("app-name-workspace");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);

    const app = await harness.electronApp.evaluate(({ app, BrowserWindow }) => ({
      name: app.getName(),
      userData: app.getPath("userData"),
      windowTitles: BrowserWindow.getAllWindows().map((each) => each.getTitle()),
    }));
    expect(app.name).toBe("Mahoraga");
    expect(app.userData).toBe(userDataDir);
    expect(app.windowTitles).toEqual(["Mahoraga"]);
    await expect(window).toHaveTitle("Mahoraga");

    if (process.platform === "darwin") {
      const menu = await harness.electronApp.evaluate(({ Menu }) => {
        const appMenu = Menu.getApplicationMenu()?.items[0];
        return {
          label: appMenu?.label,
          items: (appMenu?.submenu?.items ?? []).map((item) => item.label),
        };
      });
      expect(menu.label).toBe("Mahoraga");
      expect(menu.items).toEqual(
        expect.arrayContaining(["About Mahoraga", "Hide Mahoraga", "Quit Mahoraga"]),
      );
    }

    await createSessionViaIpc(window, workspacePath, "App name thread");
    await expect(window.getByTestId("composer")).toHaveAttribute(
      "placeholder",
      "Ask Mahoraga to inspect the repo, run a fix, or continue the current thread...",
    );
    await window.screenshot({
      path: resolve(__dirname, "../../../../.artifacts/mahoraga/app-says-mahoraga.png"),
    });
  } finally {
    await harness.close();
  }
});
