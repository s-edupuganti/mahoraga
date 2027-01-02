import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { LOCALE_STORAGE_KEY } from "../../src/i18n";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  waitForTimelineLayout,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";
import { appendMessagesToSessionFile, sessionFilePathFromCatalog } from "../helpers/session-file";

const ANSWER_WITH_CODE = [
  "Use this:",
  "",
  "```sh",
  "ls -la",
  "```",
  "",
  "Or run both lines:",
  "",
  "```ts",
  "const first = 1;",
  "const second = 2;",
  "```",
  "",
  "```",
  "plain block",
  "```",
  "",
  "It lists files.",
].join("\n");

async function launchWithCodeAnswer(name: string) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace(name);
  await seedAgentDir(agentDir);

  let sessionRef: { readonly workspaceId: string; readonly sessionId: string };
  let harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Copy buttons thread");
    const state = await getDesktopState(window);
    if (!state.selectedWorkspaceId || !state.selectedSessionId) {
      throw new Error("Expected selected workspace and session after creating thread");
    }
    sessionRef = {
      workspaceId: state.selectedWorkspaceId,
      sessionId: state.selectedSessionId,
    };
  } finally {
    await harness.close();
  }

  const sessionFile = await sessionFilePathFromCatalog(userDataDir, sessionRef);
  await appendMessagesToSessionFile(sessionFile, [
    { role: "user", text: "How?" },
    { role: "assistant", text: ANSWER_WITH_CODE },
  ]);

  harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  const window = await harness.firstWindow();
  await waitForWorkspaceByPath(window, workspacePath);
  await selectSession(window, "Copy buttons thread");
  await waitForTimelineLayout(window);
  return { harness, window };
}

async function installMockClipboard(page: Page) {
  await page.evaluate(() => {
    const writes: string[] = [];
    (globalThis as { __copyButtonWrites?: string[] }).__copyButtonWrites = writes;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text: string) => {
          writes.push(text);
          return Promise.resolve();
        },
      },
    });
  });
  return {
    readWrites: () =>
      page.evaluate(() => [
        ...((globalThis as { __copyButtonWrites?: string[] }).__copyButtonWrites ?? []),
      ]),
  };
}

test("answers have Copy beside Fork, each code block has Copy, and both work with mouse, keyboard, and screen reader", async () => {
  test.setTimeout(60_000);
  const { harness, window } = await launchWithCodeAnswer("copy-buttons-en");
  try {
    const mockClipboard = await installMockClipboard(window);
    const answer = window.locator(".timeline-item--assistant").last();
    await expect(answer).toContainText("It lists files.");

    // Copy is available beside Fork without selecting any text first, and code headers
    // do not pollute `.message__content` textContent.
    const copyAnswer = answer.getByTestId("copy-answer");
    const forkButton = answer.getByTestId("fork-from-message");
    await expect(copyAnswer).toBeVisible();
    await expect(forkButton).toBeVisible();
    await expect(copyAnswer).toHaveAccessibleName("Copy answer");
    await expect(copyAnswer).toContainText("Copy");
    const contentText = await answer.locator(".message__content").textContent();
    expect(contentText).not.toContain("Copy");
    expect(contentText).not.toContain("Copied");

    const codeCopyButtons = answer.getByTestId("copy-code-block");
    await expect(codeCopyButtons).toHaveCount(3);
    for (let index = 0; index < 3; index += 1) {
      await expect(codeCopyButtons.nth(index)).toBeVisible();
      await expect(codeCopyButtons.nth(index)).toHaveAccessibleName("Copy code");
      await expect(codeCopyButtons.nth(index)).toHaveAttribute("data-label", "Copy");
    }

    const expectedWrites: string[] = [];

    // Clicking Answer Copy copies the full answer markdown and announces success.
    await copyAnswer.click();
    expectedWrites.push(ANSWER_WITH_CODE);
    await expect.poll(() => mockClipboard.readWrites()).toEqual(expectedWrites);
    await expect(copyAnswer).toContainText("Copied");
    await expect(copyAnswer).toHaveAttribute("data-copied", "");
    await expect(answer.getByTestId("answer-copy-status")).toHaveText("Answer copied");

    // Clicking the first code block copies only that block without a trailing newline,
    // shows confirmation on that block only, and announces it in the status live region.
    await codeCopyButtons.nth(0).click();
    expectedWrites.push("ls -la");
    await expect.poll(() => mockClipboard.readWrites()).toEqual(expectedWrites);
    await expect(codeCopyButtons.nth(0)).toHaveAttribute("data-label", "Copied");
    await expect(codeCopyButtons.nth(0)).toHaveAttribute("data-copied", "");
    await expect(codeCopyButtons.nth(1)).toHaveAttribute("data-label", "Copy");
    await expect(answer.getByTestId("code-copy-status")).toHaveText("Code copied");

    // Multi-line code block preserves internal newlines while omitting the trailing fence newline.
    await codeCopyButtons.nth(1).click();
    expectedWrites.push("const first = 1;\nconst second = 2;");
    await expect.poll(() => mockClipboard.readWrites()).toEqual(expectedWrites);

    // Keyboard activation works for both code block and answer Copy buttons.
    await codeCopyButtons.nth(2).focus();
    await expect(codeCopyButtons.nth(2)).toBeFocused();
    await window.keyboard.press("Enter");
    expectedWrites.push("plain block");
    await expect.poll(() => mockClipboard.readWrites()).toEqual(expectedWrites);
    await expect(codeCopyButtons.nth(2)).toHaveAttribute("data-label", "Copied");

    await copyAnswer.focus();
    await expect(copyAnswer).toBeFocused();
    await window.keyboard.press("Space");
    expectedWrites.push(ANSWER_WITH_CODE);
    await expect.poll(() => mockClipboard.readWrites()).toEqual(expectedWrites);
    await expect(answer.getByTestId("answer-copy-status")).toHaveText("Answer copied");
  } finally {
    await harness.close();
  }
});

