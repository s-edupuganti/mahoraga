import { existsSync } from "node:fs";
import { chmod, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  triggerWindowActivation,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const THREAD = "Deleted";

/** The app with one thread in which two messages were answered. Its folders are only this test's. */
async function openThread() {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("deleted-thread-file");
  let held: Promise<void> | undefined;
  const server = await startScriptedOpenAiServer(async ({ toolNames, messages }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    await held;
    return { text: `Answer to ${messages.at(-1)?.content ?? ""}.` };
  });
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "scripted-test", defaultModel: "scripted" }),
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
  const launch = async () => {
    const app = await launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
    });
    return { app, window: await app.firstWindow() };
  };
  let { app, window } = await launch();
  await createNamedThread(window, THREAD);
  const threads = async () => {
    const names = await readdir(join(agentDir, "sessions"), { recursive: true });
    return names.filter((name) => name.endsWith(".jsonl"));
  };
  const lastSync = async () => {
    const { workspaces } = JSON.parse(
      await readFile(join(userDataDir, "catalogs.json"), "utf8"),
    ) as { readonly workspaces: readonly { readonly lastOpenedAt: string }[] };
    return workspaces[0]?.lastOpenedAt;
  };
  for (const message of ["First", "Second"]) await ask(window, message);
  return {
    file: join(agentDir, "sessions", (await threads())[0] ?? ""),
    threads,
    window: () => window,
    /** The next answers wait until the returned function is called. */
    hold: () => {
      let release: () => void = () => undefined;
      held = new Promise((resolve) => (release = resolve));
      return release;
    },
    /** The app looks at its folders again. It does so one time after the other. */
    comesToFront: async () => {
      for (let time = 0; time < 2; time += 1) {
        const before = await lastSync();
        await triggerWindowActivation(app);
        await expect.poll(lastSync).not.toBe(before);
      }
    },
    told: () =>
      (server.requests.filter(({ toolNames }) => toolNames.includes("bash")).at(-1)?.messages ?? [])
        .filter(({ role }) => role === "user" || role === "assistant")
        .map(({ content }) => content),
    restart: async (meanwhile = async () => {}) => {
      await app.close();
      await meanwhile();
      ({ app, window } = await launch());
    },
    close: async () => {
      await app.close();
      await server.close();
    },
  };
}

async function send(window: Page, message: string) {
  await window.getByTestId("composer").fill(message);
  await window.getByTestId("composer").press("Enter");
}

async function answered(window: Page, message: string) {
  await expect(window.getByTestId("transcript")).toContainText(`Answer to ${message}.`);
  await expect.poll(() => status(window)).toBe("idle");
}

async function ask(window: Page, message: string) {
  await send(window, message);
  await answered(window, message);
}

async function status(window: Page) {
  const { workspaces, selectedSessionId } = await getDesktopState(window);
  return workspaces.flatMap(({ sessions }) => sessions).find(({ id }) => id === selectedSessionId)
    ?.status;
}

const items = (window: Page) =>
  window.getByTestId("transcript").locator(".timeline-item--user, .timeline-item--assistant");
const rows = (messages: readonly string[]) =>
  messages.flatMap((message) => [new RegExp(`^${message}`), new RegExp(`^Answer to ${message}`)]);

test("a thread whose file is deleted while it is open goes on, and opens whole later", async () => {
  test.setTimeout(120_000);
  const thread = await openThread();
  try {
    await test.step("while nothing happens in it", async () => {
      await rm(thread.file);
      await ask(thread.window(), "Third");
      await expect(thread.window().getByTestId("composer-error-banner")).toHaveCount(0);
    });

    await test.step("its whole folder, while a reply is running", async () => {
      const release = thread.hold();
      await send(thread.window(), "Fourth");
      await expect.poll(() => status(thread.window())).toBe("running");
      await expect.poll(() => readFile(thread.file, "utf8")).toContain("Fourth");
      await rm(dirname(thread.file), { recursive: true });
      await thread.comesToFront();
      release();
      await answered(thread.window(), "Fourth");
    });

    await thread.restart();
    const window = thread.window();
    await selectSession(window, THREAD);
    const all = ["First", "Second", "Third", "Fourth"];
    await expect(items(window)).toHaveText(rows(all));
    await window.screenshot({ path: test.info().outputPath("after-restart.png") });
    await ask(window, "Fifth");
    expect(thread.told()).toEqual([
      ...all.flatMap((message) => [message, `Answer to ${message}.`]),
      "Fifth",
    ]);
  } finally {
    await thread.close();
  }
});

test("sending to a thread that is not open says in plain words that its folder is gone", async () => {
  test.setTimeout(120_000);
  const thread = await openThread();
  try {
    // While another copy of the app has it, it is only shown here.
    const other = { pid: process.pid, hostname: hostname(), surface: "pi-gui", startedAt: "now" };
    await thread.restart(() => writeFile(`${thread.file}.lease`, JSON.stringify(other)));
    const window = thread.window();
    const error = window.getByTestId("composer-error-banner");
    await expect(error).toContainText("open in another copy of the app");
    await expect(items(window)).toHaveText(rows(["First", "Second"]));

    await rm(dirname(thread.file), { recursive: true });
    await send(window, "Third");
    await expect(error).toHaveText("This chat cannot be opened, because its file is gone.");
    await expect(window.getByTestId("composer")).toHaveValue("Third");
    await expect(items(window)).toHaveText(rows(["First", "Second"]));
    await window.screenshot({ path: test.info().outputPath("folder-gone.png") });
  } finally {
    await thread.close();
  }
});

test("a deleted thread that cannot be saved anew says so in plain words", async () => {
  test.skip(process.platform === "win32" || process.getuid?.() === 0, "Uses a folder's rights");
  test.setTimeout(120_000);
  const thread = await openThread();
  const folder = dirname(thread.file);
  try {
    await rm(thread.file);
    await chmod(folder, 0o500);
    const window = thread.window();
    await send(window, "Third");
    const error = window.getByTestId("composer-error-banner");
    await expect(error).toContainText("The file of this chat was deleted");
    await expect(error).not.toContainText(/\/|EACCES/);
    await expect(window.getByTestId("composer")).toHaveValue("Third");
    await window.screenshot({ path: test.info().outputPath("cannot-be-saved.png") });

    await chmod(folder, 0o700);
    await ask(window, "Fourth");
    await thread.restart();
    await selectSession(thread.window(), THREAD);
    await expect(items(thread.window()).last()).toHaveText(/^Answer to Fourth/);
    await expect(items(thread.window()).first()).toHaveText(/^First/);
  } finally {
    await chmod(folder, 0o700);
    await thread.close();
  }
});

test("a thread that was deleted on purpose does not come back", async () => {
  test.setTimeout(120_000);
  const thread = await openThread();
  try {
    await rm(thread.file);
    await thread.comesToFront();
    const row = () => thread.window().locator(".session-row", { hasText: THREAD });
    await expect(row()).toHaveCount(0);
    expect(existsSync(thread.file)).toBe(false);
    await thread.restart();
    // The page of a project without threads.
    await expect(thread.window().getByRole("heading", { level: 1 })).toBeVisible();
    await expect(row()).toHaveCount(0);
    expect(await thread.threads()).toEqual([]);
  } finally {
    await thread.close();
  }
});
