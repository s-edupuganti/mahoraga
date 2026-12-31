import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { planSeries } from "./series.mjs";

const script = fileURLToPath(new URL("./summary.mjs", import.meta.url));
const jsonl = (rows) => rows.map((row) => JSON.stringify(row) + "\n").join("");
const run = (rows) =>
  spawnSync(process.execPath, [script], {
    input: jsonl(rows),
    encoding: "utf8",
  });

function series(seed = 123) {
  return planSeries(seed).map((step, i) => ({
    version: 1,
    seed,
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

function compare(t, baseline, candidate, expectedStatus) {
  const dir = mkdtempSync(join(tmpdir(), "PRIVATE_MARKER-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = [baseline, candidate].map((rows, i) => {
    const file = join(dir, i + ".jsonl");
    if (rows !== undefined) writeFileSync(file, Array.isArray(rows) ? jsonl(rows) : rows);
    return file;
  });
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, "--compare", ...files], {
    encoding: "utf8",
  });
  assert.doesNotMatch(stdout + stderr, /PRIVATE_MARKER/);
  assert.equal(status, expectedStatus);
  if (status === 2) return assert.equal(stdout, "");
  assert.equal(stderr, "");
  return JSON.parse(stdout);
}

for (const [trial, delay, nextResult] of [
  [1, "replyMs"],
  [1, "eventMs"],
  [1, "visibleMs"],
  [19, "replyMs", "fail"],
  [20, "eventMs", "unknown"],
  [21, "visibleMs"],
]) {
  test(`trial ${trial} ${delay} cannot overlap the next dispatch, even on a stopped run`, (t) => {
    const rows = series();
    // Dispatches are 1000 ms apart. Move only one observation 100 ms too late.
    const previous = rows[trial - 1];
    previous[delay] = 1100;
    if (delay === "replyMs") previous.ackMs = previous.replyMs;
    if (nextResult) stop(rows, trial, nextResult);
    if (nextResult === "unknown") rows[trial].replyMs = rows[trial].ackMs = null;

    const { status, stdout, stderr } = run(rows.slice(0, trial + 1));
    assert.equal(status, 2);
    assert.equal(stdout, "");
    assert.doesNotMatch(stderr, /PRIVATE_MARKER/);
    compare(t, rows, series(), 2);
    compare(t, series(), rows, 2);
  });
}

test("dispatch can coincide with any last observation, including fractional milliseconds", (t) => {
  const rows = series();
  Object.assign(rows[0], {
    dispatchMs: 0.1,
    replyMs: 0.2,
    ackMs: 0.2,
    eventMs: 0.15,
    visibleMs: 0.1,
    captureMs: 9000000,
    sourceTimestampMissing: false,
  });
  rows[1].dispatchMs = 0.3;
  rows[19].eventMs = 1000;
  rows[20].visibleMs = 1000;
  assert.equal(run(rows).status, 0);
  assert.equal(compare(t, rows, series(), 0).clicks.matched, 20);
  const partial = run(rows.slice(0, 2));
  assert.equal(partial.status, 1);
  assert.equal(JSON.parse(partial.stdout).clicks.verified, 2);

  rows[1].dispatchMs -= 0.000001;
  assert.equal(run(rows).status, 2);
});

test("a very late dispatch still cannot hide a whole millisecond of overlap", () => {
  const rows = series().slice(0, 2);
  rows[1].dispatchMs = Number.MAX_SAFE_INTEGER - 1;
  rows[0].dispatchMs = rows[1].dispatchMs - rows[0].ackMs + 1;
  assert.equal(run(rows).status, 2);
});

test("pair by trial before computing signed visible deltas, independent of reply order", (t) => {
  const a = series();
  const b = series();
  for (const [i, row] of b.slice(0, 20).entries()) {
    row.visibleMs = 400 - i;
    row.replyMs = row.ackMs = i % 2 ? 50 : 850;
  }
  const report = compare(t, a, b, 0);
  assert.equal(report.seed, 123);
  assert.deepEqual(report.clicks, {
    planned: 20,
    matched: 20,
    baselineOnly: 0,
    candidateOnly: 0,
    neither: 0,
  });
  assert.deepEqual(report.visibleMs, {
    pairs: 20,
    baseline: { p50: 349.5, p95: 358 },
    candidate: { p50: 390.5, p95: 399 },
    candidateMinusBaseline: { p50: 41, p95: 58 },
  });
  assert.deepEqual(compare(t, b, a, 0).visibleMs.candidateMinusBaseline, { p50: -41, p95: -24 });
});

test("a fast survivor cannot borrow the other arm's slow trials or a visible but unacknowledged click", (t) => {
  const a = series();
  const b = series();
  a[0].visibleMs = 100;
  b[0].visibleMs = 115;
  stop(b, 1, "unknown");
  b[1].replyMs = b[1].ackMs = null;
  const report = compare(t, a, b, 1);
  assert.deepEqual(report.baseline, {
    planned: 20,
    verified: 20,
    failed: 0,
    unknown: 0,
    skipped: 0,
  });
  assert.deepEqual(report.candidate, {
    planned: 20,
    verified: 1,
    failed: 0,
    unknown: 1,
    skipped: 18,
  });
  assert.deepEqual(report.clicks, {
    planned: 20,
    matched: 1,
    baselineOnly: 19,
    candidateOnly: 0,
    neither: 0,
  });
  assert.deepEqual(report.visibleMs, {
    pairs: 1,
    baseline: { p50: 100, p95: 100 },
    candidate: { p50: 115, p95: 115 },
    candidateMinusBaseline: { p50: 15, p95: 15 },
  });
  assert.deepEqual(compare(t, b, a, 1).clicks, {
    planned: 20,
    matched: 1,
    baselineOnly: 0,
    candidateOnly: 19,
    neither: 0,
  });
});

test("a wrong hit and refused input leave no matched observations, including their skips", (t) => {
  const a = series();
  const b = series();
  stop(a, 0, "fail");
  Object.assign(a[0], { hit: "PRIVATE_MARKER", visibleMs: null, visibleSeq: null });
  stop(b, 0, "fail");
  Object.assign(b[0], {
    rejected: true,
    ackMs: null,
    hit: null,
    eventMs: null,
    visibleMs: null,
    visibleSeq: null,
  });
  const report = compare(t, a, b, 1);
  assert.deepEqual(report.candidate, {
    planned: 20,
    verified: 0,
    failed: 1,
    unknown: 0,
    skipped: 19,
  });
  assert.deepEqual(report.clicks, {
    planned: 20,
    matched: 0,
    baselineOnly: 0,
    candidateOnly: 0,
    neither: 20,
  });
  assert.deepEqual(report.visibleMs, {
    pairs: 0,
    baseline: null,
    candidate: null,
    candidateMinusBaseline: null,
  });
});

test("scroll and drag have separate outcomes even with all 20 clicks verified", (t) => {
  const a = series();
  const b = series();
  stop(a, 20, "fail");
  stop(b, 21, "unknown");
  b[21].ackMs = null;
  const report = compare(t, a, b, 1);
  assert.equal(report.visibleMs.pairs, 20);
  assert.deepEqual(report.scroll, { baseline: "fail", candidate: "ok" });
  assert.deepEqual(report.drag, { baseline: "skip", candidate: "unknown" });
});

test("reject incomplete, mismatched, malformed or unreadable pairs without reporting either side", (t) => {
  const rows = series();
  for (const bad of [
    series(124),
    rows.slice(0, -1),
    rows.concat(rows),
    "{PRIVATE_MARKER",
    undefined,
  ]) {
    compare(t, rows, bad, 2);
  }
  compare(t, rows.slice(0, 20), rows.slice(0, 20), 2);
  compare(t, [rows[1], rows[0], ...rows.slice(2)], rows, 2);
  for (const changes of [
    { trial: 21 },
    { action: "scroll" },
    { target: "PRIVATE_MARKER" },
    { destination: "PRIVATE_MARKER" },
    { ackMs: null },
    { visibleSeq: null },
  ]) {
    compare(t, rows, rows.with(21, { ...rows[21], ...changes }), 2);
  }
});
