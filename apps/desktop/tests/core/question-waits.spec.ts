import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  type DesktopHarness,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer, type ScriptedReply } from "../helpers/scripted-openai-server";

const ASK = "Count this.";
const COMMAND = "echo counted >> count.txt";

let harness: DesktopHarness;
let server: Awaited<ReturnType<typeof startScriptedOpenAiServer>>;
let window: Page;
let workspace: string;

test.beforeEach(async () => {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  workspace = await makeWorkspace("question-waits");
  server = await startScriptedOpenAiServer((request): ScriptedReply => {
    if (!request.toolNames.includes("bash")) return { text: "Thread title" };
    return request.messages.at(-1)?.role === "tool"
      ? { text: "All counted." }
      : { tool: "bash", args: { command: COMMAND } };
  });
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: ["scripted-test/scripted"],
  });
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
          models: [{ id: "scripted", input: ["text"] }],
        },
      },
    }),
  );
  harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { HOME: userDataDir, MAHORAGA_LEVEL: "look" },
  });
  window = await harness.firstWindow();
  await createNamedThread(window, "Elsewhere");
  await createNamedThread(window, "Counting");
});

test.afterEach(async () => {
  await harness?.close();
  await server?.close();
});

const dialog = (page = window) => page.getByTestId("extension-dialog");
const row = (title: string, page = window) =>
  page.locator(".session-row").filter({ hasText: title }).first();
/** As a shortcut or a notification does it: the question lies over the whole window, its list too. */
const open = async (title: string, page = window) => {
  const target = await threadOf(title);
  await page.evaluate((to) => globalThis.window.piApp?.selectSession(to), target);
};
const threadOf = async (title: string) => {
  const { workspaces } = await getDesktopState(window);
  for (const { id, sessions } of workspaces)
    for (const session of sessions)
      if (session.title === title) return { workspaceId: id, sessionId: session.id };
  throw new Error(`There is no thread ${title}`);
};
/** What the thread itself asked the model, so without its title. */
const asked = () => server.requests.filter(({ toolNames }) => toolNames.includes("bash")).length;
const count = async () => {
  const file = join(workspace, "count.txt");
  return existsSync(file) ? (await readFile(file, "utf8")).trim().split("\n").length : 0;
};
const ask = async () => {
  await window.getByTestId("composer").fill(ASK);
  await window.getByTestId("composer").press("Enter");
  await expect(dialog()).toContainText(COMMAND);
};
/** The agent still waits: it was told nothing, and nothing ran. */
const stillWaits = async () => {
  await expect(row("Counting")).toHaveAttribute("data-sidebar-indicator", "waiting");
  expect([await count(), asked()]).toEqual([0, 1]);
};

test("a question waits while the person is elsewhere, and the sidebar says where", async () => {
  await expect(row("Counting")).not.toHaveAttribute("data-sidebar-indicator", "waiting");
  await ask();
  const question = await dialog().innerText();
  await stillWaits();

  const comesBack = async () => {
    await stillWaits();
    await open("Counting");
    await expect.poll(() => dialog().innerText()).toBe(question);
  };
  await test.step("in another thread", async () => {
    await open("Elsewhere");
    await expect(dialog()).toHaveCount(0);
    await expect(row("Elsewhere")).toHaveAttribute("data-sidebar-indicator", "none");
    await expect(
      row("Counting").getByRole("button", { name: /waiting for your answer/i }),
    ).toBeVisible();
    await comesBack();
  });
  for (const view of ["settings", "new-thread"] as const)
    await test.step(`in ${view}`, async () => {
      await window.evaluate((next) => globalThis.window.piApp?.setActiveView(next), view);
      await expect.poll(async () => (await getDesktopState(window)).activeView).toBe(view);
      await expect(dialog()).toHaveCount(0);
      expect([await count(), asked()]).toEqual([0, 1]);
      await window.evaluate(() => globalThis.window.piApp?.setActiveView("threads"));
      await expect.poll(() => dialog().innerText()).toBe(question);
    });

  await test.step("and a yes still counts, once", async () => {
    await open("Elsewhere");
    await comesBack();
    await expect(dialog()).toHaveAttribute("data-ready", "true");
    await window.getByTestId("extension-dialog-confirm").click();
    await expect(window.getByTestId("transcript")).toContainText("All counted.");
    await expect(row("Counting")).not.toHaveAttribute("data-sidebar-indicator", "waiting");
    expect([await count(), asked()]).toEqual([1, 2]);
  });
});

test("a question waits when the only window that showed it is closed", async () => {
  await ask();
  await open("Elsewhere");
  const opened = harness.electronApp.waitForEvent("window");
  await harness.electronApp.evaluate(
    ({ BrowserWindow }, modifier) => {
      BrowserWindow.getAllWindows()[0]!.webContents.sendInputEvent({
        type: "keyDown",
        keyCode: "n",
        modifiers: [modifier, "shift"],
      });
    },
    process.platform === "darwin" ? ("meta" as const) : ("control" as const),
  );
  const other = await opened;
  const closeOther = async () => {
    const gone = other.waitForEvent("close");
    await other.close();
    await gone;
  };
  await open("Counting", other);
  await expect(dialog(other)).toContainText(COMMAND);
  await closeOther();
  // Any answer given by the closing would be on its way to the model by the end of this.
  await window.evaluate(() => globalThis.window.piApp?.getState());
  await stillWaits();
  await open("Counting");
  await expect(dialog()).toContainText(COMMAND);
  await window.getByTestId("extension-dialog-cancel").click();
  await expect(window.getByTestId("transcript")).toContainText("All counted.");
  await expect(row("Counting")).not.toHaveAttribute("data-sidebar-indicator", "waiting");
  expect([await count(), asked()]).toEqual([0, 2]);
});

test("Stop ends a question that waited while the person was elsewhere", async () => {
  await ask();
  await open("Elsewhere");
  await stillWaits();
  await open("Counting");
  await expect(dialog()).toContainText(COMMAND);
  await window.evaluate(
    (target) => globalThis.window.piApp?.cancelCurrentRun(target),
    await threadOf("Counting"),
  );
  await expect(dialog()).toHaveCount(0);
  await expect(row("Counting")).not.toHaveAttribute("data-sidebar-indicator", "waiting");
  expect(await count()).toBe(0);
});
