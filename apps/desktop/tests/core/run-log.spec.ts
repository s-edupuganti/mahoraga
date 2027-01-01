import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/run-log");
const WORDS = "private-words";
const KEY = "sk-test-1234567890abcdef";

test("a run leaves a log of what the app did, without what was said", async () => {
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("run-log");
  const server = await startScriptedOpenAiServer((request) => {
    if (!request.toolNames.includes("bash")) return { text: "Thread title" };
    const steps = request.messages.filter((message) => message.role === "tool").length;
    if (steps === 0) return { tool: "bash", args: { command: `echo ${WORDS}` } };
    if (steps === 1) return { tool: "bash", args: { command: `touch ${WORDS}-1` } };
    if (steps === 2) return { tool: "write", args: { path: `${WORDS}-2`, content: WORDS } };
    return { text: `All done, ${WORDS}.` };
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
          apiKey: KEY,
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    envOverrides: { MAHORAGA_LEVEL: "look" },
    testMode: "background",
  });
  const logs = join(userDataDir, "logs");
  const readLog = async () => {
    const names = await readdir(logs);
    expect(names).toHaveLength(1);
    return readFile(join(logs, names[0]!), "utf8");
  };

  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Logged thread");
    const composer = window.getByTestId("composer");
    await composer.fill(`Please use ${WORDS}.`);
    await composer.press("Enter");
    const dialog = window.getByTestId("extension-dialog");
    await expect(window.getByRole("dialog", { name: "Allow this shell step?" })).toBeVisible();
    await dialog.getByTestId("extension-dialog-cancel").click();
    // The next question can be there before anybody sees that the first one is gone.
    await expect(dialog).toContainText(`${WORDS}-2`);
    await dialog.getByTestId("extension-dialog-confirm").click();
    await expect(window.getByTestId("transcript")).toContainText("All done");

    await window.evaluate(() => {
      setTimeout(() => {
        throw new Error("window trouble");
      }, 0);
    });
    await expect.poll(readLog).toContain("window trouble");
    await expect.poll(readLog).toMatch(/run\.finished/);

    const log = await readLog();
    expect(log).toMatch(/ app\.started version=\S+ build=\S+ packaged=false/);
    expect(log).toMatch(/ level\.set level=look\n/);
    expect(log).toMatch(/ model\.default model=scripted-test:scripted\n/);
    expect(log).toMatch(/ run\.started thread=\S+ model=scripted-test:scripted\n/);
    expect(log).toMatch(/ thread\.file thread=\S+ file=\S+\.jsonl\n/);
    expect(log).toMatch(/ step\.finished .*tool=bash .*kind=read decision=allowed ok=true/);
    expect(log).toMatch(/ permission\.answered .*"Allow this shell step\?" answer=no\n/);
    expect(log).toMatch(/ step\.finished .*tool=bash .*kind=write decision=refused ok=false/);
    expect(log).toMatch(/ permission\.answered .*"Allow this shell step\?" answer=yes\n/);
    expect(log).toMatch(/ step\.finished .*tool=write .*kind=write decision=allowed ok=true/);
    expect(log).not.toContain(WORDS);
    expect(log).not.toContain(KEY);
    await writeFile(test.info().outputPath("run.log"), log);

    await test.step("Settings opens the folder", async () => {
      await harness.electronApp.evaluate(({ shell }) => {
        const globals = globalThis as { __OPENED_PATHS?: string[] };
        globals.__OPENED_PATHS = [];
        shell.openPath = async (path) => {
          globals.__OPENED_PATHS?.push(path);
          return "";
        };
      });
      await window.keyboard.press(desktopShortcut(","));
      const settings = window.getByTestId("settings-surface");
      await settings.getByRole("button", { name: "General", exact: true }).click();
      const open = settings.getByRole("button", { name: "Open log folder" });
      await open.scrollIntoViewIfNeeded();
      await window.screenshot({ path: join(ARTIFACTS, "settings.png") });
      await open.click();
      await expect
        .poll(() =>
          harness.electronApp.evaluate(
            () => (globalThis as { __OPENED_PATHS?: string[] }).__OPENED_PATHS,
          ),
        )
        .toEqual([logs]);
    });
  } finally {
    await harness.close();
    await server.close();
  }
  expect(await readLog()).toMatch(/ app\.quit\n$/);
});
