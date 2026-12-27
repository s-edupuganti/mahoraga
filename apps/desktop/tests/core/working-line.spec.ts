import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import { startHangingOpenAiServer } from "../helpers/hanging-openai-server";

test("a turning wheel and Adapting... show while the agent works", async () => {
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
    await expect(line).toHaveText(/^Adapting\.\.\. \d+s$/);
    await expect(page.locator(".chat-header__status")).toHaveText(/^Adapting\.\.\. \d+s$/);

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
