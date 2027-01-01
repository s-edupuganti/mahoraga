import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  fireDueScheduledTasks,
  getDesktopState,
  makeGitWorkspace,
  runOrchestrationRuntimeTool,
  seedNamedTextSessionFixture,
  selectSession,
  startThreadFromSurface,
  type DesktopHarness,
} from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";

const OTHER = "Other thread";
const THREADS = ["From the page", "In a worktree", "Forked", "From a schedule", "From an agent"];

const row = (window: Page, title: string) => window.locator(".session-row", { hasText: title });
const markOf = (window: Page, title: string) =>
  row(window, title).getAttribute("data-sidebar-indicator");
const hasMark = (window: Page, title: string, mark: string) =>
  expect(row(window, title)).toHaveAttribute("data-sidebar-indicator", mark);

/** A model that names a thread after its message, and answers each one when the test says so. */
async function openApp(name: string) {
  const held: (() => void)[] = [];
  const made = await scriptedApp(
    name,
    async ({ toolNames, messages }) => {
      const said = messages.map(({ content }) => content).join("\n");
      const title = [...THREADS, OTHER].find((thread) => said.includes(thread));
      if (!toolNames.includes("bash")) return { text: title ?? "Thread" };
      await new Promise<void>((answer) => held.push(answer));
      return { text: "Finished." };
    },
    makeGitWorkspace,
  );
  return {
    ...made,
    isAsked: () => expect.poll(() => held.length, { timeout: 20_000 }).toBeGreaterThan(0),
    answer: () => held.splice(0).forEach((go) => go()),
  };
}

const send = async (window: Page, words: string) => {
  await window.getByTestId("composer").fill(words);
  await window.getByTestId("composer").press("Enter");
};

const openThread = async (window: Page) => {
  const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
    await getDesktopState(window);
  return { workspaceId, sessionId };
};

test("a thread that nobody looks at gets its mark the first time it finishes, however it began", async () => {
  test.setTimeout(180_000);
  const { launch, server, workspace, userDataDir, isAsked, answer } = await openApp("first-mark");
  for (const title of ["Terminal one", "Terminal two"])
    await seedNamedTextSessionFixture(join(userDataDir, "agent"), workspace, {
      title,
      userText: "Said in the terminal",
      assistantText: "Answered in the terminal",
    });
  let app = await launch("drive");
  try {
    let window = await app.firstWindow();
    await hasMark(window, "Terminal one", "none");
    await hasMark(window, "Terminal two", "none");

    await startThreadFromSurface(window, { prompt: OTHER });
    await isAsked();
    answer();
    await expect(window.getByTestId("transcript")).toContainText("Finished.");
    await hasMark(window, OTHER, "none");
    const other = await openThread(window);
    // The sidebar shows five threads of a folder and all that are pinned, so each of these has a row.
    await window.evaluate(
      async (titles) => {
        const app = globalThis.window.piApp!;
        for (const { id: workspaceId, sessions } of (await app.getState()).workspaces)
          for (const { id: sessionId, title } of sessions)
            if (titles.includes(title))
              await app.setSessionPinned({ workspaceId, sessionId }, true);
      },
      [OTHER, "Terminal one", "Terminal two"],
    );

    const at = new Date(Date.now() + 3_600_000).toISOString();
    const runTask = async (target: Parameters<typeof makeTask>[1]) => {
      await makeTask(window, target, at);
      fireDueScheduledTasks(app, at).catch(() => undefined);
    };
    const begin: Readonly<Record<string, () => Promise<unknown>>> = {
      "From the page": () => startThreadFromSurface(window, { prompt: "From the page" }),
      "In a worktree": () =>
        startThreadFromSurface(window, { prompt: "In a worktree", environment: "worktree" }),
      Forked: async () => {
        await window.getByTestId("fork-from-message").first().click();
        await window.getByTestId("fork-modal-confirm").click();
        await expect
          .poll(async () => (await openThread(window)).sessionId)
          .not.toBe(other.sessionId);
        await window.evaluate(
          (target) => globalThis.window.piApp!.renameSession(target, "Forked"),
          await openThread(window),
        );
        await send(window, "Forked");
      },
      "From a schedule": () => runTask({ kind: "new-thread", workspaceId: other.workspaceId }),
      "From an agent": () =>
        runOrchestrationRuntimeTool(app, {
          toolName: "create_child_thread",
          toolCallId: "create-child",
          sessionRef: other,
          params: { prompt: "From an agent" },
        }),
      // It was never open here, and a task goes on with it.
      "Terminal two": async () => {
        const { workspaces } = await getDesktopState(window);
        const { id } = workspaces
          .flatMap(({ sessions }) => sessions)
          .find(({ title }) => title === "Terminal two")!;
        await runTask({
          kind: "existing-thread",
          workspaceId: other.workspaceId,
          sessionId: id,
        });
      },
    };
    for (const [title, start] of Object.entries(begin)) {
      await test.step(title, async () => {
        await start();
        await isAsked();
        await hasMark(window, title, "running");
        if ((await openThread(window)).sessionId !== other.sessionId)
          await selectSession(window, OTHER);
        // To have seen the beginning of an answer is not to have seen it.
        if (title === "From the page") {
          await selectSession(window, title);
          await selectSession(window, OTHER);
        }
        answer();
        await hasMark(window, title, "unseen");
      });
    }
    await hasMark(window, OTHER, "none");
    await hasMark(window, "Terminal one", "none");

    await app.close();
    app = await launch("drive");
    window = await app.firstWindow();
    for (const title of Object.keys(begin)) await hasMark(window, title, "unseen");
    await hasMark(window, "Terminal one", "none");
    await selectSession(window, "From an agent");
    await hasMark(window, "From an agent", "none");
  } finally {
    answer();
    await app.close();
    await server.close();
  }
});

