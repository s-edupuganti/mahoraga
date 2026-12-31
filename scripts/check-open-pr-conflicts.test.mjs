import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  TREE_ONLY_CONFLICT_LABEL,
  classifyConflicts,
  conflictErrors,
  conflictedFiles,
  fetchPullHeads,
  listOpenPullRequests,
  parseFetchHead,
  resolveOwnPull,
  runCli,
  runConflictCheck,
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
  baseRefName = "main",
  baseRefOid = SHA_C,
  mergeable = "MERGEABLE",
  baseConflictState,
  baseConflictFiles,
  isDraft = false,
  readyAt = isDraft ? null : "2026-12-31T01:00:00Z",
  conflictCheckState = "failed",
}) {
  return {
    number,
    headRefName,
    headRefOid,
    baseRefName,
    baseRefOid,
    mergeable,
    ...(baseConflictState !== undefined ? { baseConflictState } : {}),
    ...(baseConflictFiles !== undefined ? { baseConflictFiles } : {}),
    isDraft,
    readyAt,
    conflictCheckState,
  };
}

let nextCheckRunSeq = 1;

function makeCheckRun({
  databaseId,
  name = "check",
  status = "COMPLETED",
  conclusion = "SUCCESS",
  startedAt = "2026-12-31T04:01:00Z",
  completedAt = status === "COMPLETED" ? "2026-12-31T04:08:00Z" : null,
  appSlug = "github-actions",
  workflowPath = ".github/workflows/check.yml",
  workflowName = "Check",
  workflowEvent = "pull_request",
  workflowRunId,
  runNumber,
  runAttempt = 1,
  pullNumber = 20,
  branchName = `pr-${pullNumber}`,
  suiteBranch,
  matchingPullRequests,
  checkSuite,
} = {}) {
  const seq = nextCheckRunSeq++;
  const resolvedCheckId = databaseId !== undefined ? databaseId : 100_000 + seq;
  const resolvedRunId = workflowRunId !== undefined ? workflowRunId : 50_000 + seq;
  const resolvedRunNumber = runNumber !== undefined ? runNumber : seq;
  const defaultMatching =
    matchingPullRequests !== undefined
      ? matchingPullRequests
      : {
          totalCount: 1,
          nodes: [{ number: pullNumber, headRefName: branchName }],
        };
  const defaultBranch = suiteBranch !== undefined ? suiteBranch : { name: branchName };
  const defaultSuite =
    appSlug === "github-actions"
      ? {
          app: { slug: appSlug },
          branch: defaultBranch,
          matchingPullRequests: defaultMatching,
          workflowRun: {
            databaseId: resolvedRunId,
            runNumber: resolvedRunNumber,
            runAttempt,
            event: workflowEvent,
            file: { path: workflowPath },
            workflow: { name: workflowName },
          },
        }
      : {
          app: { slug: appSlug },
          branch: null,
          matchingPullRequests: { totalCount: 0, nodes: [] },
          workflowRun: null,
        };
  return {
    __typename: "CheckRun",
    databaseId: resolvedCheckId,
    name,
    status,
    conclusion,
    startedAt,
    completedAt,
    checkSuite: checkSuite !== undefined ? checkSuite : defaultSuite,
  };
}

