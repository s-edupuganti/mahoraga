import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import { FREEFALL_STOPPED_NOTE } from "../../contracts/screen-outcome";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { startScriptedOpenAiServer, type ScriptedReply } from "../helpers/scripted-openai-server";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/freefall-stopped");
const THREAD_TITLE = "Apple menu thread";
const REOPEN = "Reopen Freefall to continue";
const screen = (tool: string) => `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_${tool}`;

/** The steps of the recorded run, then what the person asks once Freefall is open again. */
const STEPS: Readonly<Record<string, readonly ScriptedReply[]>> = {
  "Show me the Apple menu": [
    { tool: screen("observe"), args: {} },
    { tool: "screen_do", args: { lines: ['point 20 11 "Apple menu"'] } },
    { tool: screen("act"), args: { lines: ["move 20 11", "click 20 11"] } },
  ],
  "Go on": [{ tool: screen("act"), args: { lines: ["click 20 11"] } }],
  Again: [{ tool: screen("act"), args: { lines: ['point 20 11 "Apple menu"'] } }],
  "Once more": [{ tool: screen("act"), args: { lines: ["click 20 11"] } }],
};

const REFUSED_ROWS = [
  ["Looked at the screen", "screendone"],
  ['Not done: point 20 11 "Apple menu"', "screenstopped"],
  ['Not done: point 20 11 "Apple menu"', "screenstopped"],
  ["Not done: move 20 11; click 20 11", "screenstopped"],
] as const;

async function expectRefusedRows(window: Page) {
  const rows = window.getByTestId("transcript").locator(".timeline-tool");
  for (const [index, [words, tail]] of REFUSED_ROWS.entries()) {
    await expect(rows.nth(index).locator(".timeline-tool__label")).toHaveText(words);
    await expect(rows.nth(index).locator(".timeline-tool__meta-inline")).toHaveText(tail);
  }
}

