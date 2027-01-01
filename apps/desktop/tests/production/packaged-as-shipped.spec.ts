import { once } from "node:events";
import { readdir } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  assertPackageWorksUntouched,
  endPackages,
  packagedExecutable,
  preparePackageRun,
  startPackage,
} from "../helpers/finished-package";

// The finished package, which no program can work from outside. What needs its window is in
// packaged-through-window.spec.ts, on a test build.
//
// Run `pnpm --filter @pi-gui/desktop run package:dir` first, or name an installed app in
// PI_APP_TEST_PACKAGED_EXECUTABLE, as verify-linux-release.sh does.

test.afterEach(endPackages);

test("the package runs no script as itself, and Pi works in it", async () => {
  test.skip(process.platform === "win32", "Windows packages keep the switch that node-pty needs");
  test.setTimeout(120_000);
  const { readBuildKind } = await import("../../scripts/build-kind.mjs");
  const executable = await packagedExecutable();
  const { assertFuses } = (await import("../../scripts/electron-fuses.mjs")) as {
    readonly assertFuses: (app: string, platform: string) => Promise<void>;
  };
  await assertFuses(executable, process.platform);
  expect(await readBuildKind(executable)).toBe("normal");
  await assertPackageWorksUntouched(executable);
});

for (const way of ["--remote-debugging-port=0", "--remote-debugging-pipe"]) {
  test(`the package does not start with ${way}`, async () => {
    const { server, userDataDir, env } = await preparePackageRun("refused");
    try {
      const { app, output } = startPackage(await packagedExecutable(), [way], env);
      expect(await once(app, "close")).toEqual([1, null]);
      const said = output.join("\n");
      expect(said).toContain(
        "Mahoraga cannot start while another program can control its window\n" +
          `It was started with ${way.replace("=0", "")}. Another program could then answer ` +
          "Mahoraga’s questions for you. Nothing was changed. Open Mahoraga again without it.",
      );
      expect(said).not.toContain("DevTools listening");
      expect(await readdir(userDataDir), "it wrote nothing").toEqual([]);
    } finally {
      await server.close();
    }
  });
}