function makeGraphqlNode({
  number,
  headRefName = `pr-${number}`,
  headRefOid = SHA_A,
  baseRefName = "main",
  baseRefOid = SHA_C,
  baseRef,
  mergeable = "MERGEABLE",
  isDraft = false,
  createdAt = "2026-12-31T01:00:00Z",
  timeline = [],
  commitOid = headRefOid,
  checks = [],
  contextsPageInfo = { hasPreviousPage: false, startCursor: null },
}) {
  const resolvedBaseRef =
    baseRef !== undefined ? baseRef : baseRefOid ? { target: { oid: baseRefOid } } : null;
  return {
    number,
    headRefName,
    headRefOid,
    baseRefName,
    baseRef: resolvedBaseRef,
    mergeable,
    isDraft,
    createdAt,
    timelineItems: { nodes: timeline },
    commits: {
      nodes: commitOid
        ? [
            {
              commit: {
                oid: commitOid,
                statusCheckRollup: checks
                  ? { contexts: { pageInfo: contextsPageInfo, nodes: checks } }
                  : null,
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
    own.conflictCheckState = errors.length === 0 ? "passed" : "failed";
  };
  const assertAtMostOneReadyGreen = (state, label) => {
    const readyGreen = [...state.values()].filter(
      (pr) => pr.open && !pr.isDraft && pr.conflictCheckState === "passed",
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
    assert.equal(state.get(10).conflictCheckState, "failed");
    assert.equal(state.get(20).conflictCheckState, "failed");

    // #10 marked ready at t1 (rechecks #10 only)
    state.get(10).isDraft = false;
    state.get(10).readyAt = "2026-12-31T02:00:00Z";
    runCheck(state, 10);
    assert.equal(state.get(10).conflictCheckState, "passed");
    assertAtMostOneReadyGreen(state, "order1-t1");

    // #20 marked ready at t2 without a push (rechecks #20 only)
    state.get(20).isDraft = false;
    state.get(20).readyAt = "2026-12-31T02:05:00Z";
    runCheck(state, 20);
    assert.equal(state.get(20).conflictCheckState, "failed");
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
    assert.equal(state.get(20).conflictCheckState, "passed");
    assertAtMostOneReadyGreen(state, "order2-t1");

    // #10 marked ready LAST at t2 (rechecks #10 only; #20 keeps its green check)
    state.get(10).isDraft = false;
    state.get(10).readyAt = "2026-12-31T02:05:00Z";
    runCheck(state, 10);
    assert.equal(state.get(10).conflictCheckState, "failed");
    assert.equal(state.get(20).conflictCheckState, "passed");
    assertAtMostOneReadyGreen(state, "order2-t2");

    // Return to draft: #20 converts back to draft at t3 (rechecks #20 only)
    state.get(20).isDraft = true;
    state.get(20).readyAt = null;
    runCheck(state, 20);
    assert.equal(state.get(20).conflictCheckState, "failed");
    assertAtMostOneReadyGreen(state, "order2-return-to-draft");

    // Re-running #10 unblocks #10 now that #20 is a draft
    runCheck(state, 10);
    assert.equal(state.get(10).conflictCheckState, "passed");
    assertAtMostOneReadyGreen(state, "order2-10-unblocked");

    // #20 returns to ready at t4 > t2 (rechecks #20 only): must NOT turn green
    state.get(20).isDraft = false;
    state.get(20).readyAt = "2026-12-31T02:10:00Z";
    runCheck(state, 20);
    assert.equal(state.get(20).conflictCheckState, "failed");
    assert.equal(state.get(10).conflictCheckState, "passed");
    assertAtMostOneReadyGreen(state, "order2-20-re-ready");

    // Closing conflict: #10 closes at t5, re-running #20 unblocks #20
    state.get(10).open = false;
    runCheck(state, 20);
    assert.equal(state.get(20).conflictCheckState, "passed");
    assertAtMostOneReadyGreen(state, "order2-10-closed");

    // Reopening #10 at t6 > t4 (rechecks #10 only): must NOT turn green alongside #20
    state.get(10).open = true;
    state.get(10).readyAt = "2026-12-31T02:15:00Z";
    runCheck(state, 10);
    assert.equal(state.get(10).conflictCheckState, "failed");
    assert.equal(state.get(20).conflictCheckState, "passed");
    assertAtMostOneReadyGreen(state, "order2-10-reopened");
  }
});

test("an earlier-ready PR blocks when a competing later-ready PR is passed, pending, or unrun", () => {
  const overlap = () => ["shared.txt"];
  for (const [state, pattern] of [
    ["passed", /passing check/i],
    ["pending", /in progress/i],
    ["unrun", /no completed check/i],
  ]) {
    const competing = makePull({
      number: 20,
      headRefName: `later-${state}`,
      isDraft: false,
      readyAt: "2026-12-31T02:00:00Z",
      conflictCheckState: state,
    });
    const { errors, warnings } = classifyConflicts([competing], overlap, {
      own: 10,
      ownIsDraft: false,
      ownReadyAt: "2026-12-31T01:00:00Z",
    });
    assert.equal(errors.length, 1, `expected error for competing state ${state}`);
    assert.deepEqual(warnings, []);
    assert.match(errors[0], /#20/);
    assert.match(errors[0], pattern);
  }
});

test("later-ready PR clearing conflict check while IN_PROGRESS cannot finish green alongside earlier-ready PR", () => {
  const overlap = () => ["shared.txt"];
  const pr10 = makePull({
    number: 10,
    headRefName: "earlier",
    isDraft: false,
    readyAt: "2026-12-31T01:00:00Z",
    conflictCheckState: "passed",
  });
  const pr20 = makePull({
    number: 20,
    headRefName: "later",
    isDraft: false,
    readyAt: "2026-12-31T02:00:00Z",
    conflictCheckState: "pending",
  });

  // #20 cleared its conflict check before #10 pushed an overlapping edit, so #20 is IN_PROGRESS.
  // #10 now pushes an overlapping edit and runs its conflict check: must fail closed.
  const pr10Check = classifyConflicts([pr20], overlap, {
    own: pr10.number,
    ownIsDraft: false,
    ownReadyAt: pr10.readyAt,
  });
  assert.equal(pr10Check.errors.length, 1);

  // If #20 later fails check (e.g., baseline test failure), re-running #10 succeeds without deadlock.
  pr20.conflictCheckState = "failed";
  const pr10Rerun = classifyConflicts([pr20], overlap, {
    own: pr10.number,
    ownIsDraft: false,
    ownReadyAt: pr10.readyAt,
  });
  assert.deepEqual(pr10Rerun.errors, []);
  assert.equal(pr10Rerun.warnings.length, 1);
});

test("between two failed ready PRs, earlier readyAt (then number) wins without deadlocking", () => {
  const overlap = () => ["shared.txt"];
  const prA = makePull({
    number: 416,
    isDraft: false,
    readyAt: "2026-12-31T03:00:00Z",
    conflictCheckState: "failed",
  });
  const prB = makePull({
    number: 450,
    isDraft: false,
    readyAt: "2026-12-31T03:00:00Z",
    conflictCheckState: "failed",
  });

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

test("classifyConflicts requires authoritative draft, readyAt, and conflictCheckState when own PR is specified", () => {
  const other = makePull({ number: 20, isDraft: false });
  assert.throws(() => classifyConflicts([other], () => ["shared.txt"], { own: 10 }), /draft/i);
  assert.throws(
    () => classifyConflicts([other], () => ["shared.txt"], { own: 10, ownIsDraft: false }),
    /readyAt/i,
  );
  const missingState = { number: 20, headRefName: "pr-20", isDraft: false, readyAt: other.readyAt };
  assert.throws(
    () =>
      classifyConflicts([missingState], () => ["shared.txt"], {
        own: 10,
        ownIsDraft: false,
        ownReadyAt: "2026-12-31T01:00:00Z",
      }),
    /conflictCheckState/i,
  );
});

test("listOpenPullRequests paginates across >100 open PRs and computes readyAt and check state", () => {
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
        makeCheckRun({
          pullNumber: 101,
          branchName: "became-ready",
          conclusion: "FAILURE",
          startedAt: "2026-12-31T03:00:00Z",
          completedAt: "2026-12-31T03:05:00Z",
        }),
        makeCheckRun({
          pullNumber: 101,
          branchName: "became-ready",
          conclusion: "SUCCESS",
          startedAt: "2026-12-31T04:01:00Z",
          completedAt: "2026-12-31T04:08:00Z",
        }),
      ],
    }),
    makeGraphqlNode({
      number: 102,
      headRefName: "older-in-progress-beside-newer-failure",
      headRefOid: SHA_C,
      isDraft: false,
      createdAt: "2026-12-31T01:00:00Z",
      checks: [
        makeCheckRun({
          pullNumber: 102,
          branchName: "older-in-progress-beside-newer-failure",
          status: "IN_PROGRESS",
          conclusion: null,
          startedAt: "2026-12-31T03:00:00Z",
          completedAt: null,
        }),
        makeCheckRun({
          pullNumber: 102,
          branchName: "older-in-progress-beside-newer-failure",
          conclusion: "FAILURE",
          startedAt: "2026-12-31T03:01:00Z",
          completedAt: "2026-12-31T03:01:15Z",
        }),
      ],
    }),
    makeGraphqlNode({
      number: 103,
      headRefName: "fresh-head",
      headRefOid: SHA_A,
      isDraft: false,
      createdAt: "2026-12-31T01:00:00Z",
      checks: null,
    }),
    makeGraphqlNode({
      number: 104,
      headRefName: "neutral-check",
      headRefOid: SHA_B,
      isDraft: false,
      createdAt: "2026-12-31T01:00:00Z",
      checks: [
        makeCheckRun({
          pullNumber: 104,
          branchName: "neutral-check",
          conclusion: "NEUTRAL",
          startedAt: "2026-12-31T03:00:00Z",
          completedAt: "2026-12-31T03:01:00Z",
        }),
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
  assert.equal(pulls.length, 104);
  assert.equal(pulls.find((p) => p.number === 101).readyAt, "2026-12-31T04:00:00Z");
  assert.equal(pulls.find((p) => p.number === 101).conflictCheckState, "passed");
  assert.equal(pulls.find((p) => p.number === 102).conflictCheckState, "pending");
  assert.equal(pulls.find((p) => p.number === 103).conflictCheckState, "unrun");
  assert.equal(pulls.find((p) => p.number === 104).conflictCheckState, "passed");
});

test("listOpenPullRequests pages check contexts backwards when >100 unrelated contexts hide an earlier check", () => {
  const unrelated = Array.from({ length: 100 }, (_, i) => ({
    __typename: "CheckRun",
    name: `other-job-${i}`,
    status: "COMPLETED",
    conclusion: "SUCCESS",
    startedAt: "2026-12-31T04:00:00Z",
    completedAt: "2026-12-31T04:01:00Z",
  }));
  const hiddenSuccess = makeCheckRun({
    pullNumber: 20,
    branchName: "many-contexts",
    conclusion: "SUCCESS",
    startedAt: "2026-12-31T02:00:00Z",
    completedAt: "2026-12-31T02:08:00Z",
  });
  const nodeWithTruncatedContexts = makeGraphqlNode({
    number: 20,
    headRefName: "many-contexts",
    headRefOid: SHA_B,
    isDraft: false,
    createdAt: "2026-12-31T02:00:00Z",
    checks: unrelated,
    contextsPageInfo: { hasPreviousPage: true, startCursor: "ctx-cursor-1" },
  });

  const contextCalls = [];
  const pulls = listOpenPullRequests(
    () => ({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [nodeWithTruncatedContexts],
          },
        },
      },
    }),
    (oid, beforeCursor) => {
      contextCalls.push([oid, beforeCursor]);
      return {
        data: {
          repository: {
            object: {
              oid,
              statusCheckRollup: {
                contexts: {
                  pageInfo: { hasPreviousPage: false, startCursor: null },
                  nodes: [hiddenSuccess],
                },
              },
            },
          },
        },
      };
    },
  );

  assert.deepEqual(contextCalls, [[SHA_B, "ctx-cursor-1"]]);
  assert.equal(pulls[0].conflictCheckState, "passed");
  const { errors } = classifyConflicts(pulls, () => ["shared.txt"], {
    own: 10,
    ownIsDraft: false,
    ownReadyAt: "2026-12-31T01:00:00Z",
  });
  assert.equal(errors.length, 1);

  // Without a context pager (or on incomplete/stuck history), fail closed instead of warning.
  assert.throws(
    () =>
      listOpenPullRequests(() => ({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [nodeWithTruncatedContexts],
            },
          },
        },
      })),
    /incomplete check context history/i,
  );
  assert.throws(
    () =>
      listOpenPullRequests(
        () => ({
          data: {
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [nodeWithTruncatedContexts],
              },
            },
          },
        }),
        (oid) => ({
          data: {
            repository: {
              object: {
                oid,
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasPreviousPage: true, startCursor: "ctx-cursor-1" },
                    nodes: [],
                  },
                },
              },
            },
          },
        }),
      ),
    /cursor/i,
  );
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
  assert.throws(
    () =>
      listOpenPullRequests(() => {
        const node = makeGraphqlNode({ number: 1 });
        delete node.commits.nodes[0].commit.statusCheckRollup.contexts.pageInfo;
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
    /pageInfo/i,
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

test("workflow identity prevents unrelated check runs from displacing the Check workflow and fails closed when ambiguous", () => {
  const singlePull = (checks) =>
    listOpenPullRequests(() => ({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              makeGraphqlNode({
                number: 20,
                headRefName: "later-pr",
                headRefOid: SHA_B,
                isDraft: false,
                createdAt: "2026-12-31T02:00:00Z",
                checks,
              }),
            ],
          },
        },
      },
    }));

  const overlap = () => ["shared.txt"];
  const earlierOwn = { own: 10, ownIsDraft: false, ownReadyAt: "2026-12-31T01:00:00Z" };

  // 1. Green Check workflow followed by another workflow's failed "check" job must stay blocked.
  const greenThenOtherFail = singlePull([
    makeCheckRun({
      pullNumber: 20,
      branchName: "later-pr",
      conclusion: "SUCCESS",
      startedAt: "2026-12-31T02:00:00Z",
      completedAt: "2026-12-31T02:05:00Z",
    }),
    makeCheckRun({
      pullNumber: 20,
      branchName: "later-pr",
      conclusion: "FAILURE",
      startedAt: "2026-12-31T02:06:00Z",
      completedAt: "2026-12-31T02:07:00Z",
      workflowPath: ".github/workflows/other.yml",
      workflowName: "Other",
    }),
  ]);
  assert.equal(greenThenOtherFail[0].conflictCheckState, "passed");
  assert.equal(classifyConflicts(greenThenOtherFail, overlap, earlierOwn).errors.length, 1);

  // Also when the later failed "check" comes from a third-party app.
  const greenThenExternalFail = singlePull([
    makeCheckRun({
      pullNumber: 20,
      branchName: "later-pr",
      conclusion: "SUCCESS",
      startedAt: "2026-12-31T02:00:00Z",
      completedAt: "2026-12-31T02:05:00Z",
    }),
    makeCheckRun({
      pullNumber: 20,
      branchName: "later-pr",
      conclusion: "FAILURE",
      startedAt: "2026-12-31T02:06:00Z",
      completedAt: "2026-12-31T02:07:00Z",
      appSlug: "third-party-ci",
    }),
  ]);
  assert.equal(greenThenExternalFail[0].conflictCheckState, "passed");
  assert.equal(classifyConflicts(greenThenExternalFail, overlap, earlierOwn).errors.length, 1);

  // 2. Reverse: failed Check workflow followed by another workflow's green "check" must keep the
  // Check failure (not let the unrelated workflow displace it).
  const failThenOtherGreen = singlePull([
    makeCheckRun({
      pullNumber: 20,
      branchName: "later-pr",
      conclusion: "FAILURE",
      startedAt: "2026-12-31T02:00:00Z",
      completedAt: "2026-12-31T02:05:00Z",
    }),
    makeCheckRun({
      pullNumber: 20,
      branchName: "later-pr",
      conclusion: "SUCCESS",
      startedAt: "2026-12-31T02:06:00Z",
      completedAt: "2026-12-31T02:07:00Z",
      workflowPath: ".github/workflows/other.yml",
      workflowName: "Other",
    }),
  ]);
  assert.equal(failThenOtherGreen[0].conflictCheckState, "failed");
  const reversedEarlier = classifyConflicts(failThenOtherGreen, overlap, earlierOwn);
  assert.deepEqual(reversedEarlier.errors, []);
  assert.equal(reversedEarlier.warnings.length, 1);

  // And when only another workflow (or a push-event run) failed with no pull_request Check run,
  // the conflict cannot be waived.
  const onlyOtherFailed = singlePull([
    makeCheckRun({
      pullNumber: 20,
      branchName: "later-pr",
      conclusion: "FAILURE",
      workflowPath: ".github/workflows/other.yml",
      workflowName: "Other",
    }),
  ]);
  assert.equal(onlyOtherFailed[0].conflictCheckState, "unrun");
  assert.equal(classifyConflicts(onlyOtherFailed, overlap, earlierOwn).errors.length, 1);

  const onlyPushFailed = singlePull([
    makeCheckRun({
      pullNumber: 20,
      branchName: "later-pr",
      conclusion: "FAILURE",
      workflowEvent: "push",
    }),
  ]);
  assert.equal(onlyPushFailed[0].conflictCheckState, "unrun");
  assert.equal(classifyConflicts(onlyPushFailed, overlap, earlierOwn).errors.length, 1);

  // 3. Missing or ambiguous identity on any "check" run leaves the gate in place, even beside a
  // failed real Check run.
  const validFailed = makeCheckRun({
    pullNumber: 20,
    branchName: "later-pr",
    conclusion: "FAILURE",
    startedAt: "2026-12-31T02:00:00Z",
    completedAt: "2026-12-31T02:05:00Z",
  });
  const ambiguousRuns = [
    makeCheckRun({ conclusion: "FAILURE", checkSuite: null }),
    makeCheckRun({ conclusion: "FAILURE", checkSuite: { app: null, workflowRun: null } }),
    makeCheckRun({
      conclusion: "FAILURE",
      checkSuite: { app: { slug: "github-actions" }, workflowRun: null },
    }),
    makeCheckRun({
      conclusion: "FAILURE",
      checkSuite: {
        app: { slug: "github-actions" },
        workflowRun: { event: "pull_request", file: null, workflow: { name: "Check" } },
      },
    }),
    makeCheckRun({
      conclusion: "FAILURE",
      checkSuite: {
        app: { slug: "github-actions" },
        workflowRun: {
          event: "pull_request",
          file: { path: ".github/workflows/check.yml" },
          workflow: null,
        },
      },
    }),
    makeCheckRun({
      conclusion: "FAILURE",
      checkSuite: {
        app: { slug: "github-actions" },
        workflowRun: {
          event: "",
          file: { path: ".github/workflows/check.yml" },
          workflow: { name: "Check" },
        },
      },
    }),
    makeCheckRun({
      conclusion: "FAILURE",
      workflowPath: ".github/workflows/check.yml",
      workflowName: "Other",
    }),
    makeCheckRun({
      conclusion: "FAILURE",
      workflowPath: ".github/workflows/other.yml",
      workflowName: "Check",
    }),
  ];
  for (const ambiguous of ambiguousRuns) {
    const pulls = singlePull([validFailed, ambiguous]);
    assert.equal(pulls[0].conflictCheckState, "ambiguous");
    const res = classifyConflicts(pulls, overlap, earlierOwn);
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0], /identity/i);
  }
});

