import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import {
  classifyConflicts,
  conflictErrors,
  conflictedFiles,
  fetchPullHeads,
  listOpenPullRequests,
  parseFetchHead,
  resolveOwnPull,
  verifyFetchedHeads,
} from "./check-open-pr-conflicts.mjs";

const SHA_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SHA_C = "cccccccccccccccccccccccccccccccccccccccc";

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

function makePull({
  number,
  headRefName = `pr-${number}`,
  headRefOid = SHA_A,
  isDraft = false,
  readyAt = isDraft ? null : "2026-12-31T01:00:00Z",
  conflictCheckPassed = false,
}) {
  return { number, headRefName, headRefOid, isDraft, readyAt, conflictCheckPassed };
}

function makeGraphqlNode({
  number,
  headRefName = `pr-${number}`,
  headRefOid = SHA_A,
  isDraft = false,
  createdAt = "2026-12-31T01:00:00Z",
  timeline = [],
  commitOid = headRefOid,
  checks = [],
}) {
  return {
    number,
    headRefName,
    headRefOid,
    isDraft,
    createdAt,
    timelineItems: { nodes: timeline },
    commits: {
      nodes: commitOid
        ? [
            {
              commit: {
                oid: commitOid,
                statusCheckRollup: checks ? { contexts: { nodes: checks } } : null,
              },
            },
          ]
        : [],
    },
  };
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
      makePull({ number: 416, headRefName: "fix/close-archived-sessions", isDraft: true }),
      makePull({ number: 448, headRefName: "shell/stopped-question-not-run", isDraft: true }),
    ],
    (pull) => (pull.number === 416 ? ["packages/pi-sdk-driver/src/session-supervisor.ts"] : []),
    { own: 450, ownIsDraft: false, ownReadyAt: "2026-12-31T06:00:00Z" },
  );
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /draft/i);
  assert.match(warnings[0], /#416 \(fix\/close-archived-sessions\)/);
  assert.match(warnings[0], /session-supervisor\.ts/);
});

test("two conflicting drafts both fail so neither carries a stale green check into ready", () => {
  const draftA = makePull({ number: 10, headRefName: "draft-a", isDraft: true });
  const draftB = makePull({ number: 20, headRefName: "draft-b", isDraft: true });
  const overlap = () => ["shared.txt"];

  const resA = classifyConflicts([draftB], overlap, {
    own: 10,
    ownIsDraft: true,
    ownReadyAt: null,
  });
  const resB = classifyConflicts([draftA], overlap, {
    own: 20,
    ownIsDraft: true,
    ownReadyAt: null,
  });
  assert.equal(resA.errors.length, 1);
  assert.equal(resB.errors.length, 1);
});

