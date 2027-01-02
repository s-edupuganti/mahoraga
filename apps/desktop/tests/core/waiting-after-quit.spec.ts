import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  runOrchestrationRuntimeTool,
  selectSession,
} from "../helpers/electron-app";
import { holds, idle, LONG, openThread, THREAD } from "../helpers/small-disk-thread";

test.skip(process.platform !== "darwin", "Uses a small disk image");
test.setTimeout(90_000);

const NOT_SENT =
  "Not sent, because the agent was stopped or Mahoraga closed. Send it or delete it.";

/** A thread whose model works on "Second" until `answer` is called. */
async function working(extension?: string) {
  const thread = await openThread(extension === undefined ? {} : { extension });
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
  return {
    ...thread,
    answer: () => answer(),
    waiting,
    button: (text: string, name: string) =>
      waiting().filter({ hasText: text }).getByRole("button", { name }),
    add: async (text: string, keys = "Enter") => {
      await thread.box().fill(text);
      await thread.box().press(keys);
      await expect(thread.box()).toHaveValue("");
    },
    /** Until the model was asked so often and answered, with time for what must not happen. */
    settle: async (asked: number) => {
      await expect.poll(thread.asked).toBe(asked);
      await thread.window().waitForTimeout(500);
      await idle(thread.window());
      expect(thread.asked()).toBe(asked);
    },
  };
}

for (const end of ["quit", "forceQuit"] as const)
  test(`what waits is there again after a ${end === "quit" ? "quit" : "force quit"}, and is sent, changed or removed as the person says`, async () => {
    const thread = await working();
    try {
      await thread.add("Third");
      await thread.attach();
      await thread.add("Fourth");
      await expect(thread.waiting()).toHaveText([/^Third/, /^Fourth/]);
      // A correction that the agent did not read yet. It has a row, and does not show as waiting.
      await thread.add("Fifth", "ControlOrMeta+Enter");
      await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Fifth$/]);
      await expect(thread.waiting().getByText(NOT_SENT)).toHaveCount(0);

      await thread[end]();
      thread.whenAsked(async () => LONG);
      await thread.start();
      await expect(thread.waiting()).toHaveText([/^Third/, /^Fourth/, /^Fifth/]);
      await expect(thread.waiting().getByText(NOT_SENT)).toHaveCount(3);
      await expect(
        thread.waiting().filter({ hasText: "Fourth" }).locator(".queued-composer-attachment"),
      ).toHaveCount(2);
      await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
      await expect(thread.box()).toHaveValue("");
      await thread.window().waitForTimeout(500);
      expect(thread.asked()).toBe(2);

      await thread.button("Fourth", "Send").click();
      await thread.settle(3);
      expect(thread.told()).toEqual(["First", "Second", "Fourth"]);
      await expect(thread.rows().last().locator(".timeline-item__attachment")).toHaveCount(2);
      await expect(thread.waiting()).toHaveText([/^Third/, /^Fifth/]);

      await thread.button("Third", "Edit").click();
      await expect(thread.box()).toHaveValue("Third");
      await thread.box().fill("Third, changed");
      await thread.box().press("Enter");
      await thread.settle(4);
      expect(thread.told()).toEqual(["First", "Second", "Fourth", "Third, changed"]);
      await thread.button("Fifth", "Delete").click();
      await expect(thread.waiting()).toHaveCount(0);

      await thread[end]();
      await thread.start();
      await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Fourth$/, /Third, changed$/]);
      await expect(thread.waiting()).toHaveCount(0);
      await expect(thread.box()).toHaveValue("");
      expect(thread.asked()).toBe(4);
    } finally {
      thread.answer();
      await thread.close();
    }
  });

