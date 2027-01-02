import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  selectSession,
  selectSidePanel,
  TINY_PNG_BASE64,
  type PiAppWindow,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";

// Linux terminals keep Ctrl+V for the shell and paste with Ctrl+Shift+V.
const TERMINAL_PASTE_SHORTCUT =
  process.platform === "linux" ? "Control+Shift+V" : desktopShortcut("V");

test("opens task terminals with persistent output and independent shell tabs", async () => {
  test.setTimeout(90_000);

  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("terminal-root");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Terminal host thread");

    await selectSidePanel(window, "Terminal");
    const terminal = window.getByTestId("integrated-terminal");
    await expect(terminal).toBeVisible();
    await expect(window.getByTestId("terminal-tab")).toHaveCount(1);

    await terminal.locator(".xterm").click();
    await window.keyboard.type("printf 'PI_TERMINAL_OK\\n'; pwd");
    await window.keyboard.press("Enter");
    await expect(terminal.locator(".xterm-rows")).toContainText("PI_TERMINAL_OK", {
      timeout: 15_000,
    });
    await expect(terminal.locator(".xterm-rows")).toContainText(basename(workspacePath), {
      timeout: 15_000,
    });

    await window.keyboard.press(desktopShortcut("J"));
    await expect(terminal).toHaveCount(0);
    // What is typed next is a message.
    await expect(window.getByTestId("composer")).toBeFocused();
    await window.keyboard.type("It works");
    await expect(window.getByTestId("composer")).toHaveValue("It works");
    await window.keyboard.press(desktopShortcut("J"));
    await expect(window.getByTestId("integrated-terminal").locator(".xterm-rows")).toContainText(
      "PI_TERMINAL_OK",
      {
        timeout: 15_000,
      },
    );

    await createNamedThread(window, "Terminal other thread");
    await expect(window.getByTestId("integrated-terminal")).toHaveCount(0);
    await window.keyboard.press(desktopShortcut("J"));
    await expect(window.getByTestId("integrated-terminal")).toBeVisible();
    await expect(
      window.getByTestId("integrated-terminal").locator(".xterm-rows"),
    ).not.toContainText("PI_TERMINAL_OK");
    await selectSession(window, "Terminal host thread");
    await expect(window.getByTestId("integrated-terminal")).toBeVisible();
    await expect(window.getByTestId("integrated-terminal").locator(".xterm-rows")).toContainText(
      "PI_TERMINAL_OK",
      {
        timeout: 15_000,
      },
    );

    await window.getByTestId("integrated-terminal").locator(".xterm").click();
    await window.keyboard.press(desktopShortcut(","));
    await expect(window.getByTestId("settings-surface")).toHaveCount(0);
    await window.keyboard.press(desktopShortcut("Shift+O"));
    await expect(window.getByTestId("new-thread-composer")).toHaveCount(0);
    await harness.electronApp.evaluate(({ clipboard, nativeImage }, pngBase64) => {
      clipboard.writeImage(nativeImage.createFromDataURL(`data:image/png;base64,${pngBase64}`));
    }, TINY_PNG_BASE64);
    await window.keyboard.press(TERMINAL_PASTE_SHORTCUT);
    await expect
      .poll(async () => (await getDesktopState(window)).composerAttachments.length)
      .toBe(0);

    await window.getByLabel("New terminal").click();
    await expect(window.getByTestId("terminal-tab")).toHaveCount(2);
    await window.getByTestId("integrated-terminal").locator(".xterm").click();
    await window.keyboard.press(desktopShortcut("T"));
    await expect(window.getByTestId("terminal-tab")).toHaveCount(3);

    await expect(window.getByTestId("composer")).toBeVisible();

    // Shells rename tabs through OSC titles (Ubuntu's bashrc sets user@host: dir), so
    // target the panel's own close buttons rather than the "Terminal N" label.
    await window
      .getByRole("tablist", { name: "Terminal sessions" })
      .locator(".terminal-panel__tab-close")
      .last()
      .click();
    await expect(window.getByTestId("terminal-tab")).toHaveCount(2);
  } finally {
    await harness.close();
  }
});

