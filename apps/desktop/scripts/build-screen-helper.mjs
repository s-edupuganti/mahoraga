import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const nativeDir = path.join(desktopDir, "build", "native");

export const screenDriver = {
  version: "0.91.0",
  archive: "cua-driver-rs-0.91.0-darwin-arm64-binary.tar.gz",
  url: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.91.0/cua-driver-rs-0.91.0-darwin-arm64-binary.tar.gz",
  sha256: "db6a5a66009aa300acabacefaa20b3ff06d77fb4d6920a232732d4d6767a4fe8",
};
export const screenHelperApp = path.join(nativeDir, "Mahoraga Screen.app");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function isDriverArchive(file, checksum = screenDriver.sha256) {
  const held = await readFile(file).catch(() => undefined);
  return held !== undefined && sha256(held) === checksum;
}

export function requireScreenHelper(app = screenHelperApp) {
  for (const name of ["mahoraga-screen", "cua-driver"]) {
    const program = path.join(app, "Contents", "MacOS", name);
    if (!existsSync(program)) {
      throw new Error(
        `The screen helper is missing ${program}. Run "pnpm --filter @pi-gui/desktop run build:screen-helper" on macOS.`,
      );
    }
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
} = {}) {
  const archive = await findDriver();
  const macos = path.join(app, "Contents", "MacOS");
  const resources = path.join(app, "Contents", "Resources");
  await rm(app, { recursive: true, force: true });
  await mkdir(macos, { recursive: true });
  await mkdir(resources, { recursive: true });
  await copyFile(
    path.join(desktopDir, "resources", "screen-helper.Info.plist"),
    path.join(app, "Contents", "Info.plist"),
  );
  await copyFile(
    path.join(desktopDir, "resources", "icon.icns"),
    path.join(resources, "icon.icns"),
  );
  for (const notice of ["cua-driver-LICENSE", "cua-driver-THIRD_PARTY_NOTICES"]) {
    await copyFile(path.join(desktopDir, "resources", notice), path.join(resources, notice));
  }
  await execFileAsync(
    "xcrun",
    [
      "swiftc",
      path.join(desktopDir, "resources", "screen-helper.swift"),
      "-O",
      "-lbsm",
      ...(fromSource ? ["-D", "RUN_FROM_SOURCE"] : []),
      "-module-cache-path",
      path.join(nativeDir, "module-cache"),
      "-o",
      path.join(macos, "mahoraga-screen"),
    ],
    { cwd: desktopDir },
  );
  await execFileAsync("tar", ["-xzf", archive, "-C", macos, "cua-driver"]);
  await chmod(path.join(macos, "cua-driver"), 0o755);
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