test("draft-to-ready transitions in either order leave at most one conflicting ready PR green", () => {
  const overlap = () => ["shared.txt"];

  // Simulate GitHub Actions: only the PR whose state changed re-runs Check; the other keeps its
  // previous decision until re-run.
  const runCheck = (state, target) => {
    const own = state.get(target);
    const others = [...state.values()].filter((pr) => pr.open && pr.number !== target);
    const { errors } = classifyConflicts(others, overlap, {
      own: own.number,
      ownIsDraft: own.isDraft,
      ownReadyAt: own.readyAt,
    });
    own.conflictCheckPassed = errors.length === 0;
  };
  const assertAtMostOneReadyGreen = (state, label) => {
    const readyGreen = [...state.values()].filter(
      (pr) => pr.open && !pr.isDraft && pr.conflictCheckPassed,
    );
    assert.ok(
      readyGreen.length <= 1,
      `${label}: expected at most 1 green ready PR, got ${readyGreen.map((p) => `#${p.number}`).join(", ")}`,
    );
  };

  // Order 1: older #10 becomes ready first, then newer #20 becomes ready.
  {
    const state = new Map([
      [10, { ...makePull({ number: 10, isDraft: true }), open: true }],
      [20, { ...makePull({ number: 20, isDraft: true }), open: true }],
    ]);
    runCheck(state, 10);
    runCheck(state, 20);
    assert.equal(state.get(10).conflictCheckPassed, false);
    assert.equal(state.get(20).conflictCheckPassed, false);

    // #10 marked ready at t1 (rechecks #10 only)
    state.get(10).isDraft = false;
    state.get(10).readyAt = "2026-12-31T02:00:00Z";
    runCheck(state, 10);
    assert.equal(state.get(10).conflictCheckPassed, true);
    assertAtMostOneReadyGreen(state, "order1-t1");

    // #20 marked ready at t2 without a push (rechecks #20 only)
    state.get(20).isDraft = false;
    state.get(20).readyAt = "2026-12-31T02:05:00Z";
    runCheck(state, 20);
    assert.equal(state.get(20).conflictCheckPassed, false);
    assertAtMostOneReadyGreen(state, "order1-t2");
  }

  // Order 2: newer #20 becomes ready first, then older #10 becomes ready last!
  {
    const state = new Map([
      [10, { ...makePull({ number: 10, isDraft: true }), open: true }],
      [20, { ...makePull({ number: 20, isDraft: true }), open: true }],
    ]);
    runCheck(state, 10);
    runCheck(state, 20);

    // #20 marked ready at t1 (rechecks #20 only)
    state.get(20).isDraft = false;
    state.get(20).readyAt = "2026-12-31T02:00:00Z";
    runCheck(state, 20);
    assert.equal(state.get(20).conflictCheckPassed, true);
    assertAtMostOneReadyGreen(state, "order2-t1");

    // #10 marked ready LAST at t2 (rechecks #10 only; #20 keeps its green check)
    state.get(10).isDraft = false;
    state.get(10).readyAt = "2026-12-31T02:05:00Z";
    runCheck(state, 10);
    assert.equal(state.get(10).conflictCheckPassed, false);
    assert.equal(state.get(20).conflictCheckPassed, true);
    assertAtMostOneReadyGreen(state, "order2-t2");

    // Return to draft: #20 converts back to draft at t3 (rechecks #20 only)
    state.get(20).isDraft = true;
    state.get(20).readyAt = null;
    runCheck(state, 20);
    assert.equal(state.get(20).conflictCheckPassed, false);
    assertAtMostOneReadyGreen(state, "order2-return-to-draft");

    // Re-running #10 unblocks #10 now that #20 is a draft
    runCheck(state, 10);
    assert.equal(state.get(10).conflictCheckPassed, true);
    assertAtMostOneReadyGreen(state, "order2-10-unblocked");

    // #20 returns to ready at t4 > t2 (rechecks #20 only): must NOT turn green
    state.get(20).isDraft = false;
    state.get(20).readyAt = "2026-12-31T02:10:00Z";
    runCheck(state, 20);
    assert.equal(state.get(20).conflictCheckPassed, false);
    assert.equal(state.get(10).conflictCheckPassed, true);
    assertAtMostOneReadyGreen(state, "order2-20-re-ready");

    // Closing conflict: #10 closes at t5, re-running #20 unblocks #20
    state.get(10).open = false;
    runCheck(state, 20);
    assert.equal(state.get(20).conflictCheckPassed, true);
    assertAtMostOneReadyGreen(state, "order2-10-closed");

    // Reopening #10 at t6 > t4 (rechecks #10 only): must NOT turn green alongside #20
    state.get(10).open = true;
    state.get(10).readyAt = "2026-12-31T02:15:00Z";
    runCheck(state, 10);
    assert.equal(state.get(10).conflictCheckPassed, false);
    assert.equal(state.get(20).conflictCheckPassed, true);
    assertAtMostOneReadyGreen(state, "order2-10-reopened");
  }
});

