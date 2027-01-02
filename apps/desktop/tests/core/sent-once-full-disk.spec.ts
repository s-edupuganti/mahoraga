import { expect, test } from "@playwright/test";
import {
  COMPOSER_IMAGE_MAX_BYTES_TOTAL,
  totalComposerImageBytes,
} from "../../contracts/composer-attachments";
import { desktopIpc } from "../../contracts/ipc";
import {
  createNamedThread,
  getDesktopState,
  runOrchestrationRuntimeTool,
  selectSession,
} from "../helpers/electron-app";
import { holds, idle, LONG, openThread, THREAD } from "../helpers/small-disk-thread";

for (const [what, length, end] of [
  // A force quit leaves on the disk what was saved before it was full.
  ["its answer cannot be saved", LONG, "forceQuit"],
  ["nothing but its answer can be saved", 0, "quit"],
] as const)
  test(`a message is sent once when ${what}`, async () => {
    test.skip(process.platform !== "darwin", "Uses a small disk image");
    const thread = await openThread();
    try {
      await thread.askFirst();
      await thread.attach();
      thread.whenAsked(async () => {
        thread.disk.fill();
        return length;
      });
      await thread.box().fill("Second");
      await thread.box().press("Enter");
      await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
      await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
      await thread.expectSent(["First", "Second"]);

      if (end === "quit") thread.disk.free();
      await thread[end]();
      thread.disk.free();
      thread.whenAsked(async () => LONG);
      await thread.start();
      await thread.expectSent(["First", "Second"]);
      expect(thread.asked()).toBe(2);
      await thread.box().fill("Third");
      await thread.box().press("Enter");
      await expect.poll(thread.asked).toBe(3);
      expect(thread.told()).toEqual(["First", "Second", "Third"]);
    } finally {
      await thread.close();
    }
  });

test("what could not be saved is still said once the end of the turn is told, however slow the disk is", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread();
  /** Room for the threads themselves, and for nothing else. */
  const takeRoom = () =>
    thread.app().electronApp.evaluate(() => {
      const { promises } = process.getBuiltinModule("node:fs");
      const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
      const { open } = promises;
      promises.open = async (path, ...how) => {
        const isList = String(path).includes("catalogs.json");
        // The list of threads is saved before each part of a turn is told.
        if (isList) await new Promise((resolve) => setTimeout(resolve, 100));
        if (isList || String(path).includes("ui-state.json"))
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        return open(path, ...how);
      };
      syncBuiltinESMExports();
      const giveRoom = () => {
        promises.open = open;
        syncBuiltinESMExports();
      };
      Object.assign(globalThis, { giveRoom });
    });
  try {
    await thread.askFirst();
    thread.whenAsked(async () => {
      await takeRoom();
      return 0;
    });
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    // Time for what must not happen: the end of a turn that went well takes the words away.
    await thread.window().waitForTimeout(1_000);
    await idle(thread.window());
    await expect(thread.window().getByTestId("composer-error-banner")).toContainText(
      "There is no room left on the disk",
    );
    await thread
      .app()
      .electronApp.evaluate(() => (globalThis as unknown as { giveRoom(): void }).giveRoom());
  } finally {
    await thread.close();
  }
});

test("the first message of a thread is sent once, and is there later, when its answer cannot be saved", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread();
  try {
    await createNamedThread(thread.window(), THREAD);
    await thread.attach();
    thread.whenAsked(async () => {
      thread.disk.fill();
      return LONG;
    });
    await thread.box().fill("First");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 1.");
    await thread.expectSent(["First"]);

    thread.disk.free();
    thread.whenAsked(async () => LONG);
    await thread.quit();
    await thread.start();
    await thread.expectSent(["First"]);
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    expect(thread.asked()).toBe(2);
    expect(thread.told()).toEqual(["First", "Second"]);
  } finally {
    await thread.close();
  }
});