test("what waits when the person presses Stop still does, in every window and after a restart, and the draft stays", async () => {
  const thread = await working();
  try {
    await thread.attach();
    await thread.add("Third");
    await thread.add("Fourth");
    await thread.add("Fifth", "ControlOrMeta+Enter");
    await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Fifth$/]);
    await thread.box().fill("Draft");
    await thread.boxIsSaved("Draft");
    const other = await thread.openOther();
    // The correction is in the thread, as if it were sent, and not in the list.
    await expect(other.getByTestId("queued-composer-message")).toHaveCount(2);

    await thread.window().getByRole("button", { name: "Stop" }).click();
    thread.answer();
    await thread.settle(2);
    for (const window of [thread.window(), other]) {
      const waiting = window.getByTestId("queued-composer-message");
      await expect(waiting).toHaveText([/^Third/, /^Fourth/, /^Fifth/]);
      await expect(waiting.getByText(NOT_SENT)).toHaveCount(3);
      await expect(window.getByTestId("composer")).toHaveValue("Draft");
    }
    await other.close();
    await expect(thread.window().locator(".session-row__unsent")).toHaveCount(1);
    // The agent did not read it, so the thread does not show it as sent any more.
    await expect(thread.rows()).toHaveText([/First$/, /Second$/]);

    thread.whenAsked(async () => LONG);
    await thread.quit();
    await thread.start();
    await expect(thread.waiting()).toHaveText([/^Third/, /^Fourth/, /^Fifth/]);
    await expect(
      thread.waiting().filter({ hasText: "Third" }).locator(".queued-composer-attachment"),
    ).toHaveCount(2);
    await expect(thread.box()).toHaveValue("Draft");
    await thread.settle(2);

    await thread.button("Third", "Send").click();
    await thread.settle(3);
    expect(thread.told()).toEqual(["First", "Second", "Third"]);
    await thread.button("Fourth", "Delete").click();
    await expect(thread.waiting()).toHaveText([/^Fifth/]);
    await expect(thread.box()).toHaveValue("Draft");
  } finally {
    thread.answer();
    await thread.close();
  }
});

test("the second click of a double click leaves alone what took the place of its button", async () => {
  const thread = await working();
  try {
    // So many that the list scrolls. Then what is left of it moves up, and not down.
    const messages = ["Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth", "Ninth"];
    for (const message of messages) await thread.add(message);
    await expect(thread.waiting()).toHaveCount(messages.length);
    await thread.forceQuit();
    await thread.start();
    const notSent = thread.waiting().getByText(NOT_SENT);
    await expect(notSent).toHaveCount(messages.length);
    const { mouse, keyboard } = thread.window();
    const doubleClick = async (text: string, name: string, next: readonly [string, string]) => {
      const { x, y, width, height } = (await thread.button(text, name).boundingBox())!;
      const at = [x + width / 2, y + height / 2] as const;
      await mouse.move(...at);
      await mouse.down();
      await mouse.up();
      const isThere = () =>
        thread.window().evaluate(([x, y]) => {
          const button = document.elementFromPoint(x, y)?.closest("button");
          const message = button?.closest(".queued-composer-message");
          return [
            message?.querySelector(".queued-composer-message__text")?.textContent,
            button?.textContent,
          ];
        }, at);
      await expect.poll(isThere).toEqual(next);
      await mouse.down({ clickCount: 2 });
      await mouse.up({ clickCount: 2 });
      // Time for what must not happen.
      await thread.window().waitForTimeout(500);
    };

    // It is sent at once, and the next one comes up. That one still waits for the person.
    await doubleClick("Third", "Send", ["Fourth", "Send"]);
    await expect.poll(thread.asked).toBe(3);
    await expect(notSent).toHaveCount(6);
    await expect(thread.waiting()).toHaveCount(6);
    // A turn goes on now, so this one waits. It does not go into that turn.
    await doubleClick("Fourth", "Send", ["Fourth", "Send now"]);
    await expect(notSent).toHaveCount(5);
    await expect(thread.waiting()).toHaveCount(6);
    await expect(thread.rows().last()).toHaveText(/Third$/);
    await doubleClick("Fourth", "Delete", ["Fifth", "Delete"]);
    await expect(thread.waiting()).toHaveText(messages.slice(2).map((text) => RegExp(`^${text}`)));

    // A key that is held down presses once. A new press, and a click of its own, count.
    await thread.button("Fifth", "Send").focus();
    await keyboard.down("Enter");
    await expect(thread.button("Fifth", "Send now")).toBeFocused();
    await keyboard.down("Enter");
    await thread.window().waitForTimeout(500);
    await expect(thread.waiting()).toHaveCount(5);
    await keyboard.up("Enter");
    await keyboard.press("Enter");
    await expect(thread.waiting()).toHaveCount(4);
    await expect(thread.rows().last()).toHaveText(/Fifth$/);
    await thread.button("Sixth", "Delete").click();
    await expect(thread.waiting()).toHaveCount(3);
  } finally {
    thread.answer();
    await thread.close();
  }
});

