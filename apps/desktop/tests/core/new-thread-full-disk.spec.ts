import { expect, test } from "@playwright/test";
import { openNewThread, selectSession } from "../helpers/electron-app";
import { openThread, THREAD } from "../helpers/small-disk-thread";

test("on a full disk the New thread page opens, and says what is not kept", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  test.setTimeout(120_000);
  const thread = await openThread();
  const fresh = () => thread.window().getByTestId("new-thread-composer");
  const told = () => thread.window().locator(".new-thread").getByTestId("composer-error-banner");
  try {
    await thread.askFirst();
    await thread.box().fill("Draft");
    await thread.boxIsSaved("Draft");
    thread.disk.fill();

    await openNewThread(thread.window());
    await fresh().fill("Not started");
    await expect(told()).toContainText("could not be saved on this Mac");
    await expect(told()).not.toContainText(/\/|ENOSPC/);
    await thread.window().screenshot({ path: test.info().outputPath("typed.png") });

    await test.step("a start that fails keeps the message too", async () => {
      await fresh().press("Enter");
      await expect(told()).toContainText("no room left on the disk");
      await expect(told()).not.toContainText(/\/|ENOSPC/);
      await expect(fresh()).toHaveValue("Not started");
      await thread.window().screenshot({ path: test.info().outputPath("not-started.png") });
    });

    await test.step("the thread and the page can be opened in turn", async () => {
      await selectSession(thread.window(), THREAD);
      await expect(thread.box()).toHaveValue("Draft");
      await openNewThread(thread.window());
      await expect(fresh()).toHaveValue("Not started");
    });

    thread.disk.free();
    await thread.quit();
    await thread.start();
    await expect(thread.box()).toHaveValue("Draft");
    await openNewThread(thread.window());
    await expect(fresh()).toHaveValue("Not started");
    await expect(told()).toHaveCount(0);
  } finally {
    await thread.close();
  }
});