for (const [what, restarts] of [
  ["nothing can be saved", true],
  ["only the message cannot be saved", true],
  ["only the message cannot be saved", false],
] as const)
  test(`a message stays in the box when ${what}, and is sent once ${restarts ? "after a restart" : "later"}`, async () => {
    test.skip(process.platform !== "darwin", "Uses a small disk image");
    const thread = await openThread();
    try {
      await thread.askFirst();
      await thread.attach();
      await thread.box().fill("Second");
      await thread.boxIsSaved("Second");
      if (what === "nothing can be saved") thread.disk.fill();
      else await thread.allowMessages(false);
      await thread.box().press("Enter");
      await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
      // The thread keeps the error, so it is not only in this window.
      expect((await getDesktopState(thread.window())).lastError).toBeTruthy();
      await thread.expectInBox("Second", ["First"]);

      thread.disk.free();
      await thread.allowMessages(true);
      if (restarts) {
        await thread.quit();
        await thread.start();
        await thread.expectInBox("Second", ["First"]);
      }
      expect(thread.asked()).toBe(1);
      await thread.box().press("Enter");
      await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
      await thread.expectSent(["First", "Second"]);
      expect(thread.asked()).toBe(2);
      expect(thread.told()).toEqual(["First", "Second"]);
    } finally {
      await thread.close();
    }
  });

test("a message that waits in the queue is sent once when the queue cannot be saved", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread();
  try {
    await thread.askFirst();
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    thread.whenAsked(async () => {
      await answered;
      return LONG;
    });
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect.poll(thread.asked).toBe(2);
    await thread.attach();
    await thread.box().fill("Third");
    await thread.boxIsSaved("Third");
    thread.disk.fill();
    await thread.box().press("Enter");
    const waiting = thread.window().getByTestId("queued-composer-message");
    await expect(waiting).toContainText("Third");
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expect(thread.box()).toHaveValue("");

    thread.disk.free();
    answer();
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 3.");
    await expect(waiting).toHaveCount(0);
    await thread.expectSent(["First", "Second", "Third"]);
    await idle(thread.window());
    await thread.quit();
    await thread.start();
    await thread.expectSent(["First", "Second", "Third"]);
    expect(thread.asked()).toBe(3);
    expect(thread.told()).toEqual(["First", "Second", "Third"]);
  } finally {
    await thread.close();
  }
});

test("a message that the model has is not back in the box after a force quit", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread();
  try {
    await thread.askFirst();
    await thread.attach();
    await thread.box().fill("Second");
    await thread.boxIsSaved("Second");
    const quit = new Promise<void>((resolve, reject) => {
      thread.whenAsked(async () => {
        thread.forceQuit().then(resolve, reject);
        return LONG;
      });
    });
    await thread.box().press("Enter");
    await quit;

    await thread.start();
    await thread.expectSent(["First", "Second"]);
    expect(thread.asked()).toBe(2);
  } finally {
    await thread.close();
  }
});

test("of two messages with the same words at once, one is sent and the other waits, and each is sent once", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread();
  try {
    await thread.askFirst();
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    thread.whenAsked(async () => {
      await answered;
      return LONG;
    });
    await thread.window().evaluate(async () => {
      const piApp = globalThis.window.piApp!;
      const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
        await piApp.getState();
      for (const text of ["Second", "Second"])
        piApp.submitComposer({ workspaceId, sessionId }, text).catch(console.error);
    });
    await expect(thread.window().getByTestId("queued-composer-message")).toHaveText([/Second/]);
    await expect.poll(thread.asked).toBe(2);
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
    expect((await getDesktopState(thread.window())).composerDraft).toBe("");
    answer();
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 3.");
    await idle(thread.window());
    const all = [/First$/, /Second$/, /Second$/];
    await expect(thread.rows()).toHaveText(all);
    await expect(thread.window().getByTestId("queued-composer-message")).toHaveCount(0);
    expect((await getDesktopState(thread.window())).composerDraft).toBe("");

    await thread.quit();
    await thread.start();
    await expect(thread.rows()).toHaveText(all);
    await expect(thread.box()).toHaveValue("");
    expect(thread.asked()).toBe(3);
    expect(thread.told()).toEqual(["First", "Second", "Second"]);
  } finally {
    await thread.close();
  }
});