test("shared-SHA check runs bind to their actual PR in both orders, across pages, and fail closed when ambiguous", () => {
  const overlap = () => ["shared.txt"];
  const earlierOwn = { own: 10, ownIsDraft: false, ownReadyAt: "2026-12-31T01:00:00Z" };

  const parsePair = (checksPage1, checksPage2 = null) => {
    const contextsPageInfo = checksPage2
      ? { hasPreviousPage: true, startCursor: "ctx-prev" }
      : { hasPreviousPage: false, startCursor: null };
    const nodes = [
      makeGraphqlNode({
        number: 20,
        headRefName: "branch-b",
        headRefOid: SHA_B,
        isDraft: false,
        createdAt: "2026-12-31T02:00:00Z",
        checks: checksPage1,
        contextsPageInfo,
      }),
      makeGraphqlNode({
        number: 30,
        headRefName: "branch-c",
        headRefOid: SHA_B,
        isDraft: false,
        createdAt: "2026-12-31T02:05:00Z",
        checks: checksPage1,
        contextsPageInfo,
      }),
    ];
    return listOpenPullRequests(
      () => ({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes,
            },
          },
        },
      }),
      checksPage2
        ? (oid) => ({
            data: {
              repository: {
                object: {
                  oid,
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasPreviousPage: false, startCursor: null },
                      nodes: checksPage2,
                    },
                  },
                },
              },
            },
          })
        : undefined,
    );
  };

  // Order 1: PR #20 (B) passes earlier, PR #30 (C) fails later on the same SHA.
  // Earlier-ready PR #10 (A) must stay blocked by green PR #20, not waived by #30's failure.
  const bPassThenCFail = parsePair([
    makeCheckRun({
      pullNumber: 20,
      branchName: "branch-b",
      conclusion: "SUCCESS",
      startedAt: "2026-12-31T02:00:00Z",
      completedAt: "2026-12-31T02:05:00Z",
    }),
    makeCheckRun({
      pullNumber: 30,
      branchName: "branch-c",
      conclusion: "FAILURE",
      startedAt: "2026-12-31T02:06:00Z",
      completedAt: "2026-12-31T02:10:00Z",
    }),
  ]);
  const prB1 = bPassThenCFail.find((p) => p.number === 20);
  const prC1 = bPassThenCFail.find((p) => p.number === 30);
  assert.equal(prB1.conflictCheckState, "passed");
  assert.equal(prC1.conflictCheckState, "failed");
  const againstB1 = classifyConflicts([prB1], overlap, earlierOwn);
  assert.equal(againstB1.errors.length, 1);
  assert.match(againstB1.errors[0], /#20 \(branch-b\)/);

  // Order 2 (reverse): PR #20 (B) fails earlier, PR #30 (C) passes later on the same SHA.
  // #30's pass must not displace #20's failure, and #20's failure must not waive #30's pass.
  const bFailThenCPass = parsePair([
    makeCheckRun({
      pullNumber: 20,
      branchName: "branch-b",
      conclusion: "FAILURE",
      startedAt: "2026-12-31T02:00:00Z",
      completedAt: "2026-12-31T02:05:00Z",
    }),
    makeCheckRun({
      pullNumber: 30,
      branchName: "branch-c",
      conclusion: "SUCCESS",
      startedAt: "2026-12-31T02:06:00Z",
      completedAt: "2026-12-31T02:10:00Z",
    }),
  ]);
  assert.equal(bFailThenCPass.find((p) => p.number === 20).conflictCheckState, "failed");
  assert.equal(bFailThenCPass.find((p) => p.number === 30).conflictCheckState, "passed");
  assert.equal(
    classifyConflicts([bFailThenCPass.find((p) => p.number === 20)], overlap, earlierOwn).errors
      .length,
    0,
  );
  assert.equal(
    classifyConflicts([bFailThenCPass.find((p) => p.number === 30)], overlap, earlierOwn).errors
      .length,
    1,
  );

  // Multi-PR matchingPullRequests disambiguated cleanly by checkSuite.branch.name.
  const bothMatching = {
    totalCount: 2,
    nodes: [
      { number: 20, headRefName: "branch-b" },
      { number: 30, headRefName: "branch-c" },
    ],
  };
  const disambiguatedByBranch = parsePair([
    makeCheckRun({
      pullNumber: 20,
      branchName: "branch-b",
      matchingPullRequests: bothMatching,
      conclusion: "SUCCESS",
      startedAt: "2026-12-31T02:00:00Z",
      completedAt: "2026-12-31T02:05:00Z",
    }),
    makeCheckRun({
      pullNumber: 30,
      branchName: "branch-c",
      matchingPullRequests: bothMatching,
      conclusion: "FAILURE",
      startedAt: "2026-12-31T02:06:00Z",
      completedAt: "2026-12-31T02:10:00Z",
    }),
  ]);
  assert.equal(disambiguatedByBranch.find((p) => p.number === 20).conflictCheckState, "passed");
  assert.equal(disambiguatedByBranch.find((p) => p.number === 30).conflictCheckState, "failed");

  // Fork PR with checkSuite.branch === null and a single matching PR binds cleanly.
  const forkRuns = parsePair([
    makeCheckRun({
      pullNumber: 20,
      branchName: "branch-b",
      suiteBranch: null,
      conclusion: "SUCCESS",
      startedAt: "2026-12-31T02:00:00Z",
      completedAt: "2026-12-31T02:05:00Z",
    }),
    makeCheckRun({
      pullNumber: 30,
      branchName: "branch-c",
      suiteBranch: null,
      conclusion: "FAILURE",
      startedAt: "2026-12-31T02:06:00Z",
      completedAt: "2026-12-31T02:10:00Z",
    }),
  ]);
  assert.equal(forkRuns.find((p) => p.number === 20).conflictCheckState, "passed");
  assert.equal(forkRuns.find((p) => p.number === 30).conflictCheckState, "failed");

  // Across paginated check contexts (both orders): later PR #30 result on page 1, earlier PR #20
  // result on page 2.
  const pagedBPassCFail = parsePair(
    [
      makeCheckRun({
        pullNumber: 30,
        branchName: "branch-c",
        conclusion: "FAILURE",
        startedAt: "2026-12-31T02:06:00Z",
        completedAt: "2026-12-31T02:10:00Z",
      }),
    ],
    [
      makeCheckRun({
        pullNumber: 20,
        branchName: "branch-b",
        conclusion: "SUCCESS",
        startedAt: "2026-12-31T02:00:00Z",
        completedAt: "2026-12-31T02:05:00Z",
      }),
    ],
  );
  assert.equal(pagedBPassCFail.find((p) => p.number === 20).conflictCheckState, "passed");
  assert.equal(pagedBPassCFail.find((p) => p.number === 30).conflictCheckState, "failed");
  assert.equal(
    classifyConflicts([pagedBPassCFail.find((p) => p.number === 20)], overlap, earlierOwn).errors
      .length,
    1,
  );

  const pagedBFailCPass = parsePair(
    [
      makeCheckRun({
        pullNumber: 30,
        branchName: "branch-c",
        conclusion: "SUCCESS",
        startedAt: "2026-12-31T02:06:00Z",
        completedAt: "2026-12-31T02:10:00Z",
      }),
    ],
    [
      makeCheckRun({
        pullNumber: 20,
        branchName: "branch-b",
        conclusion: "FAILURE",
        startedAt: "2026-12-31T02:00:00Z",
        completedAt: "2026-12-31T02:05:00Z",
      }),
    ],
  );
  assert.equal(pagedBFailCPass.find((p) => p.number === 20).conflictCheckState, "failed");
  assert.equal(pagedBFailCPass.find((p) => p.number === 30).conflictCheckState, "passed");

  // Missing or ambiguous PR associations leave the gate in place even beside a valid failure.
  const validBFail = makeCheckRun({
    pullNumber: 20,
    branchName: "branch-b",
    conclusion: "FAILURE",
    startedAt: "2026-12-31T02:00:00Z",
    completedAt: "2026-12-31T02:05:00Z",
  });
  const ambiguousAssociations = [
    makeCheckRun({
      pullNumber: 20,
      branchName: "branch-b",
      matchingPullRequests: null,
      conclusion: "FAILURE",
    }),
    makeCheckRun({
      pullNumber: 20,
      branchName: "branch-b",
      matchingPullRequests: { totalCount: 0, nodes: [] },
      conclusion: "FAILURE",
    }),
    makeCheckRun({
      pullNumber: 20,
      branchName: "branch-b",
      suiteBranch: null,
      matchingPullRequests: bothMatching,
      conclusion: "FAILURE",
    }),
    makeCheckRun({
      pullNumber: 20,
      branchName: "shared-name",
      suiteBranch: { name: "shared-name" },
      matchingPullRequests: {
        totalCount: 2,
        nodes: [
          { number: 20, headRefName: "shared-name" },
          { number: 30, headRefName: "shared-name" },
        ],
      },
      conclusion: "FAILURE",
    }),
    makeCheckRun({
      pullNumber: 20,
      branchName: "branch-b",
      matchingPullRequests: { totalCount: 10, nodes: bothMatching.nodes },
      conclusion: "FAILURE",
    }),
    makeCheckRun({
      pullNumber: 20,
      branchName: "branch-b",
      suiteBranch: { name: "branch-c" },
      conclusion: "FAILURE",
    }),
    makeCheckRun({
      pullNumber: 20,
      branchName: "wrong-branch",
      suiteBranch: { name: "wrong-branch" },
      conclusion: "FAILURE",
    }),
  ];
  for (const ambiguous of ambiguousAssociations) {
    const [prB] = parsePair([validBFail, ambiguous]);
    assert.equal(prB.conflictCheckState, "ambiguous");
    const res = classifyConflicts([prB], overlap, earlierOwn);
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0], /identity/i);
  }
});

function withScrubbedPath(baseEnv, pathValue) {
  const next = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.toUpperCase() !== "PATH") next[key] = value;
  }
  next.PATH = pathValue;
  return next;
}

function findExecutableOnPath(name, pathValue = process.env.PATH ?? "") {
  const candidates = process.platform === "win32" ? [`${name}.exe`, name] : [name];
  for (const dir of pathValue.split(delimiter).filter(Boolean)) {
    for (const candidate of candidates) {
      const full = join(dir, candidate);
      if (existsSync(full)) return full;
    }
  }
  return name;
}

