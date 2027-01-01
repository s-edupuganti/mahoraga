import { expect, test } from "@playwright/test";
import {
  extractPackagedReleaseZipAppBundle,
  resolveAppBundleExecutable,
} from "../helpers/electron-app";
import { assertPackageWorksUntouched, endPackages } from "../helpers/finished-package";

test.afterEach(endPackages);

test("the app from the release zip is the normal build, and Pi works in it", async () => {
  test.setTimeout(120_000);
  const { readBuildKind } = await import("../../scripts/build-kind.mjs");
  const executable = await resolveAppBundleExecutable(await extractPackagedReleaseZipAppBundle());
  expect(await readBuildKind(executable)).toBe("normal");
  await assertPackageWorksUntouched(executable);
});