test("a message that was not sent comes back beside what was typed since", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread({ extension: holds("before_agent_start") });
  try {
    const attached = () => thread.window().locator(".composer-attachment");
    await thread.askFirst();
    await thread.attach();
    await thread.box().fill("Second");
    await thread.allowMessages(false);
    await thread.hold();
    await thread.box().press("Enter");
    await expect(thread.box()).toHaveValue("");
    await expect(attached()).toHaveCount(0);
    await thread.attach();
    await thread.box().fill("Later");
    await thread.boxIsSaved("Later");
    await thread.goOn();
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expect(thread.box()).toHaveValue("Second\n\nLater");
    await expect(attached()).toHaveCount(4);
    await expect(thread.rows()).toHaveText([/First$/]);
    await thread.boxIsSaved("Second\n\nLater");

    await thread.allowMessages(true);
    await thread.quit();
    await thread.start();
    await expect(thread.box()).toHaveValue("Second\n\nLater");
    await expect(attached()).toHaveCount(4);
    await expect(thread.window().locator(".composer-attachment")).toHaveCount(4);
    await expect(thread.rows()).toHaveText([/First$/]);
    expect(thread.asked()).toBe(1);
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    expect(thread.asked()).toBe(2);
    expect(thread.told()).toEqual(["First", "Second"]);
  } finally {
    await thread.close();
  }
});

test("a waiting message that could not be saved is shown only where it waits, until it is sent", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread({ extension: holds("agent_settled") });
  const waiting = () => thread.window().getByTestId("queued-composer-message");
  try {
    await thread.askFirst();
    // The app shows the turn as running until the extension is done with its end.
    await thread.hold();
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    await thread.box().fill("Third");
    await thread.box().press("Enter");
    await expect(waiting()).toContainText("Third");
    await thread.allowMessages(false);
    await thread.goOn();
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expect(waiting()).toContainText("Third");
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
    expect(thread.asked()).toBe(2);
    // Also when it should go before the others: there is no turn for it to steer.
    await waiting().getByRole("button", { name: "Send now" }).click();
    // Told a second time, so the second try is over. Its row can be gone too soon to be seen.
    await expect(thread.window().getByText("SEND_FAILED")).toHaveCount(2);
    await expect(waiting()).toContainText("Third");
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
    expect(thread.asked()).toBe(2);

    await thread.allowMessages(true);
    await thread.box().fill("Next");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 4.");
    await expect(waiting()).toHaveCount(0);
    await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Next$/, /Third$/]);
    await idle(thread.window());
    await thread.quit();
    await thread.start();
    await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Next$/, /Third$/]);
    expect(thread.asked()).toBe(4);
  } finally {
    await thread.close();
  }
});

test("a message that was not sent comes back to its own thread when another one is open", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread({ extension: holds("before_agent_start") });
  const attached = () => thread.window().locator(".composer-attachment");
  const expectBoth = async () => {
    await expect(thread.box()).toHaveValue("Other");
    await expect(attached()).toHaveCount(0);
    await selectSession(thread.window(), THREAD);
    await expect(thread.box()).toHaveValue("Second\n\nLater");
    await expect(attached()).toHaveCount(4);
    await expect(thread.rows()).toHaveText([/First$/]);
  };
  try {
    await thread.askFirst();
    await createNamedThread(thread.window(), "Other thread");
    await thread.box().fill("Other");
    await thread.boxIsSaved("Other");
    await selectSession(thread.window(), THREAD);
    await thread.attach();
    await thread.box().fill("Second");
    await thread.allowMessages(false);
    await thread.hold();
    await thread.box().press("Enter");
    await expect(thread.box()).toHaveValue("");
    await thread.attach();
    await thread.box().fill("Later");
    await selectSession(thread.window(), "Other thread");
    await thread.goOn();
    await thread.boxIsSaved("Second\n\nLater");
    await expectBoth();
    await expect(thread.window().getByTestId("transcript")).toContainText("SEND_FAILED");

    await thread.allowMessages(true);
    await selectSession(thread.window(), "Other thread");
    await thread.quit();
    await thread.start();
    await selectSession(thread.window(), "Other thread");
    await expectBoth();
    expect(thread.asked()).toBe(1);
  } finally {
    await thread.close();
  }
});

