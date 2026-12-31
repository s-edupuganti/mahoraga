import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/mahoraga-stopped-question");
const THREAD = "Stopped thread";
const COMMANDS: Readonly<Record<string, string>> = {
  "Delete the old notes.": "rm old-notes.txt",
  "Delete the draft and wait.": "rm draft.txt && sleep 60",
  // It works, and prints just what Pi says of a stopped step.
  "Print two words.": "printf 'Operation aborted'",
};
const [WAITING, RUNNING, PRINTING] = Object.keys(COMMANDS) as [string, string, string];

test("a step stopped at its question is shown as not run, and one stopped while it ran is not", async () => {
  test.skip(process.platform === "win32", "Uses POSIX commands");
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-stopped-question");
  const [notes, draft] = [join(workspace, "old-notes.txt"), join(workspace, "draft.txt")];
  await writeFile(notes, "old\n");
  await writeFile(draft, "draft\n");
  const server = await startScriptedOpenAiServer(({ messages, toolNames }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    const asked = messages.filter(({ role }) => role === "user").at(-1)?.content ?? "";
    if (asked === PRINTING && messages.at(-1)?.role === "tool") return { text: "Printed them." };
    return { tool: "bash", args: { command: COMMANDS[asked] ?? "true" } };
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
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  const launch = async () => {
    const harness = await launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: { MAHORAGA_LEVEL: "write" },
    });
    return { harness, window: await harness.firstWindow() };
  };
  const rowsOf = (window: Page) => window.getByTestId("transcript").locator(".timeline-tool");
  const expectRows = async (window: Page) => {
    const rows = rowsOf(window);
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0).locator(".timeline-tool__label")).toHaveText(
      "Run bash: rm old-notes.txt",
    );
    await expect(rows.nth(0).locator(".timeline-tool__detail")).toHaveText("Stopped before it ran");
    await expect(rows.nth(0).locator(".timeline-tool__meta-inline")).toHaveText(/bash · stopped$/);
    await expect(rows.nth(0).locator("[data-undo-mark]")).toHaveCount(0);
    await expect(rows.nth(1).locator(".timeline-tool__label")).toHaveText(
      "Ran bash: rm draft.txt && sleep 60",
    );
    await expect(rows.nth(1)).not.toContainText("Stopped before it ran");
    await expect(rows.nth(1).locator('[data-undo-mark="Deletes files"]')).toBeVisible();
    await expectPrinted(window);
  };
  const expectPrinted = async (window: Page) => {
    const row = rowsOf(window).nth(2);
    await expect(row.locator(".timeline-tool__label")).toHaveText(
      "Ran bash: printf 'Operation aborted'",
    );
    await expect(row.locator(".timeline-tool__meta-inline")).not.toHaveText(/stopped|unclear/);
  };

  let app = await launch();
  try {
    const { window } = app;
    await createNamedThread(window, THREAD);
    const composer = window.getByTestId("composer");
    const dialog = window.getByTestId("extension-dialog");
    const stop = window.getByRole("button", { name: "Stop run", exact: true });

    await composer.fill(WAITING);
    await composer.press("Enter");
    await expect(dialog).toContainText("rm old-notes.txt");
    // The question covers this window's Stop button. The bar over other apps makes the same call.
    await window.evaluate(() => globalThis.window.piApp?.cancelCurrentRun());
    await expect(dialog).toHaveCount(0);
    await expect(stop).toHaveCount(0);
    expect(existsSync(notes)).toBe(true);

    await composer.fill(RUNNING);
    await composer.press("Enter");
    await dialog.getByTestId("extension-dialog-confirm").click();
    await expect.poll(() => existsSync(draft)).toBe(false);
    await stop.click();
    await expect(stop).toHaveCount(0);

    await composer.fill(PRINTING);
    await composer.press("Enter");
    await expect(window.getByTestId("transcript")).toContainText("Printed them.");
    await expect(stop).toHaveCount(0);
    await expectRows(window);
    await window.screenshot({ path: join(ARTIFACTS, "live.png") });

    const logs = join(userDataDir, "logs");
    const [name] = await readdir(logs);
    const steps = (await readFile(join(logs, name!), "utf8"))
      .split("\n")
      .filter((line) => line.includes(" step.finished "));
    expect(steps).toEqual([
      expect.stringContaining(" decision=not-started ok=false"),
      expect.stringContaining(" decision=allowed ok=false"),
      expect.stringContaining(" decision=allowed ok=true"),
    ]);

    await app.harness.close();
    app = await launch();
    await selectSession(app.window, THREAD);
    await expectRows(app.window);
    await app.window.screenshot({ path: join(ARTIFACTS, "reopened.png") });

    await test.step("an old thread does not say whether the stopped step ran", async () => {
      await app.harness.close();
      const sessions = (await readdir(agentDir, { recursive: true })).filter((path) =>
        path.endsWith(".jsonl"),
      );
      expect(sessions).toHaveLength(1);
      // Pi timed neither its replies nor its tools before 1.1.
      const file = join(agentDir, sessions[0]!);
      const saved = await readFile(file, "utf8");
      const old = saved.replace(/,"durationMs":\d+/g, "");
      expect(old).not.toContain("durationMs");
      expect(old.length).toBeLessThan(saved.length);
      await writeFile(file, old);

      app = await launch();
      await selectSession(app.window, THREAD);
      const row = rowsOf(app.window).nth(0);
      await expect(row.locator(".timeline-tool__label")).toHaveText("Run bash: rm old-notes.txt");
      await expect(row.locator(".timeline-tool__detail")).toHaveText(
        "Stopped, and it is not known whether it ran",
      );
      await expect(row.locator(".timeline-tool__meta-inline")).toHaveText(/bash · unclear$/);
      await expect(row.locator('[data-undo-mark="Deletes files"]')).toBeVisible();
      await expectPrinted(app.window);
      await app.window.screenshot({ path: join(ARTIFACTS, "old-thread.png") });
    });
  } finally {
    await app.harness.close();
    await server.close();
  }
});
