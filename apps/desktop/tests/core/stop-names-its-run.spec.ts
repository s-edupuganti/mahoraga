import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { SessionRef } from "@pi-gui/session-driver";
import { desktopIpc } from "../../contracts/ipc";
import {
  createNamedThread,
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

/** "Run x." runs a command until the file `x` is there, and is then answered with "x is over." */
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

test("a Stop in the message box for a run that has ended leaves the next one alone, and says so", async () => {
  test.setTimeout(120_000);
  const app = await start();
  try {
    await createNamedThread(app.page, "Thread");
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
    await app.finish("let-child-go");
    await app.stop.click();
    await expect
      .poll(async () => (await getDesktopState(app.page)).lastError)
      .toBe("Not stopped. Press Stop again.");
    expect(await statusOf(app.page, thread)).toBe("running");
    // The child thread is one of the run that goes on.
    await app.finish("child");
    await app.wentOn("child");
    await letNewsGo();
    await expect(app.page.getByText("Not stopped. Press Stop again.")).toBeVisible();

    // The Stop that is there now is the one of this run.
    await app.stop.click();
    await expect.poll(() => statusOf(app.page, thread)).toBe("idle");
    await expect(app.page.getByText("Not stopped. Press Stop again.")).toHaveCount(0);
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