test("a thread shows what went wrong after it got a message from another project", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread({ otherProject: "other-project" });
  try {
    await createNamedThread(thread.window(), "Sender", { workspaceName: "other-project" });
    const from = await getDesktopState(thread.window());
    await createNamedThread(thread.window(), THREAD, { workspaceName: "sent-once-full-disk" });
    const to = await getDesktopState(thread.window());
    await thread.box().fill("First");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 1.");
    await idle(thread.window());
    thread.whenAsked(async () => {
      thread.disk.fill();
      return LONG;
    });
    const result = await runOrchestrationRuntimeTool(thread.app(), {
      toolName: "send_message_to_thread",
      sessionRef: { workspaceId: from.selectedWorkspaceId, sessionId: from.selectedSessionId },
      params: { thread_id: `${to.selectedWorkspaceId}:${to.selectedSessionId}`, message: "Second" },
    });
    // The other agent must not send it again.
    expect(result.details?.error).toBeUndefined();
    expect(thread.asked()).toBe(2);
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    await expect(thread.rows()).toHaveCount(2);
    // Opening a thread takes the banner away, and what went wrong is still there to read.
    await selectSession(thread.window(), "Sender");
    await selectSession(thread.window(), THREAD);
    await expect(thread.window().getByTestId("transcript")).toContainText("SEND_FAILED");
  } finally {
    await thread.close();
  }
});

test("a waiting message whose thread could not be saved is sent once, as it was changed since", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread({ extension: holds("agent_settled") });
  const waiting = () => thread.window().getByTestId("queued-composer-message");
  try {
    await thread.askFirst();
    await thread.hold();
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    thread.disk.fill();
    await thread.box().fill("Third");
    await thread.box().press("Enter");
    await expect(waiting()).toContainText("Third");
    await thread.goOn();
    await expect(thread.window().getByTestId("transcript")).toContainText("SEND_FAILED");
    await expect(waiting()).toContainText("Third");
    await expect(thread.window().getByRole("button", { name: "Stop" })).toHaveCount(0);
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);

    thread.disk.free();
    await waiting().getByRole("button", { name: "Edit" }).click();
    await expect(thread.box()).toHaveValue("Third");
    await thread.box().fill("Third, changed");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 3.");
    await expect(waiting()).toHaveCount(0);
    // Time for what must not happen: the message as it was before.
    await thread.window().waitForTimeout(500);
    await idle(thread.window());
    await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Third, changed$/]);
    await thread.quit();
    await thread.start();
    await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Third, changed$/]);
    await expect(thread.box()).toHaveValue("");
    expect(thread.asked()).toBe(3);
  } finally {
    await thread.close();
  }
});

test("what was cleared since does not come back with a message that was not sent", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread({ extension: holds("before_agent_start") });
  try {
    await thread.askFirst();
    await thread.box().fill("Second");
    await thread.allowMessages(false);
    await thread.hold();
    await thread.box().press("Enter");
    await expect(thread.box()).toHaveValue("");
    await thread.box().fill("Later");
    await thread.boxIsSaved("Later");
    const letDraftsThrough = await thread.holdBack(desktopIpc.updateComposerDraft);
    await thread.box().fill("");
    await thread.goOn();
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expect(thread.box()).toHaveValue("Second");
    await letDraftsThrough();
    await thread.boxIsSaved("Second");
    // Saving the box takes the banner away, and the thread still says what went wrong.
    await expect(thread.window().getByTestId("transcript")).toContainText("SEND_FAILED");

    await thread.allowMessages(true);
    await thread.quit();
    await thread.start();
    await expect(thread.box()).toHaveValue("Second");
    await expect(thread.rows()).toHaveText([/First$/]);
  } finally {
    await thread.close();
  }
});

