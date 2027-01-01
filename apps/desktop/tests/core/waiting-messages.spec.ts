import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  runOrchestrationRuntimeTool,
  selectSession,
} from "../helpers/electron-app";
import { desktopIpc } from "../../contracts/ipc";
import { holds, idle, LONG, openThread, THREAD } from "../helpers/small-disk-thread";

test.skip(process.platform !== "darwin", "Uses a small disk image");
test.setTimeout(90_000);

/** A thread whose model works on "Second" until `answer` is called. */
async function working() {
  const thread = await openThread();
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
  const waiting = () => thread.window().getByTestId("queued-composer-message");
  const button = (text: string, name: string) =>
    waiting().filter({ hasText: text }).getByRole("button", { name });
  return {
    ...thread,
    answer: () => answer(),
    waiting,
    button,
    add: async (text: string) => {
      await thread.box().fill(text);
      await thread.box().press("Enter");
      await expect(waiting().filter({ hasText: text })).toHaveCount(1);
    },
    edit: async (text: string) => {
      await button(text, "Edit").click();
      await expect(thread.box()).toHaveValue(text);
      await expect(changing()).toBeVisible();
    },
    changing,
    attached: () => thread.window().locator(".composer-attachment"),
    /** Until the model was asked so often and answered, with time for what must not happen. */
    settle: async (asked: number) => {
      await expect.poll(thread.asked).toBe(asked);
      await thread.window().waitForTimeout(500);
      await idle(thread.window());
      expect(thread.asked()).toBe(asked);
    },
  };

  function changing() {
    return thread.window().getByTestId("queued-composer-editing");
  }
}

test("a waiting message is changed while the disk is full, and the draft is not sent in its place", async () => {
  const thread = await working();
  try {
    await thread.add("Third");
    await thread.attach();
    await thread.box().fill("Draft");
    await thread.boxIsSaved("Draft");
    thread.disk.fill();
    await thread.edit("Third");
    await expect(thread.attached()).toHaveCount(0);
    await thread.box().fill("Third, changed");
    await thread.box().press("Enter");
    await expect(thread.waiting()).toHaveText([/^Third, changed/]);
    await expect(thread.box()).toHaveValue("Draft");
    await expect(thread.attached()).toHaveCount(2);

    thread.disk.free();
    thread.answer();
    await thread.settle(3);
    expect(thread.told()).toEqual(["First", "Second", "Third, changed"]);
    await expect(thread.box()).toHaveValue("Draft");
  } finally {
    thread.answer();
    await thread.close();
  }
});

test("a waiting message that is removed while the disk is full is not sent", async () => {
  const thread = await working();
  try {
    await thread.add("Third");
    await thread.add("Fourth");
    await thread.box().fill("Draft");
    await thread.boxIsSaved("Draft");
    await thread.edit("Third");
    thread.disk.fill();
    await thread.button("Third", "Delete").click();
    await expect(thread.waiting()).toHaveText([/^Fourth/]);
    await expect(thread.changing()).toHaveCount(0);
    await expect(thread.box()).toHaveValue("Draft");

    thread.disk.free();
    thread.answer();
    await thread.settle(3);
    expect(thread.told()).toEqual(["First", "Second", "Fourth"]);
  } finally {
    thread.answer();
    await thread.close();
  }
});

test("a waiting message is not sent while it is changed, and then once, with the earlier draft back", async () => {
  const thread = await working();
  try {
    await thread.add("Third");
    await thread.add("Fourth");
    await thread.attach();
    await thread.box().fill("Draft");
    await thread.boxIsSaved("Draft");
    await thread.edit("Third");
    // One at a time, and the one in the box is steered from there.
    await expect(thread.window().getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(thread.button("Third", "Steer")).toHaveCount(0);
    await thread.box().fill("Third, changed");
    thread.answer();
    await thread.settle(3);
    expect(thread.told()).toEqual(["First", "Second", "Fourth"]);
    await expect(thread.box()).toHaveValue("Third, changed");

    await thread.box().press("Enter");
    await expect(thread.box()).toHaveValue("Draft");
    await thread.settle(4);
    expect(thread.told()).toEqual(["First", "Second", "Fourth", "Third, changed"]);
    await expect(thread.waiting()).toHaveCount(0);
    await thread.quit();
    await thread.start();
    await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Fourth$/, /Third, changed$/]);
    await expect(thread.box()).toHaveValue("Draft");
    await expect(thread.attached()).toHaveCount(2);
  } finally {
    thread.answer();
    await thread.close();
  }
});