test("answer and code block Copy controls localize in Chinese", async () => {
  test.setTimeout(60_000);
  const { harness, window } = await launchWithCodeAnswer("copy-buttons-zh");
  try {
    await window.evaluate((storageKey) => {
      globalThis.localStorage.setItem(storageKey, "zh-CN");
    }, LOCALE_STORAGE_KEY);
    await window.reload();
    await waitForTimelineLayout(window);
    const mockClipboard = await installMockClipboard(window);

    const answer = window.locator(".timeline-item--assistant").last();
    const copyAnswer = answer.getByTestId("copy-answer");
    const copyCode = answer.getByTestId("copy-code-block").first();

    await expect(copyAnswer).toHaveAccessibleName("复制回答");
    await expect(copyAnswer).toContainText("复制");
    await expect(copyCode).toHaveAccessibleName("复制代码");
    await expect(copyCode).toHaveAttribute("data-label", "复制");

    await copyAnswer.click();
    await expect.poll(() => mockClipboard.readWrites()).toEqual([ANSWER_WITH_CODE]);
    await expect(copyAnswer).toContainText("已复制");
    await expect(answer.getByTestId("answer-copy-status")).toHaveText("已复制回答");

    await copyCode.click();
    await expect.poll(() => mockClipboard.readWrites()).toEqual([ANSWER_WITH_CODE, "ls -la"]);
    await expect(copyCode).toHaveAttribute("data-label", "已复制");
    await expect(answer.getByTestId("code-copy-status")).toHaveText("已复制代码");
  } finally {
    await harness.close();
  }
});

test("answer and code block Copy controls report failure when the clipboard refuses", async () => {
  test.setTimeout(60_000);
  const { harness, window } = await launchWithCodeAnswer("copy-buttons-failure");
  try {
    await window.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () => Promise.reject(new Error("Clipboard denied")),
        },
      });
    });

    const answer = window.locator(".timeline-item--assistant").last();
    const copyAnswer = answer.getByTestId("copy-answer");
    const copyCode = answer.getByTestId("copy-code-block").first();

    await copyAnswer.click();
    await expect(copyAnswer).toContainText("Not copied");
    await expect(copyAnswer).toHaveAttribute("data-copy-state", "failed");
    await expect(answer.getByTestId("answer-copy-status")).toHaveText("Could not copy answer");

    await copyCode.click();
    await expect(copyCode).toHaveAttribute("data-label", "Not copied");
    await expect(copyCode).toHaveAttribute("data-copy-state", "failed");
    await expect(answer.getByTestId("code-copy-status")).toHaveText("Could not copy code");

    // Also when navigator.clipboard is unavailable altogether.
    await window.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: undefined,
      });
    });
    const secondCode = answer.getByTestId("copy-code-block").nth(1);
    await secondCode.click();
    await expect(secondCode).toHaveAttribute("data-label", "Not copied");
    await expect(secondCode).toHaveAttribute("data-copy-state", "failed");
    await expect(answer.getByTestId("code-copy-status")).toHaveText("Could not copy code");
  } finally {
    await harness.close();
  }
});
