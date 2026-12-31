import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

function scriptAgent(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("bash")) return { text: "Thread title" };
  const last = request.messages[request.messages.length - 1];
  const ask =
    [...request.messages].reverse().find((message) => message.role === "user")?.content ?? "";
  const file = /Create (\w+\.txt)/.exec(ask)?.[1];
  if (last?.role === "tool") {
    return { text: last.content.includes("said no") ? `Left ${file} alone.` : `Created ${file}.` };
  }
  return { tool: "bash", args: { command: `touch ${file}` } };
}

async function openGeneralSettings(window: Page) {
  await window.keyboard.press(desktopShortcut(","));
  const surface = window.getByTestId("settings-surface");
  await surface.getByRole("button", { name: "General", exact: true }).click();
  return surface.getByRole("radiogroup", { name: "Permission level" });
}

async function closeSettings(window: Page) {
  await window.keyboard.press("Escape");
  await expect(window.getByTestId("settings-surface")).toHaveCount(0);
}

async function scriptedApp() {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("permission-level-setting");
  const server = await startScriptedOpenAiServer(scriptAgent);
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
  const launch = (level?: string) =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: { MAHORAGA_LEVEL: level },
    });
  const ask = async (window: Page, file: string) => {
    const composer = window.getByTestId("composer");
    await composer.fill(`Create ${file}`);
    await composer.press("Enter");
  };
  return { userDataDir, workspace, server, launch, ask };
}

test("the Permission levels extension stays on through legacy preferences, direct changes, reload and restart", async () => {
  const { userDataDir, workspace, server, launch, ask } = await scriptedApp();
  const statePath = join(userDataDir, "ui-state.json");
  const levelPath = "<inline:mahoraga-levels>";
  await writeFile(
    statePath,
    JSON.stringify({
      version: 19,
      permissionLevel: "point",
      disabledBuiltinExtensions: ["mahoraga-levels", "pi-gui-scheduled-tasks"],
    }),
  );
  const expectAsks = async (window: Page, file: string) => {
    await expect(window.getByTestId("level-button")).toHaveText("Point: asks before any change");
    await ask(window, file);
    const dialog = window.getByTestId("extension-dialog");
    await expect(dialog).toContainText("This step needs the write level and you are at point.");
    await expect(dialog).toContainText(`touch ${file}`);
    await dialog.getByTestId("extension-dialog-cancel").click();
    await expect(window.getByTestId("transcript")).toContainText(`Left ${file} alone.`);
    expect(existsSync(join(workspace, file))).toBe(false);
  };
  let harness = await launch();
  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, "Enforced levels");
    await expectAsks(window, "legacy.txt");
    await window.getByRole("button", { name: "Extensions", exact: true }).click();
    const list = window.getByTestId("extensions-list");
    const row = list.locator(".resource-row").filter({ hasText: "Permission levels" });
    await expect(row.getByText("Always on", { exact: true })).toBeVisible();
    await expect(row.getByRole("switch")).toHaveCount(0);
    await row.screenshot({ path: test.info().outputPath("permission-levels-row.png") });
    await row.getByRole("button").click();
    const detail = window.locator(".resource-detail");
    await expect(detail.getByText("Always on", { exact: true })).toBeVisible();
    await expect(detail.getByRole("switch")).toHaveCount(0);
    await detail.screenshot({ path: test.info().outputPath("permission-levels-detail.png") });
    await detail.getByRole("button", { name: "All extensions" }).click();
    // A stale renderer can still call the public API directly.
    const enabled = await window.evaluate(async (path) => {
      const app = globalThis.window.piApp!;
      const id = (await app.getState()).selectedWorkspaceId!;
      const next = await app.setExtensionEnabled(id, path, false);
      return next.runtimeByWorkspace[id]?.extensions.find((entry) => entry.path === path)?.enabled;
    }, levelPath);
    expect(enabled).toBe(true);
    const toggle = list.getByRole("switch", { name: "Enable Scheduled tasks" });
    await expect(toggle).not.toBeChecked();
    await toggle.click(); // The app reloads extensions in open sessions.
    await expect(toggle).toBeChecked();
    await closeSettings(window);
    await expect(window.getByTestId("transcript")).toContainText("Left legacy.txt alone.");
    await expectAsks(window, "reloaded.txt");
    await harness.close();
    const saved = JSON.parse(await readFile(statePath, "utf8")) as {
      permissionLevel?: string;
      disabledBuiltinExtensions?: string[];
    };
    expect(saved.permissionLevel).toBe("point");
    expect(saved.disabledBuiltinExtensions ?? []).not.toContain("mahoraga-levels");

    harness = await launch();
    window = await harness.firstWindow();
    await expectAsks(window, "restarted.txt");
    await createNamedThread(window, "New levels thread");
    await expectAsks(window, "newsession.txt");
  } finally {
    await harness.close();
    await server.close();
  }
});

