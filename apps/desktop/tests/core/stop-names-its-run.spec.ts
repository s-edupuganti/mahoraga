import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { SessionRef } from "@pi-gui/session-driver";
import { desktopIpc } from "../../contracts/ipc";
import {
  createNamedThread,
  emitTestSessionEvent,
  fireDueScheduledTasks,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  runOrchestrationRuntimeTool,
  seedAgentDir,
  selectSession,
  writeProjectExtension,
  type DesktopHarness,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const LATE = "Not stopped. Press Stop again.";

/** A command that runs until the file of this name is there, or for about 60 s. */
const until = (name: string) =>
  `for i in $(seq 1200); do [ -e ${name} ] && break; sleep 0.05; done`;

/** Keeps the stop of "Child work" waiting until `let-child-go` is there, or for 60 s. */
const CHILD_HOLDS_ON = String.raw`
import { existsSync } from "node:fs";
export default function holdsOn(pi) {
  pi.on("tool_result", async ({ input }, { cwd }) => {
    if (!String(input?.command).includes("[ -e child ]")) return;
    for (let i = 0; i < 1200 && !existsSync(cwd + "/let-child-go"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });
}
`;

/**
 * "Run x." runs a command until the file `x` is there, and is then answered with "x is over." After
 * "Run broken." the model refuses to go on.
 */
async function start() {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("stop-names-its-run");
  await writeProjectExtension(workspace, "holds-on.ts", CHILD_HOLDS_ON);
  const server = await startScriptedOpenAiServer(({ messages, toolNames }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    const asked = messages.map(({ role }) => role).lastIndexOf("user");
    const name = /Run (\w+)\./.exec(messages[asked]?.content ?? "")?.[1] ?? "nothing";
    const done = messages.slice(asked).some(({ role }) => role === "tool");
    if (done && name === "broken") return { status: 400, error: { message: "Invalid value: x." } };
    return done ? { text: `${name} is over.` } : { tool: "bash", args: { command: until(name) } };
  });
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "scripted-test",
      defaultModel: "scripted",
      enabledModels: ["scripted-test/scripted"],
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "scripted-test": {
          baseUrl: server.baseUrl,
          api: "openai-completions",
          apiKey: "unused",
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { MAHORAGA_LEVEL: "drive" },
  });
  const page = await harness.firstWindow();
  return {
    harness,
    page,
    /** What the app says above the message box. */
    message: page.getByTestId("composer-error-banner"),
    transcript: page.getByTestId("transcript"),
    stop: page.getByRole("button", { name: "Stop run", exact: true }),
    send: async (message: string) => {
      await page.getByTestId("composer").fill(message);
      await page.getByTestId("composer").press("Enter");
    },
    finish: (name: string) => writeFile(join(workspace, name), ""),
    /** The model has asked for this command, so the run is in the middle of it. */
    runs: (name: string) =>
      expect
        .poll(() => server.requests.some(({ messages }) => messages.at(-1)?.content.includes(name)))
        .toBe(true),
    /** The run has gone on past this command, so nobody stopped it. */
    wentOn: (name: string) =>
      expect
        .poll(() =>
          server.requests.some(
            ({ messages }) =>
              messages.at(-1)?.role === "tool" &&
              messages
                .filter(({ role }) => role === "user")
                .at(-1)
                ?.content.includes(`Run ${name}.`),
          ),
        )
        .toBe(true),
    close: async () => {
      await harness.close();
      await server.close();
    },
  };
}

const selected = async (page: Page): Promise<SessionRef> => {
  const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
    await getDesktopState(page);
  return { workspaceId, sessionId };
};

const statusOf = async (page: Page, { sessionId }: SessionRef) =>
  (await getDesktopState(page)).workspaces
    .flatMap(({ sessions }) => sessions)
    .find(({ id }) => id === sessionId)?.status;

/** The page goes on showing what it shows now, until the returned function is called. */
async function holdBackNews({ electronApp }: DesktopHarness) {
  await electronApp.evaluate(
    ({ BrowserWindow }, channels) => {
      const { webContents } = BrowserWindow.getAllWindows()[0]!;
      const send = webContents.send.bind(webContents);
      const late: [string, ...unknown[]][] = [];
      webContents.send = (...message) => {
        if (channels.includes(message[0])) late.push(message as [string, ...unknown[]]);
        else send(...message);
      };
      Object.assign(globalThis, {
        __letNewsGo: () => {
          webContents.send = send;
          for (const message of late) send(...message);
        },
      });
    },
    [desktopIpc.stateChanged, desktopIpc.selectedTranscriptChanged],
  );
  return () =>
    electronApp.evaluate(() =>
      (globalThis as unknown as { __letNewsGo: () => void }).__letNewsGo(),
    );
}