test("what was cleared while the model worked does not come back with the answer", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread();
  try {
    await thread.askFirst();
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    thread.whenAsked(async () => {
      await answered;
      return LONG;
    });
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect.poll(thread.asked).toBe(2);
    await thread.box().fill("Later");
    await thread.boxIsSaved("Later");
    const letDraftsThrough = await thread.holdBack(desktopIpc.updateComposerDraft);
    await thread.box().fill("");
    answer();
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    await idle(thread.window());
    // Time for what must not happen.
    await thread.window().waitForTimeout(300);
    await expect(thread.box()).toHaveValue("");
    await letDraftsThrough();
    await thread.quit();
    await thread.start();
    await expect(thread.box()).toHaveValue("");
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
  } finally {
    await thread.close();
  }
});

test("pictures that do not all fit in one message are kept, named, and join when there is room", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  test.setTimeout(120_000);
  const thread = await openThread({
    extension: holds("before_agent_start"),
    diskSize: "600m",
  });
  const inBox = () => thread.window().locator(".composer-attachment__preview");
  const waiting = () => thread.window().getByTestId("waiting-attachments");
  const names = (...expected: readonly string[]) =>
    expect
      .poll(() => inBox().evaluateAll((all) => all.map((each) => each.getAttribute("title"))))
      .toEqual(expected);
  const expectOneToWait = async () => {
    await expect(thread.box()).toHaveValue("Second\n\nLater");
    await names("a.png", "b.png", "c.png");
    await expect(waiting()).toContainText("d.png");
    const { composerAttachments } = await getDesktopState(thread.window());
    expect(totalComposerImageBytes(composerAttachments)).toBeLessThanOrEqual(
      COMPOSER_IMAGE_MAX_BYTES_TOTAL,
    );
  };
  try {
    await thread.askFirst();
    await thread.attachPictures("a.png", "b.png");
    await names("a.png", "b.png");
    await thread.box().fill("Second");
    await thread.allowMessages(false);
    await thread.hold();
    await thread.box().press("Enter");
    await names();
    await thread.attachPictures("c.png", "d.png");
    await names("c.png", "d.png");
    await thread.box().fill("Later");
    await thread.boxIsSaved("Later");
    await thread.goOn();
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expectOneToWait();

    await thread.allowMessages(true);
    await thread.quit();
    await thread.start();
    await expectOneToWait();
    await expect(thread.window().getByTestId("startup-diagnostics")).toHaveCount(0);

    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    await expect(thread.rows().last().locator(".timeline-item__attachment")).toHaveCount(3);
    await names("d.png");
    await expect(waiting()).toHaveCount(0);
    expect(thread.asked()).toBe(2);
    await idle(thread.window());
    await thread.quit();
    await thread.start();
    await names("d.png");
  } finally {
    await thread.close();
  }
});

test("a message that is on its way when the app quits is in the box again, and is sent once", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const thread = await openThread({ extension: holds("before_agent_start") });
  try {
    await thread.askFirst();
    await thread.attach();
    await thread.hold();
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
    await thread.box().fill("Later");
    await thread.quit();
    await thread.goOn();
    await thread.start();
    await thread.expectInBox("Second\n\nLater", ["First"]);
    expect(thread.asked()).toBe(1);
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    await expect(thread.box()).toHaveValue("");
    expect(thread.asked()).toBe(2);
  } finally {
    await thread.close();
  }
});
