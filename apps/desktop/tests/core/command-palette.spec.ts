import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  createSessionViaIpc,
  desktopShortcut,
  emitTestSessionEvent,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  selectSidePanel,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";

function palette(window: Page) {
  return window.getByTestId("command-palette");
}

function paletteOptions(window: Page) {
  return palette(window).getByRole("option");
}

async function openPalette(window: Page, key: "K" | "P"): Promise<void> {
  await window.keyboard.press(desktopShortcut(key));
  await expect(palette(window)).toBeVisible();
  await expect(window.getByTestId("command-palette-input")).toBeFocused();
}

test("Cmd/Ctrl+K finds chats and actions, Cmd/Ctrl+P opens files", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("command-palette");
  await mkdir(join(workspacePath, "docs"), { recursive: true });
  await writeFile(join(workspacePath, "docs", "beta-notes.md"), "# Beta notes\n", "utf8");
  await writeFile(join(workspacePath, "alpha.ts"), "export const alpha = 1;\n", "utf8");

  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Alpha planning thread");
    await createNamedThread(window, "Beta review thread");
    const title = window.locator(".chat-header__title");
    await expect(title).toHaveText("Beta review thread");

    // Recents list every workspace's threads, most recent first, then actions.
    await openPalette(window, "K");
    const recents = palette(window).getByRole("group", { name: "Recents" });
    await expect(recents.getByRole("option")).toHaveText([
      /Beta review thread.*Current/,
      /Alpha planning thread/,
    ]);
    await expect(palette(window).getByRole("group", { name: "Actions" })).toContainText(
      "New thread",
    );

    // Typing ranks chat titles; Enter opens the highlighted one.
    await window.keyboard.type("alpha plan");
    await expect(paletteOptions(window).first()).toContainText("Alpha planning thread");
    await expect(paletteOptions(window).first()).toHaveAttribute("aria-selected", "true");
    await window.keyboard.press("Enter");
    await expect(palette(window)).toHaveCount(0);
    await expect(title).toHaveText("Alpha planning thread");
    await expect(window.getByTestId("composer")).toBeFocused();

    // Tab cycles the filter tabs; Escape closes. Cmd/Ctrl+K again toggles it closed.
    await openPalette(window, "K");
    await window.keyboard.press("Tab");
    await window.keyboard.press("Tab");
    await expect(palette(window).getByRole("tab", { name: "Workspaces" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(paletteOptions(window)).toHaveText([/command-palette/]);
    await window.keyboard.press("Escape");
    await expect(palette(window)).toHaveCount(0);
    await openPalette(window, "K");
    await window.keyboard.press(desktopShortcut("K"));
    await expect(palette(window)).toHaveCount(0);

    // Another app shortcut closes the palette before acting on the thread behind it.
    await openPalette(window, "K");
    await window.keyboard.press(desktopShortcut("J"));
    await expect(palette(window)).toHaveCount(0);
    await expect(window.getByTestId("integrated-terminal")).toBeVisible();
    // Off macOS, Ctrl+K in the focused terminal stays with the shell.
    await window.getByTestId("composer").click();

    // Side panel tools open from the palette; the same action hides the panel again.
    const tools = window.getByRole("tablist", { name: "Workspace tools" });
    await openPalette(window, "K");
    await window.keyboard.type("toggle review");
    await window.keyboard.press("Enter");
    await expect(tools.getByRole("tab", { name: "Review" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await openPalette(window, "K");
    await window.keyboard.type("toggle review");
    await window.keyboard.press("Enter");
    await expect(tools).toHaveCount(0);

    // Actions run from the palette, and the palette also works over Settings.
    await openPalette(window, "K");
    await window.keyboard.type("appearance");
    await window.keyboard.press("Enter");
    await expect(window.getByTestId("settings-surface")).toBeVisible();
    await expect(window.locator(".view-header__title")).toHaveText("Appearance");
    await openPalette(window, "K");
    await window.keyboard.type("beta review");
    await window.keyboard.press("Enter");
    await expect(window.getByTestId("settings-surface")).toHaveCount(0);
    await expect(title).toHaveText("Beta review thread");

    // Cmd/Ctrl+P searches the thread's files and opens the pick in the Files panel.
    await openPalette(window, "P");
    await window.keyboard.type("beta notes");
    await expect(paletteOptions(window).first()).toContainText("beta-notes.md");
    await expect(paletteOptions(window).first()).toContainText("docs");
    await window.keyboard.press("Enter");
    await expect(palette(window)).toHaveCount(0);
    const files = window.getByTestId("file-workbench");
    await expect(files).toBeVisible();
    await expect(files.locator(".file-editor__tab--active")).toContainText("beta-notes.md");
    await expect(files.getByTestId("file-editor-breadcrumb")).toContainText("docs");

    // With no query, Cmd/Ctrl+P lists the open tabs. "Go to file" switches K to P.
    await openPalette(window, "K");
    await window.keyboard.type("go to file");
    await window.keyboard.press("Enter");
    await expect(palette(window)).toHaveAttribute("aria-label", "Go to file");
    await expect(palette(window).getByRole("group", { name: "Open files" })).toContainText(
      "beta-notes.md",
    );
    await window.keyboard.type("alpha");
    await paletteOptions(window).filter({ hasText: "alpha.ts" }).click();
    await expect(files.locator(".file-editor__tab--active")).toContainText("alpha.ts");
    await expect(files.getByTestId("file-workbench-tab")).toHaveCount(2);

    // Enter pressed before the ranking catches up still opens the typed query's match.
    await openPalette(window, "P");
    await window.keyboard.type("beta-n");
    await window.keyboard.press("Enter");
    await expect(palette(window)).toHaveCount(0);
    await expect(files.locator(".file-editor__tab--active")).toContainText("beta-notes.md");
  } finally {
    await harness.close();
  }
});

test("the sidebar has a search button with its shortcut, also in the drawer and in Chinese", async () => {
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [await makeWorkspace("sidebar-search")],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Garden");
    await createNamedThread(window, "Kitchen");
    const button = window.getByTestId("sidebar-search");
    const field = window.getByTestId("command-palette-input");
    const tooltip = window.getByRole("tooltip", { name: /^Search/ });

    await expect(button).toHaveAccessibleName("Search");
    await expect(tooltip).toHaveCSS("opacity", "0");
    await button.hover();
    await expect(tooltip).toHaveCSS("opacity", "1");
    await expect(tooltip).toHaveText(`Search${process.platform === "darwin" ? "⌘K" : "Ctrl+K"}`);

    await button.click();
    await expect(field).toBeFocused();
    await expect(field).toHaveAccessibleName("Search chat titles, workspaces and actions");
    await window.keyboard.press("Escape");
    await expect(palette(window)).toHaveCount(0);
    await expect(button).toBeFocused();
    await window.keyboard.press("Enter");
    await expect(field).toBeFocused();
    await window.keyboard.press("Escape");

    // In a narrow window the sidebar lies over the thread, and goes once a thread is chosen.
    await harness.electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(560, 700),
    );
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(560);
    if ((await button.count()) === 0) await window.getByTestId("sidebar-toggle").click();
    await expect(window.getByTestId("sidebar-drawer-backdrop")).toBeVisible();
    await button.click();
    await window.keyboard.press("Escape");
    await expect(button).toBeFocused();
    await window.keyboard.press("Enter");
    // The thread that is shown already counts too.
    await field.fill("Kitchen");
    await window.keyboard.press("Enter");
    await expect(window.getByTestId("sidebar-drawer-backdrop")).toHaveCount(0);

    await window.evaluate(() => localStorage.setItem("pi-gui:locale", "zh-CN"));
    await window.reload();
    await window.getByTestId("sidebar-toggle").click();
    await expect(button).toHaveAccessibleName("搜索");
    await button.click();
    await expect(field).toHaveAccessibleName("搜索会话标题、工作区和操作");
  } finally {
    await harness.close();
  }
});

test("clicking a button does not leave its shortcut tooltip stuck open, while Tab focus still shows it", async () => {
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [await makeWorkspace("tooltip-after-click")],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Tooltips");

    const sidebarToggle = window.getByTestId("sidebar-toggle");
    const sidebarToggleTooltip = window.locator(".sidebar-toggle__tooltip");
    const searchButton = window.getByTestId("sidebar-search");
    const searchTooltip = window.getByRole("tooltip", { name: /^Search/ });
    const customizeButton = window.getByRole("button", { name: "Customize Sidebar" });
    const customizeTooltip = window.getByRole("tooltip", { name: "Customize Sidebar" });

    // Click Toggle sidebar twice (collapse + reopen) and hover Search: only Search's tooltip shows.
    await sidebarToggle.click();
    await sidebarToggle.click();
    await searchButton.hover();
    await expect(searchTooltip).toHaveCSS("opacity", "1");
    await expect(sidebarToggleTooltip).toHaveCSS("opacity", "0");

    // Click Customize Sidebar twice (open + close menu) and move pointer away: its tooltip hides.
    await customizeButton.click();
    await customizeButton.click();
    await window.locator("textarea").hover();
    await expect(customizeTooltip).toHaveCSS("opacity", "0");

    // Keyboard navigation still shows tooltips via :focus-visible even when not hovered.
    await window.getByRole("button", { name: "New thread" }).focus();
    await window.keyboard.press("Tab");
    await expect(searchButton).toBeFocused();
    await expect(searchTooltip).toHaveCSS("opacity", "1");
  } finally {
    await harness.close();
  }
});

test("the row chosen in the command window stays chosen when the list changes underneath it", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("palette-choice");
  await writeFile(join(workspacePath, "alpha-notes.md"), "# Alpha\n", "utf8");
  await writeFile(join(workspacePath, "beta-notes.md"), "# Beta\n", "utf8");

  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    const workspace = await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "First thread");
    await createNamedThread(window, "Second thread");
    await createNamedThread(window, "Third thread");

    // Hover a row so the pointer rests there, then let a new thread join at the top.
    await openPalette(window, "K");
    const chosen = window.locator(".command-palette__item--active");
    await expect(chosen).toContainText("Third thread");
    const firstRow = paletteOptions(window).filter({ hasText: "First thread" });
    await firstRow.hover();
    await expect(chosen).toContainText("First thread");
    const box = await firstRow.boundingBox();
    expect(box).not.toBeNull();

    // As an agent or a scheduled task does meanwhile.
    await createSessionViaIpc(window, workspace.id, "Made meanwhile");
    await expect(paletteOptions(window).first()).toContainText("Made meanwhile");
    // Even a mousemove at the unchanged pointer position must not move the choice to the row now underneath.
    if (box) {
      await window.evaluate(
        ({ x, y }) => {
          const target = document.elementFromPoint(x, y);
          target?.dispatchEvent(
            new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y }),
          );
        },
        { x: box.x + box.width / 2, y: box.y + box.height / 2 },
      );
    }
    await expect(chosen).toContainText("First thread");
    await window.keyboard.press("Enter");
    await expect
      .poll(async () => {
        const state = await getDesktopState(window);
        return state.workspaces
          .flatMap(({ sessions }) => sessions)
          .find(({ id }) => id === state.selectedSessionId)?.title;
      })
      .toBe("First thread");

    // When the chosen thread disappears, selection falls back to the nearest row; a new query resets to row 0.
    await openPalette(window, "K");
    await window.keyboard.press("ArrowDown"); // Third thread
    await expect(chosen).toContainText("Third thread");
    const thirdId = (await getDesktopState(window)).workspaces
      .flatMap(({ sessions }) => sessions)
      .find(({ title }) => title === "Third thread")?.id;
    expect(thirdId).toBeTruthy();
    await window.evaluate(
      async ({ workspaceId, sessionId }) => {
        await globalThis.window.piApp?.archiveSession({ workspaceId, sessionId });
      },
      { workspaceId: workspace.id, sessionId: thirdId! },
    );
    await expect(paletteOptions(window).filter({ hasText: "Third thread" })).toHaveCount(0);
    await expect(chosen).toContainText("Second thread");
    await window.getByTestId("command-palette-input").fill("Made");
    await expect(chosen).toContainText("Made meanwhile");
    await window.keyboard.press("Escape");

    // Cmd+P files list keeps the chosen file when a new matching file joins above it.
    await selectSidePanel(window, "Files");
    await openPalette(window, "P");
    await window.getByTestId("command-palette-input").fill("notes");
    await expect(paletteOptions(window)).toHaveCount(2);
    await expect(chosen).toContainText("beta-notes.md");
    await window.keyboard.press("ArrowDown");
    await expect(chosen).toContainText("alpha-notes.md");

    await writeFile(join(workspacePath, "0-notes.md"), "# Zero\n", "utf8");
    const currentState = await getDesktopState(window);
    const activeRef = {
      workspaceId: currentState.selectedWorkspaceId!,
      sessionId: currentState.selectedSessionId!,
    };
    // Trigger useTurnsOver in the open Files workbench so the shared file list refreshes live.
    const timestamp = new Date().toISOString();
    await emitTestSessionEvent(harness, {
      type: "sessionUpdated",
      sessionRef: activeRef,
      timestamp,
      snapshot: {
        ref: activeRef,
        title: "First thread",
        preview: "",
        status: "running",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    });
    await expect(window.getByRole("button", { name: "Stop run", exact: true })).toBeVisible();
    await emitTestSessionEvent(harness, {
      type: "sessionUpdated",
      sessionRef: activeRef,
      timestamp,
      snapshot: {
        ref: activeRef,
        title: "First thread",
        preview: "",
        status: "idle",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    });
    await expect(paletteOptions(window)).toHaveCount(3);
    await expect(paletteOptions(window).first()).toContainText("0-notes.md");
    await expect(chosen).toContainText("alpha-notes.md");
    await window.keyboard.press("Enter");
    await expect(
      window.getByTestId("file-workbench").locator(".file-editor__tab--active"),
    ).toContainText("alpha-notes.md");

    // ArrowDown + Enter pressed while file ranking is still settling opens the second match.
    await openPalette(window, "P");
    const sawSettling = await window.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>(
        '[data-testid="command-palette-input"]',
      );
      const list = document.querySelector('[role="listbox"]');
      if (!input || !list) {
        return false;
      }
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setValue?.call(input, "notes");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const stillSettling = !list.textContent?.includes("0-notes.md");
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      return stillSettling;
    });
    expect(sawSettling).toBe(true);
    await expect(palette(window)).toHaveCount(0);
    await expect(
      window.getByTestId("file-workbench").locator(".file-editor__tab--active"),
    ).toContainText("beta-notes.md");

    // ArrowUp + Enter while file ranking is still settling wraps to the last match.
    await openPalette(window, "P");
    const sawSettlingUp = await window.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>(
        '[data-testid="command-palette-input"]',
      );
      const list = document.querySelector('[role="listbox"]');
      if (!input || !list) {
        return false;
      }
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setValue?.call(input, "notes");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const stillSettling = !list.textContent?.includes("0-notes.md");
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
      );
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      return stillSettling;
    });
    expect(sawSettlingUp).toBe(true);
    await expect(palette(window)).toHaveCount(0);
    await expect(
      window.getByTestId("file-workbench").locator(".file-editor__tab--active"),
    ).toContainText("alpha-notes.md");

    // Hovering an old row after Enter while results settle must not redirect the queued Enter.
    await openPalette(window, "P");
    const sawSettlingHover = await window.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>(
        '[data-testid="command-palette-input"]',
      );
      const list = document.querySelector('[role="listbox"]');
      if (!input || !list) {
        return false;
      }
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setValue?.call(input, "notes");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const stillSettling = !list.textContent?.includes("0-notes.md");
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      const staleRow = list.querySelector<HTMLElement>('[role="option"][aria-selected="false"]');
      if (!staleRow || staleRow.textContent?.includes("0-notes.md")) {
        return false;
      }
      const rect = staleRow.getBoundingClientRect();
      staleRow.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: rect.left + rect.width / 2 + 13,
          clientY: rect.top + rect.height / 2 + 7,
        }),
      );
      return stillSettling;
    });
    expect(sawSettlingHover).toBe(true);
    await expect(palette(window)).toHaveCount(0);
    await expect(
      window.getByTestId("file-workbench").locator(".file-editor__tab--active"),
    ).toContainText("0-notes.md");
  } finally {
    await harness.close();
  }
});
