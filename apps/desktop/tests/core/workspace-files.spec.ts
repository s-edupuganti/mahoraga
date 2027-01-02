import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { LOCALE_STORAGE_KEY } from "../../src/i18n";
import {
  createNamedThread,
  launchDesktop,
  selectSidePanel,
  makeUserDataDir,
  makeWorkspace,
} from "../helpers/electron-app";

async function expectConversationFileExplorerSplit(window: Page): Promise<void> {
  const conversation = window.locator(".canvas--thread");
  const editor = window.getByTestId("file-editor");
  const explorer = window.getByTestId("file-explorer");
  await expect(conversation).toBeVisible();
  await expect(editor).toBeVisible();
  await expect(explorer).toBeVisible();

  const conversationBox = await conversation.boundingBox();
  const editorBox = await editor.boundingBox();
  const explorerBox = await explorer.boundingBox();
  expect(conversationBox).not.toBeNull();
  expect(editorBox).not.toBeNull();
  expect(explorerBox).not.toBeNull();
  if (!conversationBox || !editorBox || !explorerBox) {
    throw new Error("Expected conversation, editor, and explorer boxes");
  }

  expect(conversationBox.x + conversationBox.width).toBeLessThanOrEqual(editorBox.x + 2);
  expect(editorBox.x + editorBox.width).toBeLessThanOrEqual(explorerBox.x + 2);
  expect(Math.abs(editorBox.y - explorerBox.y)).toBeLessThan(8);
  await expect(window.locator(".diff-panel")).toHaveCount(0);
}

test("Files workbench puts the explorer to the right of an open file pane", async () => {
  test.setTimeout(45_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("plain-files-workspace");
  await mkdir(join(workspacePath, "src"), { recursive: true });
  await writeFile(join(workspacePath, "src", "app.ts"), "export const ready = true;\n", "utf8");

  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Plain folder files");
    await selectSidePanel(window, "Files");

    const workbench = window.getByTestId("file-workbench");
    await expect(workbench).toBeVisible();
    await expect(window.locator(".diff-panel")).toHaveCount(0);
    await expect(window.getByTestId("file-workbench-filter")).toHaveAttribute(
      "placeholder",
      "Filter files…",
    );
    await expectConversationFileExplorerSplit(window);

    const tree = window.getByTestId("file-workbench-tree");
    await expect(
      tree.locator('.file-workbench__tree-row--file[data-file-path="README.md"]'),
    ).toBeVisible();
    await expect(
      tree.locator('.file-workbench__tree-row--file[data-file-path="src/app.ts"]'),
    ).toHaveCount(0);

    await tree.locator(".file-workbench__tree-row--dir", { hasText: "src" }).click();
    await expect(
      tree.locator('.file-workbench__tree-row--file[data-file-path="src/app.ts"]'),
    ).toBeVisible();
    await tree.locator('.file-workbench__tree-row--file[data-file-path="src/app.ts"]').click();

    const editor = window.getByTestId("file-editor");
    await expect(editor.getByTestId("file-workbench-tab")).toContainText("app.ts");
    await expect(editor.getByTestId("file-editor-breadcrumb")).toContainText("src");
    await expect(editor.getByTestId("file-workbench-preview")).toContainText("export const ready");
    await expect(
      window.getByTestId("file-explorer").getByTestId("file-workbench-preview"),
    ).toHaveCount(0);

    await window.getByTestId("file-workbench-filter").fill("app.ts");
    await expect(
      tree.locator('.file-workbench__tree-row--file[data-file-path="README.md"]'),
    ).toHaveCount(0);
    await expect(
      tree.locator('.file-workbench__tree-row--file[data-file-path="src/app.ts"]'),
    ).toBeVisible();
  } finally {
    await harness.close();
  }
});

