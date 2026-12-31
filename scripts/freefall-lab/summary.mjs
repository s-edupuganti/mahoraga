import { readFileSync } from "node:fs";
import { timings } from "./lab.mjs";
import { planSeries } from "./series.mjs";

function requireRow(condition) {
  if (!condition) throw new Error("Invalid Drive series");
}

const count = (value) => Number.isSafeInteger(value) && value >= 0;
const elapsed = (value) => Number.isFinite(value) && value >= 0;

function checkEvidence(row, previous, stopped) {
  const { result, hit, dispatchMs, eventMs, replyMs, ackMs, rejected, visibleMs } = row;
  const { beforeSeq, lastSeq, visibleSeq, staleFrames, unrelatedFrames, captureMs } = row;
  const sent = dispatchMs !== null;
  const visible = visibleSeq !== null;
  requireRow(typeof rejected === "boolean" && count(staleFrames) && count(unrelatedFrames));
  requireRow(row.sourceTimestampMissing === (captureMs === null));
  requireRow(captureMs === null || (visible && Number.isFinite(captureMs)));
  requireRow(beforeSeq === null || count(beforeSeq));
  requireRow((result === "skip") === stopped);
  if ("reason" in row) requireRow(row.correct === false && typeof row.reason === "string");
  if (!sent) {
    requireRow(
      [hit, eventMs, replyMs, ackMs, lastSeq, visibleSeq, visibleMs].every((v) => v === null),
    );
    requireRow(!rejected && staleFrames === 0 && unrelatedFrames === 0);
    requireRow(
      stopped
        ? row.correct === null && beforeSeq === null
        : result === "fail" && row.correct === false,
    );
    return;
  }

  requireRow(!stopped && count(beforeSeq) && elapsed(dispatchMs));
  if (previous) {
    requireRow(beforeSeq > previous.visibleSeq && dispatchMs > previous.dispatchMs);
    // A sent row can only follow a success. The runner waits for all three
    // observations in any order. captureMs is on a separate source clock.
    const intervalMs = dispatchMs - previous.dispatchMs;
    const lastMs = Math.max(previous.replyMs, previous.eventMs, previous.visibleMs);
    // Allow subtraction roundoff at a shared boundary, capped at one nanosecond
    // so a large run-relative timestamp cannot conceal a measurable overlap.
    requireRow(lastMs - intervalMs <= Math.min(Number.EPSILON * dispatchMs, 1e-6));
  }
  requireRow(lastSeq === null || (count(lastSeq) && lastSeq >= beforeSeq));
  requireRow(
    visible
      ? lastSeq === visibleSeq && visibleSeq > beforeSeq && elapsed(visibleMs)
      : visibleMs === null,
  );
  requireRow(hit === null || typeof hit === "string");
  requireRow(eventMs === null || Number.isFinite(eventMs));
  requireRow(replyMs === null || elapsed(replyMs));
  requireRow(ackMs === null || (ackMs === replyMs && !rejected));
  requireRow(!rejected || replyMs !== null);

  if (result === "ok") {
    requireRow(
      row.correct === true && hit === row.target && elapsed(eventMs) && ackMs !== null && visible,
    );
  } else {
    // An observed hit can precede a lost reply. It cannot resolve the outcome.
    const uncertain = ackMs === null && !rejected;
    requireRow(row.correct === false && result === (uncertain ? "unknown" : "fail"));
  }
}

function summarize(rows) {
  const seed = rows[0].seed;
  const plan = planSeries(seed);
  requireRow(rows.length <= plan.length);
  let firstProblem = null;
  for (const [i, row] of rows.entries()) {
    const step = plan[i];
    requireRow(row.version === 1 && row.seed === seed && row.trial === i + 1);
    requireRow(
      row.action === step.action &&
        row.target === step.target &&
        row.destination === step.destination,
    );
    checkEvidence(row, rows[i - 1], firstProblem !== null);
    if (!firstProblem && row.result !== "ok")
      firstProblem = { trial: row.trial, result: row.result };
  }

  const planned = plan.filter(({ action }) => action === "click").length;
  const clicks = rows.slice(0, planned);
  const times = clicks.filter((row) => row.result === "ok").map((row) => row.visibleMs);
  const stats = times.length ? timings(times) : null;
  const total = (result) => clicks.filter((row) => row.result === result).length;
  const complete = rows.length === plan.length;
  return {
    seed,
    complete,
    passed: complete && firstProblem === null,
    firstProblem,
    clicks: {
      planned,
      verified: times.length,
      failed: total("fail"),
      unknown: total("unknown"),
      skipped: total("skip"),
      missing: planned - clicks.length,
      within350Ms: times.filter((ms) => ms <= 350).length,
    },
    visibleMs: {
      median: stats?.median ?? null,
      p95: stats?.p95 ?? null,
      max: stats ? Math.max(...times) : null,
    },
    scroll: rows[planned]?.result ?? "missing",
    drag: rows[planned + 1]?.result ?? "missing",
  };
}

function readRun(path) {
  const rows = readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  return { rows, report: summarize(rows) };
}

function outcomes({ planned, verified, failed, unknown, skipped }) {
  return { planned, verified, failed, unknown, skipped };
}

function percentiles(values) {
  if (!values.length) return null;
  const { median, p95 } = timings(values);
  return { p50: median, p95 };
}

function compare(before, after) {
  const baseline = before.report;
  const candidate = after.report;
  // summarize checked every row against the seed's ordered plan, including skips.
  requireRow(baseline.complete && candidate.complete && baseline.seed === candidate.seed);
  const clicks = {
    planned: baseline.clicks.planned,
    matched: 0,
    baselineOnly: 0,
    candidateOnly: 0,
    neither: 0,
  };
  const pairs = [];
  for (const [i, a] of before.rows.entries()) {
    if (a.action !== "click") continue;
    const b = after.rows[i];
    if (a.result === "ok" && b.result === "ok") {
      clicks.matched++;
      pairs.push([a.visibleMs, b.visibleMs]);
    } else if (a.result === "ok") clicks.baselineOnly++;
    else if (b.result === "ok") clicks.candidateOnly++;
    else clicks.neither++;
  }
  return {
    seed: baseline.seed,
    baseline: outcomes(baseline.clicks),
    candidate: outcomes(candidate.clicks),
    clicks,
    scroll: { baseline: baseline.scroll, candidate: candidate.scroll },
    drag: { baseline: baseline.drag, candidate: candidate.drag },
    visibleMs: {
      pairs: pairs.length,
      baseline: percentiles(pairs.map(([a]) => a)),
      candidate: percentiles(pairs.map(([, b]) => b)),
      candidateMinusBaseline: percentiles(pairs.map(([a, b]) => b - a)),
    },
  };
}

const args = process.argv.slice(2);
try {
  requireRow(!args.length || (args.length === 3 && args[0] === "--compare"));
  const baseline = readRun(args[1] ?? 0);
  const candidate = args.length ? readRun(args[2]) : null;
  console.log(JSON.stringify(candidate ? compare(baseline, candidate) : baseline.report));
  if (!baseline.report.passed || (candidate && !candidate.report.passed)) process.exitCode = 1;
} catch {
  console.error(
    args.length
      ? "Expected --compare and two complete version 1 Drive series with the same seed."
      : "Expected one version 1 Drive series on stdin.",
  );
  process.exitCode = 2;
}