test("persists the integrated terminal shell setting", async () => {
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("terminal-settings");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);

    await window.keyboard.press(desktopShortcut(","));
    await expect(window.getByTestId("settings-surface")).toBeVisible();
    await window.getByRole("button", { name: "General", exact: true }).click();
    const shellInput = window.getByLabel("Shell of integrated terminal");
    await shellInput.fill("/bin/zsh");
    await shellInput.press("Enter");
    await expect
      .poll(async () => (await getDesktopState(window)).integratedTerminalShell)
      .toBe("/bin/zsh");
  } finally {
    await harness.close();
  }
});

test("pastes clipboard text into the integrated terminal once", async () => {
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("terminal-paste-once");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Terminal paste thread");

    await selectSidePanel(window, "Terminal");
    const terminal = window.getByTestId("integrated-terminal");
    await expect(terminal).toBeVisible();
    await terminal.locator(".xterm").click();
    await expect(terminal.locator(".xterm-rows")).toContainText(
      new RegExp(`${escapeRegExp(basename(workspacePath))}|[#$%]\\s*$`),
      { timeout: 15_000 },
    );

    await harness.electronApp.evaluate(({ clipboard }) => {
      clipboard.writeText("PI_TERMINAL_PASTE_ONCE");
    });
    await window.keyboard.press(TERMINAL_PASTE_SHORTCUT);

    // Join rows so a paste that soft-wraps after a long prompt still counts once.
    await expect
      .poll(async () =>
        countOccurrences(
          ((await terminal.locator(".xterm-rows").innerText()) ?? "").replace(/\n/g, ""),
          "PI_TERMINAL_PASTE_ONCE",
        ),
      )
      .toBe(1);
  } finally {
    await harness.close();
  }
});

test("writes an oversized terminal paste in chunks instead of dropping it", async () => {
  test.setTimeout(180_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("terminal-paste-large");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Terminal large paste thread");

    await selectSidePanel(window, "Terminal");
    const terminal = window.getByTestId("integrated-terminal");
    await expect(terminal).toBeVisible();
    await terminal.locator(".xterm").click();
    await expect(terminal.locator(".xterm-rows")).toContainText(
      new RegExp(`${escapeRegExp(basename(workspacePath))}|[#$%]\\s*$`),
      { timeout: 15_000 },
    );

    // Payload exceeds MAX_WRITE_LENGTH (128 KiB) so the old code path dropped the
    // whole write. 3000 lines of 63 chars + newline = 192000 bytes, then a unique
    // end marker so we can wait for the full paste to land before sending EOF.
    const lineCount = 3000;
    const payload = `${`${"X".repeat(63)}\n`.repeat(lineCount)}ENDMARKER\n`;
    expect(payload.length).toBeGreaterThan(128 * 1024);

    // Start a receiver that installs its stdin pipe before announcing readiness.
    // This keeps the test independent of whether the shell has handed the PTY to
    // the child by the time Playwright's Enter keypress resolves.
    const receiverReady = "PI_TERMINAL_RECEIVER_READY";
    const receiverDone = "PI_TERMINAL_RECEIVER_DONE";
    const receiverScript = [
      'const fs = require("node:fs")',
      'const output = fs.createWriteStream("payload.txt")',
      "process.stdin.pipe(output)",
      'process.stdout.write("PI_TERMINAL_RECEIVER_" + "READY\\n")',
    ].join(";");
    await window.keyboard.type(`node -e '${receiverScript}'; echo PI_TERMINAL_RECEIVER_""DONE`);
    await window.keyboard.press("Enter");
    await expect(terminal.locator(".xterm-rows")).toContainText(receiverReady, { timeout: 15_000 });

    await harness.electronApp.evaluate(({ clipboard }, text) => {
      clipboard.writeText(text);
    }, payload);
    await window.keyboard.press(TERMINAL_PASTE_SHORTCUT);
    // Check the receiver's file, not the terminal: drawing 192 KB of echo lags far behind
    // the PTY when several test apps share the machine.
    const payloadPath = join(workspacePath, "payload.txt");
    await expect
      .poll(() => readFile(payloadPath, "utf8").catch(() => ""), { timeout: 60_000 })
      .toContain("ENDMARKER");

    await window.keyboard.press("Control+D");
    // The done line prints only after xterm has drawn the echo ahead of it.
    await expect(terminal.locator(".xterm-rows")).toContainText(receiverDone, { timeout: 60_000 });
    expect(await readFile(payloadPath, "utf8")).toBe(payload);
  } finally {
    await harness.close();
  }
});

