import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { surfaceOf } from "../../contracts/tool-surface";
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

// "observe" is Setup's look for the mode and "tasks" the regular check. What happens when the old
// answer comes even later, with the new Freefall known, is in freefall-companion.spec.ts.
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
      // Asks only whether the screen is offered, and never uses it.
      if (last?.content.startsWith("Offered")) {
        return { text: `${last.content}: ${toolNames.includes(SCREEN_TOOL) ? "yes" : "no"}` };
      }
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
    // Each time Mahoraga takes Freefall for ready it starts the screen tools, so even a Ready too
    // short to be drawn leaves a mark here.
    const toolStarts = async () => (await freefall.toolPorts()).length;
    const connections = async () => {
      const file = join(freefall.markerDir, "initialized.txt");
      return existsSync(file) ? (await readFile(file, "utf8")).trim().split("\n").length : 0;
    };

    try {
      const window = await harness.firstWindow();
      const setup = window.getByTestId("setup");
      const transcript = window.getByTestId("transcript");
      const send = async (words: string) => {
        const composer = window.getByTestId("composer");
        await composer.fill(words);
        await composer.press("Enter");
      };
      // The tools start before their list reaches the chat, so ask until it is there. Each question
      // is answered before the next one.
      const screenIsOffered = async (phase: string) => {
        let asks = 0;
        await expect
          .poll(
            async () => {
              const probe = `Offered ${phase} ${(asks += 1)}`;
              await send(probe);
              const answer = transcript.getByText(new RegExp(`${probe}: (?:yes|no)$`));
              await expect(answer).toBeVisible({ timeout: 20_000 });
              return answer.textContent();
            },
            { timeout: 60_000 },
          )
          .toContain(": yes");
      };
      const openSetup = async () => {
        await window.keyboard.press(desktopShortcut(","));
        const settings = window.getByTestId("settings-surface");
        await settings.getByRole("button", { name: "General", exact: true }).click();
        await settings.getByRole("button", { name: "Open setup" }).click();
      };
      const backToChat = async () => {
        await setup.getByRole("button", { name: /^(?:Skip for now|Start chatting)$/ }).click();
        await window.getByText("Screen thread").first().click();
      };

      await test.step("the first Freefall is ready in Drive", async () => {
        await createNamedThread(window, "Screen thread");
        await expect.poll(connections, { timeout: 20_000 }).toBeGreaterThan(0);
        await screenIsOffered("first");
        expect(await input()).toBe("");
        await send("Before");
        await expect(transcript).toContainText("Screen said: wrote Before");
        await openSetup();
        await expect(setup.getByText(READY)).toBeVisible();
        await expect(setup.getByText("Drive is on")).toBeVisible();
      });

      const inputBefore = await input();
      const startsBefore = await toolStarts();
      const connectionsBefore = await connections();
      // What Setup shows from here on, taken from its own changes and without asking Freefall more.
      await setup.evaluate((root) => {
        const shown: string[] = [];
        Object.assign(globalThis, { shownBySetup: shown });
        const note = () => {
          const texts = [...root.querySelectorAll("[role=status]")].map((el) => el.textContent);
          const now = texts.filter(Boolean).join(" | ");
          if (now !== shown.at(-1)) shown.push(now);
        };
        note();
        new MutationObserver(note).observe(root, {
          childList: true,
          characterData: true,
          subtree: true,
        });
      });

      await test.step("another takes its port, and the old answer comes after that", async () => {
        const oldToken = freefall.token();
        await freefall.replaceDuring(late, { mode: "background" });
        expect(await freefall.ask("observe", oldToken)).toEqual({ error: "unauthorized" });
        expect(await freefall.ask("observe", freefall.token())).toEqual({ error: "held" });
        await expect(setup.getByText(WAITING)).toBeVisible();
        const checks = freefall.probes.length;
        await expect
          .poll(() => freefall.probes.length, { timeout: 20_000 })
          .toBeGreaterThan(checks + 1);
      });

      await test.step("Setup keeps the new one's reason and what to do about it", async () => {
        await expect(setup.getByText(WAITING)).toBeVisible();
        const accessibility = setup.getByTestId("setup-accessibility");
        await expect(accessibility).toHaveAttribute("data-allowed", "false");
        await expect(setup.getByTestId("setup-recover")).toContainText("Accessibility");
        const allow = accessibility.getByRole("button", { name: "Open Accessibility settings" });
        await allow.focus();
        await expect(allow).toBeFocused();
        const shown = await window.evaluate(
          () => (globalThis as unknown as { shownBySetup: string[] }).shownBySetup,
        );
        expect(shown[0]).toContain(READY);
        // One change, to waiting. Ready or a mode would be part of the same text.
        expect(shown).toHaveLength(2);
        expect(shown[1]).toContain(WAITING);
        expect(shown[1]).not.toMatch(/Ready|is on/);
        expect(await toolStarts()).toBe(startsBefore);
      });

      await test.step("the chat has no screen, says why, and nothing was sent or reopened", async () => {
        await backToChat();
        await send("During");
        await expect(transcript).toContainText("No screen for: During");
        const during = server.requests.filter(
          ({ toolNames, messages }) =>
            toolNames.includes("bash") && messages.at(-1)?.content === "During",
        );
        expect(during).toHaveLength(1);
        expect(during[0]?.toolNames.filter((name) => surfaceOf(name) === "screen")).toEqual([]);
        await expect(window.getByTestId("lost-screen")).toContainText(
          "Freefall is waiting for a permission from macOS",
        );
        expect(await input()).toBe(inputBefore);
        expect(await toolStarts()).toBe(startsBefore);
        expect(existsSync(freefall.opened)).toBe(false);
      });

      await test.step("only the new one's own answer makes it ready, in its own mode", async () => {
        await freefall.allow();
        await expect.poll(connections, { timeout: 20_000 }).toBeGreaterThan(connectionsBefore);
        await openSetup();
        await expect(setup.getByText(READY)).toBeVisible();
        await expect(setup.getByText("Background is on")).toBeVisible();
        await backToChat();
        await screenIsOffered("again");
        expect(await input()).toBe(inputBefore);
        await send("After");
        await expect(transcript).toContainText("Screen said: wrote After");
        expect(existsSync(freefall.opened)).toBe(false);
      });
    } finally {
      await harness.close();
      await server.close();
      await freefall.quit();
    }
  });
}
