import { expect, test } from "@playwright/test";
import { openThread } from "../helpers/small-disk-thread";

test("the app says so when what was attached cannot be saved", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread();
  const banner = () => thread.window().getByTestId("composer-error-banner");
  const attached = () => thread.window().locator(".composer-attachment");
  try {
    await thread.askFirst();
    thread.disk.fill();
    await thread.attach();
    await expect(banner()).toContainText("not saved");

    thread.disk.free();
    await thread.window().getByRole("button", { name: "Remove dot.png" }).click();
    await expect(attached()).toHaveCount(1);
    await expect(banner()).toHaveCount(0);
    await thread.forceQuit();
    await thread.start();
    await expect(attached()).toHaveCount(1);
  } finally {
    await thread.close();
  }
});