test("showing a terminal again does not carry out its old output again", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("terminal-shown-again");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Terminal shown again");
    // Stands in for the clipboard of this Mac.
    await window.evaluate(() => {
      const copied: string[] = [];
      Object.assign(globalThis, { copiedByTerminal: copied });
      navigator.clipboard.writeText = async (text) => void copied.push(text);
    });
    const copied = () =>
      window.evaluate(
        () => (globalThis as unknown as { copiedByTerminal: string[] }).copiedByTerminal,
      );

    await selectSidePanel(window, "Terminal");
    const terminal = window.getByTestId("integrated-terminal");
    await terminal.locator(".xterm").click();

    // Like an editor: it asks the terminal what it is, copies a word, and keeps what it is sent.
    const program = [
      'const fs = require("node:fs")',
      "process.stdin.setRawMode(true)",
      'process.stdin.on("data", (data) => fs.appendFileSync("received.txt", data))',
      `process.stdout.write("\\x1b[c\\x1b]52;c;${Buffer.from("old words").toString("base64")}\\x07ASKED_" + "ONCE\\n")`,
    ].join(";");
    await window.keyboard.type(`node -e '${program}'`);
    await window.keyboard.press("Enter");
    await expect(terminal.locator(".xterm-rows")).toContainText("ASKED_ONCE", { timeout: 15_000 });
    const received = () =>
      readFile(join(workspacePath, "received.txt"), "utf8").catch(() => "nothing yet");
    const answer = "\x1b[?1;2c";
    await expect.poll(received, { timeout: 15_000 }).toBe(answer);
    await expect.poll(copied).toEqual(["old words"]);

    await window.keyboard.press(desktopShortcut("J"));
    await expect(terminal).toHaveCount(0);
    // Somebody who is quicker than the drawing: this runs once the terminal is there, and before it
    // has drawn anything.
    await window.evaluate(() => {
      new MutationObserver((_changes, observer) => {
        const input = document.querySelector(".xterm-helper-textarea");
        if (!input) return;
        observer.disconnect();
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", "early ");
        input.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true }));
      }).observe(document.body, { childList: true, subtree: true });
    });
    await window.keyboard.press(desktopShortcut("J"));
    await expect(terminal.locator(".xterm-rows")).toContainText("ASKED_ONCE", { timeout: 15_000 });

    await terminal.locator(".xterm").click();
    await window.keyboard.type("typed");
    await expect.poll(received, { timeout: 15_000 }).toContain("typed");
    expect(await received()).toBe(`${answer}early typed`);
    expect(await copied()).toEqual(["old words"]);
  } finally {
    await harness.close();
    await rm(userDataDir, { recursive: true, force: true });
    await rm(dirname(workspacePath), { recursive: true, force: true });
  }
});

test("a shell that asks before its terminal is first drawn gets its answer", async () => {
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("terminal-first-question");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Terminal first question");
    // Like fish, this shell asks the terminal what it is as soon as it starts.
    await useShell(
      window,
      workspacePath,
      "stty raw -echo\nprintf '\\033[cASKED'\nexec cat > received.txt\n",
    );
    await startUnseen(window, workspacePath, "ASKED");

    await selectSidePanel(window, "Terminal");
    await expect(window.getByTestId("integrated-terminal").locator(".xterm-rows")).toContainText(
      "ASKED",
    );
    await expect
      .poll(() => readFile(join(workspacePath, "received.txt"), "utf8"))
      .toBe("\x1b[?1;2c");
  } finally {
    await harness.close();
    await rm(userDataDir, { recursive: true, force: true });
    await rm(dirname(workspacePath), { recursive: true, force: true });
  }
});

test("leaving a terminal while it is first drawn does not carry out its output twice", async () => {
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("terminal-left-early");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Terminal left early");
    const clipboard = await holdClipboard(window);
    await useShell(
      window,
      workspacePath,
      `stty raw -echo\nprintf '\\033[c${copies("first")}ASKED'\nexec cat > received.txt\n`,
    );
    await startUnseen(window, workspacePath, "ASKED");

    await selectSidePanel(window, "Terminal");
    const terminal = window.getByTestId("integrated-terminal");
    // The question is answered, and the drawing waits for the clipboard.
    await expect.poll(clipboard.copied).toEqual(["first"]);
    const received = () => readFile(join(workspacePath, "received.txt"), "utf8").catch(() => "");
    await expect.poll(received).toBe("\x1b[?1;2c");
    await window.keyboard.press(desktopShortcut("J"));
    await expect(terminal).toHaveCount(0);
    await clipboard.release(0);

    await window.keyboard.press(desktopShortcut("J"));
    await expect(terminal.locator(".xterm-rows")).toContainText("ASKED");
    await terminal.locator(".xterm").click();
    await window.keyboard.type("typed");
    await expect.poll(received).toContain("typed");
    expect(await received()).toBe("\x1b[?1;2ctyped");
    expect(await clipboard.copied()).toEqual(["first"]);
  } finally {
    await harness.close();
    await rm(userDataDir, { recursive: true, force: true });
    await rm(dirname(workspacePath), { recursive: true, force: true });
  }
});