test("Files explorer drops the previous workspace tree after a folder switch", async () => {
  test.setTimeout(45_000);
  const userDataDir = await makeUserDataDir();
  const alphaPath = await makeWorkspace("alpha-files-workspace");
  const bravoPath = await makeWorkspace("bravo-files-workspace");
  await writeFile(join(alphaPath, "alpha-only.md"), "# alpha\n", "utf8");
  await writeFile(join(bravoPath, "bravo-only.md"), "# bravo\n", "utf8");

  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [alphaPath, bravoPath],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Alpha files", { workspaceName: "alpha-files-workspace" });
    await createNamedThread(window, "Bravo files", { workspaceName: "bravo-files-workspace" });
    await window.locator(".session-row__select", { hasText: "Alpha files" }).click();
    await selectSidePanel(window, "Files");
    const tree = window.getByTestId("file-workbench-tree");
    await expect(
      tree.locator('.file-workbench__tree-row--file[data-file-path="alpha-only.md"]'),
    ).toBeVisible();
    await expect(
      tree.locator('.file-workbench__tree-row--file[data-file-path="bravo-only.md"]'),
    ).toHaveCount(0);

    await window.locator(".session-row__select", { hasText: "Bravo files" }).click();
    const workbench = window.getByTestId("file-workbench");
    if ((await workbench.count()) === 0) {
      await selectSidePanel(window, "Files");
    }
    await expect(workbench).toBeVisible();
    await expect(
      workbench.locator('.file-workbench__tree-row--file[data-file-path="bravo-only.md"]'),
    ).toBeVisible();
    await expect(
      workbench.locator('.file-workbench__tree-row--file[data-file-path="alpha-only.md"]'),
    ).toHaveCount(0);
  } finally {
    await harness.close();
  }
});

async function denyDirReadInMain(
  harness: Awaited<ReturnType<typeof launchDesktop>>,
  deniedPath: string,
): Promise<{
  getDeniedReads: () => Promise<number>;
  restore: () => Promise<void>;
}> {
  await harness.electronApp.evaluate(({}, targetPath) => {
    const fs = process.getBuiltinModule("node:fs/promises") as typeof import("node:fs/promises");
    const mod = process.getBuiltinModule("node:module") as typeof import("node:module");
    const originalOpendir = fs.opendir;
    const originalReaddir = fs.readdir;
    const state = globalThis as {
      __originalOpendir?: typeof originalOpendir;
      __originalReaddir?: typeof originalReaddir;
      __deniedFolderReads?: number;
    };
    state.__originalOpendir = originalOpendir;
    state.__originalReaddir = originalReaddir;
    state.__deniedFolderReads = 0;
    const deny = () => {
      state.__deniedFolderReads = (state.__deniedFolderReads ?? 0) + 1;
      return Promise.reject(Object.assign(new Error("Cannot list folder"), { code: "EACCES" }));
    };
    fs.opendir = ((...args: Parameters<typeof originalOpendir>) =>
      args[0] === targetPath ? deny() : originalOpendir(...args)) as typeof originalOpendir;
    fs.readdir = ((...args: Parameters<typeof originalReaddir>) =>
      args[0] === targetPath ? deny() : originalReaddir(...args)) as typeof originalReaddir;
    mod.syncBuiltinESMExports();
  }, deniedPath);

  let restored = false;
  return {
    getDeniedReads: () =>
      harness.electronApp.evaluate(
        () => (globalThis as { __deniedFolderReads?: number }).__deniedFolderReads ?? 0,
      ),
    restore: async () => {
      if (restored) {
        return;
      }
      restored = true;
      await harness.electronApp
        .evaluate(() => {
          const fs = process.getBuiltinModule(
            "node:fs/promises",
          ) as typeof import("node:fs/promises");
          const mod = process.getBuiltinModule("node:module") as typeof import("node:module");
          const state = globalThis as {
            __originalOpendir?: typeof fs.opendir;
            __originalReaddir?: typeof fs.readdir;
          };
          let changed = false;
          if (state.__originalOpendir) {
            fs.opendir = state.__originalOpendir;
            delete state.__originalOpendir;
            changed = true;
          }
          if (state.__originalReaddir) {
            fs.readdir = state.__originalReaddir;
            delete state.__originalReaddir;
            changed = true;
          }
          if (changed) {
            mod.syncBuiltinESMExports();
          }
        })
        .catch(() => undefined);
    },
  };
}

