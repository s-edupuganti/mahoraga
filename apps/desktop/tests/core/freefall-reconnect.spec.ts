import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
import { makeFreefall } from "../helpers/freefall";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/freefall-reconnect");
const SCREEN_TOOL = "mcp__freefall__write_marker";
const WITHOUT = "I have no screen tools.";

test("an open chat follows Freefall to another port, and gets the screen back after a restart", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(240_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("freefall-reconnect");
  const home = await mkdtemp(join(tmpdir(), "fr-"));
  const freefall = await makeFreefall(home, { needsToken: true, port: 8766 });
  await freefall.allow();
  await freefall.leaveStale(8765);
  const app = freefall.keepRunning();
  const server = await startScriptedOpenAiServer(({ toolNames, messages }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    const last = messages.at(-1);
    if (last?.role === "tool") return { text: `Screen said: ${last.content}` };
    if (!toolNames.includes(SCREEN_TOOL)) return { text: WITHOUT };
    return { tool: SCREEN_TOOL, args: { text: last?.content ?? "" } };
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
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: home,
      MAHORAGA_FREEFALL_APP: freefall.appPath,
      MAHORAGA_LEVEL: "drive",
      MAHORAGA_SETUP: "1",
    },
  });

  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Screen thread");
    const composer = window.getByTestId("composer");
    const transcript = window.getByTestId("transcript");
    let asks = 0;
    const ask = async () => {
      const words = `Ask ${(asks += 1)}`;
      await composer.fill(words);
      await composer.press("Enter");
      return words;
    };
    const usesScreenOn = async (port: number) => {
      await expect
        .poll(async () => (await freefall.toolPorts()).at(-1), { timeout: 20_000 })
        .toBe(String(port));
      await expect(async () => {
        const words = await ask();
        await expect(transcript).toContainText(`Screen said: wrote ${words}`, { timeout: 5_000 });
      }).toPass({ timeout: 30_000 });
    };

    await test.step("a Freefall that is not on its usual port is found, past a dead socket", async () => {
      await usesScreenOn(8766);
      expect(await freefall.toolPorts()).not.toContain("8765");
    });

    await test.step("the same chat follows it to a new port", async () => {
      await freefall.moveTo(8767);
      await usesScreenOn(8767);
    });

    const setup = window.getByTestId("setup");
    const restart = setup.getByRole("button", { name: "Restart Freefall" });

    await test.step("without a connection the tools are gone, and setup offers a restart", async () => {
      await freefall.quit();
      await expect(async () => {
        const before = server.requests.length;
        await ask();
        await expect.poll(() => server.requests.length).toBeGreaterThan(before);
        expect(server.requests[before]?.toolNames).not.toContain(SCREEN_TOOL);
      }).toPass({ timeout: 20_000 });
      await window.keyboard.press(desktopShortcut(","));
      const settings = window.getByTestId("settings-surface");
      await settings.getByRole("button", { name: "General", exact: true }).click();
      await settings.getByRole("button", { name: "Open setup" }).click();
      await expect(
        setup.getByText("Freefall is open but not connected. Restart it to use the screen."),
      ).toBeVisible({ timeout: 60_000 });
      await restart.scrollIntoViewIfNeeded();
      for (const theme of ["light", "dark"] as const) {
        await window.evaluate((mode) => globalThis.window.piApp?.setThemeMode(mode), theme);
        await expect
          .poll(() => window.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
          .toBe(theme);
        await window.screenshot({ path: join(ARTIFACTS, `not-connected-${theme}.png`) });
      }
      expect(existsSync(freefall.opened)).toBe(false);
    });

    await test.step("the restart closes it before it opens it again", async () => {
      await restart.focus();
      await window.keyboard.press("Enter");
      await expect(setup.getByText("Starting Freefall…")).toBeVisible();
      expect(existsSync(freefall.opened)).toBe(false);
      app.end();
      await expect.poll(() => existsSync(freefall.opened), { timeout: 20_000 }).toBe(true);
    });

    await test.step("once it answers, the same chat can use the screen again", async () => {
      await freefall.moveTo(8765);
      await expect(setup.getByText("Ready. Your chats can use the screen.")).toBeVisible({
        timeout: 20_000,
      });
      await expect(restart).toHaveCount(0);
      await setup
        .getByRole("button", { name: "Skip for now" })
        .or(setup.getByRole("button", { name: "Start chatting" }))
        .click();
      await expect(setup).toHaveCount(0);
      await window.getByText("Screen thread").first().click();
      await usesScreenOn(8765);
    });
  } finally {
    app.end();
    await harness.close();
    await server.close();
    await freefall.quit();
  }
});