test("a waiting message that was just sent does not come back when the app is killed in that moment", async () => {
  const thread = await working();
  try {
    await thread.add("Third");
    await thread.add("Fourth");
    await expect(thread.waiting()).toHaveCount(2);
    const killed = new Promise<void>((resolve, reject) => {
      thread.whenAsked(async () => {
        thread.forceQuit().then(resolve, reject);
        return LONG;
      });
    });
    thread.answer();
    await killed;
    expect(thread.told()).toEqual(["First", "Second", "Third"]);

    thread.whenAsked(async () => LONG);
    await thread.start();
    await expect(thread.rows()).toHaveText([/First$/, /Second$/, /Third$/]);
    await expect(thread.waiting()).toHaveText([/^Fourth/]);
    await thread.window().waitForTimeout(500);
    expect(thread.asked()).toBe(3);
  } finally {
    thread.answer();
    await thread.close();
  }
});

for (const end of ["quit", "forceQuit"] as const)
  test(`a message on its way at a ${end === "quit" ? "quit is in the box again" : "force quit waits"}, and only there`, async () => {
    const thread = await openThread({ extension: holds("before_agent_start") });
    const waiting = thread.window().getByTestId("queued-composer-message");
    try {
      await thread.askFirst();
      await thread.attach();
      await thread.hold();
      await thread.box().fill("Second");
      await thread.box().press("Enter");
      await expect(thread.rows()).toHaveText([/First$/, /Second$/]);
      await expect(waiting).toHaveCount(0);
      await thread.box().fill("Draft");
      await thread.boxIsSaved("Draft");
      const isSaved = await thread[end]();
      // The extension holds the start until the app is gone, and quitting does not wait for it.
      if (end === "quit") expect(isSaved).toBe(true);
      await thread.goOn();
      await thread.start();
      const now = thread.window().getByTestId("queued-composer-message");
      if (end === "quit") {
        await thread.expectInBox("Second\n\nDraft", ["First"]);
        await expect(now).toHaveCount(0);
        return;
      }
      await expect(now).toHaveText([/^Second/]);
      await expect(now.getByText(NOT_SENT)).toBeVisible();
      await expect(now.locator(".queued-composer-attachment")).toHaveCount(2);
      await expect(thread.box()).toHaveValue("Draft");
      await expect(thread.window().locator(".composer-attachment")).toHaveCount(0);
      await expect(thread.rows()).toHaveText([/First$/]);
      expect(thread.asked()).toBe(1);
      await now.getByRole("button", { name: "Send" }).click();
      await expect(thread.window().getByTestId("transcript")).toContainText("Answer 2.");
      expect(thread.told()).toEqual(["First", "Second"]);
      await expect(thread.box()).toHaveValue("Draft");
      await expect(now).toHaveCount(0);
    } finally {
      await thread.close();
    }
  });

/** An extension that is not loaded, and so holds the opening of a thread, while there is a file. */
const LOADS_LATE = `
  const { existsSync } = require("node:fs");
  module.exports = async () => {
    while (existsSync(__dirname + "/hold")) await new Promise((resolve) => setTimeout(resolve, 20));
  };
`;

test("a message that is sent while its thread is still being opened is in the box after a force quit", async () => {
  const thread = await openThread({ extension: LOADS_LATE });
  const hold = join(thread.disk.at, "app", "agent", "extensions", "hold");
  try {
    await thread.askFirst();
    // The app opens the thread that was selected last before it shows a window.
    await createNamedThread(thread.window(), "Other");
    await thread.quit();
    await thread.start(async () => {
      await thread.box().fill("Draft");
      await thread.boxIsSaved("Draft");
      writeFileSync(hold, "");
    });
    await thread.box().fill("Second");
    await thread.box().press("Enter");
    await expect(thread.box()).toHaveValue("");
    await thread.boxIsSaved("Second");
    await thread.forceQuit();
    rmSync(hold);
    await thread.start();
    await expect(thread.box()).toHaveValue("Second");
    await expect(thread.rows()).toHaveText([/First$/]);
    await expect(thread.window().getByTestId("queued-composer-message")).toHaveCount(0);
    expect(thread.asked()).toBe(1);
  } finally {
    rmSync(hold, { force: true });
    await thread.close();
  }
});