test("an older ready PR that introduces a conflict with an already-green newer PR fails closed", () => {
  const newerGreen = makePull({
    number: 20,
    headRefName: "newer-green",
    isDraft: false,
    readyAt: "2026-12-31T02:00:00Z",
    conflictCheckPassed: true,
  });
  const { errors } = classifyConflicts([newerGreen], () => ["shared.txt"], {
    own: 10,
    ownIsDraft: false,
    ownReadyAt: "2026-12-31T01:00:00Z",
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /#20 \(newer-green\)/);
});

test("between two ready PRs running concurrently without a green check, earlier readyAt (then number) wins", () => {
  const overlap = () => ["shared.txt"];
  const prA = makePull({ number: 416, isDraft: false, readyAt: "2026-12-31T03:00:00Z" });
  const prB = makePull({ number: 450, isDraft: false, readyAt: "2026-12-31T03:00:00Z" });

  assert.deepEqual(
    classifyConflicts([prB], overlap, { own: 416, ownIsDraft: false, ownReadyAt: prA.readyAt })
      .errors,
    [],
  );
  assert.equal(
    classifyConflicts([prA], overlap, { own: 450, ownIsDraft: false, ownReadyAt: prB.readyAt })
      .errors.length,
    1,
  );
});

test("classifyConflicts requires authoritative draft and readyAt state when own PR is specified", () => {
  const other = makePull({ number: 20, isDraft: false });
  assert.throws(() => classifyConflicts([other], () => ["shared.txt"], { own: 10 }), /draft/i);
  assert.throws(
    () => classifyConflicts([other], () => ["shared.txt"], { own: 10, ownIsDraft: false }),
    /readyAt/i,
  );
});

test("listOpenPullRequests paginates across >100 open PRs and computes readyAt and check status", () => {
  const page1Nodes = Array.from({ length: 100 }, (_, i) =>
    makeGraphqlNode({ number: i + 1, headRefOid: SHA_A }),
  );
  const page2Nodes = [
    makeGraphqlNode({
      number: 101,
      headRefName: "became-ready",
      headRefOid: SHA_B,
      isDraft: false,
      createdAt: "2026-12-31T01:00:00Z",
      timeline: [{ __typename: "ReadyForReviewEvent", createdAt: "2026-12-31T04:00:00Z" }],
      checks: [
        {
          __typename: "CheckRun",
          name: "check",
          status: "COMPLETED",
          conclusion: "FAILURE",
          startedAt: "2026-12-31T03:00:00Z",
          completedAt: "2026-12-31T03:05:00Z",
        },
        {
          __typename: "CheckRun",
          name: "check",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          startedAt: "2026-12-31T04:01:00Z",
          completedAt: "2026-12-31T04:08:00Z",
        },
      ],
    }),
    makeGraphqlNode({
      number: 102,
      headRefName: "in-progress-rerun",
      headRefOid: SHA_C,
      isDraft: false,
      createdAt: "2026-12-31T01:00:00Z",
      checks: [
        {
          __typename: "CheckRun",
          name: "check",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          startedAt: "2026-12-31T03:00:00Z",
          completedAt: "2026-12-31T03:05:00Z",
        },
        {
          __typename: "CheckRun",
          name: "check",
          status: "IN_PROGRESS",
          conclusion: null,
          startedAt: "2026-12-31T04:01:00Z",
          completedAt: null,
        },
      ],
    }),
  ];

  const cursors = [];
  const pulls = listOpenPullRequests((cursor) => {
    cursors.push(cursor);
    if (cursor === null) {
      return {
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
              nodes: page1Nodes,
            },
          },
        },
      };
    }
    return {
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: "cursor-2" },
            nodes: page2Nodes,
          },
        },
      },
    };
  });

  assert.deepEqual(cursors, [null, "cursor-1"]);
  assert.equal(pulls.length, 102);
  const pr101 = pulls.find((p) => p.number === 101);
  assert.equal(pr101.readyAt, "2026-12-31T04:00:00Z");
  assert.equal(pr101.conflictCheckPassed, true);
  const pr102 = pulls.find((p) => p.number === 102);
  assert.equal(pr102.conflictCheckPassed, false);
});

test("listOpenPullRequests fails closed on incomplete pagination, GraphQL errors, or stale commit OID", () => {
  assert.throws(
    () => listOpenPullRequests(() => ({ errors: [{ message: "rate limit" }] })),
    /rate limit/i,
  );
  assert.throws(
    () =>
      listOpenPullRequests(() => ({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: true, endCursor: null },
              nodes: [makeGraphqlNode({ number: 1 })],
            },
          },
        },
      })),
    /cursor/i,
  );
  assert.throws(
    () =>
      listOpenPullRequests(() => ({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [makeGraphqlNode({ number: 1, headRefOid: SHA_A, commitOid: SHA_B })],
            },
          },
        },
      })),
    /stale/i,
  );
  assert.throws(
    () =>
      listOpenPullRequests(() => ({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [makeGraphqlNode({ number: 1, timeline: [null] })],
            },
          },
        },
      })),
    /timeline/i,
  );
  assert.throws(
    () =>
      listOpenPullRequests(() => {
        const node = makeGraphqlNode({ number: 1 });
        delete node.commits.nodes[0].commit.statusCheckRollup;
        return {
          data: {
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [node],
              },
            },
          },
        };
      }),
    /statusCheckRollup/i,
  );
});

