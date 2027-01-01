import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const nativeDir = path.join(desktopDir, "build", "native");

// The checksum is the one in SHA256SUMS of the release, which the driver's release workflow signs.
export const screenDriver = {
  version: "0.91.0",
  archive: "cua-driver-rs-0.91.0-darwin-arm64-cli.tar.gz",
  url: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.91.0/cua-driver-rs-0.91.0-darwin-arm64-cli.tar.gz",
  sha256: "d4883304525f52c88004ff75c900b687dd32fea55a570285c52da6aba5d9c53e",
};
/**
 * What the helper app takes from the driver's archive. The driver looks for `cua-launch-helper` in
 * `Contents/Helpers` of the app it is in, and opens apps through it so that they do not inherit the
 * driver's environment.
 */
export const driverPrograms = [
  { packed: "Contents/MacOS/cua-driver", archived: "CuaDriver.app/Contents/MacOS/cua-driver" },
  {
    packed: "Contents/Helpers/cua-launch-helper",
    archived: "CuaDriver.app/Contents/Helpers/cua-launch-helper",
  },
];
export const driverNotices = [
  { packed: "Contents/Resources/cua-driver-LICENSE", archived: "LICENSE" },
  {
    packed: "Contents/Resources/cua-driver-THIRD_PARTY_NOTICES",
    archived: "THIRD_PARTY_NOTICES.md",
  },
];
export const helperProgram = "Contents/MacOS/mahoraga-screen";
export const screenHelperApp = path.join(nativeDir, "Mahoraga Screen.app");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function isDriverArchive(file, checksum = screenDriver.sha256) {
  const held = await readFile(file).catch(() => undefined);
  return held !== undefined && sha256(held) === checksum;
}

export function requireScreenHelper(app = screenHelperApp) {
  const fromDriver = [...driverPrograms, ...driverNotices].map(({ packed }) => packed);
  for (const packed of [helperProgram, ...fromDriver]) {
    const file = path.join(app, packed);
    if (!existsSync(file)) {
      throw new Error(
        `The screen helper is missing ${file}. Run "pnpm --filter @pi-gui/desktop run build:screen-helper" on macOS.`,
      );
    }
  }
}

/** The oldest macOS a helper app is for. Its Info.plist is the only place with the number. */
export async function oldestMacOS(app) {
  const { stdout } = await execFileAsync("plutil", [
    ...["-extract", "LSMinimumSystemVersion", "raw", "-o", "-"],
    path.join(app, "Contents", "Info.plist"),
  ]);
  return stdout.trim();
}

/** Unpacks the driver's archive into a folder of its own for as long as `use` needs it. */
export async function withDriverFiles(archive, use) {
  const folder = await mkdtemp(path.join(tmpdir(), "screen-driver-"));
  try {
    await execFileAsync("tar", ["-xzf", archive, "-C", folder, "--strip-components", "1"]);
    return await use(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export async function driverArchive({
  cached = path.join(nativeDir, "cache", screenDriver.archive),
  driver = screenDriver,
  download = fetch,
} = {}) {
  if (await isDriverArchive(cached, driver.sha256)) return cached;
  const missing = `The screen driver ${driver.archive} is not in ${path.dirname(cached)}`;
  const once = "The build needs it once: connect and build again, or put the file there yourself.";
  const response = await Promise.resolve(download(driver.url)).catch((error) => {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${missing}, and it could not be downloaded from ${driver.url}: ${reason}. ${once}`,
    );
  });
  if (!response.ok) {
    throw new Error(`${missing}, and ${driver.url} answered ${response.status}. ${once}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== driver.sha256) {
    throw new Error(
      `${driver.archive} from ${driver.url} does not match its pinned checksum, so it is not used.`,
    );
  }
  await mkdir(path.dirname(cached), { recursive: true });
  await writeFile(cached, bytes);
  return cached;
}

export async function buildScreenHelper({
  app = screenHelperApp,
  findDriver = driverArchive,
  fromSource = false,
  standInInput = false,
} = {}) {
  const archive = await findDriver();
  await rm(app, { recursive: true, force: true });
  for (const folder of ["MacOS", "Helpers", "Resources"]) {
    await mkdir(path.join(app, "Contents", folder), { recursive: true });
  }
  await copyFile(
    path.join(desktopDir, "resources", "screen-helper.Info.plist"),
    path.join(app, "Contents", "Info.plist"),
  );
  await copyFile(
    path.join(desktopDir, "resources", "icon.icns"),
    path.join(app, "Contents", "Resources", "icon.icns"),
  );
  await execFileAsync(
    "xcrun",
    [
      "swiftc",
      "-target",
      `arm64-apple-macosx${await oldestMacOS(app)}`,
      path.join(desktopDir, "resources", "screen-helper.swift"),
      "-O",
      "-lbsm",
      ...(fromSource ? ["-D", "RUN_FROM_SOURCE"] : []),
      // Only for the tests: it writes down what it would send to the mouse and the keyboard.
      ...(standInInput ? ["-D", "STAND_IN_INPUT"] : []),
      "-module-cache-path",
      path.join(nativeDir, "module-cache"),
      "-o",
      path.join(app, helperProgram),
    ],
    { cwd: desktopDir },
  );
  await withDriverFiles(archive, async (folder) => {
    for (const { packed, archived } of [...driverPrograms, ...driverNotices]) {
      await copyFile(path.join(folder, archived), path.join(app, packed));
    }
  });
  requireScreenHelper(app);
  console.log(`Built the screen helper at ${app}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform === "darwin") {
    // It takes commands from this checkout's Electron only, so it must never be the packed one.
    const fromSource = process.argv.includes("--from-source");
    const app = fromSource
      ? path.join(nativeDir, "from-source", "Mahoraga Screen.app")
      : screenHelperApp;
    buildScreenHelper({ app, fromSource }).catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
  } else {
    console.log("Skipping the screen helper outside macOS.");
  }
}
