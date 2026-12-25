#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export function conflictedFiles(ours, theirs, cwd = process.cwd()) {
  try {
    execFileSync(
      "git",
      ["merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return [];
  } catch (error) {
    if (error.status !== 1) {
      throw error;
    }
    return String(error.stdout).split("\n").slice(1).filter(Boolean);
  }
}

export function conflictErrors(pulls, conflictsWith) {
  return pulls.flatMap((pull) => {
    const files = conflictsWith(pull);
    return files.length === 0
      ? []
      : [
          `Pull request #${pull.number} (${pull.headRefName}) changes the same lines in: ${files.join(", ")}. Whichever merges second has to merge main in and resolve it, so agree who goes first.`,
        ];
  });
}

function run(command, args) {
  return execFileSync(command, args, { encoding: "utf8" }).trim();
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const head = process.env.CONFLICT_HEAD || "HEAD";
  const own = Number(process.env.CONFLICT_PULL || 0);
  const pulls = JSON.parse(
    run("gh", ["pr", "list", "--state", "open", "--limit", "100", "--json", "number,headRefName"]),
  ).filter((pull) => pull.number !== own);
  const errors = conflictErrors(pulls, (pull) => {
    run("git", ["fetch", "--quiet", "origin", `pull/${pull.number}/head`]);
    return conflictedFiles(head, run("git", ["rev-parse", "FETCH_HEAD"]));
  });
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  console.log(`No conflicts with ${pulls.length} other open pull request(s).`);
}