test("two messages at once both wait, and an agent's message leaves the box alone", async () => {
  const thread = await working();
  try {
    await thread.window().evaluate(async () => {
      const piApp = globalThis.window.piApp!;
      const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
        await piApp.getState();
      for (const text of ["Third", "Fourth"])
        piApp
          .submitComposer({ workspaceId, sessionId }, text, { deliverAs: "followUp" })
          .catch(console.error);
    });
    await expect(thread.waiting()).toHaveText([/^Third/, /^Fourth/]);

    await thread.attach();
    await thread.box().fill("Draft");
    await thread.boxIsSaved("Draft");
    const to = await getDesktopState(thread.window());
    await createNamedThread(thread.window(), "Sender");
    const from = await getDesktopState(thread.window());
    const tell = async (message: string) => {
      const { details } = await runOrchestrationRuntimeTool(thread.app(), {
        toolName: "send_message_to_thread",
        sessionRef: { workspaceId: from.selectedWorkspaceId, sessionId: from.selectedSessionId },
        params: { thread_id: `${to.selectedWorkspaceId}:${to.selectedSessionId}`, message },
      });
      return details?.error;
    };
    expect(await tell("Fifth")).toBeUndefined();
    await selectSession(thread.window(), THREAD);
    await expect(thread.waiting()).toHaveText([/^Third/, /^Fourth/, /^Fifth/]);
    await expect(thread.box()).toHaveValue("Draft");
    await expect(thread.attached()).toHaveCount(2);
    thread.answer();
    await thread.settle(5);

    // A thread that is not open and has nothing to do. The first time it cannot be saved.
    await selectSession(thread.window(), "Sender");
    await thread.allowMessages(false);
    expect(await tell("Sixth")).toBeTruthy();
    await thread.allowMessages(true);
    expect(await tell("Seventh")).toBeUndefined();
    await selectSession(thread.window(), THREAD);
    await expect(thread.rows()).toHaveText(
      ["First", "Second", "Third", "Fourth", "Fifth", "Seventh"].map(
        (text) => new RegExp(`${text}$`),
      ),
    );
    await expect(thread.box()).toHaveValue("Draft");
    await expect(thread.attached()).toHaveCount(2);
  } finally {
    thread.answer();
    await thread.close();
  }
});

test("a draft that is sent in the moment of Edit does not replace the waiting message", async () => {
  const thread = await working();
  try {
    await thread.add("Third");
    await thread.box().fill("Draft");
    await thread.boxIsSaved("Draft");
    await thread.window().evaluate(() => {
      const click = (selector: string, text?: string) =>
        [...document.querySelectorAll<HTMLButtonElement>(selector)]
          .find((button) => !text || button.textContent?.trim() === text)
          ?.click();
      click(".queued-composer-message button", "Edit");
      click("[data-testid=send]");
    });
    await expect(thread.waiting()).toHaveText([/^Third/, /^Draft/]);
    await thread.window().waitForTimeout(300);
    const changed = await thread.changing().count();
    await expect(thread.box()).toHaveValue(changed ? "Third" : "");
    if (changed) await thread.changing().getByRole("button", { name: "Cancel" }).click();
    await expect(thread.box()).toHaveValue("");
    thread.answer();
    await thread.settle(4);
    expect(thread.told()).toEqual(["First", "Second", "Third", "Draft"]);
  } finally {
    thread.answer();
    await thread.close();
  }
});

test("a Stop and a restart keep the message that is being changed, and the draft before it", async () => {
  const thread = await working();
  try {
    await thread.add("Third");
    await thread.attach();
    await thread.box().fill("Draft");
    await thread.boxIsSaved("Draft");
    await thread.edit("Third");
    // Stop is there while the box is empty.
    await thread.box().fill("");
    await thread.window().getByRole("button", { name: "Stop" }).click();
    await idle(thread.window());
    await expect(thread.waiting()).toHaveText([/^Third/]);
    await expect(thread.changing()).toBeVisible();
    await thread.changing().getByRole("button", { name: "Cancel" }).click();
    await expect(thread.box()).toHaveValue("Draft");
    await expect(thread.attached()).toHaveCount(2);
    // It is not sent after a Stop, until the person says so.
    await thread.settle(2);
    await expect(thread.waiting()).toHaveText([/^Third/]);

    await thread.edit("Third");
    await thread.box().fill("Third, changed");
    await thread.boxIsSaved("Third, changed\n\nDraft");
    thread.whenAsked(async () => LONG);
    await thread.quit();
    await thread.start();
    // It waits as it was, and what became of it is in the box.
    await expect(thread.waiting()).toHaveText([/^ThirdSend/]);
    await expect(thread.box()).toHaveValue("Third, changed\n\nDraft");
    await expect(thread.attached()).toHaveCount(2);
  } finally {
    thread.answer();
    await thread.close();
  }
});

test("a force quit while a waiting message is changed keeps the draft before it", async () => {
  const thread = await working();
  try {
    await thread.add("Third");
    await thread.attach();
    await thread.box().fill("Draft");
    await thread.boxIsSaved("Draft");
    await thread.edit("Third");
    await thread.boxIsSaved("Third\n\nDraft");
    await thread.forceQuit();
    await thread.start();
    await expect(thread.box()).toHaveValue("Third\n\nDraft");
    await expect(thread.attached()).toHaveCount(2);
  } finally {
    thread.answer();
    await thread.close();
  }
});

