import { expect, test } from "@playwright/test";
import { launchDesktop, makeUserDataDir } from "../helpers/electron-app";

test("the application menu offers no update check", async () => {
  test.skip(process.platform !== "darwin", "The application menu is only installed on macOS.");
  test.setTimeout(60_000);
  const harness = await launchDesktop(await makeUserDataDir(), { testMode: "background" });

  try {
    const window = await harness.firstWindow();
    await expect(window.getByTestId("empty-state")).toBeVisible();

    const offered = await harness.electronApp.evaluate(({ Menu }) =>
      (Menu.getApplicationMenu()?.items[0]?.submenu?.items ?? [])
        .filter((item) => item.visible)
        .map((item) => (item.type === "separator" ? "---" : item.label)),
    );

    expect(offered.filter((label) => /update/i.test(label))).toEqual([]);
    expect(offered.slice(1, 3)).toEqual(["---", "Services"]);
  } finally {
    await harness.close();
  }
});