test("CLI runner handles a >1 MiB GraphQL page without shell execution, never invokes live gh, and fails closed on truncated output", () => {
  const scriptSource = readFileSync(
    fileURLToPath(new URL("./check-open-pr-conflicts.mjs", import.meta.url)),
    "utf8",
  );
  assert.doesNotMatch(scriptSource, /\bshell\s*:/, "production execFileSync must not use a shell");

  const gitBin = findExecutableOnPath("git");
  withRepoBranches((remote) => {
    const clone = mkdtempSync(join(tmpdir(), "pr-conflicts-cli-"));
    const fixtureDir = mkdtempSync(join(tmpdir(), "pr-conflicts-gh-"));
    const emptyPathDir = mkdtempSync(join(tmpdir(), "pr-conflicts-empty-path-"));
    try {
      const gitRemote = (...args) => execFileSync(gitBin, args, { cwd: remote, encoding: "utf8" });
      const firstSha = gitRemote("rev-parse", "first").trim();
      const secondSha = gitRemote("rev-parse", "second").trim();
      const elsewhereSha = gitRemote("rev-parse", "elsewhere").trim();
      gitRemote("update-ref", "refs/pull/10/head", firstSha);
      gitRemote("update-ref", "refs/pull/20/head", elsewhereSha);
      gitRemote("update-ref", "refs/pull/21/head", elsewhereSha);
      gitRemote("update-ref", "refs/pull/30/head", secondSha);
      execFileSync(gitBin, ["clone", "--quiet", remote, clone], { encoding: "utf8" });

      // Build a valid page-1 response exceeding Node's default 1 MiB execFileSync maxBuffer.
      const paddedChecks = Array.from({ length: 1_800 }, (_, i) =>
        makeCheckRun({
          name: `unrelated-job-${i}-${"x".repeat(600)}`,
          workflowPath: ".github/workflows/other.yml",
          workflowName: "Other",
        }),
      );
      const largePage1Nodes = [
        makeGraphqlNode({
          number: 10,
          headRefName: "first",
          headRefOid: firstSha,
          isDraft: false,
          createdAt: "2026-12-31T02:00:00Z",
          checks: [
            makeCheckRun({
              pullNumber: 10,
              branchName: "first",
              status: "IN_PROGRESS",
              conclusion: null,
            }),
          ],
        }),
        makeGraphqlNode({
          number: 20,
          headRefName: "elsewhere",
          headRefOid: elsewhereSha,
          isDraft: false,
          createdAt: "2026-12-31T01:00:00Z",
          checks: [
            makeCheckRun({ pullNumber: 20, branchName: "elsewhere", conclusion: "SUCCESS" }),
            ...paddedChecks,
          ],
        }),
      ];
      const page1 = JSON.stringify({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: true, endCursor: "page-2" },
              nodes: largePage1Nodes,
            },
          },
        },
      });
      assert.ok(
        Buffer.byteLength(page1, "utf8") > 1_200_000,
        `expected >1.2 MiB fixture, got ${Buffer.byteLength(page1, "utf8")} bytes`,
      );

      const page2Clean = JSON.stringify({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                makeGraphqlNode({
                  number: 21,
                  headRefName: "elsewhere-two",
                  headRefOid: elsewhereSha,
                  isDraft: false,
                  createdAt: "2026-12-31T01:05:00Z",
                  checks: [
                    makeCheckRun({
                      pullNumber: 21,
                      branchName: "elsewhere-two",
                      conclusion: "SUCCESS",
                    }),
                  ],
                }),
              ],
            },
          },
        },
      });
      const page2Conflict = JSON.stringify({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                makeGraphqlNode({
                  number: 30,
                  headRefName: "second",
                  headRefOid: secondSha,
                  isDraft: false,
                  createdAt: "2026-12-31T01:00:00Z",
                  checks: [
                    makeCheckRun({ pullNumber: 30, branchName: "second", conclusion: "SUCCESS" }),
                  ],
                }),
              ],
            },
          },
        },
      });

      writeFileSync(join(fixtureDir, "page1.json"), page1);
      writeFileSync(join(fixtureDir, "page2-clean.json"), page2Clean);
      writeFileSync(join(fixtureDir, "page2-conflict.json"), page2Conflict);
      writeFileSync(join(fixtureDir, "truncated.json"), page1.slice(0, 4096));
      const logPath = join(fixtureDir, "calls.log");
      const fakeGhJs = join(fixtureDir, "fake-gh.mjs");
      writeFileSync(
        fakeGhJs,
        `import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const dir = ${JSON.stringify(fixtureDir)};
const args = process.argv.slice(2);
const cursorArg = args.find((a) => a.startsWith("cursor=")) ?? "cursor=NONE";
appendFileSync(${JSON.stringify(logPath)}, cursorArg + "\\n");
const mode = process.env.FAKE_GH_MODE;
if (mode === "truncated") {
  process.stdout.write(readFileSync(join(dir, "truncated.json"), "utf8"));
  process.exit(0);
}
if (cursorArg === "cursor=NONE") {
  process.stdout.write(readFileSync(join(dir, "page1.json"), "utf8"));
} else if (cursorArg === "cursor=page-2") {
  const file = mode === "conflict" ? "page2-conflict.json" : "page2-clean.json";
  process.stdout.write(readFileSync(join(dir, file), "utf8"));
} else {
  process.exit(1);
}
`,
      );

      const isolatedEnv = (mode) => ({
        ...withScrubbedPath(process.env, emptyPathDir),
        CONFLICT_HEAD: firstSha,
        CONFLICT_PULL: "10",
        CONFLICT_DRAFT: "false",
        CONFLICT_REPO: "s-edupuganti/mahoraga",
        FAKE_GH_MODE: mode,
      });

      // Without an injected double, the scrubbed PATH guarantees live `gh` cannot be invoked.
      assert.throws(
        () =>
          runConflictCheck({
            cwd: clone,
            env: isolatedEnv("clean"),
            git: { file: gitBin, prefixArgs: [] },
          }),
        /ENOENT/,
      );

      // Inject process.execPath + fake-gh.mjs (a real native executable on every OS, no shell).
      const runDouble = (mode, extra = {}) =>
        runConflictCheck({
          cwd: clone,
          env: isolatedEnv(mode),
          git: { file: gitBin, prefixArgs: [] },
          gh: { file: process.execPath, prefixArgs: [fakeGhJs] },
          ...extra,
        });

      const clean = runDouble("clean");
      assert.deepEqual(clean.errors, []);
      assert.equal(clean.otherCount, 2);
      assert.deepEqual(readFileSync(logPath, "utf8").trim().split("\n"), [
        "cursor=NONE",
        "cursor=page-2",
      ]);

      const conflict = runDouble("conflict");
      assert.equal(conflict.errors.length, 1);
      assert.match(conflict.errors[0], /#30 \(second\).*shared\.txt/);

      assert.throws(() => runDouble("truncated"), SyntaxError);
      assert.throws(() => runDouble("clean", { maxBuffer: 1024 * 1024 }), /ENOBUFS|maxBuffer/);
    } finally {
      rmSync(clone, { recursive: true, force: true });
      rmSync(fixtureDir, { recursive: true, force: true });
      rmSync(emptyPathDir, { recursive: true, force: true });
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
  assert.equal(workflow.permissions?.statuses, "read");
  assert.equal(workflow.permissions?.actions, "read");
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

test("confirmed base conflicts unblock earlier ready PRs, name the base-conflicting PR, and keep unresolved/incomplete states blocking", () => {
  const overlap = () => ["shared.txt"];
  const earlierOwn = { own: 10, ownIsDraft: false, ownReadyAt: "2026-12-31T01:00:00Z" };
  const laterOwn = { own: 30, ownIsDraft: false, ownReadyAt: "2026-12-31T03:00:00Z" };

  // 1. Earlier ready PR #10 vs later ready PR #20 with no Check run and a confirmed base conflict
  // against main: #10 is unblocked with a warning naming #20's conflict against main.
  const laterBaseConflicting = makePull({
    number: 20,
    headRefName: "stale-pr",
    readyAt: "2026-12-31T02:00:00Z",
    conflictCheckState: "unrun",
    mergeable: "CONFLICTING",
    baseConflictState: "conflicting",
    baseConflictFiles: ["shared.txt"],
  });
  const earlierResult = classifyConflicts([laterBaseConflicting], overlap, earlierOwn);
  assert.deepEqual(earlierResult.errors, []);
  assert.equal(earlierResult.warnings.length, 1);
  assert.match(earlierResult.warnings[0], /#20 \(stale-pr\)/);
  assert.match(earlierResult.warnings[0], /main/i);
  assert.match(earlierResult.warnings[0], /conflict/i);

  // 2. Later ready PR #30 vs earlier ready PR #20 with no Check run and a confirmed base conflict:
  // #30 stays blocked, and the message names #20 as needing base resolution rather than waiting
  // for #20's nonexistent check.
  const laterResult = classifyConflicts([laterBaseConflicting], overlap, laterOwn);
  assert.equal(laterResult.errors.length, 1);
  assert.match(laterResult.errors[0], /#20 \(stale-pr\)/);
  assert.match(laterResult.errors[0], /main/i);
  assert.match(laterResult.errors[0], /base conflict|resolve/i);
  assert.doesNotMatch(laterResult.errors[0], /wait for #20's check to finish/i);

  // 3. Unresolved-state control (baseConflictState: "unknown" or omitted): stays blocking.
  for (const state of ["unknown", undefined]) {
    const unresolved = makePull({
      number: 20,
      headRefName: "unresolved-pr",
      readyAt: "2026-12-31T02:00:00Z",
      conflictCheckState: "unrun",
      mergeable: "UNKNOWN",
      baseConflictState: state,
    });
    const res = classifyConflicts([unresolved], overlap, earlierOwn);
    assert.equal(res.errors.length, 1, `expected blocking error for baseConflictState=${state}`);
    assert.deepEqual(res.warnings, []);
  }

  // 4. Newly queued / clean-against-base unrun control: stays blocking.
  const cleanUnrun = makePull({
    number: 20,
    headRefName: "clean-unrun",
    readyAt: "2026-12-31T02:00:00Z",
    conflictCheckState: "unrun",
    mergeable: "MERGEABLE",
    baseConflictState: "clean",
  });
  const cleanRes = classifyConflicts([cleanUnrun], overlap, earlierOwn);
  assert.equal(cleanRes.errors.length, 1);
  assert.match(cleanRes.errors[0], /wait for #20's check to finish/i);

  // 5. Passing, pending, or ambiguous check states NEVER waive even if baseConflictState is conflicting.
  for (const checkState of ["passed", "pending", "ambiguous"]) {
    const conflictingWithCheck = makePull({
      number: 20,
      headRefName: "has-check",
      readyAt: "2026-12-31T02:00:00Z",
      conflictCheckState: checkState,
      mergeable: "CONFLICTING",
      baseConflictState: "conflicting",
    });
    const res = classifyConflicts([conflictingWithCheck], overlap, earlierOwn);
    assert.equal(res.errors.length, 1, `${checkState} must remain blocking`);
    assert.deepEqual(res.warnings, []);
  }

  // 6. Mixed StatusContext and CheckRun nodes in statusCheckRollup.contexts are parsed cleanly
  // (StatusContext nodes are ignored without disrupting CheckRun classification).
  const mixedContexts = listOpenPullRequests(
    () => ({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              makeGraphqlNode({
                number: 20,
                headRefName: "mixed-pr",
                headRefOid: SHA_B,
                isDraft: false,
                createdAt: "2026-12-31T02:00:00Z",
                contextsPageInfo: { hasPreviousPage: true, startCursor: "mixed-prev" },
                checks: [
                  { __typename: "StatusContext", context: "check", state: "FAILURE" },
                  { __typename: "StatusContext", context: "legacy/ci", state: "SUCCESS" },
                ],
              }),
            ],
          },
        },
      },
    }),
    (oid) => ({
      data: {
        repository: {
          object: {
            oid,
            statusCheckRollup: {
              contexts: {
                pageInfo: { hasPreviousPage: false, startCursor: null },
                nodes: [
                  makeCheckRun({
                    pullNumber: 20,
                    branchName: "mixed-pr",
                    conclusion: "SUCCESS",
                  }),
                  { __typename: "StatusContext", context: "check", state: "ERROR" },
                ],
              },
            },
          },
        },
      },
    }),
  );
  assert.equal(mixedContexts[0].conflictCheckState, "passed");

  // 7. Missing/invalid mergeable or baseRefName fails closed in listOpenPullRequests.
  assert.throws(
    () =>
      listOpenPullRequests(() => ({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [makeGraphqlNode({ number: 20, mergeable: null })],
            },
          },
        },
      })),
    /mergeable/i,
  );
  assert.throws(
    () =>
      listOpenPullRequests(() => ({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [makeGraphqlNode({ number: 20, baseRefName: "" })],
            },
          },
        },
      })),
    /baseRefName/i,
  );
});