for (const problem of ["moved", "denied"] as const) {
  test(`Files distinguishes a ${problem} project folder from an empty one and recovers on Refresh`, async () => {
    test.setTimeout(60_000);
    const userDataDir = await makeUserDataDir();
    const workspacePath = await makeWorkspace(`files-${problem}`);
    await writeFile(join(workspacePath, "note.txt"), "Hello", "utf8");

    const harness = await launchDesktop(userDataDir, {
      initialWorkspaces: [workspacePath],
      testMode: "background",
    });
    let moved = false;
    let denied: Awaited<ReturnType<typeof denyDirReadInMain>> | null = null;
    try {
      const window = await harness.firstWindow();
      await createNamedThread(window, "Files");
      await selectSidePanel(window, "Files");

      const explorer = window.getByTestId("file-explorer");
      const noteRow = explorer.locator('[data-file-path="note.txt"]');
      await expect(noteRow).toBeVisible();
      await noteRow.click();
      await expect(window.getByTestId("file-workbench-preview")).toContainText("Hello");

      if (problem === "moved") {
        await rename(workspacePath, `${workspacePath}-moved`);
        moved = true;
      } else {
        denied = await denyDirReadInMain(harness, workspacePath);
      }

      await explorer.getByLabel("Refresh").click();
      await expect(explorer).toContainText("Couldn't load files");
      await expect(explorer.getByRole("alert")).toHaveText("Couldn't load files");
      await expect(explorer).not.toContainText("No files in this folder");
      await expect(explorer).not.toContainText("No indexed files");
      if (denied) {
        expect(await denied.getDeniedReads()).toBeGreaterThan(0);
      }

      // Chinese localization shows the localized load error instead of the empty-folder copy.
      await window.evaluate((storageKey) => {
        globalThis.localStorage.setItem(storageKey, "zh-CN");
      }, LOCALE_STORAGE_KEY);
      await window.reload();
      await expect(window.getByTestId("file-explorer")).toContainText("无法加载文件");

      // Switch back to English and recover the folder; Refresh brings files back.
      await window.evaluate((storageKey) => {
        globalThis.localStorage.setItem(storageKey, "en");
      }, LOCALE_STORAGE_KEY);
      await window.reload();
      await expect(window.getByTestId("file-explorer")).toContainText("Couldn't load files");

      if (moved) {
        await rename(`${workspacePath}-moved`, workspacePath);
        moved = false;
      } else if (denied) {
        await denied.restore();
      }

      await window.getByTestId("file-explorer").getByLabel("Refresh").click();
      await expect(
        window.getByTestId("file-explorer").locator('[data-file-path="note.txt"]'),
      ).toBeVisible();
    } finally {
      if (moved) {
        await rename(`${workspacePath}-moved`, workspacePath);
      }
      await denied?.restore();
      await harness.close();
    }
  });
}

test("Files shows an empty state for an empty folder and keeps readable siblings when a subfolder cannot be read", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("empty-and-partial");
  await rm(join(workspacePath, "README.md"));

  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  let denied: Awaited<ReturnType<typeof denyDirReadInMain>> | null = null;
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Empty and partial");
    await selectSidePanel(window, "Files");

    const explorer = window.getByTestId("file-explorer");
    await expect(explorer).toContainText("No files in this folder");
    await expect(explorer).not.toContainText("Couldn't load files");

    await window.evaluate((storageKey) => {
      globalThis.localStorage.setItem(storageKey, "zh-CN");
    }, LOCALE_STORAGE_KEY);
    await window.reload();
    await expect(window.getByTestId("file-explorer")).toContainText("此文件夹中没有文件");
    await expect(window.getByTestId("file-explorer")).not.toContainText("无法加载文件");
    await window.evaluate((storageKey) => {
      globalThis.localStorage.setItem(storageKey, "en");
    }, LOCALE_STORAGE_KEY);
    await window.reload();
    await expect(window.getByTestId("file-explorer")).toContainText("No files in this folder");

    // Create readable siblings plus one unreadable subfolder; Refresh lists the readable siblings.
    await mkdir(join(workspacePath, "good"), { recursive: true });
    await mkdir(join(workspacePath, "blocked"), { recursive: true });
    await writeFile(join(workspacePath, "visible.txt"), "ok", "utf8");
    await writeFile(join(workspacePath, "good", "child.txt"), "ok", "utf8");
    await writeFile(join(workspacePath, "blocked", "secret.txt"), "nope", "utf8");

    denied = await denyDirReadInMain(harness, join(workspacePath, "blocked"));

    await explorer.getByLabel("Refresh").click();
    await expect(explorer.locator('[data-file-path="visible.txt"]')).toBeVisible();
    await explorer.locator(".file-workbench__tree-row--dir", { hasText: "good" }).click();
    await expect(explorer.locator('[data-file-path="good/child.txt"]')).toBeVisible();
    await expect(explorer).not.toContainText("Couldn't load files");
  } finally {
    await denied?.restore();
    await harness.close();
  }
});