test("a restarted terminal gets nothing of what the old one was still drawing", async () => {
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("terminal-restart");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Terminal restart");
    const clipboard = await holdClipboard(window);
    // The second one only notes its size and what it is sent.
    await useShell(
      window,
      workspacePath,
      [
        "if [ -e first.txt ]; then",
        "stty size > size.txt; stty raw -echo; printf SECOND; exec cat > second.txt",
        "fi",
        "stty raw -echo",
        `printf '${copies("one")}\\033[c${copies("two")}\\033[cOLD'`,
        "exec cat > first.txt\n",
      ].join("\n"),
    );

    await selectSidePanel(window, "Terminal");
    const rows = window.getByTestId("integrated-terminal").locator(".xterm-rows");
    await expect.poll(clipboard.copied).toEqual(["one"]);
    await expect
      .poll(() => readFile(join(workspacePath, "first.txt"), "utf8").catch(() => "not yet"))
      .toBe("");

    // The old drawing goes on right after Restart is pressed, before the app has answered...
    await window.evaluate(() => {
      document.querySelector<HTMLElement>('[aria-label="Restart terminal"]')!.click();
      (globalThis as unknown as HeldClipboard).heldCopies[0]!.release();
    });
    await expect.poll(clipboard.copied).toEqual(["one", "two"]);
    const second = () => readFile(join(workspacePath, "second.txt"), "utf8").catch(() => "not yet");
    await expect.poll(second).not.toBe("not yet");
    // ...and once more when the new shell runs.
    await clipboard.release(1);

    await expect(rows).toContainText("SECOND");
    await expect(rows).not.toContainText("OLD");
    // Nobody has to click before typing, and the shell knows the size of what is shown.
    await window.keyboard.type("typed");
    await expect.poll(second).toContain("typed");
    expect(await second()).toBe("typed");
    const size = await readFile(join(workspacePath, "size.txt"), "utf8");
    await expect(rows.locator("> div")).toHaveCount(Number(size.split(" ")[0]));
  } finally {
    await harness.close();
    await rm(userDataDir, { recursive: true, force: true });
    await rm(dirname(workspacePath), { recursive: true, force: true });
  }
});

test("a terminal tab learns the size that the panel got while another tab was shown", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("terminal-size");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Terminal size");
    await selectSidePanel(window, "Terminal");
    const terminal = window.getByTestId("integrated-terminal");
    const tabs = window.getByTestId("terminal-tab");
    /** Asks the shell in the shown tab, which may not have been told yet. */
    const expectSize = async (matches: (size: string) => boolean) => {
      let size = "";
      await expect(async () => {
        await terminal.locator(".xterm").click();
        await window.keyboard.type("stty size > size.txt");
        await window.keyboard.press("Enter");
        await expect
          .poll(async () => {
            size = await readFile(join(workspacePath, "size.txt"), "utf8").catch(() => "");
            return matches(size);
          })
          .toBe(true);
      }).toPass({ timeout: 20_000 });
      await rm(join(workspacePath, "size.txt"));
      return size;
    };

    const first = await expectSize((size) => /^\d+ \d+\n$/.test(size) && size !== "24 80\n");
    await window.getByLabel("New terminal").click();
    await expect(tabs).toHaveCount(2);
    await harness.electronApp.evaluate(({ BrowserWindow }) => {
      const [shown] = BrowserWindow.getAllWindows();
      const [width = 0, height = 0] = shown?.getSize() ?? [];
      shown?.setSize(width, height - 120);
    });
    const second = await expectSize((size) => /^\d+ \d+\n$/.test(size) && size !== first);

    await tabs.first().click();
    await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
    await expectSize((size) => size === second);
  } finally {
    await harness.close();
    await rm(userDataDir, { recursive: true, force: true });
    await rm(dirname(workspacePath), { recursive: true, force: true });
  }
});