test("runConflictCheck locally verifies confirmed base conflicts against main and fails closed on unresolved or inconsistent states", () => {
  const gitBin = findExecutableOnPath("git");
  const remote = mkdtempSync(join(tmpdir(), "pr-base-conflict-remote-"));
  const clone = mkdtempSync(join(tmpdir(), "pr-base-conflict-clone-"));
  const fixtureDir = mkdtempSync(join(tmpdir(), "pr-base-conflict-gh-"));
  const emptyPathDir = mkdtempSync(join(tmpdir(), "pr-base-conflict-empty-"));
  try {
    const gitRemote = (...args) => execFileSync(gitBin, args, { cwd: remote, encoding: "utf8" });
    gitRemote("init", "--quiet", "--initial-branch=main");
    gitRemote("config", "user.email", "test@example.com");
    gitRemote("config", "user.name", "Test");
    gitRemote("config", "commit.gpgsign", "false");
    writeFileSync(join(remote, "shared.txt"), "one\ntwo\nthree\n");
    gitRemote("add", ".");
    gitRemote("commit", "--quiet", "-m", "initial");
    const oldMainSha = gitRemote("rev-parse", "HEAD").trim();

    // Branch later-conflicting from old main BEFORE main moves.
    gitRemote("switch", "--quiet", "-c", "later-conflicting", "main");
    writeFileSync(join(remote, "shared.txt"), "one\nTWO from later-conflicting\nthree\n");
    gitRemote("commit", "--quiet", "-am", "later-conflicting");
    const laterConflictingSha = gitRemote("rev-parse", "HEAD").trim();

    // Clone BEFORE main advances so the clone does not have newMainSha locally yet.
    execFileSync(gitBin, ["clone", "--quiet", remote, clone], { encoding: "utf8" });

    // Advance main on remote with a conflicting edit to shared.txt.
    gitRemote("switch", "--quiet", "main");
    writeFileSync(join(remote, "shared.txt"), "one\nTWO from main\nthree\n");
    gitRemote("commit", "--quiet", "-am", "main advances");
    const newMainSha = gitRemote("rev-parse", "HEAD").trim();

    // Branch earlier-clean cleanly from new main, also changing shared.txt line 2.
    gitRemote("switch", "--quiet", "-c", "earlier-clean", "main");
    writeFileSync(join(remote, "shared.txt"), "one\nTWO from earlier-clean\nthree\n");
    gitRemote("commit", "--quiet", "-am", "earlier-clean");
    const earlierCleanSha = gitRemote("rev-parse", "HEAD").trim();

    // Branch later-clean cleanly from new main, changing shared.txt line 2 (no conflict with main!).
    gitRemote("switch", "--quiet", "-c", "later-clean", "main");
    writeFileSync(join(remote, "shared.txt"), "one\nTWO from later-clean\nthree\n");
    gitRemote("commit", "--quiet", "-am", "later-clean");
    const laterCleanSha = gitRemote("rev-parse", "HEAD").trim();

    gitRemote("update-ref", "refs/pull/10/head", earlierCleanSha);
    gitRemote("update-ref", "refs/pull/20/head", laterConflictingSha);
    gitRemote("update-ref", "refs/pull/21/head", laterCleanSha);

    // Fetch PR #10 and PR #21 heads into clone so CONFLICT_HEAD resolves locally (without fetching new main).
    execFileSync(
      gitBin,
      ["fetch", "--quiet", "--no-tags", "origin", "pull/10/head", "pull/21/head"],
      { cwd: clone, encoding: "utf8" },
    );

    const fakeGhJs = join(fixtureDir, "fake-gh.mjs");
    const payloadFile = join(fixtureDir, "payload.json");
    writeFileSync(
      fakeGhJs,
      `import { readFileSync } from "node:fs";
process.stdout.write(readFileSync(${JSON.stringify(payloadFile)}, "utf8"));
`,
    );

    const runScenario = ({ own, head, nodes }) => {
      writeFileSync(
        payloadFile,
        JSON.stringify({
          data: {
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes,
              },
            },
          },
        }),
      );
      return runConflictCheck({
        cwd: clone,
        env: {
          ...withScrubbedPath(process.env, emptyPathDir),
          CONFLICT_HEAD: head,
          CONFLICT_PULL: String(own),
          CONFLICT_DRAFT: "false",
          CONFLICT_REPO: "s-edupuganti/mahoraga",
        },
        git: { file: gitBin, prefixArgs: [] },
        gh: { file: process.execPath, prefixArgs: [fakeGhJs] },
      });
    };

    const pr10Clean = makeGraphqlNode({
      number: 10,
      headRefName: "earlier-clean",
      headRefOid: earlierCleanSha,
      baseRefName: "main",
      baseRefOid: newMainSha,
      mergeable: "MERGEABLE",
      isDraft: false,
      createdAt: "2026-12-31T01:00:00Z",
      checks: [
        makeCheckRun({
          pullNumber: 10,
          branchName: "earlier-clean",
          status: "IN_PROGRESS",
          conclusion: null,
        }),
      ],
    });

    // Case 1: Earlier ready PR #10 vs later ready PR #20 with confirmed conflict against main
    // (and zero Check runs). Must fetch new main, locally confirm conflict, and unblock #10.
    const confirmed = runScenario({
      own: 10,
      head: earlierCleanSha,
      nodes: [
        pr10Clean,
        makeGraphqlNode({
          number: 20,
          headRefName: "later-conflicting",
          headRefOid: laterConflictingSha,
          baseRefName: "main",
          baseRefOid: newMainSha,
          mergeable: "CONFLICTING",
          isDraft: false,
          createdAt: "2026-12-31T02:00:00Z",
          checks: [],
        }),
      ],
    });
    assert.deepEqual(confirmed.errors, []);
    assert.equal(confirmed.warnings.length, 1);
    assert.match(confirmed.warnings[0], /#20 \(later-conflicting\)/);
    assert.match(confirmed.warnings[0], /main/);

    // Case 2: Unresolved-state control (same repo, but GitHub mergeable is UNKNOWN) -> stays blocked.
    const unresolved = runScenario({
      own: 10,
      head: earlierCleanSha,
      nodes: [
        pr10Clean,
        makeGraphqlNode({
          number: 20,
          headRefName: "later-conflicting",
          headRefOid: laterConflictingSha,
          baseRefName: "main",
          baseRefOid: newMainSha,
          mergeable: "UNKNOWN",
          isDraft: false,
          createdAt: "2026-12-31T02:00:00Z",
          checks: [],
        }),
      ],
    });
    assert.equal(unresolved.errors.length, 1);
    assert.match(unresolved.errors[0], /unresolved/i);

    // Case 3: Newly queued / clean-against-main control (PR #21 has no base conflict and no Check) -> stays blocked.
    const cleanUnrun = runScenario({
      own: 10,
      head: earlierCleanSha,
      nodes: [
        pr10Clean,
        makeGraphqlNode({
          number: 21,
          headRefName: "later-clean",
          headRefOid: laterCleanSha,
          baseRefName: "main",
          baseRefOid: newMainSha,
          mergeable: "MERGEABLE",
          isDraft: false,
          createdAt: "2026-12-31T02:00:00Z",
          checks: [],
        }),
      ],
    });
    assert.equal(cleanUnrun.errors.length, 1);
    assert.match(cleanUnrun.errors[0], /wait for #21's check to finish/i);

    // Case 4: Inconsistent / incomplete evidence control: GitHub says CONFLICTING, but local
    // merge-tree against baseRefOid finds NO conflict (PR #21 is clean against newMainSha, or
    // baseRef is null, or oldMainSha has no conflict with #20) -> fails closed.
    const inconsistentLocal = runScenario({
      own: 10,
      head: earlierCleanSha,
      nodes: [
        pr10Clean,
        makeGraphqlNode({
          number: 21,
          headRefName: "later-clean",
          headRefOid: laterCleanSha,
          baseRefName: "main",
          baseRefOid: newMainSha,
          mergeable: "CONFLICTING",
          isDraft: false,
          createdAt: "2026-12-31T02:00:00Z",
          checks: [],
        }),
      ],
    });
    assert.equal(inconsistentLocal.errors.length, 1);

    const missingBaseRef = runScenario({
      own: 10,
      head: earlierCleanSha,
      nodes: [
        pr10Clean,
        makeGraphqlNode({
          number: 20,
          headRefName: "later-conflicting",
          headRefOid: laterConflictingSha,
          baseRefName: "main",
          baseRef: null,
          mergeable: "CONFLICTING",
          isDraft: false,
          createdAt: "2026-12-31T02:00:00Z",
          checks: [],
        }),
      ],
    });
    assert.equal(missingBaseRef.errors.length, 1);

    const staleBaseOid = runScenario({
      own: 10,
      head: earlierCleanSha,
      nodes: [
        pr10Clean,
        makeGraphqlNode({
          number: 20,
          headRefName: "later-conflicting",
          headRefOid: laterConflictingSha,
          baseRefName: "main",
          baseRefOid: oldMainSha,
          mergeable: "CONFLICTING",
          isDraft: false,
          createdAt: "2026-12-31T02:00:00Z",
          checks: [],
        }),
      ],
    });
    assert.equal(staleBaseOid.errors.length, 1);

    // Case 5: Reverse precedence — later ready PR #21 vs earlier ready PR #20 with a confirmed
    // base conflict against main and no Check run: #21 stays blocked and the error identifies #20
    // as needing base conflict resolution against main (not waiting for #20's nonexistent check).
    const reversePrecedence = runScenario({
      own: 21,
      head: laterCleanSha,
      nodes: [
        makeGraphqlNode({
          number: 20,
          headRefName: "later-conflicting",
          headRefOid: laterConflictingSha,
          baseRefName: "main",
          baseRefOid: newMainSha,
          mergeable: "CONFLICTING",
          isDraft: false,
          createdAt: "2026-12-31T01:00:00Z",
          checks: [],
        }),
        makeGraphqlNode({
          number: 21,
          headRefName: "later-clean",
          headRefOid: laterCleanSha,
          baseRefName: "main",
          baseRefOid: newMainSha,
          mergeable: "MERGEABLE",
          isDraft: false,
          createdAt: "2026-12-31T02:00:00Z",
          checks: [
            makeCheckRun({
              pullNumber: 21,
              branchName: "later-clean",
              status: "IN_PROGRESS",
              conclusion: null,
            }),
          ],
        }),
      ],
    });
    assert.equal(reversePrecedence.errors.length, 1);
    assert.match(reversePrecedence.errors[0], /#20 \(later-conflicting\)/);
    assert.match(reversePrecedence.errors[0], /main/);
    assert.doesNotMatch(reversePrecedence.errors[0], /wait for #20's check to finish/i);
  } finally {
    rmSync(remote, { recursive: true, force: true });
    rmSync(clone, { recursive: true, force: true });
    rmSync(fixtureDir, { recursive: true, force: true });
    rmSync(emptyPathDir, { recursive: true, force: true });
  }
});

test("check run ordering selects current execution/attempt by workflow ordering evidence rather than completion time, and fails closed when unavailable", () => {
  const overlap = () => ["shared.txt"];
  const earlierOwn = { own: 10, ownIsDraft: false, ownReadyAt: "2026-12-31T01:00:00Z" };

  const parseSingle = (checksPage1, checksPage2 = null) =>
    listOpenPullRequests(
      () => ({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                makeGraphqlNode({
                  number: 20,
                  headRefName: "later-pr",
                  headRefOid: SHA_B,
                  isDraft: false,
                  createdAt: "2026-12-31T02:00:00Z",
                  checks: checksPage1,
                  contextsPageInfo: checksPage2
                    ? { hasPreviousPage: true, startCursor: "order-prev" }
                    : { hasPreviousPage: false, startCursor: null },
                }),
              ],
            },
          },
        },
      }),
      checksPage2
        ? (oid) => ({
            data: {
              repository: {
                object: {
                  oid,
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasPreviousPage: false, startCursor: null },
                      nodes: checksPage2,
                    },
                  },
                },
              },
            },
          })
        : undefined,
    );

  // 1. Superseded earlier run finishes CANCELLED AFTER newer run already SUCCEEDED.
  // Must select the newer execution (passed) and keep earlier-ready PR #10 blocked.
  const olderCancelledLate = makeCheckRun({
    pullNumber: 20,
    branchName: "later-pr",
    workflowRunId: 5000,
    runNumber: 100,
    runAttempt: 1,
    databaseId: 9000,
    conclusion: "CANCELLED",
    startedAt: "2026-12-31T02:00:00Z",
    completedAt: "2026-12-31T02:10:00Z",
  });
  const newerSucceededEarly = makeCheckRun({
    pullNumber: 20,
    branchName: "later-pr",
    workflowRunId: 5001,
    runNumber: 101,
    runAttempt: 1,
    databaseId: 9001,
    conclusion: "SUCCESS",
    startedAt: "2026-12-31T02:01:00Z",
    completedAt: "2026-12-31T02:05:00Z",
  });
  for (const checks of [
    [olderCancelledLate, newerSucceededEarly],
    [newerSucceededEarly, olderCancelledLate],
  ]) {
    const pulls = parseSingle(checks);
    assert.equal(pulls[0].conflictCheckState, "passed");
    assert.equal(classifyConflicts(pulls, overlap, earlierOwn).errors.length, 1);
  }

  // 2. Reverse: older run finished SUCCESS AFTER newer run already FAILED.
  // Must select the newer execution (failed), unblocking earlier-ready PR #10 with a warning.
  const olderSucceededLate = makeCheckRun({
    pullNumber: 20,
    branchName: "later-pr",
    workflowRunId: 5000,
    runNumber: 100,
    runAttempt: 1,
    databaseId: 9000,
    conclusion: "SUCCESS",
    startedAt: "2026-12-31T02:00:00Z",
    completedAt: "2026-12-31T02:10:00Z",
  });
  const newerFailedEarly = makeCheckRun({
    pullNumber: 20,
    branchName: "later-pr",
    workflowRunId: 5001,
    runNumber: 101,
    runAttempt: 1,
    databaseId: 9001,
    conclusion: "FAILURE",
    startedAt: "2026-12-31T02:01:00Z",
    completedAt: "2026-12-31T02:05:00Z",
  });
  for (const checks of [
    [olderSucceededLate, newerFailedEarly],
    [newerFailedEarly, olderSucceededLate],
  ]) {
    const pulls = parseSingle(checks);
    assert.equal(pulls[0].conflictCheckState, "failed");
    const res = classifyConflicts(pulls, overlap, earlierOwn);
    assert.deepEqual(res.errors, []);
    assert.equal(res.warnings.length, 1);
  }

  // 3. Same WorkflowRun re-run attempts (both distinct runAttempt and GraphQL shared current runAttempt
  // distinguished by checkRun.databaseId), in both success-over-late-cancel and reverse failure orders.
  for (const attemptPair of [
    [1, 2],
    [2, 2],
  ]) {
    const [a1, a2] = attemptPair;
    const attempt1CancelLate = makeCheckRun({
      pullNumber: 20,
      branchName: "later-pr",
      workflowRunId: 6000,
      runNumber: 200,
      runAttempt: a1,
      databaseId: 10_001,
      conclusion: "CANCELLED",
      startedAt: "2026-12-31T02:00:00Z",
      completedAt: "2026-12-31T02:10:00Z",
    });
    const attempt2SuccessEarly = makeCheckRun({
      pullNumber: 20,
      branchName: "later-pr",
      workflowRunId: 6000,
      runNumber: 200,
      runAttempt: a2,
      databaseId: 10_002,
      conclusion: "SUCCESS",
      startedAt: "2026-12-31T02:02:00Z",
      completedAt: "2026-12-31T02:05:00Z",
    });
    assert.equal(
      parseSingle([attempt1CancelLate, attempt2SuccessEarly])[0].conflictCheckState,
      "passed",
    );

    const attempt1SuccessLate = makeCheckRun({
      pullNumber: 20,
      branchName: "later-pr",
      workflowRunId: 6000,
      runNumber: 200,
      runAttempt: a1,
      databaseId: 10_001,
      conclusion: "SUCCESS",
      startedAt: "2026-12-31T02:00:00Z",
      completedAt: "2026-12-31T02:10:00Z",
    });
    const attempt2FailEarly = makeCheckRun({
      pullNumber: 20,
      branchName: "later-pr",
      workflowRunId: 6000,
      runNumber: 200,
      runAttempt: a2,
      databaseId: 10_002,
      conclusion: "FAILURE",
      startedAt: "2026-12-31T02:02:00Z",
      completedAt: "2026-12-31T02:05:00Z",
    });
    assert.equal(
      parseSingle([attempt1SuccessLate, attempt2FailEarly])[0].conflictCheckState,
      "failed",
    );
  }

  // 4. Across paginated contexts: late-cancelling older run on page 1, newer passing run on page 2
  // (and reverse).
  assert.equal(
    parseSingle([olderCancelledLate], [newerSucceededEarly])[0].conflictCheckState,
    "passed",
  );
  assert.equal(
    parseSingle([olderSucceededLate], [newerFailedEarly])[0].conflictCheckState,
    "failed",
  );

  // 5. Missing or contradictory ordering evidence stays ambiguous and keeps the conflict gate blocking.
  const validFailed = makeCheckRun({
    pullNumber: 20,
    branchName: "later-pr",
    workflowRunId: 7000,
    runNumber: 300,
    runAttempt: 1,
    databaseId: 20_000,
    conclusion: "FAILURE",
  });
  const ambiguousCases = [
    [
      makeCheckRun({
        pullNumber: 20,
        branchName: "later-pr",
        conclusion: "FAILURE",
        runNumber: null,
      }),
    ],
    [
      makeCheckRun({
        pullNumber: 20,
        branchName: "later-pr",
        conclusion: "FAILURE",
        runAttempt: null,
      }),
    ],
    [
      makeCheckRun({
        pullNumber: 20,
        branchName: "later-pr",
        conclusion: "FAILURE",
        workflowRunId: null,
      }),
    ],
    [
      makeCheckRun({
        pullNumber: 20,
        branchName: "later-pr",
        conclusion: "FAILURE",
        databaseId: null,
      }),
    ],
    // Higher runNumber with lower workflowRun.databaseId -> contradictory ordering.
    [
      validFailed,
      makeCheckRun({
        pullNumber: 20,
        branchName: "later-pr",
        workflowRunId: 6999,
        runNumber: 301,
        runAttempt: 1,
        databaseId: 20_001,
        conclusion: "FAILURE",
      }),
    ],
    // Same runNumber with different workflowRun.databaseId -> contradictory workflow identity.
    [
      validFailed,
      makeCheckRun({
        pullNumber: 20,
        branchName: "later-pr",
        workflowRunId: 7001,
        runNumber: 300,
        runAttempt: 1,
        databaseId: 20_001,
        conclusion: "FAILURE",
      }),
    ],
    // Same checkRun.databaseId with conflicting conclusions -> ambiguous.
    [
      validFailed,
      makeCheckRun({
        pullNumber: 20,
        branchName: "later-pr",
        workflowRunId: 7000,
        runNumber: 300,
        runAttempt: 1,
        databaseId: 20_000,
        conclusion: "SUCCESS",
      }),
    ],
    // Same checkRun.databaseId appearing across different workflow runs -> contradictory identity.
    [
      validFailed,
      makeCheckRun({
        pullNumber: 20,
        branchName: "later-pr",
        workflowRunId: 6999,
        runNumber: 299,
        runAttempt: 1,
        databaseId: 20_000,
        conclusion: "FAILURE",
      }),
    ],
    // Higher runAttempt with lower checkRun.databaseId within the same workflow run -> contradictory.
    [
      validFailed,
      makeCheckRun({
        pullNumber: 20,
        branchName: "later-pr",
        workflowRunId: 7000,
        runNumber: 300,
        runAttempt: 2,
        databaseId: 19_999,
        conclusion: "FAILURE",
      }),
    ],
  ];
  for (const checks of ambiguousCases) {
    const pulls = parseSingle(checks);
    assert.equal(pulls[0].conflictCheckState, "ambiguous");
    const res = classifyConflicts(pulls, overlap, earlierOwn);
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0], /identity/i);
  }

  // 6. Older workflow rerun allocating a higher checkRun.databaseId than a newer workflow run
  // (e.g., run 21 attempt 2 check 53 vs run 22 attempt 1 check 52): compare workflow order across
  // executions and check IDs within the same execution, in both input orders.
  const olderRerunFailed = makeCheckRun({
    pullNumber: 20,
    branchName: "later-pr",
    workflowRunId: 5021,
    runNumber: 21,
    runAttempt: 2,
    databaseId: 53,
    conclusion: "FAILURE",
    startedAt: "2026-12-31T02:10:00Z",
    completedAt: "2026-12-31T02:12:00Z",
  });
  const newerRunFailed = makeCheckRun({
    pullNumber: 20,
    branchName: "later-pr",
    workflowRunId: 5022,
    runNumber: 22,
    runAttempt: 1,
    databaseId: 52,
    conclusion: "FAILURE",
    startedAt: "2026-12-31T02:02:00Z",
    completedAt: "2026-12-31T02:04:00Z",
  });
  for (const [page1, page2] of [
    [[olderRerunFailed, newerRunFailed], []],
    [[newerRunFailed, olderRerunFailed], []],
    [[olderRerunFailed], [newerRunFailed]],
    [[newerRunFailed], [olderRerunFailed]],
  ]) {
    const pulls = parseSingle(page1, page2);
    assert.equal(pulls[0].conflictCheckState, "failed");
    const res = classifyConflicts(pulls, overlap, earlierOwn);
    assert.deepEqual(res.errors, []);
    assert.equal(res.warnings.length, 1);
  }

  // Older rerun failed (check 53) beside a passing current execution (run 22 check 52) stays
  // blocking in both input orders and across split pages.
  const newerRunPassed = makeCheckRun({
    pullNumber: 20,
    branchName: "later-pr",
    workflowRunId: 5022,
    runNumber: 22,
    runAttempt: 1,
    databaseId: 52,
    conclusion: "SUCCESS",
    startedAt: "2026-12-31T02:02:00Z",
    completedAt: "2026-12-31T02:04:00Z",
  });
  for (const [page1, page2] of [
    [[olderRerunFailed, newerRunPassed], []],
    [[newerRunPassed, olderRerunFailed], []],
    [[olderRerunFailed], [newerRunPassed]],
    [[newerRunPassed], [olderRerunFailed]],
  ]) {
    const pulls = parseSingle(page1, page2);
    assert.equal(pulls[0].conflictCheckState, "passed");
    const res = classifyConflicts(pulls, overlap, earlierOwn);
    assert.equal(res.errors.length, 1);
  }

  // Older rerun PASSED (run 21 attempt 2 check 53) beside a failed newer execution (run 22
  // attempt 1 check 52): workflow order and check-ID order disagree on a potentially qualifying
  // passing check, so keep the conflict gate blocking in both input orders and across split pages.
  const olderRerunPassed = makeCheckRun({
    pullNumber: 20,
    branchName: "later-pr",
    workflowRunId: 5021,
    runNumber: 21,
    runAttempt: 2,
    databaseId: 53,
    conclusion: "SUCCESS",
    startedAt: "2026-12-31T02:10:00Z",
    completedAt: "2026-12-31T02:12:00Z",
  });
  for (const [page1, page2] of [
    [[olderRerunPassed, newerRunFailed], []],
    [[newerRunFailed, olderRerunPassed], []],
    [[olderRerunPassed], [newerRunFailed]],
    [[newerRunFailed], [olderRerunPassed]],
  ]) {
    const pulls = parseSingle(page1, page2);
    assert.equal(pulls[0].conflictCheckState, "ambiguous");
    const res = classifyConflicts(pulls, overlap, earlierOwn);
    assert.equal(res.errors.length, 1);
    assert.deepEqual(res.warnings, []);
  }

  // Pending older rerun (check 53) beside a failed newer execution (run 22 check 52) stays
  // pending and blocking in both input orders.
  const olderRerunPending = makeCheckRun({
    pullNumber: 20,
    branchName: "later-pr",
    workflowRunId: 5021,
    runNumber: 21,
    runAttempt: 2,
    databaseId: 53,
    status: "IN_PROGRESS",
    conclusion: null,
    startedAt: "2026-12-31T02:10:00Z",
    completedAt: null,
  });
  for (const runs of [
    [olderRerunPending, newerRunFailed],
    [newerRunFailed, olderRerunPending],
  ]) {
    const pulls = parseSingle(runs);
    assert.equal(pulls[0].conflictCheckState, "pending");
    const res = classifyConflicts(pulls, overlap, earlierOwn);
    assert.equal(res.errors.length, 1);
  }
});

