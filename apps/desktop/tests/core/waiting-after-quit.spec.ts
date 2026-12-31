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

const NOT_SENT = "Not sent, because Mahoraga closed before.";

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
      await thread[end]();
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