test("on a full disk the person is told that what waits is not saved, and it is once there is room", async () => {
  const thread = await working();
  try {
    await thread.add("Third");
    await expect(thread.waiting()).toHaveCount(1);
    thread.disk.fill();
    // More than fits in what is left of a block.
    await thread.box().fill(`Fourth${" and more".repeat(1_000)}`);
    await thread.box().press("Enter");
    await expect(thread.waiting()).toHaveText([/^Third/, /^Fourth/]);
    await expect(thread.window().getByTestId("extension-notices")).toContainText(
      "There is no room left on the disk, so the messages that wait in this chat are not saved.",
    );
    thread.disk.free();
    await thread.quit();
    thread.whenAsked(async () => LONG);
    await thread.start();
    await expect(thread.waiting()).toHaveText([/^Third/, /^Fourth/]);
    await expect(thread.waiting().getByText(NOT_SENT)).toHaveCount(2);
    expect(thread.asked()).toBe(2);
  } finally {
    thread.answer();
    await thread.close();
  }
});

test("a message from an agent waits like any other, and a new one is not told as queued because of it", async () => {
  const thread = await working();
  try {
    const to = await getDesktopState(thread.window());
    await createNamedThread(thread.window(), "Sender");
    const from = await getDesktopState(thread.window());
    const tell = async (message: string) => {
      const { details } = await runOrchestrationRuntimeTool(thread.app(), {
        toolName: "send_message_to_thread",
        sessionRef: { workspaceId: from.selectedWorkspaceId, sessionId: from.selectedSessionId },
        params: { thread_id: `${to.selectedWorkspaceId}:${to.selectedSessionId}`, message },
      });
      return details as { readonly status?: string; readonly queuedMessageCount?: number };
    };
    expect(await tell("Third")).toMatchObject({ status: "queued", queuedMessageCount: 1 });
    await thread.forceQuit();
    thread.whenAsked(async () => LONG);
    await thread.start();
    await expect(thread.waiting()).toHaveText([/^Third/]);
    await expect(thread.waiting().getByText(NOT_SENT)).toBeVisible();
    expect(await tell("Fourth")).toMatchObject({ status: "sent", queuedMessageCount: 0 });
    await selectSession(thread.window(), THREAD);
    await thread.settle(3);
    expect(thread.told()).toEqual(["First", "Second", "Fourth"]);
    await expect(thread.waiting()).toHaveText([/^Third/]);
  } finally {
    thread.answer();
    await thread.close();
  }
});

/** An extension with a command that goes on in a new thread. */
const BEGINS_A_THREAD = `
  module.exports = (pi) => {
    pi.registerCommand("fresh", {
      handler: async (_args, ctx) => {
        await ctx.newSession({ setup: async (thread) => void thread.appendSessionInfo("Fresh") });
      },
    });
  };
`;

test("what goes along to an extension's new thread is there after a quit, though nothing was said in it", async () => {
  const thread = await working(BEGINS_A_THREAD);
  try {
    await thread.add("Third");
    await expect(thread.waiting()).toHaveCount(1);
    await thread.forceQuit();
    thread.whenAsked(async () => LONG);
    await thread.start();
    await expect(thread.waiting()).toHaveText([/^Third/]);
    // The first Enter picks it from the list of commands.
    await thread.box().fill("/fresh");
    await thread.box().press("Enter");
    await thread.box().press("Enter");
    await selectSession(thread.window(), "Fresh");
    await expect(thread.waiting()).toHaveText([/^Third/]);
    await thread.quit();
    await thread.start();
    await expect(thread.waiting()).toHaveCount(0);
    await selectSession(thread.window(), "Fresh");
    await expect(thread.waiting()).toHaveText([/^Third/]);
    await expect(thread.waiting().getByText(NOT_SENT)).toBeVisible();
    expect(thread.asked()).toBe(2);
  } finally {
    thread.answer();
    await thread.close();
  }
});