test("a thread that a window shows gets no mark, also without the focus and in a second window", async () => {
  test.setTimeout(120_000);
  const { launch, server, isAsked, answer } = await openApp("shown-no-mark");
  const app = await launch("drive");
  try {
    const first = await app.firstWindow();
    await startThreadFromSurface(first, { prompt: "From the page" });
    await isAsked();
    answer();
    await expect(first.getByTestId("transcript")).toContainText("Finished.");
    // No window of a background test has the focus.
    await hasMark(first, "From the page", "none");

    const second = await openSecondWindow(app, first);
    await startThreadFromSurface(second, { prompt: OTHER });
    await isAsked();
    answer();
    await expect(second.getByTestId("transcript")).toContainText("Finished.");

    const goOn = async () => {
      await send(first, "Go on");
      await isAsked();
      // The second window is the active one now, and the first still shows its thread.
      await selectSession(second, OTHER);
    };
    await goOn();
    answer();
    await expect(first.getByTestId("transcript").getByText("Finished.")).toHaveCount(2);
    await hasMark(second, "From the page", "none");
    await hasMark(first, "From the page", "none");

    await goOn();
    await app.electronApp.evaluate(({ BrowserWindow }) => {
      const hidden = BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id)[0]!;
      Object.assign(hidden, { isMinimized: () => true });
    });
    answer();
    await expect.poll(() => markOf(second, "From the page")).toBe("unseen");
  } finally {
    answer();
    await app.close();
    await server.close();
  }
});

async function makeTask(
  window: Page,
  target:
    | { readonly kind: "new-thread"; readonly workspaceId: string }
    | {
        readonly kind: "existing-thread";
        readonly workspaceId: string;
        readonly sessionId: string;
      },
  at: string,
) {
  await window.evaluate((input) => globalThis.window.piApp!.createScheduledTask(input), {
    title: "From a schedule",
    instruction: "From a schedule",
    schedule: { kind: "once" as const, at },
    target,
  });
}

async function openSecondWindow(app: DesktopHarness, source: Page): Promise<Page> {
  const opened = app.electronApp.waitForEvent("window");
  await app.electronApp.evaluate(
    ({ BrowserWindow }, modifier) => {
      BrowserWindow.getAllWindows()[0]!.webContents.sendInputEvent({
        type: "keyDown",
        keyCode: "n",
        modifiers: [modifier, "shift"],
      });
    },
    process.platform === "darwin" ? ("meta" as const) : ("control" as const),
  );
  const window = await opened;
  expect(window).not.toBe(source);
  await expect(window.getByTestId("composer")).toBeVisible();
  return window;
}