test("a stopped Freefall refuses every step until the person lets it continue", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(240_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("freefall-stopped");
  const home = await mkdtemp(join(tmpdir(), "fs-"));
  const freefall = await makeFreefall(home, { mcp: ["picked=drive"] });
  await freefall.allow();
  freefall.setMode("drive");
  await freefall.stop();
  const server = await startScriptedOpenAiServer(({ toolNames, messages }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    if (!toolNames.includes(screen("act"))) return { text: "No screen tools yet." };
    const asked = messages
      .map(({ role, content }) => role === "user" && Object.hasOwn(STEPS, content))
      .lastIndexOf(true);
    const prompt = messages[asked]?.content ?? "";
    const done = messages.slice(asked).filter(({ role }) => role === "tool").length;
    return STEPS[prompt]?.[done] ?? { text: `Finished: ${prompt}` };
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
  const launch = () =>
    launchDesktop(userDataDir, {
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
  const connections = async () => {
    const file = join(freefall.markerDir, "initialized.txt");
    return existsSync(file) ? (await readFile(file, "utf8")).trim().split("\n").length : 0;
  };
  const send = async (window: Page, prompt: string) => {
    const composer = window.getByTestId("composer");
    await composer.fill(prompt);
    await composer.press("Enter");
    await expect(window.getByTestId("transcript")).toContainText(`Finished: ${prompt}`);
  };

  try {
    const firstRun = await launch();
    try {
      const window = await firstRun.firstWindow();
      const reopen = window.getByRole("button", { name: REOPEN });
      const rows = window.getByTestId("transcript").locator(".timeline-tool");

      await test.step("refused steps read as not done, and the agent is told why", async () => {
        await createNamedThread(window, THREAD_TITLE);
        await expect.poll(connections, { timeout: 20_000 }).toBeGreaterThan(0);
        await send(window, "Show me the Apple menu");
        await expectRefusedRows(window);
        await expect(window.locator("[data-undo-mark]")).toHaveCount(0);
        const results = server.requests.at(-1)?.messages.filter(({ role }) => role === "tool");
        expect(results?.at(1)?.content).toContain(FREEFALL_STOPPED_NOTE);
        expect(results?.at(2)?.content).toContain(FREEFALL_STOPPED_NOTE);
        expect(results?.at(0)?.content).not.toContain(FREEFALL_STOPPED_NOTE);
      });

      await test.step("one button is there, under the newest refused step, and nothing was reopened", async () => {
        await expect(reopen).toHaveCount(1);
        await expect(rows.nth(3).getByRole("button", { name: REOPEN })).toBeVisible();
        expect(existsSync(freefall.opened)).toBe(false);
        for (const theme of ["light", "dark"] as const) {
          await window.evaluate((mode) => globalThis.window.piApp?.setThemeMode(mode), theme);
          await expect
            .poll(() =>
              window.evaluate(() => getComputedStyle(document.documentElement).colorScheme),
            )
            .toBe(theme);
          await window.screenshot({ path: join(ARTIFACTS, `stopped-${theme}.png`) });
        }
      });

      await test.step("the keyboard reaches it, and one press opens Freefall again in its mode", async () => {
        const before = await connections();
        await rows.nth(3).locator(".timeline-tool__header").focus();
        await window.keyboard.press("Tab");
        await expect(reopen).toBeFocused();
        await window.keyboard.press("Enter");
        const open = window.getByText("Freefall is open again. Tell the agent to go on.");
        await expect(open).toBeVisible({ timeout: 30_000 });
        await expect(open).toBeFocused();
        await expect(reopen).toHaveCount(0);
        await expect.poll(() => existsSync(freefall.opened), { timeout: 20_000 }).toBe(true);
        expect(await readFile(freefall.opened, "utf8")).toBe("opened\n");
        expect(await freefall.settings()).toMatchObject({ mode: "drive" });
        await window.screenshot({ path: join(ARTIFACTS, "open-again-dark.png") });
        await window.evaluate(() => globalThis.window.piApp?.setThemeMode("light"));
        await window.screenshot({ path: join(ARTIFACTS, "open-again-light.png") });
        await expect.poll(connections, { timeout: 20_000 }).toBeGreaterThan(before);
      });

      await test.step("the next step works", async () => {
        await send(window, "Go on");
        await expect(rows.nth(4).locator(".timeline-tool__label")).toHaveText(/click 20 11$/);
        await expect(rows.nth(4).locator(".timeline-tool__meta-inline")).toContainText("done");
        await expect(reopen).toHaveCount(0);
      });

      await test.step("a stopped point keeps its button when the same socket comes back", async () => {
        await freefall.stop();
        await send(window, "Again");
        const point = rows.nth(5).getByRole("button", { name: REOPEN });
        await expect(point).toBeVisible();
        const before = await connections();
        await freefall.quit();
        await expect(reopen).toHaveCount(0, { timeout: 20_000 });
        await freefall.start();
        await expect.poll(connections, { timeout: 20_000 }).toBeGreaterThan(before);
        await expect(point).toBeVisible();
        await expect(reopen).toHaveCount(1);
        await expect(rows).toHaveCount(6);
        expect(await readFile(freefall.opened, "utf8")).toBe("opened\n");
      });

      await test.step("when it does not come back, only this row says so", async () => {
        const lost = window.getByTestId("lost-screen");
        await reopen.click();
        await freefall.quit();
        const notice = rows.nth(5).getByTestId("stopped-screen");
        await expect(notice).toContainText("could not be reopened from here", { timeout: 70_000 });
        await expect(lost).toBeHidden();
        await notice.getByRole("button", { name: "Open setup" }).click();
        await expect(lost).toContainText("Freefall is not connected");
        await freefall.start();
        await expect(lost).not.toContainText("Freefall", { timeout: 20_000 });
        await window.getByTestId("setup").getByRole("button", { name: "Start chatting" }).click();
        // Setup closes before the view changes. The old thread title can still match below.
        await expect(window.getByTestId("new-thread-composer")).toBeVisible();
        await selectSession(window, THREAD_TITLE);
      });

      await test.step("a mode only setup can change leads to setup, and Freefall stays as it is", async () => {
        await freefall.stop();
        freefall.setMode("guide");
        await send(window, "Once more");
        await expect(window.getByTestId("stopped-screen")).toHaveCount(1);
        await reopen.click();
        const notice = rows.nth(6).getByTestId("stopped-screen");
        await expect(notice).toContainText("could not be reopened from here", { timeout: 20_000 });
        expect(await readFile(freefall.opened, "utf8")).toBe("opened\nopened\n");
        await notice.getByRole("button", { name: "Open setup" }).click();
        await expect(window.getByTestId("setup")).toBeVisible();
      });
    } finally {
      await firstRun.close();
    }

    await test.step("the refused rows read the same after the thread is reopened", async () => {
      const secondRun = await launch();
      try {
        const window = await secondRun.firstWindow();
        await selectSession(window, THREAD_TITLE);
        await expectRefusedRows(window);
        await expect(window.getByRole("button", { name: REOPEN })).toHaveCount(0);
      } finally {
        await secondRun.close();
      }
    });
  } finally {
    await server.close();
    await freefall.quit();
  }
});