test("an error in the terminal stands above it, and goes with the next step that works", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("terminal-errors");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Terminal errors");
    const terminal = window.getByTestId("integrated-terminal");
    const error = terminal.locator(".terminal-panel__error");
    const tabs = window.getByTestId("terminal-tab");
    const rows = terminal.locator(".xterm-rows > div");

    // A first start that fails has no terminal yet, and still says why.
    await rename(workspacePath, `${workspacePath}-moved`);
    await selectSidePanel(window, "Terminal");
    await expect(error).toContainText("no such file or directory");
    await expect(error).not.toContainText("remote method");
    await rename(`${workspacePath}-moved`, workspacePath);

    for (let count = 1; count <= 8; count += 1) {
      await window.getByLabel("New terminal").click();
      await expect(tabs).toHaveCount(count);
      await expect(error).toHaveCount(0);
    }
    await expect(rows).not.toHaveCount(24);
    const allRows = await rows.count();

    const ninthFails = async () => {
      await window.getByLabel("New terminal").click();
      await expect(error).toHaveText(
        "You can have up to 8 terminal tabs. Close one to open another.",
      );
      // The terminal stays, and is fitted to the room that is left.
      await expect.poll(() => rows.count()).toBeLessThan(allRows);
      await expect(tabs).toHaveCount(8);
    };
    const everythingIsBack = async () => {
      await expect(error).toHaveCount(0);
      await expect(rows).toHaveCount(allRows);
    };
    await ninthFails();
    await tabs.first().click();
    await everythingIsBack();
    await ninthFails();
    await window.getByLabel("Restart terminal").click();
    await everythingIsBack();
    await ninthFails();
    await terminal.locator(".terminal-panel__tab-close").last().click();
    await expect(tabs).toHaveCount(7);
    await everythingIsBack();
  } finally {
    await harness.close();
    await rm(userDataDir, { recursive: true, force: true });
    await rm(dirname(workspacePath), { recursive: true, force: true });
  }
});

interface HeldClipboard {
  readonly heldCopies: { readonly text: string; readonly release: () => void }[];
}

/** Stands in for the clipboard of this Mac. Each copy takes until the test lets it go on. */
async function holdClipboard(window: Page) {
  await window.evaluate(() => {
    const heldCopies: { text: string; release: () => void }[] = [];
    Object.assign(globalThis, { heldCopies });
    navigator.clipboard.writeText = (text) =>
      new Promise((release) => void heldCopies.push({ text, release }));
  });
  return {
    copied: () =>
      window.evaluate(() =>
        (globalThis as unknown as HeldClipboard).heldCopies.map((copy) => copy.text),
      ),
    release: (index: number) =>
      window.evaluate(
        (at) => (globalThis as unknown as HeldClipboard).heldCopies[at]!.release(),
        index,
      ),
  };
}

/** What a shell script prints to copy a text. */
function copies(text: string): string {
  return `\\033]52;c;${Buffer.from(text).toString("base64")}\\007`;
}

/** New terminals run this script in place of the person's own shell. */
async function useShell(window: Page, workspacePath: string, script: string): Promise<void> {
  const shell = join(workspacePath, "test-shell");
  await writeFile(shell, `#!/bin/sh\n${script}`, { mode: 0o755 });
  await window.evaluate(
    (path) => (globalThis as unknown as PiAppWindow).piApp!.setIntegratedTerminalShell(path),
    shell,
  );
}

/** Starts the shell while no terminal is drawn, so what it says first waits in the saved output. */
async function startUnseen(window: Page, workspacePath: string, says: string): Promise<void> {
  const workspace = await waitForWorkspaceByPath(window, workspacePath);
  const sessionId = (await getDesktopState(window)).selectedSessionId;
  await expect
    .poll(() =>
      window.evaluate(
        async ([workspaceId, scopeId]) => {
          const api = (globalThis as unknown as PiAppWindow).piApp!;
          const size = { cols: 80, rows: 24 };
          const panel = await api.ensureTerminalPanel(workspaceId!, scopeId!, size);
          return panel.sessions[0]?.replay;
        },
        [workspace.id, sessionId],
      ),
    )
    .toContain(says);
}

function countOccurrences(value: string, needle: string): number {
  let count = 0;
  let index = value.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = value.indexOf(needle, index + needle.length);
  }
  return count;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
