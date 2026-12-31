import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  classifyConflicts,
  conflictErrors,
  conflictedFiles,
  fetchPullHeads,
  parseFetchHead,
} from "./check-open-pr-conflicts.mjs";

function withRepoBranches(runTest) {
  const cwd = mkdtempSync(join(tmpdir(), "pr-conflicts-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("config", "commit.gpgsign", "false");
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
    return runTest(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("two branches that rewrite the same line conflict, and the file is named", () => {
  withRepoBranches((cwd) => {
    assert.deepEqual(conflictedFiles("first", "second", cwd), ["shared.txt"]);
  });
});

test("branches that change different files, or different parts of one file, do not conflict", () => {
  withRepoBranches((cwd) => {
    assert.deepEqual(conflictedFiles("first", "elsewhere", cwd), []);
    assert.deepEqual(conflictedFiles("first", "same-file-apart", cwd), []);
  });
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

test("draft pull requests warn without blocking a ready pull request", () => {
  const { errors, warnings } = classifyConflicts(
    [
      { number: 416, headRefName: "fix/close-archived-sessions", isDraft: true },
      { number: 448, headRefName: "shell/stopped-question-not-run", isDraft: true },
    ],
    (pull) => (pull.number === 416 ? ["packages/pi-sdk-driver/src/session-supervisor.ts"] : []),
    { own: 450, ownIsDraft: false },
  );
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /draft/i);
  assert.match(warnings[0], /#416 \(fix\/close-archived-sessions\)/);
  assert.match(warnings[0], /session-supervisor\.ts/);
});

test("between two ready pull requests, only the higher-numbered one fails so the earlier one can merge", () => {
  const readyA = { number: 416, headRefName: "fix/close-archived-sessions", isDraft: false };
  const readyB = { number: 450, headRefName: "fix/lost-step-after-close", isDraft: false };
  const overlap = () => ["packages/pi-sdk-driver/src/session-supervisor.ts"];

  const forEarlier = classifyConflicts([readyB], overlap, { own: 416, ownIsDraft: false });
  assert.deepEqual(forEarlier.errors, []);
  assert.equal(forEarlier.warnings.length, 1);
  assert.match(forEarlier.warnings[0], /#450 \(fix\/lost-step-after-close\)/);

  const forLater = classifyConflicts([readyA], overlap, { own: 450, ownIsDraft: false });
  assert.equal(forLater.errors.length, 1);
  assert.deepEqual(forLater.warnings, []);
  assert.match(forLater.errors[0], /#416 \(fix\/close-archived-sessions\)/);
});

test("a draft pull request still fails against a ready pull request even with a lower number", () => {
  const readyHigher = { number: 450, headRefName: "fix/lost-step-after-close", isDraft: false };
  const draftHigher = { number: 451, headRefName: "fix/other-draft", isDraft: true };
  const { errors, warnings } = classifyConflicts(
    [readyHigher, draftHigher],
    () => ["packages/pi-sdk-driver/src/session-supervisor.ts"],
    { own: 416, ownIsDraft: true },
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /#450 \(fix\/lost-step-after-close\)/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /#451 \(fix\/other-draft\)/);
});

test("parseFetchHead maps batched pull/<n>/head entries to commit SHAs", () => {
  const sample = [
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tnot-for-merge\t'refs/pull/416/head' of https://github.com/s-edupuganti/mahoraga",
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\t\t'refs/pull/450/head' of git@github.com:s-edupuganti/mahoraga.git",
    "cccccccccccccccccccccccccccccccccccccccc\tnot-for-merge\tbranch 'main' of https://github.com/s-edupuganti/mahoraga",
  ].join("\n");
  assert.deepEqual(
    parseFetchHead(sample),
    new Map([
      [416, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
      [450, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
    ]),
  );
});

test("fetchPullHeads fetches multiple pull/<n>/head refs from origin in one batch", () => {
  withRepoBranches((remote) => {
    const clone = mkdtempSync(join(tmpdir(), "pr-conflicts-clone-"));
    try {
      const gitRemote = (...args) => execFileSync("git", args, { cwd: remote, encoding: "utf8" });
      const firstSha = gitRemote("rev-parse", "first").trim();
      const secondSha = gitRemote("rev-parse", "second").trim();
      gitRemote("update-ref", "refs/pull/416/head", firstSha);
      gitRemote("update-ref", "refs/pull/450/head", secondSha);

      execFileSync("git", ["clone", "--quiet", remote, clone], { encoding: "utf8" });
      const heads = fetchPullHeads(
        [
          { number: 416, headRefName: "first" },
          { number: 450, headRefName: "second" },
        ],
        clone,
      );
      assert.deepEqual(
        heads,
        new Map([
          [416, firstSha],
          [450, secondSha],
        ]),
      );
      // Both refs stay in FETCH_HEAD only when the batched fetch succeeded without falling back.
      const fetchHead = readFileSync(join(clone, ".git", "FETCH_HEAD"), "utf8");
      assert.deepEqual(
        parseFetchHead(fetchHead),
        new Map([
          [416, firstSha],
          [450, secondSha],
        ]),
      );
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
  });
});
