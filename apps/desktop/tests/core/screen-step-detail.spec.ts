import { expect, test } from "@playwright/test";
import { freefallToolName } from "../../contracts/screen-tools";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import {
  createNamedThread,
  emitTestSessionEvents,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
} from "../helpers/electron-app";

test("a live screen row shows the driver's words and keeps the advice in its full result", async () => {
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [await makeWorkspace("screen-detail")],
    testMode: "background",
  });
  try {
    const page = await harness.firstWindow();
    await createNamedThread(page, "Screen detail");
    const { selectedWorkspaceId, selectedSessionId } = await getDesktopState(page);
    const event = {
      sessionRef: { workspaceId: selectedWorkspaceId!, sessionId: selectedSessionId! },
      timestamp: new Date().toISOString(),
      callId: "interrupted",
    };
    const words = "input interrupted: borrowed focus expired.";
    const advice =
      "This step ended with an error but may have acted, so read the window again before you repeat it.";
    await emitTestSessionEvents(harness, [
      { ...event, type: "toolStarted", toolName: builtInScreenToolName("click"), input: {} },
      {
        ...event,
        type: "toolFinished",
        success: false,
        output: { content: [words, advice].map((text) => ({ type: "text", text })) },
      },
    ]);
    const row = page.locator(".timeline-tool");
    await expect(row.locator(".timeline-tool__detail")).toHaveText(words);
    await row.locator(".timeline-tool__header").click();
    await expect(row.locator(".timeline-tool__pre")).toContainText(advice);
  } finally {
    await harness.close();
  }
});

test("looking at windows and the screen reports screen steps instead of explored files", async () => {
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [await makeWorkspace("screen-summary")],
    testMode: "background",
  });
  try {
    const page = await harness.firstWindow();
    await createNamedThread(page, "Screen summary");
    const { selectedWorkspaceId, selectedSessionId } = await getDesktopState(page);
    const sessionRef = { workspaceId: selectedWorkspaceId!, sessionId: selectedSessionId! };
    const timestamp = new Date().toISOString();
    for (const toolName of [builtInScreenToolName("list_windows"), freefallToolName("observe")]) {
      const event = { sessionRef, timestamp, callId: toolName };
      await emitTestSessionEvents(harness, [
        { ...event, type: "toolStarted", toolName, input: {} },
        { ...event, type: "toolFinished", success: true, output: {} },
      ]);
    }
    await emitTestSessionEvents(harness, [
      {
        type: "runCompleted",
        sessionRef,
        timestamp,
        snapshot: {
          ref: sessionRef,
          workspace: { workspaceId: sessionRef.workspaceId, path: "/folder" },
          status: "idle",
          title: "Screen summary",
          updatedAt: timestamp,
        },
      },
    ]);
    await expect(page.locator(".timeline-activity--summary")).toHaveText("2 screen steps");
  } finally {
    await harness.close();
  }
});
