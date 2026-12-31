import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  driverNotices,
  driverPrograms,
  helperProgram,
  oldestMacOS,
  requireScreenHelper,
  withDriverFiles,
} from "./build-screen-helper.mjs";

function run(command, args) {
  const { status, stdout, stderr, error } = spawnSync(command, args, { encoding: "utf8" });
  if (status !== 0) throw new Error(`${command} failed: ${error?.message ?? stderr.trim()}`);
  return { stdout, stderr };
}

/**
 * What a program is, whoever signed it: the CDHash of a copy that is signed ad hoc in one fixed way.
 * It covers every byte except the signature. The packager replaces the driver's signature, with our
 * certificate or without one, so neither the file nor its own CDHash is the one from the archive. Our
 * certificate's key need not be there any more after packaging, so both sides are signed without it.
 */
export function codeHash(program) {
  const folder = mkdtempSync(path.join(tmpdir(), "code-hash-"));
  try {
    const copy = path.join(folder, "program");
    copyFileSync(program, copy);
    run("codesign", [
      ...["--force", "--sign", "-", "--identifier", "program", "--options", "runtime"],
      copy,
    ]);
    const found = /^CDHash=(\w+)$/m.exec(run("codesign", ["-d", "-vvv", copy]).stderr);
    if (!found) throw new Error(`codesign names no CDHash for ${program}`);
    return found[1];
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function signatureFaults(program, name) {
  const { stdout, stderr } = run("codesign", [
    ...["-d", "-vvv", "--entitlements", "-", "--xml"],
    program,
  ]);
  const entitlements = [...stdout.matchAll(/<key>([^<]+)<\/key>/g)].map(([, key]) => key);
  return [
    ...(/ flags=\w+\([^)]*\bruntime\b/.test(stderr) ? [] : [`${name} has no hardened runtime`]),
    ...entitlements.map((key) => `${name} has the entitlement ${key} and must have none`),
  ];
}

/** Compares the screen helper of a finished package with what we pinned in `archive`. */
export async function assertPackedScreenHelper(app, archive) {
  requireScreenHelper(app);
  const wrong = [];
  for (const packed of [helperProgram, ...driverPrograms.map(({ packed }) => packed)]) {
    wrong.push(...signatureFaults(path.join(app, packed), path.basename(packed)));
  }
  await withDriverFiles(archive, (pinned) => {
    for (const { packed, archived } of driverPrograms) {
      if (codeHash(path.join(app, packed)) !== codeHash(path.join(pinned, archived))) {
        wrong.push(`${path.basename(packed)} is not the program in ${path.basename(archive)}`);
      }
    }
    for (const { packed, archived } of driverNotices) {
      if (!readFileSync(path.join(app, packed)).equals(readFileSync(path.join(pinned, archived)))) {
        wrong.push(`${path.basename(packed)} is not the text in ${path.basename(archive)}`);
      }
    }
  });
  const oldest = await oldestMacOS(app);
  const builtFor = /^\s*minos (\S+)$/m.exec(
    run("xcrun", ["vtool", "-show-build", path.join(app, helperProgram)]).stdout,
  )?.[1];
  if (builtFor !== oldest) {
    wrong.push(
      `mahoraga-screen is built for macOS ${builtFor ?? "unknown"} and its Info.plist says ${oldest}`,
    );
  }
  const intact = spawnSync("codesign", ["--verify", "--deep", "--strict", app], {
    encoding: "utf8",
  });
  if (intact.status !== 0) wrong.push(`its signature is not valid: ${intact.stderr.trim()}`);
  if (wrong.length > 0) {
    throw new Error(`The screen helper in ${app} is not as it must be:\n${wrong.join("\n")}`);
  }
}
