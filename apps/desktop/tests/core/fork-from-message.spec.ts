import { expect, test } from "@playwright/test";
import { join } from "node:path";
import {
  getDesktopState,
  launchDesktop,
  makeGitWorkspace,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  seedForkSessionFixture,
  selectSession,
  startThreadFromSurface,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";

test("forks a thread from an assistant response into a new sidebar session", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeGitWorkspace("fork-from-message-workspace");
  await seedAgentDir(agentDir);
  await seedForkSessionFixture(agentDir, workspacePath);

  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await selectSession(window, "Fork fixture session");

    const transcript = window.getByTestId("transcript");
    await expect(transcript).toContainText("Third fork question");

    const workspace = await waitForWorkspaceByPath(window, workspacePath);
    const before = await getDesktopState(window);
    const beforeWorkspace = before.workspaces.find((entry) => entry.id === workspace.id);
    const beforeSessionCount = beforeWorkspace?.sessions.length ?? 0;
    const beforeSelectedSessionId = before.selectedSessionId;

    // Fork after the second assistant response (codex-style); history up to and including it branches off.
    const secondAnswer = transcript.locator(".timeline-item--assistant", {
      hasText: "Second fork answer",
    });
    await secondAnswer.hover();
    await secondAnswer.getByTestId("fork-from-message").click();

    const forkModal = window.getByTestId("fork-modal");
    await expect(forkModal).toBeVisible();
    await expect(window.getByTestId("fork-modal-preview")).toContainText("Second fork answer");
    await expect(window.getByTestId("fork-environment-local")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(window.getByTestId("fork-environment-local")).toHaveText("Same folder");
    await expect(window.getByTestId("fork-environment-worktree")).toHaveText("New worktree");

    await window.getByTestId("fork-modal-confirm").click();
    await expect(forkModal).toHaveCount(0);

    // A new session is created and selected with a numbered fork title.
    await expect
      .poll(async () => {
        const state = await getDesktopState(window);
        const ws = state.workspaces.find((entry) => entry.id === workspace.id);
        return ws?.sessions.length ?? 0;
      })
      .toBe(beforeSessionCount + 1);

    const after = await getDesktopState(window);
    expect(after.selectedSessionId).not.toBe(beforeSelectedSessionId);
    expect(after.selectedWorkspaceId).toBe(workspace.id);
    const firstFork = after.workspaces
      .find((entry) => entry.id === workspace.id)
      ?.sessions.find((session) => session.id === after.selectedSessionId);
    expect(firstFork?.title).toBe("Fork fixture session (2)");

    // The composer starts empty so the forked thread continues from the existing history (codex-style).
    await expect(window.getByTestId("composer")).toHaveValue("");

    // The branched transcript keeps the full history up to and including the forked response.
    await expect(transcript).toContainText("First fork answer");
    await expect(transcript).toContainText("Second fork question");
    await expect(transcript).toContainText("Second fork answer");
    // Everything after the fork point is dropped.
    await expect(transcript).not.toContainText("Third fork question");

    // Forking the "(2)" fork produces "(3)", not "(2) (2)".
    await secondAnswer.hover();
    await secondAnswer.getByTestId("fork-from-message").click();
    await expect(forkModal).toBeVisible();
    await window.getByTestId("fork-modal-confirm").click();
    await expect(forkModal).toHaveCount(0);
    await expect
      .poll(async () => {
        const state = await getDesktopState(window);
        return state.workspaces
          .find((entry) => entry.id === workspace.id)
          ?.sessions.find((session) => session.id === state.selectedSessionId)?.title;
      })
      .toBe("Fork fixture session (3)");
  } finally {
    await harness.close();
  }
});

test("fork title is not overwritten by a follow-up message and survives a restart", async () => {
  test.setTimeout(120_000);
  let promptCount = 0;
  const { launch, server } = await scriptedApp("fork-title-persists", ({ toolNames }) => {
    if (!toolNames.includes("bash")) {
      return { text: promptCount <= 1 ? "Trip to Rome" : "Overwritten title" };
    }
    promptCount += 1;
    return { text: promptCount === 1 ? "First scripted answer." : "Continued after fork." };
  });

  let harness = await launch("drive");
  try {
    const window = await harness.firstWindow();
    await startThreadFromSurface(window, { prompt: "Plan a trip to Rome" });

    const transcript = window.getByTestId("transcript");
    await expect(transcript).toContainText("First scripted answer.");
    await expect(window.locator(".chat-header__title")).toHaveText("Trip to Rome");

    const firstAnswer = transcript.locator(".timeline-item--assistant", {
      hasText: "First scripted answer.",
    });
    await firstAnswer.hover();
    await firstAnswer.getByTestId("fork-from-message").click();
    await window.getByTestId("fork-modal-confirm").click();
    await expect(window.getByTestId("fork-modal")).toHaveCount(0);

    await expect(window.locator(".chat-header__title")).toHaveText("Trip to Rome (2)");

    const composer = window.getByTestId("composer");
    await composer.fill("Keep going on the fork");
    await composer.press("Enter");
    await expect(transcript).toContainText("Continued after fork.");
    await expect(window.locator(".chat-header__title")).toHaveText("Trip to Rome (2)");

    await harness.close();
    harness = await launch("drive");
    const reopened = await harness.firstWindow();
    await selectSession(reopened, "Trip to Rome (2)");
    await expect(reopened.locator(".chat-header__title")).toHaveText("Trip to Rome (2)");
  } finally {
    await harness.close();
    await server.close();
  }
});

