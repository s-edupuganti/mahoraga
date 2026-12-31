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

async function driverArchive() {
  const cached = path.join(nativeDir, "cache", screenDriver.archive);
  if (await isDriverArchive(cached)) return cached;
  const response = await fetch(screenDriver.url);
  if (!response.ok) throw new Error(`Could not download ${screenDriver.url}: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== screenDriver.sha256) {
    throw new Error(`${screenDriver.archive} does not match its pinned checksum.`);
  }
  await mkdir(path.dirname(cached), { recursive: true });
  await writeFile(cached, bytes);
  return cached;
}

async function build() {
  const macos = path.join(screenHelperApp, "Contents", "MacOS");
  const resources = path.join(screenHelperApp, "Contents", "Resources");
  await rm(screenHelperApp, { recursive: true, force: true });
  await mkdir(macos, { recursive: true });
  await mkdir(resources, { recursive: true });
  await copyFile(
    path.join(desktopDir, "resources", "screen-helper.Info.plist"),
    path.join(screenHelperApp, "Contents", "Info.plist"),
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
      "-module-cache-path",
      path.join(nativeDir, "module-cache"),
      "-o",
      path.join(macos, "mahoraga-screen"),
    ],
    { cwd: desktopDir },
  );
  await execFileAsync("tar", ["-xzf", await driverArchive(), "-C", macos, "cua-driver"]);
  await chmod(path.join(macos, "cua-driver"), 0o755);
  requireScreenHelper();
  console.log(`Built the screen helper at ${screenHelperApp}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform === "darwin") {
    build().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  } else {
    console.log("Skipping the screen helper outside macOS.");
  }
}
