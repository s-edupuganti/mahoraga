import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { startHangingOpenAiServer } from "../helpers/hanging-openai-server";
import { startScriptedOpenAiServer, type ScriptedReply } from "../helpers/scripted-openai-server";

test("a turning wheel and changing words show while the agent thinks", async () => {
  test.setTimeout(60_000);
  const server = await startHangingOpenAiServer();
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace("working-line");
  const model = { defaultProvider: "slow-test", defaultModel: "slow" };
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ ...model, enabledModels: ["slow-test/slow"] }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "slow-test": {
          baseUrl: server.baseUrl,
          api: "openai-completions",
          apiKey: "unused",
          models: [{ id: "slow", input: ["text"] }],
        },
      },
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    scrubProviderEnv: true,
    testMode: "background",
  });

  try {
    const page = await harness.firstWindow();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await createNamedThread(page, "Watch the wheel");
    const composer = page.getByTestId("composer");
    await composer.fill("Think about this");
    await composer.press("Enter");

    const line = page.getByTestId("timeline-working");
    const header = page.locator(".chat-header__status");
    await expect(line).toHaveText(/^Adapting… \d+s$/);
    await expect(header).toHaveText(/^Adapting… \d+s$/);
    const places = () =>
      page
        .locator(".running-label__time")
        .evaluateAll((times) => times.map((time) => time.getBoundingClientRect().left));
    const placesBefore = await places();
    await expect(line).toHaveText(/^Attuning… \d+s$/);
    await expect(header).toHaveText(/^Attuning… \d+s$/);
    expect(await places()).toEqual(placesBefore);

    const wheel = line.locator("svg.loading-wheel");
    await expect(wheel).toHaveAttribute("aria-hidden", "true");
    const readWheel = () =>
      wheel.evaluate((element) => {
        const style = getComputedStyle(element);
        const box = [element.clientWidth, element.clientHeight];
        return {
          box,
          background: style.backgroundColor,
          fill: getComputedStyle(element.querySelector("path")!).fill,
          // The app's text colour, read from something that is not the wheel.
          text: getComputedStyle(document.querySelector(".chat-header__title")!).color,
          animation: [
            style.animationDuration,
            style.animationTimingFunction,
            style.animationIterationCount,
          ],
          turning: element.getAnimations().some((animation) => animation.playState === "running"),
        };
      });

    const colours: string[] = [];
    for (const mode of ["light", "dark"] as const) {
      await page.evaluate((next) => globalThis.window.piApp?.setThemeMode(next), mode);
      await expect
        .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
        .toContain(mode);
      const seen = await readWheel();
      expect(seen).toMatchObject({
        box: [18, 18],
        background: "rgba(0, 0, 0, 0)",
        fill: seen.text,
        animation: ["2.8s", "linear", "infinite"],
        turning: true,
      });
      colours.push(seen.fill);
      await page.screenshot({ path: test.info().outputPath(`working-line-${mode}.png`) });
    }
    expect(colours[0]).not.toBe(colours[1]);

    const angle = () => wheel.evaluate((element) => getComputedStyle(element).transform);
    const before = await angle();
    await expect.poll(angle).not.toBe(before);

    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(async () => (await readWheel()).turning).toBe(false);
    expect(await angle()).toBe("none");
  } finally {
    await server.close();
    await harness.close();
  }
});

test("the words follow the step: a command, then the screen in each mode", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(120_000);
  const screen = (tool: string) => `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_${tool}`;
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace("working-steps");
  const home = await mkdtemp(join(tmpdir(), "ww-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  await mkdir(freefall.markerDir, { recursive: true });
  const hold = join(freefall.markerDir, "hold");
  const goOn = join(home, "go-on");
  const goOnAgain = join(home, "go-on-again");
  const waitFor = (file: string) => ({
    tool: "bash",
    args: { command: `until [ -e '${file}' ]; do sleep 0.1; done` },
  });
  await writeFile(hold, "");
  const act = { tool: screen("act"), args: { lines: ["open Calculator"] } };
  const steps: readonly ScriptedReply[] = [
    waitFor(goOn),
    { tool: screen("set_mode"), args: { mode: "background" } },
    { tool: screen("observe"), args: {} },
    act,
    waitFor(goOnAgain),
    { tool: screen("set_mode"), args: { mode: "drive" } },
    { tool: screen("observe"), args: {} },
    act,
  ];
  const server = await startScriptedOpenAiServer((request) => {
    if (!request.toolNames.includes(screen("act"))) return { text: "Thread title" };
    const done = request.messages.filter((message) => message.role === "tool");
    return steps[done.length] ?? { text: "The run is over." };
  });
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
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
    initialWorkspaces: [workspacePath],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: home,
      MAHORAGA_FREEFALL_APP: freefall.appPath,
      MAHORAGA_LEVEL: "drive",
    },
  });

  try {
    const page = await harness.firstWindow();
    await createNamedThread(page, "Follow the steps");
    const composer = page.getByTestId("composer");
    await composer.fill("Do it");
    await composer.press("Enter");

    const line = page.getByTestId("timeline-working");
    await expect(line).toHaveText(/^Executing… \d+s$/);
    await expect(page.locator(".chat-header__status")).toHaveText(/^Executing… \d+s$/);
    for (const mode of ["light", "dark"] as const) {
      await page.evaluate((next) => globalThis.window.piApp?.setThemeMode(next), mode);
      await expect
        .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
        .toContain(mode);
      await page.screenshot({ path: test.info().outputPath(`working-step-${mode}.png`) });
    }
    await writeFile(goOn, "");
    await expect(line).toHaveText(/^Acting… /);
    await rm(hold);
    await expect(line).toHaveText(/^Executing… /);
    await writeFile(hold, "");
    await writeFile(goOnAgain, "");
    await expect(line).toHaveText(/^Driving… /);
    await rm(hold);
    await expect(line).toHaveCount(0);
  } finally {
    await rm(hold, { force: true });
    await harness.close();
    await server.close();
    await freefall.quit();
  }
});
