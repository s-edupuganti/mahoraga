import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  getOpenDialogInvocationCount,
  getOpenDialogProperties,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  stubNextOpenDialog,
  stubNextOpenDialogResult,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const RIGHT_KEY = "right-key";

test("a first launch goes from no model to a working chat", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("first-launch-setup");
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  const server = await startScriptedOpenAiServer(() => ({ text: "Hello from the model." }), {
    apiKey: RIGHT_KEY,
  });
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({ providers: { openrouter: { baseUrl: server.baseUrl } } }),
  );
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: { HOME: home, MAHORAGA_FREEFALL_APP: freefall.appPath, MAHORAGA_SETUP: "1" },
    });
  const savedKeys = async () => {
    const path = join(agentDir, "auth.json");
    return existsSync(path) ? readFile(path, "utf8") : "";
  };
  let harness = await launch();

  try {
    const window = await harness.firstWindow();
    const setup = window.getByRole("dialog", { name: "Set up Mahoraga" });
    await expect(setup).toBeVisible();

    await test.step("the permission ticks follow Freefall", async () => {
      const accessibility = setup.getByTestId("setup-accessibility");
      await expect(setup.getByTestId("setup-screen-recording")).toHaveAttribute(
        "data-allowed",
        "true",
      );
      await expect(accessibility).toHaveAttribute("data-allowed", "false");
      await expect(setup.getByTestId("setup-recover")).toContainText("Accessibility");
      await freefall.allow();
      await expect(accessibility).toHaveAttribute("data-allowed", "true", { timeout: 20_000 });
      await expect(setup.getByTestId("setup-recover")).toHaveCount(0);
      await expect(setup.getByText("Ready. Your chats can use the screen.")).toBeVisible();
    });

    await test.step("Claude sign-in is not offered, and its key says how it is billed and what Anthropic keeps", async () => {
      const signIn = setup.getByRole("button", { name: /^Sign in to/ });
      await expect(signIn).toHaveCount(1);
      await setup.getByLabel("Provider").selectOption("anthropic");
      await expect(signIn).toHaveCount(0);
      await expect(setup.getByText("billed separately from a Claude plan")).toBeVisible();
      await expect(setup.getByText("in memory for up to an hour after its last use")).toBeVisible();
    });

    await setup.getByLabel("Provider").selectOption("openrouter");
    const key = setup.getByLabel("OpenRouter API key");

    await test.step("a wrong key is refused and not saved", async () => {
      await key.fill("wrong-key");
      await setup.getByRole("button", { name: "Connect", exact: true }).click();
      await expect(setup.getByRole("alert")).toContainText("OpenRouter did not accept this key");
      expect(await savedKeys()).not.toContain("wrong-key");
    });

    await test.step("a working key connects and picks a model", async () => {
      await key.fill(RIGHT_KEY);
      await key.press("Enter");
      await expect(setup.getByText(/^Connected\. New chats use .+\./)).toBeVisible();
      expect(await savedKeys()).toContain(RIGHT_KEY);
      const settings = await readFile(join(agentDir, "settings.json"), "utf8");
      expect(JSON.parse(settings)).toMatchObject({
        defaultProvider: "openrouter",
        defaultModel: "moonshotai/kimi-k2.7-code",
      });
    });

    await test.step("the first chat answers", async () => {
      await setup.getByRole("button", { name: "Start chatting" }).click();
      await expect(setup).toBeHidden();
      const composer = window.getByTestId("new-thread-composer");
      await composer.fill("Hello");
      await composer.press("Enter");
      await expect(window.getByTestId("transcript")).toContainText("Hello from the model.");
    });

    await test.step("setup does not come back", async () => {
      await harness.close();
      harness = await launch();
      const reopened = await harness.firstWindow();
      await expect(reopened.getByTestId("composer")).toBeVisible();
      await expect(reopened.getByTestId("setup")).toHaveCount(0);
    });
  } finally {
    await harness.close();
    await server.close();
    await freefall.quit();
  }
});

