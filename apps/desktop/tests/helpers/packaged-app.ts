import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { flipFuses, FuseV1Options, FuseVersion } from "@electron/fuses";

const desktopDir = resolve(__dirname, "..", "..");
const packagedReleaseDir = resolve(
  desktopDir,
  process.env.PI_APP_TEST_RELEASE_DIR?.trim() || "release",
);
const execFileAsync = promisify(execFile);
let playwrightCopy: Promise<string> | undefined;

export async function resolvePackagedAppBundle(releaseDir = packagedReleaseDir): Promise<string> {
  let appBundles: string[];
  try {
    appBundles = await findAppBundles(releaseDir);
  } catch (error) {
    if (isMissingPathError(error)) {
      throw new Error(
        `Packaged release directory not found: ${releaseDir}. Run pnpm --filter @pi-gui/desktop run package:dir first.`,
      );
    }
    throw error;
  }

  const appBundle =
    appBundles.find((candidate) => basename(candidate) === "Mahoraga.app") ?? appBundles[0];
  if (!appBundle) {
    throw new Error(
      `No .app bundle found under ${releaseDir}. Run pnpm --filter @pi-gui/desktop run package:dir first.`,
    );
  }

  return appBundle;
}

/**
 * The executable of a copy of the test build that Playwright can drive, one copy for each test
 * process. The package itself stays as it is.
 */
export function resolvePackagedAppExecutable(): Promise<string> {
  playwrightCopy ??= copyTestBuild().then(resolveAppBundleExecutable);
  return playwrightCopy;
}

/** A copy of the test build that Playwright can drive, as an app with another name if one is given. */
export async function copyTestBuild(appName?: string): Promise<string> {
  const { readBuildKind } = await import("../../scripts/build-kind.mjs");
  const appBundle = await resolvePackagedAppBundle();
  if ((await readBuildKind(await resolveAppBundleExecutable(appBundle))) !== "test") {
    throw new Error(
      `${appBundle} is the normal build, which no test can work. Make a test build: MAHORAGA_TEST_BUILD=1 pnpm --filter @pi-gui/desktop run package:dir`,
    );
  }
  const folder = await realpath(await mkdtemp(join(tmpdir(), "pi-gui-packaged-app-")));
  process.once("exit", () => rmSync(folder, { recursive: true, force: true }));
  const copy = join(folder, appName ?? basename(appBundle));
  await copyAppBundle(appBundle, copy);
  await letPlaywrightIn(copy);
  return copy;
}

/** Playwright drives an Electron app through `--inspect`, which every package of ours refuses. */
async function letPlaywrightIn(appBundle: string): Promise<void> {
  await flipFuses(appBundle, {
    version: FuseVersion.V1,
    [FuseV1Options.EnableNodeCliInspectArguments]: true,
    resetAdHocDarwinSignature: true,
  });
}

export async function resolveAppBundleExecutable(appBundle: string): Promise<string> {
  const macOsDir = join(appBundle, "Contents", "MacOS");
  const entries = await readdir(macOsDir, { withFileTypes: true });
  const expectedExecutableName = basename(appBundle, ".app");
  const executableEntry =
    entries.find((entry) => entry.isFile() && entry.name === expectedExecutableName) ??
    entries.find((entry) => entry.isFile());

  if (!executableEntry) {
    throw new Error(`No packaged executable found under ${macOsDir}.`);
  }

  return join(macOsDir, executableEntry.name);
}

export async function resolvePackagedReleaseZip(releaseDir = packagedReleaseDir): Promise<string> {
  const entries = await readdir(releaseDir, { withFileTypes: true });
  const zipEntry =
    entries.find((entry) => entry.isFile() && entry.name.endsWith("-arm64.zip")) ??
    entries.find((entry) => entry.isFile() && entry.name.endsWith("-mac.zip")) ??
    entries.find((entry) => entry.isFile() && entry.name.endsWith(".zip"));

  if (!zipEntry) {
    throw new Error(
      `No packaged macOS release zip found under ${releaseDir}. Run pnpm --filter @pi-gui/desktop run package first.`,
    );
  }

  return join(releaseDir, zipEntry.name);
}

/** The app in the release zip, unpacked and otherwise as it is. */
export async function extractPackagedReleaseZipAppBundle(): Promise<string> {
  const extractionDir = await mkdtemp(join(tmpdir(), "pi-gui-release-zip-"));
  await execFileAsync("ditto", ["-x", "-k", await resolvePackagedReleaseZip(), extractionDir]);
  return realpath(await resolvePackagedAppBundle(extractionDir));
}

export async function copyAppBundle(
  sourceAppBundle: string,
  targetAppBundle: string,
): Promise<void> {
  await execFileAsync("ditto", ["--clone", sourceAppBundle, targetAppBundle]);
}

async function findAppBundles(rootDir: string): Promise<string[]> {
  const entries = await readdir(rootDir, { withFileTypes: true });
  const bundles: string[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const fullPath = join(rootDir, entry.name);
    if (entry.name.endsWith(".app")) {
      bundles.push(fullPath);
      continue;
    }

    bundles.push(...(await findAppBundles(fullPath)));
  }

  return bundles;
}

function isMissingPathError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
