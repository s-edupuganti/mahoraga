import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  persistedSessionDataPaths,
  selectSession,
} from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";
import { appendMessagesToSessionFile, sessionFilePathFromCatalog } from "../helpers/session-file";

type PersistedUiState = {
  lastViewedAtBySession?: Record<string, string>;
};

test("selecting an unread thread persists read state through the latest known activity", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("unread-state-workspace");
  const title = "Unread watermark session";

  const firstRun = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  let sessionRef: { workspaceId: string; sessionId: string } | undefined;
  try {
    const window = await firstRun.firstWindow();
    await createNamedThread(window, title);
    const state = await getDesktopState(window);
    sessionRef = {
      workspaceId: state.selectedWorkspaceId,
      sessionId: state.selectedSessionId,
    };
  } finally {
    await firstRun.close();
  }

  expect(sessionRef).toBeDefined();
  const { rawSessionKey } = persistedSessionDataPaths(userDataDir, sessionRef!);
  const uiStatePath = join(userDataDir, "ui-state.json");
  const uiState = JSON.parse(await readFile(uiStatePath, "utf8")) as PersistedUiState;

  // Append a future-dated message to pi's session file: activity the user has
  // not seen yet, newer than the persisted lastViewedAt watermark.
  const latestCreatedAtMs = Date.now() + 5 * 60 * 1_000;
  await appendMessagesToSessionFile(await sessionFilePathFromCatalog(userDataDir, sessionRef!), [
    { role: "assistant", text: "Trailing persisted activity", timestampMs: latestCreatedAtMs },
  ]);
  await writeFile(
    uiStatePath,
    `${JSON.stringify(
      {
        ...uiState,
        lastViewedAtBySession: {
          ...(uiState.lastViewedAtBySession ?? {}),
          [rawSessionKey]: new Date(latestCreatedAtMs - 1_000).toISOString(),
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const secondRun = await launchDesktop(userDataDir, { testMode: "background" });
  try {
    const window = await secondRun.firstWindow();
    const row = window.locator(".session-row", { hasText: title });
    await expect(row).toHaveAttribute("data-sidebar-indicator", "unseen");

    await selectSession(window, title);
    await expect(row).toHaveAttribute("data-sidebar-indicator", "none");
  } finally {
    await secondRun.close();
  }

  const thirdRun = await launchDesktop(userDataDir, { testMode: "background" });
  try {
    const window = await thirdRun.firstWindow();
    await expect(window.locator(".session-row", { hasText: title })).toHaveAttribute(
      "data-sidebar-indicator",
      "none",
    );
  } finally {
    await thirdRun.close();
  }
});

test("writing in a thread that the app opened at its start is to look at it, without choosing it first", async () => {
  test.setTimeout(90_000);
  const title = "Garden";
  const { launch, server, userDataDir } = await scriptedApp("write-in-restored", ({ toolNames }) =>
    toolNames.length === 0 ? { text: title } : { text: "Finished." },
  );
  let app = await launch();
  try {
    let window = await app.firstWindow();
    const say = async (answers: number) => {
      await window.getByTestId("composer").fill("Go on");
      await window.getByTestId("composer").press("Enter");
      await expect(window.getByTestId("transcript").getByText("Finished.")).toHaveCount(answers);
      await expect(window.getByTestId("send")).toHaveAccessibleName("Send message");
    };
    await createNamedThread(window, title);
    await say(1);
    const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
      await getDesktopState(window);
    await app.close();

    // Nobody has looked at that answer.
    const { rawSessionKey } = persistedSessionDataPaths(userDataDir, { workspaceId, sessionId });
    const uiStatePath = join(userDataDir, "ui-state.json");
    const uiState = JSON.parse(await readFile(uiStatePath, "utf8")) as PersistedUiState;
    const lastViewedAtBySession = { [rawSessionKey]: new Date(0).toISOString() };
    await writeFile(uiStatePath, JSON.stringify({ ...uiState, lastViewedAtBySession }), "utf8");

    app = await launch();
    window = await app.firstWindow();
    const row = window.locator(".session-row", { hasText: title });
    await expect(row).toHaveAttribute("data-sidebar-indicator", "unseen");
    await say(2);
    await expect(row).toHaveAttribute("data-sidebar-indicator", "none");
  } finally {
    await app.close();
    await server.close();
  }
});
