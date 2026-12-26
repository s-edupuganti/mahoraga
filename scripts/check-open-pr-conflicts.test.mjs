import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { conflictErrors, conflictedFiles } from "./check-open-pr-conflicts.mjs";

function repoWithBranches() {
  const cwd = mkdtempSync(join(tmpdir(), "pr-conflicts-"));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(cwd, "shared.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(cwd, "other.txt"), "alpha\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  const branch = (name, file, content) => {
    git("switch", "--quiet", "-c", name, "main");
    writeFileSync(join(cwd, file), content);
    git("commit", "--quiet", "-am", name);
  };
  branch("first", "shared.txt", "one\nTWO from first\nthree\n");
  branch("second", "shared.txt", "one\nTWO from second\nthree\n");
  branch("elsewhere", "other.txt", "beta\n");
  branch("same-file-apart", "shared.txt", "one\ntwo\nthree\nfour\n");
  return cwd;
}

test("two branches that rewrite the same line conflict, and the file is named", () => {
  const cwd = repoWithBranches();
  assert.deepEqual(conflictedFiles("first", "second", cwd), ["shared.txt"]);
});

test("branches that change different files, or different parts of one file, do not conflict", () => {
  const cwd = repoWithBranches();
  assert.deepEqual(conflictedFiles("first", "elsewhere", cwd), []);
  assert.deepEqual(conflictedFiles("first", "same-file-apart", cwd), []);
});

test("each conflicting pull request gets one line naming it and its files", () => {
  const errors = conflictErrors(
    [
      { number: 12, headRefName: "core/undo-mark" },
      { number: 16, headRefName: "shell/setup-screen" },
    ],
    (pull) => (pull.number === 12 ? ["apps/desktop/src/app/App.tsx"] : []),
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /#12 \(core\/undo-mark\)/);
  assert.match(errors[0], /apps\/desktop\/src\/app\/App\.tsx/);
});