test("Stop ends a run at once though its child thread takes long, and leaves the next run alone", async () => {
  test.setTimeout(120_000);
  const app = await start();
  try {
    await createNamedThread(app.page, "Parent");
    const parent = await selected(app.page);
    await app.send("Run first.");
    await app.runs("first");
    await runOrchestrationRuntimeTool(app.harness, {
      sessionRef: parent,
      toolName: "create_child_thread",
      toolCallId: "child",
      params: { prompt: "Run child." },
    });
    await app.runs("child");
    const child = (await getDesktopState(app.page)).orchestrationChildren[0]!;
    const childRef = { workspaceId: parent.workspaceId, sessionId: child.childSessionId! };

    await app.stop.click();
    await expect.poll(() => statusOf(app.page, parent)).toBe("idle");
    expect(await statusOf(app.page, childRef)).toBe("running");
    await expect(app.stop).toHaveCount(0);
    await app.send("Run second.");
    await app.runs("second");

    await app.finish("let-child-go");
    await expect.poll(() => statusOf(app.page, childRef)).toBe("idle");
    await app.finish("second");
    await expect(app.transcript).toContainText("second is over.");
    await expect(app.transcript).not.toContainText("first is over.");
  } finally {
    await app.close();
  }
});

test("a Stop for a run that has just ended still stops the child thread it left behind", async () => {
  test.setTimeout(120_000);
  const app = await start();
  try {
    await createNamedThread(app.page, "Parent");
    const parent = await selected(app.page);
    // Sent past the page, which would hear of the end as the answer to its own message.
    await app.page.evaluate((thread) => {
      globalThis.window.piApp?.submitComposer(thread, "Run first.").catch(() => undefined);
    }, parent);
    await app.runs("first");
    await runOrchestrationRuntimeTool(app.harness, {
      sessionRef: parent,
      toolName: "create_child_thread",
      toolCallId: "child",
      params: { prompt: "Run child." },
    });
    await app.runs("child");
    const child = (await getDesktopState(app.page)).orchestrationChildren[0]!;
    const childRef = { workspaceId: parent.workspaceId, sessionId: child.childSessionId! };
    await app.finish("let-child-go");

    await expect(app.stop).toBeVisible();
    const letNewsGo = await holdBackNews(app.harness);
    await app.finish("first");
    await expect.poll(() => statusOf(app.page, parent)).toBe("idle");
    expect(await statusOf(app.page, childRef)).toBe("running");
    await app.stop.click();
    await expect.poll(() => statusOf(app.page, childRef)).toBe("idle");
    expect((await getDesktopState(app.page)).lastError).toBeUndefined();
    await letNewsGo();
    await expect(app.stop).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("Stop in the message box stops the thread the page showed, not the one the window went to", async () => {
  test.setTimeout(120_000);
  const app = await start();
  try {
    await createNamedThread(app.page, "Other thread");
    const other = await selected(app.page);
    await app.send("Run other.");
    await app.runs("other");
    await createNamedThread(app.page, "Meant thread");
    const meant = await selected(app.page);
    await app.send("Run meant.");
    await app.runs("meant");
    await expect(app.stop).toBeVisible();

    const letNewsGo = await holdBackNews(app.harness);
    await app.page.evaluate((target) => globalThis.window.piApp?.selectSession(target), other);
    expect((await selected(app.page)).sessionId).toBe(other.sessionId);
    await expect(app.page.locator(".chat-header__title")).toHaveText("Meant thread");
    await app.stop.click();
    await expect.poll(() => statusOf(app.page, meant)).toBe("idle");
    expect(await statusOf(app.page, other)).toBe("running");
    await letNewsGo();
    await app.finish("other");
    await selectSession(app.page, "Other thread");
    await expect(app.transcript).toContainText("other is over.");
  } finally {
    await app.close();
  }
});

/**
 * Presses Stop for a run that has just ended, while the next one goes on in the thread in view. That
 * one has a child thread at work, and the page has the news by then.
 */
async function stopTooLate(app: Awaited<ReturnType<typeof start>>) {
  const thread = await selected(app.page);
  // Sent past the page, which would hear of the end as the answer to its own message.
  const send = (message: string) =>
    app.page.evaluate(
      ([target, text]) => {
        globalThis.window.piApp?.submitComposer(target, text).catch(() => undefined);
      },
      [thread, message] as const,
    );
  await send("Run first.");
  await app.runs("first");
  await expect(app.stop).toBeVisible();
  const letNewsGo = await holdBackNews(app.harness);
  await app.finish("first");
  await expect.poll(() => statusOf(app.page, thread)).toBe("idle");
  await send("Run second.");
  await app.runs("second");
  await runOrchestrationRuntimeTool(app.harness, {
    sessionRef: thread,
    toolName: "create_child_thread",
    toolCallId: "child",
    params: { prompt: "Run child." },
  });
  await app.runs("child");
  const { id, childSessionId } = (await getDesktopState(app.page)).orchestrationChildren[0]!;
  await app.finish("let-child-go");
  await app.stop.click();
  await expect.poll(async () => (await getDesktopState(app.page)).lastError).toBe(LATE);
  expect(await statusOf(app.page, thread)).toBe("running");
  return {
    thread,
    child: { id, ref: { workspaceId: thread.workspaceId, sessionId: childSessionId! } },
    letNewsGo,
  };
}

test("a Stop in the message box for a run that has ended leaves the next one alone, and says so", async () => {
  test.setTimeout(120_000);
  const app = await start();
  try {
    await createNamedThread(app.page, "Thread");
    const { thread, child, letNewsGo } = await stopTooLate(app);
    // The child thread is one of the run that goes on. It ends before the page shows the message.
    await app.finish("child");
    await app.wentOn("child");
    await expect.poll(() => statusOf(app.page, child.ref)).toBe("idle");
    await app.finish("other");
    await runOrchestrationRuntimeTool(app.harness, {
      sessionRef: thread,
      toolName: "create_child_thread",
      toolCallId: "other",
      params: { prompt: "Run other." },
    });
    expect((await getDesktopState(app.page)).lastError).toBe(LATE);
    // This comes back once all that the end of a turn in the child thread does is done.
    await app.finish("again");
    await app.page.evaluate(
      (childThreadId) =>
        globalThis.window.piApp?.sendChildThreadFollowUp({ childThreadId, text: "Run again." }),
      child.id,
    );
    await app.wentOn("again");
    // The page is given every state it missed, so a look at it alone could find an older one.
    expect((await getDesktopState(app.page)).lastError).toBe(LATE);
    await letNewsGo();
    await expect(app.message).toHaveText(LATE);

    // The Stop that is there now is the one of this run.
    await app.stop.click();
    await expect.poll(() => statusOf(app.page, thread)).toBe("idle");
    await expect(app.message).toHaveCount(0);
  } finally {
    await app.close();
  }
});

/** A Stop for a run that is over, pressed in this thread while another run goes on in it. */
const stopEarlierRun = (page: Page, { workspaceId, sessionId }: SessionRef) =>
  page.evaluate(
    (target) => globalThis.window.piApp?.cancelCurrentRun({ ...target, runId: "earlier" }),
    { workspaceId, sessionId },
  );

test("that a Stop came too late is no longer said once its run has failed, was stopped with its parent or lost its thread", async () => {
  test.setTimeout(120_000);
  const app = await start();
  try {
    await createNamedThread(app.page, "Parent");
    const parent = await selected(app.page);
    await app.send("Run broken.");
    await app.runs("broken");
    await expect(app.stop).toBeVisible();
    await stopEarlierRun(app.page, parent);
    await expect(app.message).toHaveText(LATE);
    await app.finish("broken");
    await expect.poll(() => statusOf(app.page, parent)).toBe("failed");
    await expect(app.transcript).toContainText("No answer came");
    await expect(app.message).toHaveCount(0);
    expect((await getDesktopState(app.page)).lastError).toBeUndefined();

    await app.send("Run first.");
    await app.runs("first");
    await runOrchestrationRuntimeTool(app.harness, {
      sessionRef: parent,
      toolName: "create_child_thread",
      toolCallId: "child",
      params: { prompt: "Run child." },
    });
    await app.runs("child");
    const { childSessionId } = (await getDesktopState(app.page)).orchestrationChildren[0]!;
    const child = { workspaceId: parent.workspaceId, sessionId: childSessionId! };
    await app.page.evaluate((target) => globalThis.window.piApp?.selectSession(target), child);
    await expect(app.stop).toBeVisible();
    await stopEarlierRun(app.page, child);
    await expect(app.message).toHaveText(LATE);
    await app.finish("let-child-go");
    await app.page.evaluate((target) => globalThis.window.piApp?.cancelCurrentRun(target), parent);
    await expect.poll(() => statusOf(app.page, child)).toBe("idle");
    await expect(app.message).toHaveCount(0);

    await app.send("Run last.");
    await app.runs("last");
    await expect(app.stop).toBeVisible();
    await stopEarlierRun(app.page, child);
    await expect(app.message).toHaveText(LATE);
    await emitTestSessionEvent(app.harness, {
      type: "sessionClosed",
      sessionRef: child,
      timestamp: new Date().toISOString(),
      reason: "manual",
    });
    await expect(app.message).toHaveCount(0);
  } finally {
    await app.close();
  }
});

/** A task that writes into that thread, or into a new one. It is due in ten minutes. */
const schedule = (page: Page, workspaceId: string, sessionId?: string) =>
  page.evaluate(
    async ([workspaceId, sessionId]) => {
      await globalThis.window.piApp?.createScheduledTask({
        title: "Task",
        instruction: "Run task.",
        schedule: { kind: "interval", everyMs: 60_000 },
        target: sessionId
          ? { kind: "existing-thread", workspaceId, sessionId }
          : { kind: "new-thread", workspaceId },
      });
    },
    [workspaceId, sessionId] as const,
  );
const inTenMinutes = () => new Date(Date.now() + 10 * 60_000).toISOString();

test("that a Stop came too late is said until a Stop succeeds, whatever a schedule does in other threads", async () => {
  test.setTimeout(120_000);
  const app = await start();
  try {
    await createNamedThread(app.page, "Scheduled");
    const scheduled = await selected(app.page);
    await schedule(app.page, scheduled.workspaceId, scheduled.sessionId);
    await schedule(app.page, scheduled.workspaceId);
    await createNamedThread(app.page, "Thread");
    const { thread, letNewsGo } = await stopTooLate(app);
    await letNewsGo();
    await expect(app.message).toHaveText(LATE);

    await app.finish("task");
    const { scheduledTasks } = await fireDueScheduledTasks(app.harness, inTenMinutes());
    expect(scheduledTasks.flatMap(({ runs }) => runs.map(({ outcome }) => outcome))).toEqual([
      "started",
      "started",
    ]);
    expect(await statusOf(app.page, thread)).toBe("running");
    expect((await getDesktopState(app.page)).lastError).toBe(LATE);
    await expect(app.message).toHaveText(LATE);

    await app.stop.click();
    await expect.poll(() => statusOf(app.page, thread)).toBe("idle");
    await expect(app.message).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("why the last run failed is said until the thread has worked again, or a person sends", async () => {
  test.setTimeout(120_000);
  const app = await start();
  try {
    await createNamedThread(app.page, "Thread");
    const thread = await selected(app.page);
    await schedule(app.page, thread.workspaceId, thread.sessionId);
    const fail = async () => {
      await emitTestSessionEvent(app.harness, {
        type: "runFailed",
        sessionRef: thread,
        timestamp: new Date().toISOString(),
        error: { message: "The run broke." },
      });
      await expect(app.message).toHaveText("The run broke.");
    };

    await fail();
    const fired = fireDueScheduledTasks(app.harness, inTenMinutes());
    fired.catch(() => undefined);
    await app.runs("task");
    await expect(app.stop).toBeVisible();
    await expect(app.message).toHaveText("The run broke.");
    await app.finish("task");
    await fired;
    await expect(app.transcript).toContainText("task is over.");
    await expect(app.message).toHaveCount(0);

    await fail();
    await app.send("Run mine.");
    await app.runs("mine");
    await expect(app.stop).toBeVisible();
    await expect(app.message).toHaveCount(0);
    await app.finish("mine");
    await expect(app.transcript).toContainText("mine is over.");
  } finally {
    await app.close();
  }
});

for (const goingOn of [false, true]) {
  test(`a message ${goingOn ? "to wait" : "sent"} goes to the thread the page showed, not the one the window went to`, async () => {
    test.setTimeout(120_000);
    const app = await start();
    try {
      await createNamedThread(app.page, "Other thread");
      const other = await selected(app.page);
      await createNamedThread(app.page, "Meant thread");
      const meant = await selected(app.page);
      if (goingOn) {
        await app.send("Run first.");
        await app.runs("first");
        await expect(app.stop).toBeVisible();
      }

      const letNewsGo = await holdBackNews(app.harness);
      await app.page.evaluate((target) => globalThis.window.piApp?.selectSession(target), other);
      await expect(app.page.locator(".chat-header__title")).toHaveText("Meant thread");
      await app.send("Run meant.");
      await app.finish("first");
      await app.runs("meant");
      expect(await statusOf(app.page, meant)).toBe("running");
      expect(await statusOf(app.page, other)).toBe("idle");
      await letNewsGo();
      await app.finish("meant");
      await selectSession(app.page, "Meant thread");
      await expect(app.transcript).toContainText("meant is over.");
      await selectSession(app.page, "Other thread");
      await expect(app.transcript).not.toContainText("Run meant.");
    } finally {
      await app.close();
    }
  });
}