test("conflictedFiles preserves merge-tree diagnostics as bounded safe reasons without local paths or env details", () => {
  // 1. Real git merge-tree failures: exit 1 without conflict output (invalid object) and exit 128
  // (unrelated histories) both fail closed with their diagnostic reason and preserved cause.
  // Force C locale (including LANGUAGE) so git messages do not depend on the developer's locale.
  withRepoBranches((cwd) => {
    const cLocaleEnv = { ...process.env, LC_ALL: "C", LANG: "C", LANGUAGE: "C" };
    const git = (...args) => execFileSync("git", args, { cwd, env: cLocaleEnv, encoding: "utf8" });
    git("checkout", "--quiet", "--orphan", "unrelated");
    writeFileSync(join(cwd, "orphan.txt"), "separate\n");
    git("add", "orphan.txt");
    git("commit", "--quiet", "-m", "unrelated");

    let missingError;
    try {
      conflictedFiles("first", "1111111111111111111111111111111111111111", cwd, {
        env: cLocaleEnv,
      });
    } catch (error) {
      missingError = error;
    }
    assert.ok(missingError instanceof Error, "expected invalid-object merge-tree exit to throw");
    assert.equal(
      missingError.message,
      "git merge-tree failed (exit 1): invalid or unmergeable commit object",
    );
    assert.equal(missingError.message.includes(cwd), false);
    assert.equal(missingError.cause?.status, 1);
    assert.match(String(missingError.cause?.stderr ?? ""), /not something we can merge/i);

    let unrelatedError;
    try {
      conflictedFiles("first", "unrelated", cwd, { env: cLocaleEnv });
    } catch (error) {
      unrelatedError = error;
    }
    assert.ok(unrelatedError instanceof Error, "expected unrelated-histories exit 128 to throw");
    assert.equal(
      unrelatedError.message,
      "git merge-tree failed (exit 128): refusing to merge unrelated histories",
    );
    assert.equal(unrelatedError.message.includes(cwd), false);
    assert.equal(unrelatedError.cause?.status, 128);
    assert.match(String(unrelatedError.cause?.stderr ?? ""), /unrelated histories/i);
  });

  // 2. Synthetic git double with raw local paths, env vars, credentials, ANSI codes, boundary
  // delimiters, adjacent text after quotes, and huge stderr: only fixed categories + exit status
  // ever appear in error.message while error.cause preserves the underlying process error.
  const dir = mkdtempSync(join(tmpdir(), "pr-conflicts spaced dir-"));
  try {
    const fakeGitScript = join(dir, "fake-git.mjs");
    writeFileSync(
      fakeGitScript,
      [
        'const mode = process.env.FAKE_GIT_MODE || "noisy";',
        'if (mode === "noisy") {',
        "  process.stderr.write(",
        "    \"\\x1b[31mfatal:\\x1b[0m dubious ownership at '/Users/alice/My Secret Repo/.git' \" +",
        '    "cwd=" + process.cwd() + "/.git/HEAD win=C:\\\\Users\\\\alice\\\\secret\\\\repo " +',
        '    "home=~/private/token url=file:///private/var/tmp/repo " +',
        '    "remote=https://user:superpass@github.com/org/repo.git " +',
        '    "Bearer topsecretbearer " + "detail ".repeat(80) + "\\n",',
        "  );",
        "  process.exit(128);",
        "}",
        'if (mode === "spaced-cwd") {',
        "  process.stderr.write(",
        '    "fatal: cannot access " + process.cwd() + "/.git/objects " +',
        '    "and config " + process.env.HOME + "/.gitconfig " +',
        '    "GIT_DIR=" + process.env.HOME + "/.git " +',
        '    "GIT_WORK_TREE=" + process.cwd() + "\\n",',
        "  );",
        "  process.exit(128);",
        "}",
        'if (mode === "custom-stderr") {',
        '  process.stderr.write(process.env.FAKE_GIT_STDERR || "");',
        '  process.stdout.write(process.env.FAKE_GIT_STDOUT || "");',
        '  process.exit(Number(process.env.FAKE_GIT_EXIT || "128"));',
        "}",
        'if (mode === "empty") {',
        "  process.exit(129);",
        "}",
      ].join("\n"),
    );

    let noisyError;
    try {
      conflictedFiles(SHA_A, SHA_B, dir, {
        git: { file: process.execPath, prefixArgs: [fakeGitScript] },
        env: { ...process.env, FAKE_GIT_MODE: "noisy", HOME: "/Users/alice" },
      });
    } catch (error) {
      noisyError = error;
    }
    assert.ok(noisyError instanceof Error);
    assert.equal(
      noisyError.message,
      "git merge-tree failed (exit 128): git rejected repository ownership",
    );
    for (const forbidden of [
      dir,
      "spaced dir",
      fakeGitScript,
      "/Users/alice",
      "My Secret Repo",
      "C:\\Users\\alice",
      "~/private",
      "file:///private",
      "superpass",
      "topsecretbearer",
      "\x1b",
    ]) {
      assert.equal(
        noisyError.message.includes(forbidden),
        false,
        `diagnostic leaked "${forbidden}": ${noisyError.message}`,
      );
    }
    assert.equal(noisyError.cause?.status, 128);
    assert.match(String(noisyError.cause?.stderr ?? ""), /dubious ownership/);

    // 2b. Unquoted working directory and HOME containing spaces produce only a fixed category.
    let spacedError;
    try {
      conflictedFiles(SHA_A, SHA_B, dir, {
        git: { file: process.execPath, prefixArgs: [fakeGitScript] },
        env: { ...process.env, FAKE_GIT_MODE: "spaced-cwd", HOME: "/Users/Alice Smith" },
      });
    } catch (error) {
      spacedError = error;
    }
    assert.ok(spacedError instanceof Error);
    assert.equal(spacedError.message, "git merge-tree failed (exit 128): filesystem access error");
    for (const forbidden of [
      dir,
      "spaced",
      "dir-",
      "Alice",
      "Smith",
      ".gitconfig",
      ".git/objects",
      "/.git",
      "GIT_DIR",
      "GIT_WORK_TREE",
    ]) {
      assert.equal(
        spacedError.message.includes(forbidden),
        false,
        `spaced-path diagnostic leaked "${forbidden}": ${spacedError.message}`,
      );
    }

    // 2c. Arbitrary stderr with assignment delimiters (comma, semicolon, parens, brackets),
    // adjacent text after closing quotes, auth schemes/headers, and unknown text never echo raw
    // input; only fixed categories or exit status are shown.
    const assignmentCases = [
      {
        stderr: "fatal: rejected AUTHORIZATION=Bearer synth_secret_tail\n",
        expected: "git merge-tree failed (exit 128)",
        forbidden: ["AUTHORIZATION", "Bearer", "synth_secret_tail"],
      },
      {
        stderr: "fatal: rejected MY_VAR=word1,secret_after_comma\n",
        expected: "git merge-tree failed (exit 128)",
        forbidden: ["MY_VAR", "word1", "secret_after_comma"],
      },
      {
        stderr: "fatal: rejected MY_VAR=word1;secret_after_semi\n",
        expected: "git merge-tree failed (exit 128)",
        forbidden: ["MY_VAR", "word1", "secret_after_semi"],
      },
      {
        stderr: "fatal: rejected AUTHORIZATION=Bearer tok1)secret_after_paren\n",
        expected: "git merge-tree failed (exit 128)",
        forbidden: ["AUTHORIZATION", "tok1", "secret_after_paren"],
      },
      {
        stderr: "fatal: rejected Authorization: Bearer tok1]secret_after_bracket\n",
        expected: "git merge-tree failed (exit 128)",
        forbidden: ["Authorization", "tok1", "secret_after_bracket"],
      },
      {
        stderr: 'fatal: bad config MY_VAR="alpha beta"adjacent_suffix\n',
        expected: "git merge-tree failed (exit 128)",
        forbidden: ["MY_VAR", "alpha", "beta", "adjacent_suffix"],
      },
      {
        stderr: "fatal: bad config MY_SINGLE='one two'adjacent_single\n",
        expected: "git merge-tree failed (exit 128)",
        forbidden: ["MY_SINGLE", "one", "two", "adjacent_single"],
      },
      {
        stderr: 'fatal: bad config GIT_DIR="/Users/Alice Smith/secret dir/.git"\n',
        expected: "git merge-tree failed (exit 128)",
        forbidden: ["GIT_DIR", "Alice", "Smith", "secret", "dir"],
      },
      {
        stderr: 'fatal: bad config MY_VAR="unclosed finalword\n',
        expected: "git merge-tree failed (exit 128)",
        forbidden: ["MY_VAR", "unclosed", "finalword"],
      },
      {
        stderr: "fatal: error GIT_DIR=/Users/Alice Smith/extra dir/.git\n",
        expected: "git merge-tree failed (exit 128)",
        forbidden: ["GIT_DIR", "Alice", "Smith", "extra", "dir"],
      },
    ];
    for (const tc of assignmentCases) {
      let caught;
      try {
        conflictedFiles(SHA_A, SHA_B, dir, {
          git: { file: process.execPath, prefixArgs: [fakeGitScript] },
          env: {
            ...process.env,
            FAKE_GIT_MODE: "custom-stderr",
            FAKE_GIT_STDERR: tc.stderr,
            HOME: "/Users/Alice Smith",
          },
        });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught instanceof Error);
      assert.equal(caught.message, tc.expected);
      for (const word of tc.forbidden) {
        assert.equal(
          caught.message.includes(word),
          false,
          `assignment diagnostic leaked "${word}": ${caught.message}`,
        );
      }
    }

    // Malformed exit-1 output without a valid tree SHA still fails closed without echoing stderr.
    let malformedTreeError;
    try {
      conflictedFiles(SHA_A, SHA_B, dir, {
        git: { file: process.execPath, prefixArgs: [fakeGitScript] },
        env: {
          ...process.env,
          FAKE_GIT_MODE: "custom-stderr",
          FAKE_GIT_EXIT: "1",
          FAKE_GIT_STDOUT: "not-a-valid-tree-sha\n",
          FAKE_GIT_STDERR: "fatal: corrupt tree SYNTH_CORRUPT_MARKER\n",
        },
      });
    } catch (error) {
      malformedTreeError = error;
    }
    assert.ok(malformedTreeError instanceof Error);
    assert.equal(malformedTreeError.message, "git merge-tree failed (exit 1)");
    assert.equal(malformedTreeError.message.includes("SYNTH_CORRUPT_MARKER"), false);
    assert.match(String(malformedTreeError.cause?.stderr ?? ""), /SYNTH_CORRUPT_MARKER/);

    // 3. Empty stderr still gives bounded safe exit status without raw command line.
    let emptyError;
    try {
      conflictedFiles(SHA_A, SHA_B, dir, {
        git: { file: process.execPath, prefixArgs: [fakeGitScript] },
        env: { ...process.env, FAKE_GIT_MODE: "empty" },
      });
    } catch (error) {
      emptyError = error;
    }
    assert.ok(emptyError instanceof Error);
    assert.equal(emptyError.message, "git merge-tree failed (exit 129)");
    assert.equal(emptyError.message.includes(fakeGitScript), false);
    assert.equal(emptyError.cause?.status, 129);

    // 4. Spawn failure (ENOENT) does not leak local binary path in message and preserves cause.
    const missingBin = join(dir, "nonexistent-git-binary");
    let enoentError;
    try {
      conflictedFiles(SHA_A, SHA_B, dir, {
        git: { file: missingBin, prefixArgs: [] },
      });
    } catch (error) {
      enoentError = error;
    }
    assert.ok(enoentError instanceof Error);
    assert.equal(enoentError.message, "git merge-tree failed (code ENOENT): executable not found");
    assert.equal(enoentError.message.includes(missingBin), false);
    assert.equal(enoentError.message.includes(dir), false);
    assert.equal(enoentError.cause?.code, "ENOENT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI displays fixed safe error categories and keeps synthetic subprocess markers absent from both stdout and stderr", () => {
  const gitBin = findExecutableOnPath("git");
  const scriptUrl = new URL("./check-open-pr-conflicts.mjs", import.meta.url).href;
  withRepoBranches((remote) => {
    const clone = mkdtempSync(join(tmpdir(), "pr-conflicts-cli-diag-"));
    const fixtureDir = mkdtempSync(join(tmpdir(), "pr-conflicts-cli-shims-"));
    try {
      const gitRemote = (...args) => execFileSync(gitBin, args, { cwd: remote, encoding: "utf8" });
      const firstSha = gitRemote("rev-parse", "first").trim();
      const secondSha = gitRemote("rev-parse", "second").trim();
      const mainSha = gitRemote("rev-parse", "main").trim();
      gitRemote("update-ref", "refs/pull/10/head", firstSha);
      gitRemote("update-ref", "refs/pull/20/head", secondSha);
      execFileSync(gitBin, ["clone", "--quiet", remote, clone], { encoding: "utf8" });

      const pagePath = join(fixtureDir, "page.json");
      writeFileSync(
        pagePath,
        JSON.stringify({
          data: {
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  makeGraphqlNode({
                    number: 10,
                    headRefName: "first",
                    headRefOid: firstSha,
                    baseRefOid: mainSha,
                    isDraft: false,
                    createdAt: "2026-12-31T01:00:00Z",
                    checks: [
                      makeCheckRun({
                        pullNumber: 10,
                        branchName: "first",
                        status: "IN_PROGRESS",
                        conclusion: null,
                      }),
                    ],
                  }),
                  makeGraphqlNode({
                    number: 20,
                    headRefName: "second",
                    headRefOid: secondSha,
                    baseRefOid: mainSha,
                    isDraft: false,
                    createdAt: "2026-12-31T02:00:00Z",
                    checks: [
                      makeCheckRun({
                        pullNumber: 20,
                        branchName: "second",
                        conclusion: "FAILURE",
                      }),
                    ],
                  }),
                ],
              },
            },
          },
        }),
      );
      const fakeGh = join(fixtureDir, "fake-gh.mjs");
      writeFileSync(
        fakeGh,
        [
          'import { readFileSync } from "node:fs";',
          'const mode = process.env.FAKE_GH_MODE || "ok";',
          'if (mode === "fail") {',
          '  process.stdout.write(process.env.FAKE_GH_STDOUT || "");',
          '  process.stderr.write(process.env.FAKE_GH_STDERR || "");',
          "  process.exit(1);",
          "}",
          'if (mode === "bad-json") {',
          '  process.stdout.write(process.env.FAKE_GH_STDOUT || "");',
          "  process.exit(0);",
          "}",
          `process.stdout.write(readFileSync(${JSON.stringify(pagePath)}, "utf8"));`,
        ].join("\n"),
      );
      const fakeGit = join(fixtureDir, "fake-git.mjs");
      writeFileSync(
        fakeGit,
        [
          'import { spawnSync } from "node:child_process";',
          "const args = process.argv.slice(2);",
          'if (args[0] === "merge-tree" && process.env.FAKE_MERGE_TREE_STDERR !== undefined) {',
          "  process.stderr.write(process.env.FAKE_MERGE_TREE_STDERR);",
          "  process.exit(128);",
          "}",
          'if (args[0] === "fetch" && process.env.FAKE_FETCH_STDERR !== undefined) {',
          "  process.stderr.write(process.env.FAKE_FETCH_STDERR);",
          "  process.exit(128);",
          "}",
          `const res = spawnSync(${JSON.stringify(gitBin)}, args, { stdio: "inherit" });`,
          "process.exit(res.status ?? 1);",
        ].join("\n"),
      );
      const cliDriver = join(fixtureDir, "run-cli-child.mjs");
      writeFileSync(
        cliDriver,
        [
          `import { runCli } from ${JSON.stringify(scriptUrl)};`,
          "const code = runCli({",
          `  cwd: ${JSON.stringify(clone)},`,
          "  env: process.env,",
          `  git: { file: process.execPath, prefixArgs: [${JSON.stringify(fakeGit)}] },`,
          `  gh: { file: process.execPath, prefixArgs: [${JSON.stringify(fakeGh)}] },`,
          "});",
          "process.exit(code);",
        ].join("\n"),
      );

      const runChildCli = (extraEnv) => {
        try {
          execFileSync(process.execPath, [cliDriver], {
            cwd: clone,
            env: {
              ...withScrubbedPath(process.env, fixtureDir),
              CONFLICT_REPO: "owner/repo",
              CONFLICT_HEAD: firstSha,
              CONFLICT_PULL: "10",
              CONFLICT_DRAFT: "false",
              ...extraEnv,
            },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
          throw new Error("expected CLI child to exit non-zero");
        } catch (err) {
          return {
            status: err.status,
            stdout: String(err.stdout ?? ""),
            stderr: String(err.stderr ?? ""),
          };
        }
      };

      const cliCases = [
        // merge-tree failures with quoted paths, boundary delimiters, adjacent quote suffixes, and auth strings.
        {
          env: {
            FAKE_MERGE_TREE_STDERR:
              "fatal: dubious ownership at '/Users/alice/My Secret Repo/.git' SYNTH_MT_QUOTE\n",
          },
          expectedStderr: "git merge-tree failed (exit 128): git rejected repository ownership",
          forbidden: ["/Users/alice", "My Secret Repo", "SYNTH_MT_QUOTE"],
        },
        {
          env: {
            FAKE_MERGE_TREE_STDERR:
              'fatal: MY_VAR=word1,SYNTH_COMMA;SYNTH_SEMI MY_Q="a b"SYNTH_AFTER_QUOTE AUTHORIZATION=Bearer tok)SYNTH_PAREN\n',
          },
          expectedStderr: "git merge-tree failed (exit 128)",
          forbidden: [
            "MY_VAR",
            "word1",
            "SYNTH_COMMA",
            "SYNTH_SEMI",
            "MY_Q",
            "SYNTH_AFTER_QUOTE",
            "AUTHORIZATION",
            "SYNTH_PAREN",
          ],
        },
        // Failing GraphQL command (gh): synthetic markers absent from BOTH stdout and stderr.
        {
          env: {
            FAKE_GH_MODE: "fail",
            FAKE_GH_STDOUT: "SYNTH_GH_STDOUT_MARKER_5432\n",
            FAKE_GH_STDERR: "gh: HTTP 401 bad credentials SYNTH_GH_AUTH_MARKER_9876\n",
          },
          expectedStderr: "gh api graphql failed (exit 1): authentication or permission error",
          forbidden: [
            "SYNTH_GH_STDOUT_MARKER_5432",
            "SYNTH_GH_AUTH_MARKER_9876",
            "bad credentials",
          ],
        },
        {
          env: {
            FAKE_GH_MODE: "fail",
            FAKE_GH_STDOUT: "SYNTH_GH_RAW_OUT_1111\n",
            FAKE_GH_STDERR: "arbitrary unexpected stderr SYNTH_GH_RAW_ERR_2222\n",
          },
          expectedStderr: "gh api graphql failed (exit 1)",
          forbidden: ["SYNTH_GH_RAW_OUT_1111", "SYNTH_GH_RAW_ERR_2222", "arbitrary"],
        },
        // Invalid JSON from gh: Node's SyntaxError must not echo raw stdout marker.
        {
          env: {
            FAKE_GH_MODE: "bad-json",
            FAKE_GH_STDOUT: "SYNTH_GH_BADJSON_MARKER_3333 not json",
          },
          expectedStderr: "Invalid JSON response from gh api graphql.",
          forbidden: ["SYNTH_GH_BADJSON_MARKER_3333"],
        },
        // Failing git fetch via runCommand: synthetic marker absent from BOTH stdout and stderr.
        {
          env: {
            FAKE_FETCH_STDERR: "fatal: couldn't find remote ref SYNTH_FETCH_MARKER_4444\n",
          },
          expectedStderr: "git fetch failed (exit 128): missing git ref or commit",
          forbidden: ["SYNTH_FETCH_MARKER_4444", fakeGit],
        },
      ];
      for (const tc of cliCases) {
        const res = runChildCli(tc.env);
        assert.equal(res.status, 1);
        assert.equal(res.stdout, "");
        assert.equal(res.stderr.trim(), tc.expectedStderr);
        for (const word of tc.forbidden) {
          assert.equal(
            res.stdout.includes(word) || res.stderr.includes(word),
            false,
            `CLI streams leaked "${word}": stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`,
          );
        }
      }
    } finally {
      rmSync(clone, { recursive: true, force: true });
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });
});

test("tree-only merge-tree conflicts are represented explicitly for both sibling PR and base-branch handling", () => {
  const gitBin = findExecutableOnPath("git");
  const remote = mkdtempSync(join(tmpdir(), "pr-conflicts-tree-only-remote-"));
  const clone = mkdtempSync(join(tmpdir(), "pr-conflicts-tree-only-clone-"));
  const fixtureDir = mkdtempSync(join(tmpdir(), "pr-conflicts-tree-only-gh-"));
  try {
    const gitRemote = (...args) => execFileSync(gitBin, args, { cwd: remote, encoding: "utf8" });
    gitRemote("init", "--quiet", "--initial-branch=main");
    gitRemote("config", "user.email", "test@example.com");
    gitRemote("config", "user.name", "Test");
    gitRemote("config", "commit.gpgsign", "false");
    mkdirSync(join(remote, "d"));
    writeFileSync(join(remote, "d", "f0.txt"), "content 0\n");
    writeFileSync(join(remote, "d", "f1.txt"), "content 1\n");
    writeFileSync(join(remote, "shared.txt"), "base\n");
    gitRemote("add", ".");
    gitRemote("commit", "--quiet", "-m", "base");

    // Branch "split-dir" splits d/ into d1/f0.txt and d2/f1.txt.
    gitRemote("switch", "--quiet", "-c", "split-dir", "main");
    mkdirSync(join(remote, "d1"));
    mkdirSync(join(remote, "d2"));
    gitRemote("mv", "d/f0.txt", "d1/f0.txt");
    gitRemote("mv", "d/f1.txt", "d2/f1.txt");
    gitRemote("commit", "--quiet", "-m", "split directory");
    const splitSha = gitRemote("rev-parse", "split-dir").trim();

    // Branch "add-in-dir" adds d/new.txt (triggers a real Git tree-only directory-rename split
    // conflict with split-dir: exit 1, stdout = "<tree-oid>\n", zero filenames).
    gitRemote("switch", "--quiet", "-c", "add-in-dir", "main");
    writeFileSync(join(remote, "d", "new.txt"), "added in old dir\n");
    writeFileSync(join(remote, "shared.txt"), "from add-in-dir\n");
    gitRemote("add", ".");
    gitRemote("commit", "--quiet", "-m", "add file in old dir");
    const addInDirSha = gitRemote("rev-parse", "add-in-dir").trim();

    // Direct conflictedFiles returns the explicit tree-only conflict marker (non-empty, no throw).
    const directFiles = conflictedFiles(splitSha, addInDirSha, remote);
    assert.deepEqual(directFiles, [TREE_ONLY_CONFLICT_LABEL]);

    // Sibling PR handling: ready own PR (#10 at split-dir) vs sibling PR (#20 at add-in-dir)
    // exercises draft, earlier-ready vs failed later-ready, and later-ready vs earlier-ready.
    const baseMainSha = gitRemote("rev-parse", "main").trim();
    gitRemote("update-ref", "refs/pull/10/head", splitSha);
    gitRemote("update-ref", "refs/pull/20/head", addInDirSha);
    execFileSync(gitBin, ["clone", "--quiet", remote, clone], { encoding: "utf8" });

    const pagePath = join(fixtureDir, "page.json");
    const fakeGh = join(fixtureDir, "fake-gh.mjs");
    writeFileSync(
      fakeGh,
      `import { readFileSync } from "node:fs"; process.stdout.write(readFileSync(${JSON.stringify(pagePath)}, "utf8"));`,
    );
    const runWithNodes = (nodes, { own, head }) => {
      writeFileSync(
        pagePath,
        JSON.stringify({
          data: {
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes,
              },
            },
          },
        }),
      );
      return runConflictCheck({
        cwd: clone,
        env: {
          ...withScrubbedPath(process.env, fixtureDir),
          CONFLICT_REPO: "owner/repo",
          CONFLICT_HEAD: head,
          CONFLICT_PULL: String(own),
          CONFLICT_DRAFT: "false",
        },
        git: { file: gitBin, prefixArgs: [] },
        gh: { file: process.execPath, prefixArgs: [fakeGh] },
      });
    };

    const ownPr10 = (createdAt) =>
      makeGraphqlNode({
        number: 10,
        headRefName: "split-dir",
        headRefOid: splitSha,
        baseRefOid: baseMainSha,
        isDraft: false,
        createdAt,
        checks: [
          makeCheckRun({
            pullNumber: 10,
            branchName: "split-dir",
            status: "IN_PROGRESS",
            conclusion: null,
          }),
        ],
      });

    // Sibling (a): ready own PR #10 vs draft sibling PR #20 -> warning naming tree-only conflict.
    const draftSibling = runWithNodes(
      [
        ownPr10("2026-12-31T02:00:00Z"),
        makeGraphqlNode({
          number: 20,
          headRefName: "add-in-dir",
          headRefOid: addInDirSha,
          baseRefOid: baseMainSha,
          isDraft: true,
          createdAt: "2026-12-31T01:00:00Z",
        }),
      ],
      { own: 10, head: splitSha },
    );
    assert.deepEqual(draftSibling.errors, []);
    assert.equal(draftSibling.warnings.length, 1);
    assert.ok(draftSibling.warnings[0].includes("#20"));
    assert.ok(draftSibling.warnings[0].includes(TREE_ONLY_CONFLICT_LABEL));

    // Sibling (b): earlier ready PR #10 vs failed later ready PR #20 -> warning naming tree-only conflict.
    const earlierSibling = runWithNodes(
      [
        ownPr10("2026-12-31T01:00:00Z"),
        makeGraphqlNode({
          number: 20,
          headRefName: "add-in-dir",
          headRefOid: addInDirSha,
          baseRefOid: baseMainSha,
          isDraft: false,
          createdAt: "2026-12-31T02:00:00Z",
          checks: [
            makeCheckRun({ pullNumber: 20, branchName: "add-in-dir", conclusion: "FAILURE" }),
          ],
        }),
      ],
      { own: 10, head: splitSha },
    );
    assert.deepEqual(earlierSibling.errors, []);
    assert.equal(earlierSibling.warnings.length, 1);
    assert.ok(earlierSibling.warnings[0].includes(TREE_ONLY_CONFLICT_LABEL));

    // Sibling (c): later ready PR #10 vs earlier ready PR #20 -> blocking error naming tree-only conflict.
    const laterSibling = runWithNodes(
      [
        ownPr10("2026-12-31T02:00:00Z"),
        makeGraphqlNode({
          number: 20,
          headRefName: "add-in-dir",
          headRefOid: addInDirSha,
          baseRefOid: baseMainSha,
          isDraft: false,
          createdAt: "2026-12-31T01:00:00Z",
          checks: [
            makeCheckRun({ pullNumber: 20, branchName: "add-in-dir", conclusion: "FAILURE" }),
          ],
        }),
      ],
      { own: 10, head: splitSha },
    );
    assert.equal(laterSibling.errors.length, 1);
    assert.ok(laterSibling.errors[0].includes("#20"));
    assert.ok(laterSibling.errors[0].includes(TREE_ONLY_CONFLICT_LABEL));

    // Base-branch handling: advance main to split-dir so competing unrun/CONFLICTING PR #20
    // (add-in-dir) has a tree-only base conflict against main, and create own PR #30 (on new main)
    // that also conflicts with PR #20 in shared.txt.
    gitRemote("switch", "--quiet", "main");
    gitRemote("merge", "--quiet", "--ff-only", "split-dir");
    const newMainSha = gitRemote("rev-parse", "main").trim();
    gitRemote("switch", "--quiet", "-c", "own-on-new-main", "main");
    writeFileSync(join(remote, "shared.txt"), "from own-on-new-main\n");
    gitRemote("commit", "--quiet", "-am", "edit shared on new main");
    const ownNewMainSha = gitRemote("rev-parse", "own-on-new-main").trim();
    gitRemote("update-ref", "refs/pull/30/head", ownNewMainSha);
    execFileSync(gitBin, ["fetch", "--quiet", "origin", "refs/pull/30/head"], { cwd: clone });

    const ownPr30 = (createdAt) =>
      makeGraphqlNode({
        number: 30,
        headRefName: "own-on-new-main",
        headRefOid: ownNewMainSha,
        baseRefOid: newMainSha,
        isDraft: false,
        createdAt,
        checks: [
          makeCheckRun({
            pullNumber: 30,
            branchName: "own-on-new-main",
            status: "IN_PROGRESS",
            conclusion: null,
          }),
        ],
      });
    const baseConflictingPr20 = (createdAt) =>
      makeGraphqlNode({
        number: 20,
        headRefName: "add-in-dir",
        headRefOid: addInDirSha,
        baseRefName: "main",
        baseRefOid: newMainSha,
        mergeable: "CONFLICTING",
        isDraft: false,
        createdAt,
        checks: [],
      });

    // Base (a): earlier ready PR #30 vs later ready PR #20 with tree-only base conflict -> unblocks
    // with warning naming #20 and its base conflict against main.
    const baseEarlier = runWithNodes(
      [ownPr30("2026-12-31T01:00:00Z"), baseConflictingPr20("2026-12-31T02:00:00Z")],
      { own: 30, head: ownNewMainSha },
    );
    assert.deepEqual(baseEarlier.errors, []);
    assert.equal(baseEarlier.warnings.length, 1);
    assert.match(baseEarlier.warnings[0], /#20.*merge conflict against main/i);
    assert.ok(baseEarlier.warnings[0].includes(TREE_ONLY_CONFLICT_LABEL));

    // Base (b): later ready PR #30 vs earlier ready PR #20 with tree-only base conflict -> stays
    // blocking and names base resolution against main instead of waiting for a nonexistent check.
    const baseLater = runWithNodes(
      [ownPr30("2026-12-31T02:00:00Z"), baseConflictingPr20("2026-12-31T01:00:00Z")],
      { own: 30, head: ownNewMainSha },
    );
    assert.equal(baseLater.errors.length, 1);
    assert.match(baseLater.errors[0], /#20.*merge conflict against main/i);
    assert.ok(baseLater.errors[0].includes(TREE_ONLY_CONFLICT_LABEL));
  } finally {
    rmSync(remote, { recursive: true, force: true });
    rmSync(clone, { recursive: true, force: true });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});
