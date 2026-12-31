#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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

export function classifyConflicts(pulls, conflictsWith, { own = 0, ownIsDraft = false } = {}) {
  const hasOwn = Number.isInteger(own) && own > 0;
  const errors = [];
  const warnings = [];
  for (const pull of pulls) {
    if (hasOwn && pull.number === own) continue;
    const files = conflictsWith(pull);
    if (files.length === 0) continue;
    const list = files.join(", ");
    if (pull.isDraft) {
      warnings.push(
        `Warning: draft pull request #${pull.number} (${pull.headRefName}) also changes the same lines in: ${list}. It does not block this check.`,
      );
    } else if (hasOwn && !ownIsDraft && pull.number > own) {
      warnings.push(
        `Warning: newer pull request #${pull.number} (${pull.headRefName}) also changes the same lines in: ${list}. Merge this pull request first, then #${pull.number} can merge main in and resolve the conflict.`,
      );
    } else {
      errors.push(
        `Pull request #${pull.number} (${pull.headRefName}) changes the same lines in: ${list}. Wait for #${pull.number} to merge, then merge main into this branch and resolve the conflict.`,
      );
    }
  }
  return { errors, warnings };
}

export function conflictErrors(pulls, conflictsWith, options) {
  return classifyConflicts(pulls, conflictsWith, options).errors;
}

export function parseFetchHead(content) {
  const heads = new Map();
  for (const line of content.split("\n")) {
    const match = /^([0-9a-f]{40,64})\t[^\t]*\t'(?:refs\/)?pull\/(\d+)\/head'/i.exec(line);
    if (match) {
      heads.set(Number(match[2]), match[1]);
    }
  }
  return heads;
}

function run(command, args, cwd = process.cwd()) {
  return execFileSync(command, args, { cwd, encoding: "utf8" }).trim();
}

export function fetchPullHeads(pulls, cwd = process.cwd()) {
  if (pulls.length === 0) return new Map();
  const refs = pulls.map((pull) => `pull/${pull.number}/head`);
  try {
    run("git", ["fetch", "--quiet", "--no-tags", "origin", ...refs], cwd);
    const fetchHeadPath = resolve(cwd, run("git", ["rev-parse", "--git-path", "FETCH_HEAD"], cwd));
    const heads = parseFetchHead(readFileSync(fetchHeadPath, "utf8"));
    if (pulls.every((pull) => heads.has(pull.number))) {
      return heads;
    }
  } catch {
    // Fall back to individual fetches if one ref vanished or the batch failed.
  }
  const heads = new Map();
  for (const pull of pulls) {
    run("git", ["fetch", "--quiet", "--no-tags", "origin", `pull/${pull.number}/head`], cwd);
    heads.set(pull.number, run("git", ["rev-parse", "FETCH_HEAD"], cwd));
  }
  return heads;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const head = process.env.CONFLICT_HEAD || "HEAD";
  const own = Number(process.env.CONFLICT_PULL || 0);
  const allPulls = JSON.parse(
    run("gh", [
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      "number,headRefName,isDraft",
    ]),
  );
  const ownPull = own > 0 ? allPulls.find((pull) => pull.number === own) : undefined;
  const ownIsDraft = ownPull ? Boolean(ownPull.isDraft) : process.env.CONFLICT_DRAFT === "true";
  const pulls = allPulls.filter((pull) => pull.number !== own);
  const heads = fetchPullHeads(pulls);
  const { errors, warnings } = classifyConflicts(
    pulls,
    (pull) => {
      const theirs = heads.get(pull.number);
      return theirs ? conflictedFiles(head, theirs) : [];
    },
    { own, ownIsDraft },
  );
  if (warnings.length > 0) {
    console.warn(warnings.join("\n"));
  }
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  console.log(`No blocking conflicts with ${pulls.length} other open pull request(s).`);
}