test("what is sent right after a changed message is a message of its own", async () => {
  const thread = await working();
  try {
    await thread.add("Third");
    await thread.edit("Third");
    const letThrough = await thread.holdBack(desktopIpc.submitComposer);
    await thread.box().fill("Third, changed");
    await thread.box().press("Enter");
    await expect(thread.box()).toHaveValue("");
    await thread.box().fill("Fourth");
    await thread.box().press("Enter");
    await letThrough();
    await expect(thread.waiting()).toHaveText([/^Third, changed/, /^Fourth/]);
    await expect(thread.box()).toHaveValue("");
    thread.answer();
    await thread.settle(4);
    expect(thread.told()).toEqual(["First", "Second", "Third, changed", "Fourth"]);
  } finally {
    thread.answer();
    await thread.close();
  }
});

test("a message that was not sent is not mixed with the waiting one that is changed by then", async () => {
  const thread = await openThread({ extension: holds("before_agent_start") });
  const waiting = thread.window().getByTestId("queued-composer-message");
  try {
    await thread.askFirst();
    await thread.allowMessages(false);
    await thread.hold();
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect(thread.window().getByRole("button", { name: "Stop" })).toBeVisible();
    await thread.box().fill("Third");
    await thread.box().press("Enter");
    await expect(waiting).toHaveText([/^Third/]);
    await thread.box().fill("Draft");
    await thread.boxIsSaved("Draft");
    await waiting.getByRole("button", { name: "Edit" }).click();
    await expect(thread.box()).toHaveValue("Third");
    await thread.goOn();
    await expect(thread.window().getByTestId("composer-error-banner")).toBeVisible();
    await expect(thread.box()).toHaveValue("Third");

    await thread.allowMessages(true);
    await thread.box().fill("Third, changed");
    await thread.box().press("Enter");
    await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
    expect(thread.told()).toEqual(["First", "Third, changed"]);
    await expect(thread.box()).toHaveValue("Second\n\nDraft");
    await expect(waiting).toHaveCount(0);
    await expect(thread.rows()).toHaveText([/First$/, /Third, changed$/]);
  } finally {
    await thread.close();
  }
});

test("two windows of a thread both show what came back into the box, and nothing that was sent", async () => {
  const thread = await working();
  try {
    await thread.add("Third");
    await thread.box().fill("Draft");
    await thread.boxIsSaved("Draft");
    const other = await thread.openOther();
    const otherBox = other.getByTestId("composer");
    await expect(otherBox).toHaveValue("Draft");
    await thread.edit("Third");
    await expect(otherBox).toHaveValue("Third");
    await thread.box().fill("Third, changed");
    await expect(otherBox).toHaveValue("Third, changed");
    await thread.box().press("Enter");
    await expect(thread.waiting()).toHaveText([/^Third, changed/]);
    await expect(thread.box()).toHaveValue("Draft");
    await expect(otherBox).toHaveValue("Draft");
    await expect(other.getByTestId("queued-composer-editing")).toHaveCount(0);
    // Time for what a window saves later.
    await other.waitForTimeout(800);
    await expect(thread.box()).toHaveValue("Draft");
    await expect(otherBox).toHaveValue("Draft");
    expect((await getDesktopState(other)).composerDraft).toBe("Draft");
    thread.answer();
    await thread.settle(3);
  } finally {
    thread.answer();
    await thread.close();
  }
});

for (const closes of [false, true])
  test(`a message that was not sent is in the other window of its thread${closes ? " when its own was closed" : " too"}`, async () => {
    const thread = await openThread({ extension: holds("before_agent_start") });
    try {
      await thread.askFirst();
      const other = await thread.openOther();
      const otherBox = other.getByTestId("composer");
      await thread.allowMessages(false);
      await thread.hold();
      await thread.box().fill("Second");
      await thread.box().press("Enter");
      await expect(thread.box()).toHaveValue("");
      await expect(other.getByRole("button", { name: "Stop" })).toBeVisible();
      await otherBox.fill("Draft");
      if (closes) await thread.window().close();
      await thread.goOn();
      await expect(otherBox).toHaveValue("Second\n\nDraft");
      if (!closes) await expect(thread.box()).toHaveValue("Second\n\nDraft");
      await other.waitForTimeout(800);
      await expect(otherBox).toHaveValue("Second\n\nDraft");
      expect((await getDesktopState(other)).composerDraft).toBe("Second\n\nDraft");

      await thread.allowMessages(true);
      await otherBox.press("Enter");
      await expect(other.getByTestId("transcript")).toContainText("Answer 2.");
      await expect(otherBox).toHaveValue("");
      if (!closes) await expect(thread.box()).toHaveValue("");
      expect(thread.asked()).toBe(2);
    } finally {
      await thread.close();
    }
  });
