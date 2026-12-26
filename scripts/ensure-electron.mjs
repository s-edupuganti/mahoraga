#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const electronDir = dirname(require.resolve("electron/package.json"));
const { version } = require("electron/package.json");
const platformPath = {
  darwin: "Electron.app/Contents/MacOS/Electron",
  linux: "electron",
  win32: "electron.exe",
}[process.platform];
if (!platformPath) {
  throw new Error(`Electron has no build for ${process.platform}.`);
}
const distPath = join(electronDir, "dist");
const pathFile = join(electronDir, "path.txt");

function unpacked() {
  return (
    existsSync(pathFile) &&
    readFileSync(pathFile, "utf8") === platformPath &&
    existsSync(join(distPath, platformPath))
  );
}

if (unpacked()) {
  console.log(`Electron ${version} is already unpacked.`);
} else {
  const { downloadArtifact } = require(require.resolve("@electron/get", { paths: [electronDir] }));
  const zipPath = await downloadArtifact({
    version,
    artifactName: "electron",
    checksums: require("electron/checksums.json"),
    platform: process.platform,
    arch: process.arch,
  });
  rmSync(distPath, { recursive: true, force: true });
  mkdirSync(distPath, { recursive: true });
  if (process.platform === "darwin") {
    execFileSync("ditto", ["-x", "-k", zipPath, distPath], { stdio: "inherit" });
  } else {
    execFileSync("unzip", ["-q", zipPath, "-d", distPath], { stdio: "inherit" });
  }
  writeFileSync(pathFile, platformPath);
  if (!unpacked()) {
    throw new Error(`Electron ${version} did not unpack into ${distPath}.`);
  }
  console.log(`Unpacked Electron ${version} into ${distPath}.`);
}