test("the level chosen in Settings applies to the next step of an open chat and is kept", async () => {
  test.setTimeout(120_000);
  const { userDataDir, workspace, server, launch, ask } = await scriptedApp();
  const expectRunsWithoutAsking = async (window: Page, file: string) => {
    await ask(window, file);
    // A step that asked would wait for an answer, so the reply only comes if it did not.
    await expect(window.getByTestId("transcript")).toContainText(`Created ${file}.`);
    expect(existsSync(join(workspace, file))).toBe(true);
  };
  let harness = await launch();

  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, "Level thread");

    await test.step("a new install is at drive, and says so by the message box", async () => {
      const level = window.getByTestId("level-button");
      await expect(level).toHaveText("Drive: acts on its own");
      await expect(level).toHaveAttribute("title", /can miss actions inside scripts/);
      for (const theme of ["light", "dark"] as const) {
        await window.evaluate((mode) => globalThis.window.piApp?.setThemeMode(mode), theme);
        await expect
          .poll(() => window.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
          .toContain(theme);
        await window.screenshot({ path: test.info().outputPath(`level-${theme}.png`) });
      }
      await expectRunsWithoutAsking(window, "zero.txt");
      await level.click();
      const levels = window.getByRole("radiogroup", { name: "Permission level" });
      await expect(levels.getByRole("radio", { name: "Drive" })).toBeChecked();
      await levels.getByRole("radio", { name: "Look" }).click();
      await closeSettings(window);
      await expect(level).toHaveText("Look: asks before any change");
    });

    await test.step("at look a writing command asks", async () => {
      await ask(window, "first.txt");
      const dialog = window.getByTestId("extension-dialog");
      await expect(dialog).toContainText("This step needs the write level and you are at look.");
      await expect(dialog).toContainText("touch first.txt");
      await dialog.getByTestId("extension-dialog-cancel").click();
      await expect(window.getByTestId("transcript")).toContainText("Left first.txt alone.");
      expect(existsSync(join(workspace, "first.txt"))).toBe(false);
    });

    await test.step("choosing write lets the next one in the same chat run", async () => {
      const levels = await openGeneralSettings(window);
      await expect(levels.getByRole("radio")).toHaveCount(6);
      await expect(levels.getByRole("radio", { name: "Look" })).toBeChecked();
      await levels.getByRole("radio", { name: "Write" }).click();
      await expect(levels.getByRole("radio", { name: "Write" })).toBeChecked();
      await closeSettings(window);
      await expectRunsWithoutAsking(window, "second.txt");
    });

    await test.step("the choice survives a restart", async () => {
      await harness.close();
      harness = await launch();
      window = await harness.firstWindow();
      await expect(window.getByTestId("transcript")).toContainText("Created second.txt.");
      await expectRunsWithoutAsking(window, "third.txt");
      const levels = await openGeneralSettings(window);
      await expect(levels.getByRole("radio", { name: "Write" })).toBeChecked();
    });

    await test.step("MAHORAGA_LEVEL wins, locks the picker, and leaves the choice saved", async () => {
      await harness.close();
      harness = await launch("talk");
      window = await harness.firstWindow();
      const levels = await openGeneralSettings(window);
      await expect(levels.getByRole("radio", { name: "Talk" })).toBeChecked();
      for (const level of await levels.getByRole("radio").all()) await expect(level).toBeDisabled();
      await expect(window.getByRole("note")).toContainText("MAHORAGA_LEVEL sets this to Talk.");
      await harness.close();
      const saved = JSON.parse(await readFile(join(userDataDir, "ui-state.json"), "utf8")) as {
        readonly permissionLevel?: unknown;
      };
      expect(saved.permissionLevel).toBe("write");
    });
  } finally {
    await harness.close();
    await server.close();
  }
});

test("first-launch setup shows the level and saves a new choice", async () => {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("permission-level-setup");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { MAHORAGA_SETUP: "1", MAHORAGA_LEVEL: undefined },
  });
  try {
    const window = await harness.firstWindow();
    const setup = window.getByTestId("setup");
    const inSetup = setup.getByRole("radiogroup", { name: "Permission level" });
    await expect(inSetup.getByRole("radio", { name: "Drive" })).toBeChecked();
    const note = setup.getByTestId("setup-level-note");
    await expect(note).toContainText("checks commands and tool names");
    await expect(note).toContainText("can miss actions inside scripts");
    await note.scrollIntoViewIfNeeded();
    await window.screenshot({ path: test.info().outputPath("setup-level.png") });
    const start = setup.getByTestId("setup-level-start");
    await expect(start).toContainText("starts at “Drive: acts on its own”");
    await start.scrollIntoViewIfNeeded();
    await window.screenshot({ path: test.info().outputPath("setup-start.png") });
    await inSetup.getByRole("radio", { name: "Point" }).click();
    await expect(inSetup.getByRole("radio", { name: "Point" })).toBeChecked();
    await expect(note).toHaveCount(0);
    await expect(start).toContainText("starts at “Point: asks before any change”");
    await setup.getByRole("button", { name: "Skip for now" }).click();
    const inSettings = await openGeneralSettings(window);
    await expect(inSettings.getByRole("radio", { name: "Point" })).toBeChecked();
  } finally {
    await harness.close();
  }
});

test("someone who used the app before levels were saved stays at look", async () => {
  const userDataDir = await makeUserDataDir();
  await writeFile(join(userDataDir, "ui-state.json"), JSON.stringify({ version: 12 }));
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [await makeWorkspace("permission-level-before")],
    envOverrides: { MAHORAGA_LEVEL: undefined },
    testMode: "background",
  });
  try {
    const levels = await openGeneralSettings(await harness.firstWindow());
    await expect(levels.getByRole("radio", { name: "Look" })).toBeChecked();
  } finally {
    await harness.close();
  }
});