test("setup can be skipped, stays skipped, and opens again from Settings", async () => {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("first-launch-skip");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { MAHORAGA_SETUP: "1" },
  });
  try {
    const window = await harness.firstWindow();
    const setup = window.getByTestId("setup");
    await expect(setup.getByText("Freefall is not installed on this Mac.")).toBeVisible();
    await setup.getByRole("button", { name: "Skip for now" }).click();
    await expect(setup).toHaveCount(0);
    await window.reload();
    await expect(window.getByTestId("sidebar-toggle")).toBeVisible();
    await expect(setup).toHaveCount(0);

    const settings = window.getByTestId("settings-surface");
    for (let visit = 0; visit < 2; visit += 1) {
      await window.keyboard.press(desktopShortcut(","));
      await settings.getByRole("button", { name: "General", exact: true }).click();
      await settings.getByRole("button", { name: "Open setup" }).click();
      await expect(setup.getByText("Connect a model")).toBeVisible();
      await setup.getByRole("button", { name: "Skip for now" }).click();
      await expect(setup).toHaveCount(0);
      await expect(settings).toBeVisible();
      await window.keyboard.press("Escape");
      await expect(settings).toHaveCount(0);
    }
  } finally {
    await harness.close();
  }
});

test("a first launch with no folder starts by choosing one", async () => {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("first-launch-folder");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { MAHORAGA_SETUP: "1" },
  });
  try {
    const window = await harness.firstWindow();
    const setup = window.getByTestId("setup");
    const key = setup.locator("input[type=password]");
    await expect(key).toBeDisabled();
    const needsFolder = setup.getByText("Choose a folder in step 1 first.");
    await expect(needsFolder).toBeVisible();
    await stubNextOpenDialog(harness, [workspace]);
    await setup.getByRole("button", { name: "Choose folder" }).click();
    await expect(setup.getByText(workspace, { exact: true })).toBeVisible();
    expect(await getOpenDialogProperties(harness)).toEqual(["openDirectory", "createDirectory"]);
    await expect(setup.getByLabel("Provider").locator("option")).toHaveCount(4);
    await expect(key).toBeEnabled();
    await expect(needsFolder).toHaveCount(0);
  } finally {
    await harness.close();
  }
});

test("the folder chosen in setup can be changed for another", async () => {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const mistaken = await makeWorkspace("setup-folder-mistaken");
  const used = await makeWorkspace("setup-folder-used");
  const passing = await makeWorkspace("setup-folder-passing");
  const last = await makeWorkspace("setup-folder-last");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { MAHORAGA_SETUP: "1" },
  });
  try {
    const window = await harness.firstWindow();
    const setup = window.getByTestId("setup");
    const folders = window.getByTestId("workspace-list");
    const shown = (path: string) => setup.getByText(path, { exact: true });
    const change = setup.getByRole("button", { name: "Choose a different folder" });
    const choose = async (path: string) => {
      await stubNextOpenDialog(harness, [path]);
      await change.click();
      await expect(shown(path)).toBeVisible();
    };

    await stubNextOpenDialog(harness, [mistaken]);
    await setup.getByRole("button", { name: "Choose folder" }).click();
    await expect(shown(mistaken)).toBeVisible();

    await test.step("cancelling the picker changes nothing", async () => {
      await stubNextOpenDialogResult(harness, { canceled: true, filePaths: [] });
      await change.click();
      await expect.poll(() => getOpenDialogInvocationCount(harness)).toBe(1);
      await expect(shown(mistaken)).toBeVisible();
      await expect(folders).toContainText("setup-folder-mistaken");
    });

    await test.step("a folder with no threads is replaced", async () => {
      await choose(used);
      await expect(shown(mistaken)).toHaveCount(0);
      await expect(folders).not.toContainText("setup-folder-mistaken");
      await expect(setup.getByLabel("Provider").locator("option")).toHaveCount(4);
      await expect(setup.locator("input[type=password]")).toBeEnabled();
      expect(existsSync(join(mistaken, "README.md"))).toBe(true);
    });

    await test.step("setup opened from Settings shows the folder and keeps one with threads", async () => {
      await setup.getByRole("button", { name: "Skip for now" }).click();
      await createNamedThread(window, "Work worth keeping");
      await window.keyboard.press(desktopShortcut(","));
      const settings = window.getByTestId("settings-surface");
      await settings.getByRole("button", { name: "General", exact: true }).click();
      await settings.getByRole("button", { name: "Open setup" }).click();
      await expect(shown(used)).toBeVisible();
      await choose(passing);
      await expect(folders).toContainText("setup-folder-used");
    });

    await test.step("the newest choice stays selected when an earlier folder is kept", async () => {
      await choose(last);
      await expect(folders).not.toContainText("setup-folder-passing");
      await expect(folders).toContainText("setup-folder-used");
      await expect(shown(last)).toBeVisible();
      await expect(setup.locator("input[type=password]")).toBeEnabled();
    });
  } finally {
    await harness.close();
  }
});
