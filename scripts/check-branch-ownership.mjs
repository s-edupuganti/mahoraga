import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ownedPaths = {
  shell: ["apps/desktop/electron/freefall/", "apps/desktop/src/features/setup/"],
  core: ["apps/desktop/electron/mahoraga/"],
  shared: ["apps/desktop/contracts/mahoraga.ts"],
};

export function branchOwner(branch) {
  const slash = branch.indexOf("/");
  const prefix = slash === -1 ? "" : branch.slice(0, slash);
  return Object.hasOwn(ownedPaths, prefix) ? prefix : undefined;
}

function owns(owned, file) {
  return owned.endsWith("/") ? file.startsWith(owned) : file === owned;
}

export function ownershipErrors(branch, changedFiles) {
  const owner = branchOwner(branch);
  const errors = [];
  for (const file of changedFiles) {
    for (const [pathOwner, paths] of Object.entries(ownedPaths)) {
      if (pathOwner !== owner && paths.some((owned) => owns(owned, file))) {
        errors.push(
          `${file}: only a ${pathOwner}/ branch may change this path, and this branch is ${branch}. Move the change to a ${pathOwner}/ branch.`,
        );
      }
    }
  }
  return errors;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const branch = process.env.OWNERSHIP_BRANCH || git(["branch", "--show-current"]).trim();
  const base = process.env.OWNERSHIP_BASE || "origin/main";
  const changedFiles = git(["diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`])
    .split("\0")
    .filter(Boolean);
  const errors = ownershipErrors(branch, changedFiles);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else {
    console.log(`Branch ownership passed for ${branch} (${changedFiles.length} changed files).`);
  }
}