test("resolveOwnPull fails closed when the current PR is missing or disagrees with checked head/draft state", () => {
  const pulls = [makePull({ number: 10, headRefOid: SHA_A, isDraft: true })];

  assert.throws(() => resolveOwnPull(pulls, { own: 99, head: SHA_A }), /#99.*not found/i);
  assert.throws(() => resolveOwnPull(pulls, { own: 10, head: SHA_B }), /stale/i);
  assert.throws(
    () => resolveOwnPull(pulls, { own: 10, head: SHA_A, eventDraft: false }),
    /stale.*draft/i,
  );

  const resolved = resolveOwnPull(pulls, { own: 10, head: SHA_A, eventDraft: true });
  assert.equal(resolved.ownPull.number, 10);
  assert.equal(resolved.ownPull.isDraft, true);
  assert.deepEqual(resolved.others, []);
});

test("verifyFetchedHeads stops with a clear stale-snapshot error on missing ref or SHA mismatch", () => {
  const pulls = [
    makePull({ number: 416, headRefName: "first", headRefOid: SHA_A }),
    makePull({ number: 450, headRefName: "second", headRefOid: SHA_B }),
  ];

  assert.doesNotThrow(() =>
    verifyFetchedHeads(
      pulls,
      new Map([
        [416, SHA_A],
        [450, SHA_B],
      ]),
    ),
  );
  assert.throws(
    () =>
      verifyFetchedHeads(
        pulls,
        new Map([
          [416, SHA_A],
          [450, SHA_C],
        ]),
      ),
    /stale snapshot.*#450.*bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.*cccccccccccccccccccccccccccccccccccccccc/i,
  );
  assert.throws(() => verifyFetchedHeads(pulls, new Map([[416, SHA_A]])), /stale snapshot.*#450/i);
});

test("parseFetchHead maps batched pull/<n>/head entries to commit SHAs", () => {
  const sample = [
    `${SHA_A}\tnot-for-merge\t'refs/pull/416/head' of https://github.com/s-edupuganti/mahoraga`,
    `${SHA_B}\t\t'refs/pull/450/head' of git@github.com:s-edupuganti/mahoraga.git`,
    `${SHA_C}\tnot-for-merge\tbranch 'main' of https://github.com/s-edupuganti/mahoraga`,
  ].join("\n");
  assert.deepEqual(
    parseFetchHead(sample),
    new Map([
      [416, SHA_A],
      [450, SHA_B],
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
          { number: 416, headRefName: "first", headRefOid: firstSha },
          { number: 450, headRefName: "second", headRefOid: secondSha },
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

      // Moving a ref after the snapshot triggers a clear stale-snapshot failure.
      const movedSha = gitRemote("rev-parse", "elsewhere").trim();
      gitRemote("update-ref", "refs/pull/450/head", movedSha);
      const staleHeads = fetchPullHeads(
        [
          { number: 416, headRefName: "first", headRefOid: firstSha },
          { number: 450, headRefName: "second", headRefOid: secondSha },
        ],
        clone,
      );
      assert.throws(
        () =>
          verifyFetchedHeads(
            [
              { number: 416, headRefName: "first", headRefOid: firstSha },
              { number: 450, headRefName: "second", headRefOid: secondSha },
            ],
            staleHeads,
          ),
        new RegExp(`stale snapshot.*#450.*${secondSha}.*${movedSha}`, "i"),
      );
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
  });
});

test("check workflow retriggers on draft transitions and passes authoritative conflict env", () => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/check.yml", import.meta.url), "utf8"),
  );
  const types = workflow.on?.pull_request?.types;
  assert.ok(Array.isArray(types), "pull_request.types must be listed explicitly");
  for (const required of [
    "opened",
    "synchronize",
    "reopened",
    "ready_for_review",
    "converted_to_draft",
  ]) {
    assert.ok(types.includes(required), `missing pull_request type ${required}`);
  }
  assert.equal(workflow.permissions?.contents, "read");
  assert.equal(workflow.permissions?.["pull-requests"], "read");
  assert.equal(workflow.permissions?.checks, "read");
  const step = workflow.jobs.check.steps.find(
    (s) => s.run === "node scripts/check-open-pr-conflicts.mjs",
  );
  assert.ok(step, "conflict check step must exist");
  assert.equal(step.env?.CONFLICT_HEAD, "${{ github.event.pull_request.head.sha }}");
  assert.equal(step.env?.CONFLICT_PULL, "${{ github.event.pull_request.number }}");
  assert.equal(step.env?.CONFLICT_DRAFT, "${{ github.event.pull_request.draft }}");
  assert.equal(step.env?.CONFLICT_REPO, "${{ github.repository }}");
  assert.ok(step["continue-on-error"] === undefined || step["continue-on-error"] === false);
});
