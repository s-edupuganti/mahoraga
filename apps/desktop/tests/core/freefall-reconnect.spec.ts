import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { surfaceOf } from "../../contracts/tool-surface";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  writeProjectExtension,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/freefall-reconnect");
const SCREEN_TOOL = "mcp__freefall__write_marker";
const WITHOUT = "I have no screen tools.";
/** Shows the test which tools the chat would offer next, so it never has to ask the model. */
const SHOW_TOOLS = `export default (pi) => {
  pi.on("session_start", () => {
    globalThis.chatTools = () => pi.getActiveTools();
  });
};
`;

test("an open chat follows Freefall to another port and through a restart, and sends each message once", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(240_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("freefall-reconnect");
  await writeProjectExtension(workspace, "show-tools.ts", SHOW_TOOLS);
  const home = await mkdtemp(join(tmpdir(), "fr-"));
  const freefall = await makeFreefall(home, {
    needsToken: true,
    mcp: ["record-tools"],
    port: 8766,
  });
  await freefall.allow();
  await freefall.leaveStale(8765);
  const app = freefall.keepRunning();
  let letReply = () => {};
  const replyLet = new Promise<void>((resolve) => {
    letReply = resolve;
  });
  const server = await startScriptedOpenAiServer(async ({ toolNames, messages }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    const last = messages.at(-1);
    if (last?.role === "tool") {
      await replyLet;
      return { text: `Screen said: ${last.content}` };
    }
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
    const chatTools = () =>
      harness.electronApp.evaluate(
        () => (globalThis as { chatTools?: () => string[] }).chatTools?.() ?? [],
      );
    const screenIsOn = async (port: number) => {
      await expect
        .poll(async () => (await freefall.toolPorts()).at(-1), { timeout: 20_000 })
        .toBe(String(port));
      await expect.poll(chatTools, { timeout: 20_000 }).toContain(SCREEN_TOOL);
    };
    // A request that ends with a tool's result goes on with the same turn.
    const requestsAfter = (role: "user" | "tool") =>
      server.requests.filter(
        ({ toolNames, messages }) => toolNames.includes("bash") && messages.at(-1)?.role === role,
      );
    const sent: string[] = [];
    /** Every message sent so far was one turn, and the screen was used this often. */
    const expectOnce = async (uses: number) => {
      expect(requestsAfter("user").map(({ messages }) => messages.at(-1)?.content)).toEqual(sent);
      const calls = await readFile(join(freefall.markerDir, "tools.txt"), "utf8").catch(() => "");
      expect(calls).toBe("write_marker\n".repeat(uses));
    };
    const sendDraft = async (draft: string, usesBefore: number) => {
      await expect(composer).toHaveValue(draft);
      await expectOnce(usesBefore);
      await composer.press("Enter");
      sent.push(draft);
    };
    const answered = async (text: string, uses: number) => {
      await expect(transcript).toContainText(text);
      // A message sent twice waits in the queue of the first one's run.
      await expect
        .poll(async () => {
          const state = await getDesktopState(window);
          const sessions = state.workspaces.flatMap((entry) => entry.sessions);
          return [
            sessions.find(({ id }) => id === state.selectedSessionId)?.status,
            state.queuedComposerMessages.length,
          ];
        })
        .toEqual(["idle", 0]);
      await expectOnce(uses);
    };

    await test.step("a Freefall that is not on its usual port is found, past a dead socket", async () => {
      await screenIsOn(8766);
      expect(await freefall.toolPorts()).not.toContain("8765");
      await composer.fill("First message");
      await sendDraft("First message", 0);
      await expect.poll(() => requestsAfter("tool").length).toBe(1);
      await expectOnce(1);
    });

    await test.step("the same chat follows it to a new port, while a reply is late", async () => {
      await composer.fill("On the new port");
      await freefall.moveTo(8767);
      await screenIsOn(8767);
      await expect(transcript).not.toContainText("Screen said");
      await expectOnce(1);
      letReply();
      await answered("Screen said: wrote First message", 1);
      await sendDraft("On the new port", 1);
      await answered("Screen said: wrote On the new port", 2);
    });

    const setup = window.getByTestId("setup");
    const restart = setup.getByRole("button", { name: "Restart Freefall" });

    await test.step("without a connection the tools are gone, and setup offers a restart", async () => {
      await composer.fill("Without a screen");
      await freefall.quit();
      await expect.poll(chatTools, { timeout: 20_000 }).not.toContain(SCREEN_TOOL);
      await sendDraft("Without a screen", 2);
      await answered(WITHOUT, 2);
      const tools = requestsAfter("user").at(-1)?.toolNames;
      expect(tools?.filter((name) => surfaceOf(name) === "screen")).toEqual([]);
      await composer.fill("After the restart");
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
      await screenIsOn(8765);
      await sendDraft("After the restart", 2);
      await answered("Screen said: wrote After the restart", 3);
      const thread = server.requests.at(-1)?.messages.filter(({ role }) => role === "user");
      expect(thread?.map(({ content }) => content)).toEqual(sent);
      expect(await readFile(freefall.opened, "utf8")).toBe("opened\n");
    });
  } finally {
    app.end();
    await harness.close();
    await server.close();
    await freefall.quit();
  }
});
