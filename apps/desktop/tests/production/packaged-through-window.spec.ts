import { expect, test } from "@playwright/test";
import { chromium } from "playwright";
import {
  createNamedThread,
  desktopShortcut,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";
import {
  endPackages,
  packagedExecutable,
  preparePackageRun,
  startPackage,
} from "../helpers/finished-package";

// A finished test build with its switches as they are shipped, worked through Chromium's own
// debugging port. The other packaged tests drive a copy in which `--inspect` is allowed.
//
// Run `MAHORAGA_TEST_BUILD=1 pnpm --filter @pi-gui/desktop run package:dir` first.

test.afterEach(endPackages);

test("the thread, Pi and the terminal work in the window of a test build", async () => {
  test.setTimeout(120_000);
  const { readBuildKind } = await import("../../scripts/build-kind.mjs");
  const executable = await packagedExecutable();
  expect(await readBuildKind(executable)).toBe("test");
  const { server, workspacePath, env } = await preparePackageRun("through-window");
  const { app, output } = startPackage(
    executable,
    [
      "--remote-debugging-port=0",
      // Only an installed package has the sandbox helper that Ubuntu asks for.
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    ],
    env,
  );
  try {
    let address: string | undefined;
    await expect
      .poll(
        () => {
          if (app.exitCode !== null) throw new Error(`The app ended:\n${output.join("\n")}`);
          address = output
            .map((line) => /^DevTools listening on (ws:\S+)$/.exec(line)?.[1])
            .find(Boolean);
          return address;
        },
        { timeout: 30_000 },
      )
      .toBeDefined();
    const browser = await chromium.connectOverCDP(address!);
    const [context] = browser.contexts();
    const window = context!.pages()[0] ?? (await context!.waitForEvent("page"));
    await window.waitForFunction(() => Boolean(globalThis.window.piApp));
    await waitForWorkspaceByPath(window, workspacePath);

    await createNamedThread(window, "As shipped");
    const composer = window.getByTestId("composer");
    await composer.fill("What is it?");
    await composer.press("Enter");
    await expect(window.getByTestId("transcript")).toContainText("Pi read pi-42");

    await window.keyboard.press(desktopShortcut("J"));
    const terminal = window.getByTestId("integrated-terminal");
    await terminal.locator(".xterm").click();
    await window.keyboard.type("echo shell-$((40 + 2))");
    await window.keyboard.press("Enter");
    await expect(terminal.locator(".xterm-rows")).toContainText("shell-42", { timeout: 15_000 });

    await browser.close();
  } finally {
    await server.close();
  }
});
