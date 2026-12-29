import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { planSeries } from "./series.mjs";

const script = fileURLToPath(new URL("./summary.mjs", import.meta.url));
const run = (rows) =>
  spawnSync(process.execPath, [script], {
    input: rows.map((row) => JSON.stringify(row) + "\n").join(""),
    encoding: "utf8",
  });

function series() {
  return planSeries(123).map((step, i) => ({
    version: 1,
    seed: 123,
    trial: i + 1,
    ...step,
    result: "ok",
    correct: true,
    hit: step.target,
    beforeSeq: 4 * i + 1,
    lastSeq: 4 * i + 3,
    visibleSeq: 4 * i + 3,
    staleFrames: 1,
    unrelatedFrames: 1,
    dispatchMs: 1000 * i + 100,
    replyMs: 500,
    ackMs: 500,
    rejected: false,
    eventMs: 25,
    visibleMs: i < 20 ? 340 + i : 900,
    captureMs: null,
    sourceTimestampMissing: true,
  }));
}

function stop(rows, index, result) {
  Object.assign(rows[index], { result, correct: false, reason: "PRIVATE_MARKER" });
  for (const row of rows.slice(index + 1)) {
    Object.assign(row, {
      result: "skip",
      correct: null,
      hit: null,
      beforeSeq: null,
      lastSeq: null,
      visibleSeq: null,
      staleFrames: 0,
      unrelatedFrames: 0,
      dispatchMs: null,
      replyMs: null,
      ackMs: null,
      eventMs: null,
      visibleMs: null,
    });
  }
}

test("counts the 350 ms boundary and excludes scroll and drag from verified times", () => {
  const rows = series();
  Object.assign(rows[1], { captureMs: 123456, sourceTimestampMissing: false });
  const { status, stdout } = run(rows);
  assert.equal(status, 0);
  assert.deepEqual(JSON.parse(stdout), {
    seed: 123,
    complete: true,
    passed: true,
    firstProblem: null,
    clicks: {
      planned: 20,
      verified: 20,
      failed: 0,
      unknown: 0,
      skipped: 0,
      missing: 0,
      within350Ms: 11,
    },
    visibleMs: { median: 349.5, p95: 358, max: 359 },
    scroll: "ok",
    drag: "ok",
  });
});

test("a visible hit without an acknowledgement stays unknown and contributes no timing", () => {
  const rows = series();
  stop(rows, 0, "unknown");
  rows[0].ackMs = null;
  const { status, stdout, stderr } = run(rows);
  assert.equal(status, 1);
  assert.doesNotMatch(stdout + stderr, /PRIVATE_MARKER/);
  const result = JSON.parse(stdout);
  assert.deepEqual(result.firstProblem, { trial: 1, result: "unknown" });
  assert.deepEqual(result.clicks, {
    planned: 20,
    verified: 0,
    failed: 0,
    unknown: 1,
    skipped: 19,
    missing: 0,
    within350Ms: 0,
  });
  assert.deepEqual(result.visibleMs, { median: null, p95: null, max: null });
  assert.deepEqual(
    [result.complete, result.passed, result.scroll, result.drag],
    [true, false, "skip", "skip"],
  );
});

test("an interrupted file retains the first failure, skips and all missing clicks", () => {
  const rows = series().slice(0, 5);
  stop(rows, 2, "fail");
  Object.assign(rows[2], {
    lastSeq: rows[2].beforeSeq,
    visibleMs: null,
    visibleSeq: null,
    unrelatedFrames: 0,
  });
  const { status, stdout } = run(rows);
  assert.equal(status, 1);
  const result = JSON.parse(stdout);
  assert.deepEqual(result.firstProblem, { trial: 3, result: "fail" });
  assert.deepEqual(result.clicks, {
    planned: 20,
    verified: 2,
    failed: 1,
    unknown: 0,
    skipped: 2,
    missing: 15,
    within350Ms: 2,
  });
  assert.deepEqual([result.complete, result.scroll, result.drag], [false, "missing", "missing"]);
  assert.deepEqual(result.visibleMs, { median: 340.5, p95: 341, max: 341 });
});

test("the diagnostic count can be zero without failing the series", () => {
  const rows = series();
  for (const row of rows) row.visibleMs = 450;
  const { status, stdout } = run(rows);
  assert.equal(status, 0);
  assert.equal(JSON.parse(stdout).clicks.within350Ms, 0);
});

test("twenty verified clicks still need both control trials", () => {
  const rows = series();
  const interrupted = run(rows.slice(0, 21));
  assert.equal(interrupted.status, 1);
  assert.equal(JSON.parse(interrupted.stdout).drag, "missing");
  stop(rows, 20, "fail");
  const stopped = run(rows);
  assert.equal(stopped.status, 1);
  const { scroll, drag, firstProblem } = JSON.parse(stopped.stdout);
  assert.deepEqual([scroll, drag, firstProblem], ["fail", "skip", { trial: 21, result: "fail" }]);
});

test("invalid or mixed records and contradictory successes are rejected privately", () => {
  const rows = series();
  for (const changes of [
    { version: 2 },
    { seed: 456 },
    { trial: 1 },
    { action: "drag" },
    { target: "PRIVATE_MARKER" },
    { hit: "other" },
    { ackMs: null },
    { ackMs: 1 },
    { rejected: true },
    { reason: "PRIVATE_MARKER" },
    { correct: false },
    { dispatchMs: rows[0].dispatchMs },
    { beforeSeq: rows[0].visibleSeq },
    { visibleMs: null },
    { visibleMs: -1 },
    { visibleSeq: rows[1].beforeSeq, lastSeq: rows[1].beforeSeq },
    { lastSeq: 99 },
    { eventMs: null },
    { result: "skip" },
  ]) {
    const { status, stdout, stderr } = run([rows[0], { ...rows[1], ...changes }]);
    assert.equal(status, 2, JSON.stringify(changes));
    assert.doesNotMatch(stdout + stderr, /PRIVATE_MARKER/);
  }
  assert.equal(run([...rows, ...rows]).status, 2);
  rows[0].result = "fail";
  rows[0].correct = false;
  assert.equal(run(rows).status, 2, "another success cannot follow a failure");
  const malformed = spawnSync(process.execPath, [script], {
    input: "{PRIVATE_MARKER",
    encoding: "utf8",
  });
  assert.equal(malformed.status, 2);
  assert.doesNotMatch(malformed.stdout + malformed.stderr, /PRIVATE_MARKER/);
});
