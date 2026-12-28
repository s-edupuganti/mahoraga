import { existsSync } from "node:fs";
import { access, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import { makeFreefall, packFreefall } from "../helpers/freefall";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/freefall-install");

async function launch(home: string, env: Record<string, string>) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  return launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [await makeWorkspace("freefall-install")],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { HOME: home, MAHORAGA_SETUP: "1", ...env },
  });
}

async function capture(window: Page, testId: string, name: string) {
  await window.getByTestId(testId).scrollIntoViewIfNeeded();
  for (const theme of ["light", "dark"] as const) {
    await window.evaluate((mode) => globalThis.window.piApp?.setThemeMode(mode), theme);
    await expect
      .poll(() => window.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
      .toBe(theme);
    await window.screenshot({ path: join(ARTIFACTS, `${name}-${theme}.png`) });
  }
}

test("setup installs Freefall, says why when it cannot, and goes on to the mode", async () => {
  test.skip(process.platform !== "darwin", "Freefall is installed only on a Mac");
  test.setTimeout(120_000);
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  freefall.answer(false);
  const { bytes, release } = await packFreefall(home, freefall.appPath);
  let working = false;
  let finish: () => void = () => undefined;
  const server = createServer((_request, response) => {
    if (!working) return void response.writeHead(503).end();
    const half = Math.floor(bytes.byteLength / 2);
    response.write(bytes.subarray(0, half));
    finish = () => response.end(bytes.subarray(half));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/Freefall-macOS.dmg`;
  const harness = await launch(home, {
    MAHORAGA_FREEFALL_APP: freefall.appPath,
    MAHORAGA_FREEFALL_RELEASE: JSON.stringify({ url, ...release }),
  });

  try {
    const window = await harness.firstWindow();
    const setup = window.getByTestId("setup");
    const install = setup.getByTestId("setup-install");
    const button = install.getByRole("button", { name: "Install Freefall" });

    await test.step("it says what it will do first", async () => {
      await expect(button).toBeEnabled();
      await expect(install).toContainText("downloads Freefall 0.3.2 (152 MB)");
      await expect(install).toContainText("puts it in Applications");
      await expect(install).toContainText("Apple has not checked Freefall");
      await capture(window, "setup-install", "offer");
    });

    await test.step("a failed download is explained and changes nothing", async () => {
      await button.click();
      await expect(install.getByRole("alert")).toHaveText(
        "The download failed: the server answered 503.",
      );
      await expect(button).toBeEnabled();
      expect(existsSync(freefall.appPath)).toBe(false);
      await capture(window, "setup-install", "failed");
    });

    await test.step("the download shows how far it is", async () => {
      working = true;
      await button.click();
      await expect(install.getByRole("status")).toContainText(/Downloading Freefall… (49|50)%/, {
        timeout: 20_000,
      });
      await expect(install.getByRole("alert")).toHaveCount(0);
      await expect(button).toBeDisabled();
      await capture(window, "setup-install", "downloading");
    });

    await test.step("then the mode is chosen, and Freefall is not opened before that", async () => {
      finish();
      await expect(setup.getByRole("button", { name: "Turn on Drive" })).toBeEnabled({
        timeout: 20_000,
      });
      await expect(install).toHaveCount(0);
      await expect(setup.getByTestId("setup-outdated")).toHaveCount(0);
      expect(existsSync(freefall.appPath)).toBe(true);
      await expect(access(freefall.opened)).rejects.toThrow();
    });
  } finally {
    await harness.close();
    server.closeAllConnections();
    server.close();
    await freefall.quit();
  }
});

test("setup asks for an update when the installed Freefall is older than the one we need", async () => {
  test.skip(process.platform !== "darwin", "Freefall is installed only on a Mac");
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home, { version: "0.3.1" });
  const harness = await launch(home, { MAHORAGA_FREEFALL_APP: freefall.appPath });
  try {
    const window = await harness.firstWindow();
    const outdated = window.getByTestId("setup-outdated");
    await expect(outdated).toContainText("You have Freefall 0.3.1.");
    await expect(outdated.getByRole("button", { name: "Get Freefall 0.3.2" })).toBeEnabled();
    await expect(window.getByTestId("setup-install")).toHaveCount(0);
    await capture(window, "setup-outdated", "outdated");
  } finally {
    await harness.close();
    await freefall.quit();
  }
});
