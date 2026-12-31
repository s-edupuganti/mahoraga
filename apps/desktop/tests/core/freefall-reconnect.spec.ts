import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const PORTS = [8765, 8766, 8767] as const;
type Port = (typeof PORTS)[number];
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
  // Each connection answers only once the test lets it, and leaves its marks under its own port.
  const marks = (port: Port | "$FREEFALL_PORT") => `${freefall.markerDir}-${port}`;
  const held = (port: Port | "$FREEFALL_PORT") => `${marks(port)}-held`;
  const tools = join(freefall.appPath, "Contents/Resources/brain/python/bin/python3");
  const start = `while [ -e "${held("$FREEFALL_PORT")}" ]; do sleep 0.02; done\nexec`;
  const script = await readFile(tools, "utf8");
  await writeFile(
    tools,
    script.replace(freefall.markerDir, marks("$FREEFALL_PORT")).replace("exec", start),
  );
  for (const port of PORTS) await writeFile(held(port), "");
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
    // A request that ends with a tool's result goes on with the same turn.
    const requestsAfter = (role: "user" | "tool") =>
      server.requests.filter(
        ({ toolNames, messages }) => toolNames.includes("bash") && messages.at(-1)?.role === role,
      );
    const sent: string[] = [];
    /** Every message sent so far was one turn, and these connections used the screen, once each. */
    const expectOnce = async (...ports: readonly Port[]) => {
      expect(requestsAfter("user").map(({ messages }) => messages.at(-1)?.content)).toEqual(sent);
      for (const port of PORTS) {
        const calls = await readFile(join(marks(port), "tools.txt"), "utf8").catch(() => "");
        expect(calls, `port ${port}`).toBe(ports.includes(port) ? "write_marker\n" : "");
      }
    };
    /** Until this connection answers the chat has no screen, so the screen it gets is from there. */
    const connect = async (port: Port, ...usedBefore: readonly Port[]) => {
      await expect
        .poll(async () => (await freefall.toolPorts()).at(-1), { timeout: 20_000 })
        .toBe(String(port));
      expect(await chatTools()).not.toContain(SCREEN_TOOL);
      await expectOnce(...usedBefore);
      await rm(held(port));
      await expect.poll(chatTools, { timeout: 20_000 }).toContain(SCREEN_TOOL);
    };
    const sendDraft = async (draft: string, ...usedBefore: readonly Port[]) => {
      await expect(composer).toHaveValue(draft);
      await expectOnce(...usedBefore);
      await composer.press("Enter");
      sent.push(draft);
    };
    const answered = async (text: string, ...used: readonly Port[]) => {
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
      await expectOnce(...used);
    };

    await test.step("a Freefall that is not on its usual port is found, past a dead socket", async () => {
      await connect(8766);
      expect(await freefall.toolPorts()).not.toContain("8765");
      await composer.fill("First message");
      await sendDraft("First message");
      await expect.poll(() => requestsAfter("tool").length).toBe(1);
      await expectOnce(8766);
    });

    await test.step("the same chat follows it to a new port, while a reply is late", async () => {
      await composer.fill("On the new port");
      await freefall.moveTo(8767);
      await connect(8767, 8766);
      await expect(transcript).not.toContainText("Screen said");
      await expectOnce(8766);
      letReply();
      await answered("Screen said: wrote First message", 8766);
      await sendDraft("On the new port", 8766);
      await answered("Screen said: wrote On the new port", 8766, 8767);
    });

    const setup = window.getByTestId("setup");
    const restart = setup.getByRole("button", { name: "Restart Freefall" });

    await test.step("without a connection the tools are gone, and setup offers a restart", async () => {
      await composer.fill("Without a screen");
      await freefall.quit();
      await expect.poll(chatTools, { timeout: 20_000 }).not.toContain(SCREEN_TOOL);
      await sendDraft("Without a screen", 8766, 8767);
      await answered(WITHOUT, 8766, 8767);
      const offered = requestsAfter("user").at(-1)?.toolNames;
      expect(offered?.filter((name) => surfaceOf(name) === "screen")).toEqual([]);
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
      await connect(8765, 8766, 8767);
      await sendDraft("After the restart", 8766, 8767);
      await answered("Screen said: wrote After the restart", ...PORTS);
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