test("hides worktrees without Git and uses plain words in history and empty pages", async () => {
  test.setTimeout(90_000);

  // Empty page without a folder offers an Open folder button and avoids developer jargon.
  const noFolderUserData = await makeUserDataDir();
  const noFolderHarness = await launchDesktop(noFolderUserData, {
    initialWorkspaces: [],
    testMode: "background",
  });
  try {
    const window = await noFolderHarness.firstWindow();
    const emptyPanel = window.locator(".empty-panel");
    await expect(emptyPanel).toBeVisible();
    await expect(emptyPanel.locator(".session-header__eyebrow")).toHaveText("Folder");
    await expect(emptyPanel.getByRole("heading", { name: "Open a folder to start" })).toBeVisible();
    await expect(
      emptyPanel.getByRole("button", { name: "Open folder", exact: true }),
    ).toBeVisible();
    await expect(emptyPanel).not.toContainText(/Workspace|sessions/i);
    await expect(window.getByTestId("empty-state")).not.toContainText(/workspace|session/i);
  } finally {
    await noFolderHarness.close();
  }

  // Folder without Git: no Create permanent worktree in folder menu, no worktree toggle in Fork modal,
  // and plain wording in the history window.
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace("plain-folder-no-git");
  await seedAgentDir(agentDir);
  await seedForkSessionFixture(agentDir, workspacePath);

  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);

    // Switch sidebar grouping to Workspace so the folder row's actions menu is visible.
    await window.getByRole("button", { name: "Customize sidebar" }).click();
    await window.getByRole("menuitem", { name: "Grouping" }).click();
    await window.getByRole("menuitemradio", { name: "Workspace" }).click();
    await window.getByRole("button", { name: /Workspace actions for plain-folder-no-git/ }).click();
    await expect(window.getByRole("button", { name: "Create permanent worktree" })).toHaveCount(0);
    await window.keyboard.press("Escape");

    await selectSession(window, "Fork fixture session");

    // Thread history window uses plain words.
    const composer = window.getByTestId("composer");
    await composer.fill("/tree");
    await composer.press("Enter");
    const history = window.getByTestId("tree-modal");
    await expect(history).toBeVisible();
    await expect(history.locator(".tree-modal__eyebrow")).toHaveText("Thread history");
    await expect(history).not.toContainText(/Session tree|\bnode\b|composer/i);
    await history.getByTestId("tree-modal-search").fill("zzzz-no-match");
    await expect(history.locator(".tree-modal__empty")).toHaveText("No matching messages.");
    await history.getByTestId("tree-modal-search").fill("");
    await history.locator(".tree-row__content").first().click();
    await history.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(history.getByTestId("tree-summary-step")).toContainText(
      "Choose whether Mahoraga should summarize the earlier path before switching.",
    );
    await expect(history.getByTestId("tree-summary-step")).not.toContainText("pi should summarize");
    await history.getByRole("button", { name: "Back", exact: true }).click();
    await history.getByRole("button", { name: "Close thread history" }).click();
    await expect(history).toHaveCount(0);

    // Fork modal hides the worktree toggle in a folder without Git and still forks with a numbered name.
    const secondAnswer = window
      .getByTestId("transcript")
      .locator(".timeline-item--assistant", { hasText: "Second fork answer" });
    await secondAnswer.hover();
    await secondAnswer.getByTestId("fork-from-message").click();
    const forkModal = window.getByTestId("fork-modal");
    await expect(forkModal).toBeVisible();
    await expect(forkModal.getByTestId("fork-environment-local")).toHaveCount(0);
    await expect(forkModal.getByTestId("fork-environment-worktree")).toHaveCount(0);
    await expect(forkModal).not.toContainText("New worktree");
    await window.getByTestId("fork-modal-confirm").click();
    await expect(forkModal).toHaveCount(0);
    await expect(window.locator(".chat-header__title")).toHaveText("Fork fixture session (2)");
  } finally {
    await harness.close();
  }
});
