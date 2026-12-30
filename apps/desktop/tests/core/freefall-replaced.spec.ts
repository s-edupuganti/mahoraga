import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const SCREEN_TOOL = "mcp__freefall__write_marker";
const READY = "Ready. Your chats can use the screen.";
const WAITING = "Freefall is waiting for permission.";

test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");

// "observe" is Setup's look for the mode, which overlaps the regular check: the new Freefall is
// already known when the old answer comes. "tasks" is the regular check itself, which waits for it.
for (const late of ["observe", "tasks"] as const) {
  test(`a late "${late}" answer from a replaced Freefall on the same port never brings Ready back`, async () => {
    test.setTimeout(180_000);
    const userDataDir = await makeUserDataDir();
    const agentDir = join(userDataDir, "agent");
    const home = await mkdtemp(join(tmpdir(), "fp-"));
    const freefall = await makeFreefall(home, { needsToken: true });
    await freefall.allow();
    freefall.setMode("drive");
    const server = await startScriptedOpenAiServer(({ toolNames, messages }) => {
      if (!toolNames.includes("bash")) return { text: "Thread title" };
      const last = messages.at(-1);
      if (last?.role === "tool") return { text: `Screen said: ${last.content}` };
      // It uses the screen whenever it is offered, so a wrong Ready would show as input.
      return toolNames.includes(SCREEN_TOOL)
        ? { tool: SCREEN_TOOL, args: { text: last?.content ?? "" } }
        : { text: `No screen for: ${last?.content}` };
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
      initialWorkspaces: [await makeWorkspace("freefall-replaced")],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: {
        HOME: home,
        MAHORAGA_FREEFALL_APP: freefall.appPath,
        MAHORAGA_LEVEL: "drive",
        MAHORAGA_SETUP: "1",
      },
    });
    const input = async () => {
      const file = join(freefall.markerDir, "called.txt");
      return existsSync(file) ? readFile(file, "utf8") : "";
    };
    let old: ReturnType<typeof freefall.hold> | undefined;

    try {
      const window = await harness.firstWindow();
      const setup = window.getByTestId("setup");
      const transcript = window.getByTestId("transcript");
      const screen = () => window.evaluate(() => globalThis.window.piApp?.getScreenSetup());
      const send = async (words: string) => {
        const composer = window.getByTestId("composer");
        await composer.fill(words);
        await composer.press("Enter");
      };
      const usesScreen = (words: string) =>
        expect(async () => {
          await send(words);
          await expect(transcript).toContainText(`Screen said: wrote ${words}`, { timeout: 5_000 });
        }).toPass({ timeout: 30_000 });

      await test.step("the first Freefall is ready in Drive", async () => {
        await createNamedThread(window, "Screen thread");
        await usesScreen("Before");
        await window.keyboard.press(desktopShortcut(","));
        const settings = window.getByTestId("settings-surface");
        await settings.getByRole("button", { name: "General", exact: true }).click();
        await settings.getByRole("button", { name: "Open setup" }).click();
        await expect(setup.getByText(READY)).toBeVisible();
        await expect.poll(screen).toMatchObject({ status: "ready", mode: "drive" });
      });

      const before = await input();
      // Everything Setup is told from here on, so a Ready that only flashes counts too.
      const seen: string[] = [];
      await window.exposeFunction("sawScreen", (state: string) => {
        if (state !== seen.at(-1)) seen.push(state);
      });
      await window.evaluate(() => {
        const { piApp, sawScreen } = globalThis.window as typeof globalThis.window & {
          sawScreen: (state: string) => Promise<void>;
        };
        const look = async () => {
          const now = await piApp?.getScreenSetup();
          await sawScreen(`${now?.status} ${now?.mode ?? "no mode"}`);
        };
        setInterval(() => {
          look().catch(console.error);
        }, 25);
      });

      await test.step("another takes its port, and the old answer comes after that", async () => {
        old = freefall.hold(late);
        await old.whenAsked;
        await freefall.replace({ mode: "background" });
        if (late === "observe") await expect(setup.getByText(WAITING)).toBeVisible();
        old.release();
        await expect(setup.getByText(WAITING)).toBeVisible();
        const checks = freefall.probes.length;
        await expect
          .poll(() => freefall.probes.length, { timeout: 20_000 })
          .toBeGreaterThan(checks + 1);
      });

      await test.step("Setup keeps the new one's reason and what to do about it", async () => {
        await expect(setup.getByText(WAITING)).toBeVisible();
        await expect(setup.getByTestId("setup-accessibility")).toHaveAttribute(
          "data-allowed",
          "false",
        );
        await expect(setup.getByTestId("setup-recover")).toContainText("Accessibility");
        const allow = setup
          .getByTestId("setup-accessibility")
          .getByRole("button", { name: "Open Accessibility settings" });
        await allow.focus();
        await expect(allow).toBeFocused();
        const changed = seen.findIndex((state) => !state.startsWith("ready"));
        expect(seen.slice(changed)).toEqual(["needs-permission no mode"]);
      });

      await test.step("the chat has no screen, says why, and nothing was sent or reopened", async () => {
        await setup.getByRole("button", { name: /^(?:Skip for now|Start chatting)$/ }).click();
        await window.getByText("Screen thread").first().click();
        await send("During");
        await expect(transcript).toContainText("No screen for: During");
        await expect(window.getByTestId("lost-screen")).toContainText(
          "Freefall is waiting for a permission from macOS",
        );
        expect(await input()).toBe(before);
        expect(existsSync(freefall.opened)).toBe(false);
      });

      await test.step("only the new one's own answer makes it ready, in its own mode", async () => {
        await freefall.allow();
        await expect.poll(screen, { timeout: 20_000 }).toMatchObject({
          status: "ready",
          mode: "background",
        });
        expect(seen.slice(1).join()).not.toContain("drive");
        await usesScreen("After");
        expect(existsSync(freefall.opened)).toBe(false);
      });
    } finally {
      old?.release();
      await harness.close();
      await server.close();
      await freefall.quit();
    }
  });
}
