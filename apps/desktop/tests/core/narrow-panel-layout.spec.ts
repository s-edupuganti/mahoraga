import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  selectSidePanel,
} from "../helpers/electron-app";

test("keeps Files preview toolbar actions inside the editor pane in a narrow window", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("narrow-files-toolbar-check");
  await writeFile(join(workspacePath, "plan.md"), "# Plan\n\nBuy everything on Friday.\n", "utf8");

  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const page = await harness.firstWindow();
    await createNamedThread(page, "Narrow files check");
    await selectSidePanel(page, "Files");

    const tree = page.getByTestId("file-workbench-tree");
    await tree.locator('.file-workbench__tree-row--file[data-file-path="plan.md"]').click();

    const editor = page.getByTestId("file-editor");
    await expect(editor.getByTestId("file-workbench-preview")).toContainText("Buy everything");

    // In a wide window, the open file tab's foot stays flush on the tab-strip bottom border.
    const tabStripBox = await editor.locator(".file-editor__tab-strip").boundingBox();
    const tabBox = await editor.getByTestId("file-workbench-tab").boundingBox();
    expect(tabStripBox).not.toBeNull();
    expect(tabBox).not.toBeNull();
    expect(
      Math.abs(tabBox!.y + tabBox!.height - (tabStripBox!.y + tabStripBox!.height)),
    ).toBeLessThanOrEqual(2);

    // Collapse the sidebar and shrink to a narrow window so the Files side panel gets tight.
    await page.getByRole("button", { name: "Toggle sidebar" }).click();
    await page.setViewportSize({ width: 720, height: 700 });
    await expect.poll(async () => (await editor.boundingBox())?.width ?? 9999).toBeLessThan(350);

    const editorBox = await editor.boundingBox();
    expect(editorBox).not.toBeNull();
    const viewSource = editor.getByRole("button", { name: "View source", exact: true });
    const copyFile = editor.getByRole("button", { name: "Copy file", exact: true });
    const openFile = editor.getByRole("button", { name: "Open", exact: true });

    for (const button of [viewSource, copyFile, openFile]) {
      await expect(button).toBeVisible();
      const box = await button.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(editorBox!.x - 1);
      expect(box!.x + box!.width).toBeLessThanOrEqual(editorBox!.x + editorBox!.width + 1);
    }
  } finally {
    await harness.close();
  }
});

test("keeps view-header action buttons on a single line in a narrow window", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace(
    "very-long-workspace-folder-name-for-narrow-layout-check",
  );

  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const page = await harness.firstWindow();
    await page.keyboard.press(desktopShortcut(","));
    await page
      .getByRole("button", { name: /Skills/i })
      .first()
      .click();

    const newSkill = page.getByRole("button", { name: "New skill", exact: true });
    await expect(newSkill).toBeVisible();
    await page.setViewportSize({ width: 720, height: 700 });
    await expect(newSkill).toBeVisible();

    const textLineCount = await newSkill.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getClientRects().length;
    });
    expect(textLineCount).toBe(1);

    const headerBox = await page.locator(".settings-view .view-header").boundingBox();
    const buttonBox = await newSkill.boundingBox();
    expect(headerBox).not.toBeNull();
    expect(buttonBox).not.toBeNull();
    expect(buttonBox!.x + buttonBox!.width).toBeLessThanOrEqual(
      headerBox!.x + headerBox!.width + 1,
    );
  } finally {
    await harness.close();
  }
});
