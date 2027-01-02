import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { SessionQueuedMessage } from "@pi-gui/session-driver";
import {
  createNamedThread,
  emitTestSessionEvent,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  selectSession,
  triggerWindowActivation,
  type DesktopHarness,
} from "../helpers/electron-app";
import { LOCALE_STORAGE_KEY } from "../../src/i18n/preference";
import { idle, LONG, openThread, THREAD } from "../helpers/small-disk-thread";

test.skip(process.platform !== "darwin", "Uses a small disk image");
test.setTimeout(120_000);

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/unsent-sign");
const SAYS = "Messages wait in this chat until you send or delete them.";

const row = (page: Page, title: string) =>
  page.locator(".session-row").filter({ hasText: title }).first();
const sign = (page: Page, title = THREAD) => row(page, title).locator(".session-row__unsent");

/** A thread in which "Third" waits while the model works on "Second". */
async function waiting(extension?: string) {
  const thread = await openThread(extension === undefined ? {} : { extension });
  await thread.askFirst();
  let answer = () => {};
  const answered = new Promise<void>((done) => (answer = done));
  thread.whenAsked(async () => {
    await answered;
    return LONG;
  });
  await thread.box().fill("Second");
  await thread.box().press("Enter");
  await expect.poll(thread.asked).toBe(2);
  await thread.box().fill("Third");
  await thread.box().press("Enter");
  const messages = (page = thread.window()) => page.getByTestId("queued-composer-message");
  await expect(messages()).toHaveCount(1);
  return {
    ...thread,
    messages,
    close: () => {
      answer();
      return thread.close();
    },
  };
}

test("the list shows which thread has messages that were not sent, before it is opened and until they are gone", async () => {
  const thread = await waiting();
  try {
    await createNamedThread(thread.window(), "Other");
    // It is sent when its turn comes.
    await expect(sign(thread.window())).toHaveCount(0);
    await thread.forceQuit();
    thread.whenAsked(async () => LONG);
    await thread.start(async () => {
      // The app opens the thread that was selected last, so this one is closed.
      const page = thread.window();
      await expect(page.locator(".chat-header__title")).toHaveText("Other");
      await expect(sign(page)).toBeVisible();
      await expect(sign(page, "Other")).toHaveCount(0);
      await expect(
        row(page, THREAD).getByRole("button", { name: new RegExp(`^${THREAD} ?, ?${SAYS}`) }),
      ).toBeVisible();
      // The pointer reaches it, and with it what it means, while the buttons of the row are there.
      await sign(page).hover();
      await expect(row(page, THREAD).getByRole("button", { name: /^Archive/ })).toBeVisible();
      await expect(sign(page)).toHaveAttribute("title", SAYS);
      await capture(page);
      await setLanguage(page, "zh-CN");
      await expect(sign(page)).toHaveAttribute(
        "title",
        "此会话中有消息在等待，直到你发送或删除它们。",
      );
      await setLanguage(page, "en");
    });
    const page = thread.window();
    await expect(thread.messages()).toHaveCount(1);
    await expect(sign(page)).toBeVisible();
    await thread.messages().getByRole("button", { name: "Send" }).click();
    await expect(sign(page)).toHaveCount(0);
    await expect.poll(thread.asked).toBe(3);
    await idle(page);

    await test.step("the news of a thread is enough, without reading the list again", async () => {
      const { workspaces } = await getDesktopState(page);
      const workspace = workspaces[0]!;
      const other = workspace.sessions.find(({ title }) => title === "Other")!;
      const sessionRef = { workspaceId: workspace.id, sessionId: other.id };
      const timestamp = new Date().toISOString();
      const tell = (queuedMessages: readonly SessionQueuedMessage[]) =>
        emitTestSessionEvent(thread.app(), {
          type: "sessionUpdated",
          sessionRef,
          timestamp,
          snapshot: {
            ref: sessionRef,
            workspace: { workspaceId: workspace.id, path: workspace.path },
            title: other.title,
            status: "idle",
            updatedAt: timestamp,
            ...(queuedMessages.length > 0 ? { queuedMessages } : {}),
          },
        });
      const message = { id: "a", mode: "followUp", text: "A" } as const;
      const times = { createdAt: timestamp, updatedAt: timestamp };
      await tell([{ ...message, ...times, leftOver: "unsure" }]);
      await expect(sign(page, "Other")).toBeVisible();
      await tell([{ ...message, ...times }]);
      await expect(sign(page, "Other")).toHaveCount(0);
      await tell([{ ...message, ...times, leftOver: "notSent" }]);
      await expect(sign(page, "Other")).toBeVisible();
      await tell([]);
      await expect(sign(page, "Other")).toHaveCount(0);
    });
  } finally {
    await thread.close();
  }
});

test("another copy of the app shows it only once the messages are not waiting in the first", async () => {
  const thread = await waiting();
  let other: DesktopHarness | undefined;
  try {
    const { workspaces } = await getDesktopState(thread.window());
    other = await launchDesktop(await makeUserDataDir(), {
      agentDir: join(thread.disk.at, "app", "agent"),
      initialWorkspaces: [workspaces[0]!.path],
      scrubProviderEnv: true,
      testMode: "background",
    });
    const page = await other.firstWindow();
    await expect(row(page, THREAD)).toBeVisible();
    await expect(sign(page)).toHaveCount(0);
    await thread.forceQuit();
    await triggerWindowActivation(other);
    await expect(sign(page)).toBeVisible();
    await selectSession(page, THREAD);
    await expect(thread.messages(page)).toHaveCount(1);
    await expect(sign(page)).toBeVisible();
    await thread
      .messages(page)
      .getByRole("button", { name: /^Delete/ })
      .click();
    await expect(sign(page)).toHaveCount(0);
  } finally {
    await other?.close();
    await thread.close();
  }
});

/** An extension with a command that goes on in the other thread of this folder. */
const GOES_ELSEWHERE = `
  const { readdirSync } = require("node:fs");
  const { join } = require("node:path");
  module.exports = (pi) => {
    pi.registerCommand("elsewhere", {
      handler: async (_args, ctx) => {
        const folder = ctx.sessionManager.getSessionDir();
        const files = readdirSync(folder).filter((name) => name.endsWith(".jsonl"));
        const here = ctx.sessionManager.getSessionFile();
        await ctx.switchSession(files.map((name) => join(folder, name)).find((file) => file !== here));
      },
    });
  };
`;

test("when a command takes the messages along to another thread, the sign goes with them", async () => {
  const thread = await waiting(GOES_ELSEWHERE);
  try {
    await createNamedThread(thread.window(), "Other");
    await thread.forceQuit();
    thread.whenAsked(async () => LONG);
    await thread.start();
    const page = thread.window();
    await expect(sign(page)).toBeVisible();
    // The first Enter picks it from the list of commands.
    await thread.box().fill("/elsewhere");
    await thread.box().press("Enter");
    await thread.box().press("Enter");
    await expect(sign(page, "Other")).toBeVisible();
    await expect(sign(page)).toHaveCount(0);
  } finally {
    await thread.close();
  }
});

async function setLanguage(page: Page, locale: "en" | "zh-CN") {
  await page.evaluate(
    ({ key, next }) => {
      localStorage.setItem(key, next);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: next }));
    },
    { key: LOCALE_STORAGE_KEY, next: locale },
  );
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
}

async function capture(page: Page) {
  mkdirSync(ARTIFACTS, { recursive: true });
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((mode) => window.piApp?.setThemeMode(mode), theme);
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
      .toBe(theme);
    await page.locator(".sidebar").screenshot({ path: join(ARTIFACTS, `${theme}.png`) });
  }
}
