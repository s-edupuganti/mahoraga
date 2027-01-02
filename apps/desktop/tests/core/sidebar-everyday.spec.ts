import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";

const commandModifier = process.platform === "darwin" ? "Meta" : "Control";

async function chooseWorkspaceGrouping(window: Page): Promise<void> {
  await window.getByRole("button", { name: "Customize Sidebar" }).click();
  await window.getByRole("menuitem", { name: "Grouping" }).click();
  await window.getByRole("menuitemradio", { name: "Workspace" }).click();
}

test("header thread menu closes when switching threads by keyboard", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("header-menu-switch");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Thread A");
    await createNamedThread(window, "Thread B");
    const headerTitle = window.locator(".chat-header__title");
    await expect(headerTitle).toHaveText("Thread B");

    // Open Thread B's header menu, then switch to Thread A via Cmd/Ctrl+2.
    await window.getByTestId("thread-header-menu").click();
    const headerMenu = window.locator(".chat-header__menu");
    await expect(headerMenu).toBeVisible();

    await window.keyboard.press(desktopShortcut("2"));
    await expect(headerTitle).toHaveText("Thread A");
    await expect(headerMenu).toHaveCount(0);

    // Switching back to Thread B must not reopen the stale menu.
    await window.keyboard.press(desktopShortcut("1"));
    await expect(headerTitle).toHaveText("Thread B");
    await expect(headerMenu).toHaveCount(0);

    // Same when switching threads with Ctrl+Tab.
    await window.getByTestId("thread-header-menu").click();
    await expect(headerMenu).toBeVisible();
    await window.keyboard.down("Control");
    await window.keyboard.press("Tab");
    await window.keyboard.up("Control");
    await expect(headerTitle).toHaveText("Thread A");
    await expect(headerMenu).toHaveCount(0);

    // Opening New thread via shortcut and returning also keeps the menu closed.
    await window.getByTestId("thread-header-menu").click();
    await expect(headerMenu).toBeVisible();
    await window.keyboard.press(desktopShortcut("N"));
    await expect(window.getByTestId("new-thread-composer")).toBeVisible();
    await window.keyboard.press(desktopShortcut("2"));
    await expect(headerTitle).toHaveText("Thread A");
    await expect(headerMenu).toHaveCount(0);
  } finally {
    await harness.close();
  }
});

test("pinned threads stay above workspace folders and match shortcut slot order", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("pinned-above-folders");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Regular thread");
    await createNamedThread(window, "Starred thread");

    const pinnedRow = window.locator(".session-row", { hasText: "Starred thread" });
    await pinnedRow.hover();
    await window.getByRole("button", { name: /Pin Starred thread/ }).click();

    const pinnedSection = window.getByRole("region", { name: "Pinned threads" });
    await expect(pinnedSection).toBeVisible();

    await chooseWorkspaceGrouping(window);
    const folderGroup = window.locator(".workspace-group").first();
    await expect(folderGroup).toBeVisible();
    await expect(folderGroup.locator(".session-row__title")).toHaveText(["Regular thread"]);

    const pinnedBox = await pinnedSection.boundingBox();
    const folderBox = await folderGroup.boundingBox();
    expect(pinnedBox).not.toBeNull();
    expect(folderBox).not.toBeNull();
    expect(pinnedBox!.y).toBeLessThan(folderBox!.y);

    // Holding the shortcut modifier numbers rows top-to-bottom: 1 above 2.
    await window.keyboard.down(commandModifier);
    try {
      const slot1 = window.locator('[data-thread-shortcut="1"]');
      const slot2 = window.locator('[data-thread-shortcut="2"]');
      await expect(slot1).toContainText("Starred thread");
      await expect(slot2).toContainText("Regular thread");
      const slot1Box = await slot1.boundingBox();
      const slot2Box = await slot2.boundingBox();
      expect(slot1Box).not.toBeNull();
      expect(slot2Box).not.toBeNull();
      expect(slot1Box!.y).toBeLessThan(slot2Box!.y);
    } finally {
      await window.keyboard.up(commandModifier);
    }
  } finally {
    await harness.close();
  }
});

test("thread rename keeps typed text across row moves and refocus, and ignores IME Escape", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("rename-keeps-draft");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    const workspace = await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Old title");
    const state = await getDesktopState(window);
    const sessionId = state.selectedSessionId;
    expect(sessionId).toBeTruthy();

    const row = window.locator(".session-row", { hasText: "Old title" });
    await row.click({ button: "right" });
    await row.getByRole("menu").getByRole("button", { name: "Rename thread" }).click();

    const input = window.getByLabel("Rename thread Old title");
    await expect(input).toBeFocused();
    // Initial focus selects the existing title so typing replaces it cleanly.
    await window.keyboard.type("Release");
    await expect(input).toHaveValue("Release");

    // Moving the row to another section (pinned) remounts it; typing more must append, not wipe.
    await window.evaluate(
      async ({ workspaceId, targetSessionId }) => {
        await globalThis.window.piApp?.setSessionPinned(
          { workspaceId, sessionId: targetSessionId },
          true,
        );
      },
      { workspaceId: workspace.id, targetSessionId: sessionId! },
    );
    await expect(window.getByRole("region", { name: "Pinned threads" })).toBeVisible();
    await expect(input).toBeFocused();
    await window.keyboard.type(" notes");
    await expect(input).toHaveValue("Release notes");

    // Blurring and refocusing the rename field also must not select-all and overwrite the draft.
    await input.evaluate((element) => {
      (element as HTMLInputElement).blur();
      (element as HTMLInputElement).focus();
    });
    await window.keyboard.type(" v2");
    await expect(input).toHaveValue("Release notes v2");

    // Escape during IME composition must not close the rename form or discard typed text.
    await input.evaluate((element) => {
      element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect(input).toBeVisible();
    await expect(input).toHaveValue("Release notes v2");

    // Saving commits the full typed title.
    await input.press("Enter");
    await expect(input).toHaveCount(0);
    await expect(window.locator(".chat-header__title")).toHaveText("Release notes v2");

    // Non-composing Escape still cancels a rename without saving.
    const renamedRow = window.locator(".session-row", { hasText: "Release notes v2" });
    await renamedRow.click({ button: "right" });
    await renamedRow.getByRole("menu").getByRole("button", { name: "Rename thread" }).click();
    const secondInput = window.getByLabel("Rename thread Release notes v2");
    await expect(secondInput).toBeFocused();
    await window.keyboard.type("Discarded");
    await expect(secondInput).toHaveValue("Discarded");
    await secondInput.press("Escape");
    await expect(secondInput).toHaveCount(0);
    await expect(window.locator(".chat-header__title")).toHaveText("Release notes v2");
  } finally {
    await harness.close();
  }
});
