import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
} from "../helpers/electron-app";
import { LOADING_WHEEL_PATH } from "../../src/ui/loading-wheel-path";

test("an empty chat shows Mahoraga's wheel, still and in the text's colour", async () => {
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [await makeWorkspace("empty-chat")],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Nothing yet");
    const empty = window.getByTestId("transcript-empty");
    await expect(empty).toContainText("Start the conversation");
    const mark = empty.locator("svg path");
    await expect(mark).toHaveAttribute("d", LOADING_WHEEL_PATH);
    for (const theme of ["light", "dark"] as const) {
      await window.evaluate((mode) => globalThis.window.piApp?.setThemeMode(mode), theme);
      await expect
        .poll(() => window.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
        .toContain(theme);
      const { fill, text, moving } = await mark.evaluate((path) => ({
        fill: getComputedStyle(path).fill,
        text: getComputedStyle(document.querySelector(".transcript-empty__title")!).color,
        moving: path.closest("svg")!.getAnimations().length,
      }));
      expect(fill).toBe(text);
      expect(moving).toBe(0);
      await window.screenshot({ path: test.info().outputPath(`empty-chat-${theme}.png`) });
    }
  } finally {
    await harness.close();
  }
});
